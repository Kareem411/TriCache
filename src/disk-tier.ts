/**
 * DiskTier — L1.5 NVMe-fast overflow cache between L1 RAM and L2 Redis/DB.
 *
 * When L1 evicts an entry it is spilled here instead of being discarded.
 * On a subsequent L1 miss the entry is promoted back (2–100 µs disk read
 * vs 10–100 ms DB round-trip).
 *
 * Storage:
 *   - Directory: configurable (default os.tmpdir()/tricache-disk)
 *   - Filename:  SHA-256(key) hex — bounded, URL-safe, no key injection
 *   - Format:    msgpack({ version, key, entry, writtenAt })
 *   - Mode:      0o600 — owner read/write only
 *
 * Encryption: same AES-256-GCM as L2 when CacheEncryption is configured.
 */

import fs                from 'fs';
import path              from 'path';
import crypto            from 'crypto';
import os                from 'os';
import { CacheCodec, defaultCodec } from './codec.js';
import type { DiskCacheEntry, ILogger, DiskBackpressureStats } from './types.js';
import type { CacheEncryption }        from './encryption.js';
import { encodeNamespaceSegment } from './utils/namespace-key.js';
import { isWriteRevision } from './utils/write-revision.js';
import {
  compressWithHeader,
  decompressWithHeader,
  type CompressionAlgorithm,
} from './compression.js';

export type { DiskBackpressureStats };

/**
 * BoundedDiskQueue — Concurrency-controlled write spooler with circuit breaking.
 *
 * Prevents libuv threadpool (UV_THREADPOOL_SIZE=4) starvation during cloud NVMe / EBS
 * latency spikes (e.g. 450ms multi-tenant throttle) by limiting active async fs operations,
 * bounding in-memory pending queues, and fast-shedding spills via a 3-state circuit breaker
 * (CLOSED -> OPEN -> HALF-OPEN canary).
 */
export class BoundedDiskQueue {
  private active = 0;
  private queue: Array<(admitted: boolean) => void> = [];
  private spillsDropped = 0;
  private consecutiveFailures = 0;
  private circuitState: 'closed' | 'open' | 'half-open' = 'closed';
  private lastStateChangeMonotonic = performance.now();
  private readonly idleWaiters = new Set<() => void>();

  constructor(
    private readonly maxConcurrent: number = Math.min(4, Math.max(1, Math.floor((os?.availableParallelism?.() ?? 4) / 4))),
    private readonly maxPending: number = 512,
    private readonly writeTimeoutMs: number = 500,
    private readonly failureThreshold: number = 5,
    private readonly cooldownMs: number = 5000,
  ) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || !Number.isInteger(maxPending) || maxPending < 0 ||
        !Number.isFinite(writeTimeoutMs) || writeTimeoutMs <= 0 || !Number.isInteger(failureThreshold) || failureThreshold < 1 ||
        !Number.isFinite(cooldownMs) || cooldownMs < 0) {
      throw new Error('Disk queue limits and timeout must be finite positive values (pending/cooldown may be zero)');
    }
  }

  get isSaturated(): boolean {
    return this.active >= this.maxConcurrent && this.queue.length >= this.maxPending;
  }

  private releaseSlot(): void {
    if (this.circuitState === 'open') {
      for (const next of this.queue.splice(0)) next(false);
    }
    const next = this.queue.shift();
    // Transfer the reservation so newly arriving calls cannot steal a queued slot.
    if (next) next(true);
    else this.active--;
    if (this.active === 0 && this.queue.length === 0) {
      for (const resolve of this.idleWaiters) resolve();
      this.idleWaiters.clear();
    }
  }

  /** Wait for physical work, not caller promises that may already have timed out. */
  async drain(timeoutMs = 8_000): Promise<boolean> {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('Drain timeout must be finite and non-negative');
    if (this.active === 0 && this.queue.length === 0) return true;
    return new Promise<boolean>(resolve => {
      let settled = false;
      const finish = (idle: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.idleWaiters.delete(onIdle);
        resolve(idle);
      };
      const onIdle = () => finish(true);
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.idleWaiters.add(onIdle);
      if (this.active === 0 && this.queue.length === 0) onIdle();
    });
  }

  public async schedule<T>(task: () => Promise<T>): Promise<T | null> {
    const now = performance.now();

    // Check circuit breaker state
    if (this.circuitState === 'open') {
      if (now - this.lastStateChangeMonotonic > this.cooldownMs) {
        this.circuitState = 'half-open';
        this.lastStateChangeMonotonic = now;
      } else {
        this.spillsDropped++;
        return null; // Fast-drop spill without touching libuv
      }
    }

    if (this.circuitState === 'half-open' && this.active > 0) {
      // In half-open mode, only allow 1 canary write
      this.spillsDropped++;
      return null;
    }

    if (this.isSaturated) {
      this.spillsDropped++;
      return null; // Bounded memory queue: drop spill to preserve main thread
    }

    // Wait for slot in concurrency pool
    if (this.active >= this.maxConcurrent) {
      const admitted = await new Promise<boolean>((resolve) => this.queue.push(resolve));
      if (!admitted) {
        this.spillsDropped++;
        return null;
      }
    } else {
      this.active++;
    }
    let timeoutId: NodeJS.Timeout | null = null;
    const work = Promise.resolve().then(task);
    // A caller timeout does not cancel filesystem I/O. Release its physical slot
    // only when the underlying operation settles, including on late failure.
    void work.then(() => this.releaseSlot(), () => this.releaseSlot());

    try {
      const result = await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timeoutId = setTimeout(
            () => reject(new Error(`Disk write exceeded timeout of ${this.writeTimeoutMs}ms`)),
            this.writeTimeoutMs,
          );
        }),
      ]);

      // Success: reset breaker
      this.consecutiveFailures = 0;
      if (this.circuitState === 'half-open') {
        this.circuitState = 'closed';
        this.lastStateChangeMonotonic = performance.now();
      }

      return result;
    } catch {
      this.consecutiveFailures++;
      if (this.consecutiveFailures >= this.failureThreshold || this.circuitState === 'half-open') {
        this.circuitState = 'open';
        this.lastStateChangeMonotonic = performance.now();
        for (const next of this.queue.splice(0)) next(false);
      }
      this.spillsDropped++;
      return null;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  public getStats(): DiskBackpressureStats {
    return {
      activeWrites: this.active,
      pendingWrites: this.queue.length,
      spillsDropped: this.spillsDropped,
      circuitState: this.circuitState,
      lastTripTimestamp: this.lastStateChangeMonotonic,
    };
  }

  /** Resolve when every admitted physical task, including timed-out callers, settles. */
  public whenIdle(): Promise<void> {
    if (this.active === 0 && this.queue.length === 0) return Promise.resolve();
    return new Promise(resolve => {
      const onIdle = () => {
        this.idleWaiters.delete(onIdle);
        resolve();
      };
      this.idleWaiters.add(onIdle);
      if (this.active === 0 && this.queue.length === 0) onIdle();
    });
  }

  public reset(): void {
    this.consecutiveFailures = 0;
    this.circuitState = 'closed';
    this.lastStateChangeMonotonic = performance.now();
  }
}

// ── node:sqlite lazy bootstrap ────────────────────────────────────────────────
// Stable in Node 24; experimental (needs --experimental-sqlite) in Node 22.
// Falls back to file-only mode silently when unavailable (edge runtimes, etc.).
type _SqliteRow  = Record<string, unknown>;
type _SqliteStmt = {
  get(...p: unknown[]): _SqliteRow | undefined;
  all(...p: unknown[]): _SqliteRow[];
  run(...p: unknown[]): void;
};
type _SqliteDB = {
  prepare(sql: string): _SqliteStmt;
  exec(sql: string): void;
  close(): void;
};
let _SqliteDB: (new (p: string) => _SqliteDB) | null = null;
try {
  // process.getBuiltinModule is available in Node >= 22.3.0.
  // In Node 20 LTS or environments without node:sqlite, this safely falls back to file-only mode.
  const proc = process as unknown as { getBuiltinModule?: (m: string) => unknown };
  if (typeof proc.getBuiltinModule === 'function') {
    const sqlite = proc.getBuiltinModule('node:sqlite') as { DatabaseSync: new (p: string) => _SqliteDB } | undefined;
    _SqliteDB = sqlite?.DatabaseSync ?? null;
  }
} catch { /* node:sqlite unavailable — file-only mode */ }
// ── Encryption (delegates to CacheEncryption — mode-aware, no reimplementation) ──
// DiskTier keeps its own V2 envelope (magic | plaintext expiresAt | payload) but
// delegates the payload cipher to CacheEncryption, which already supports all four
// modes (aes-256-gcm, aes-128-gcm, aes-128-ctr, or xor) and is the single source of
// truth for the on-disk binary format. This avoids a hardcoded aes-256-gcm that
// threw (and silently no-op'd the disk tier) for any non-default mode.
const DISK_MAGIC    = Buffer.from([0x44, 0x54, 0x49, 0x45, 0x52, 0x56, 0x31, 0x00]); // "DTIERV1\0"
/**
 * V2 file format — expiresAt stored in plaintext outside the ciphertext so the
 * janitor can check expiry with a 16-byte header read rather than a full
 * decrypt + unpack.  Layout (bytes):
 *   0–7   DISK_MAGIC_V2 ("DTIERV2\0")
 *   8–15  expiresAt, uint64 LE (ms since epoch, outside encryption)
 *  16+    encryptV2(msgpack(DiskPayload)) — IV+TAG+ct if key set, else raw msgpack
 */
const DISK_MAGIC_V2 = Buffer.from([0x44, 0x54, 0x49, 0x45, 0x52, 0x56, 0x32, 0x00]); // "DTIERV2\0"
const V2_HEADER_LEN = 16; // magic(8) + expiresAt(8)

interface DiskPayload {
  version:   number;
  key:       string;
  entry:     DiskCacheEntry;
  writtenAt: number;
}

const DISK_TIER_VERSION = 1;

/**
 * Resolves the default directory for DiskTier storage.
 *
 * In Linux container environments, checks if `/dev/shm` (POSIX shared memory tmpfs)
 * is writable and has adequate capacity (total >= 256MB AND free >= 128MB).
 * When valid, targets `/dev/shm` to provide an off-heap, zero-GC RAM extension
 * that runs at memory speeds (~20µs) and burns zero cloud/EBS IOPS.
 * If capacity or free space is insufficient, or on non-Linux platforms,
 * gracefully falls back to `os.tmpdir()`.
 */
export function resolveDefaultDiskDir(namespace?: string, logger?: ILogger): { dir: string; isShm: boolean } {
  const ns = namespace?.trim() ?? '';
  const nsDir = `tricache-disk-v3-${encodeNamespaceSegment(ns)}`;

  if (process.platform === 'linux') {
    const shmPath = '/dev/shm';
    try {
      fs.accessSync(shmPath, fs.constants.W_OK | fs.constants.R_OK);
      if (typeof fs.statfsSync === 'function') {
        const stats = fs.statfsSync(shmPath);
        const totalBytes = Number(stats.blocks) * Number(stats.bsize);
        const freeBytes = Number(stats.bavail) * Number(stats.bsize);

        if (totalBytes >= 256 * 1024 * 1024 && freeBytes >= 128 * 1024 * 1024) {
          const targetDir = path.join(shmPath, nsDir);
          logger?.info?.('DiskTier: Targeting Linux /dev/shm tmpfs for off-heap storage', {
            path: targetDir,
            totalBytes,
            freeBytes,
          });
          return { dir: targetDir, isShm: true };
        } else {
          logger?.info?.('DiskTier: /dev/shm capacity or free space insufficient (<256MB total or <128MB free); falling back to tmpdir', {
            totalBytes,
            freeBytes,
          });
        }
      }
    } catch (err) {
      logger?.debug?.('DiskTier: /dev/shm not usable, falling back to tmpdir', {
        error: (err as Error).message,
      });
    }
  }

  return { dir: path.join(os.tmpdir(), nsDir), isShm: false };
}

// ─────────────────────────────────────────────────────────────────────────────

export interface DiskTierOptions {
  dir:              string;
  maxBytes:         number;
  entryMaxBytes:    number;
  forbiddenPrefixes?: readonly string[];
  /** Mode-aware encryption instance. When set, disk files are encrypted with the
   *  same algorithm as L2/Redis (aes-256-gcm, aes-128-gcm, aes-128-ctr, or xor).
   *  When null, files are written unencrypted. Pass `cache.encryption` here. */
  encryption?:      CacheEncryption | null;
  compression?:     CompressionAlgorithm;
  compressionThresholdBytes?: number;
  logger:           ILogger;
  codec?:           CacheCodec;
  diskMaxConcurrentWrites?: number;
  diskMaxPendingWrites?: number;
  diskWriteTimeoutMs?: number;
  diskCircuitBreakerThreshold?: number;
  diskCircuitBreakerCooldownMs?: number;
}

export class DiskTier {
  private readonly opts:    DiskTierOptions;
  private readonly codec:   CacheCodec;
  private readonly diskQueue: BoundedDiskQueue;
  private dirReady          = false;
  private diskUsageBytes    = 0;
  private usageCounted      = false;
  private fileCount         = 0;   // maintained in-memory; avoids walkCacheFiles() in stats
  private reservedBytes = 0;
  private reservedFiles = 0;
  private saveSequence = 0;
  private epoch = 0;
  private readonly pendingSaves = new Map<string, { token: symbol; setAt: number; revision?: string }>();
  private closed = false;
  private readonly invalidatedKeys = new Set<string>();
  /** Hash buckets are bounded to 256; successful creation can be reused between spills. */
  private readonly readyBuckets = new Set<string>();
  private readonly pendingBuckets = new Map<string, Promise<void>>();
  /** Next bucket index (0–255) for the staggered janitor wheel. */
  private _nextJanitorBucket = 0;

  // ── High-watermark pruning & host volume health state ─────────────────────
  private _isPruning = false;
  private _pruneRounds = 0;
  private _entriesPruned = 0;
  private _spillsShedTotal = 0;
  private _hostVolumeLowSpace = false;
  private _hostVolumeLowSpacePauses = 0;
  private _writeCounter = 0;

  // ── SQLite metadata index (optional, requires node:sqlite) ───────────────
  private _db:         _SqliteDB   | null = null;
  private _stmtInsert: _SqliteStmt | null = null;  // INSERT OR REPLACE
  private _stmtSelect: _SqliteStmt | null = null;  // SELECT by key_hash
  private _stmtDelete: _SqliteStmt | null = null;  // DELETE by key_hash
  private _stmtExpire: _SqliteStmt | null = null;  // SELECT expired rows
  private _stmtDelExp: _SqliteStmt | null = null;  // DELETE expired rows
  private _stmtStats:  _SqliteStmt | null = null;  // COUNT + SUM(size)
  private _stmtPruneChunk: _SqliteStmt | null = null; // SELECT chunk for watermark pruning

  constructor(opts: DiskTierOptions) {
    this.opts  = opts;
    this.codec = opts.codec ?? defaultCodec;
    const defaultConcurrent = Math.min(4, Math.max(1, Math.floor((os?.availableParallelism?.() ?? 4) / 4)));
    this.diskQueue = new BoundedDiskQueue(
      opts.diskMaxConcurrentWrites ?? defaultConcurrent,
      opts.diskMaxPendingWrites ?? 512,
      opts.diskWriteTimeoutMs ?? 500,
      opts.diskCircuitBreakerThreshold ?? 5,
      opts.diskCircuitBreakerCooldownMs ?? 5000,
    );
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  private ensureDir(): void {
    if (this.closed) return;
    if (this.dirReady) return;
    try {
      fs.mkdirSync(this.opts.dir, { recursive: true, mode: 0o700 });
      this.dirReady = true;
      this._initSqlite();
    } catch (err) {
      this.opts.logger.warn('DiskTier: cannot create cache dir', { dir: this.opts.dir, error: (err as Error).message });
    }
  }

  private ensureBucket(hash: string): Promise<void> {
    const bucket = hash.slice(0, 2);
    if (this.readyBuckets.has(bucket)) return Promise.resolve();
    const pending = this.pendingBuckets.get(bucket);
    if (pending) return pending;
    const creation = Promise.resolve().then(async () => {
      await fs.promises.mkdir(path.join(this.opts.dir, bucket), { recursive: true });
      if (!this.closed) this.readyBuckets.add(bucket);
    }).finally(() => {
      if (this.pendingBuckets.get(bucket) === creation) this.pendingBuckets.delete(bucket);
    });
    this.pendingBuckets.set(bucket, creation);
    return creation;
  }

  /**
   * Initialise the SQLite metadata index.  Called once after the cache directory
   * is confirmed to exist.  On any failure the instance silently falls back to
   * file-only mode — all public methods handle `this._db === null`.
   *
   * Schema:
   *   meta(key_hash TEXT PK, file_path TEXT, expires_at INT, size INT)
   *   idx_expires on (expires_at) — makes WHERE expires_at <= ? O(log n).
   *
   * WAL + synchronous=NORMAL: durable enough for a cache (a crash loses at
   * most one WAL frame — acceptable data loss for an L1.5 spill store).
   */
  private _initSqlite(): void {
    if (!_SqliteDB) return;
    try {
      const dbPath = path.join(this.opts.dir, 'meta.db');
      this._db = new _SqliteDB(dbPath);
      this._db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous  = NORMAL;
        PRAGMA temp_store   = MEMORY;
        CREATE TABLE IF NOT EXISTS meta (
          key_hash         TEXT    PRIMARY KEY,
          file_path        TEXT    NOT NULL,
          expires_at       INTEGER NOT NULL,
          size             INTEGER NOT NULL DEFAULT 0,
          priority         INTEGER NOT NULL DEFAULT 2,
          last_accessed_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_expires ON meta (expires_at);
        CREATE INDEX IF NOT EXISTS idx_priority_access ON meta (priority ASC, last_accessed_at ASC);
      `);

      // Migration guards for pre-existing databases without priority or last_accessed_at columns
      try {
        this._db.exec('ALTER TABLE meta ADD COLUMN priority INTEGER NOT NULL DEFAULT 2;');
      } catch { /* column already present */ }
      try {
        this._db.exec('ALTER TABLE meta ADD COLUMN last_accessed_at INTEGER NOT NULL DEFAULT 0;');
      } catch { /* column already present */ }
      try {
        this._db.exec('CREATE INDEX IF NOT EXISTS idx_priority_access ON meta (priority ASC, last_accessed_at ASC);');
      } catch { /* index already present */ }

      this._stmtInsert = this._db.prepare(
        'INSERT OR REPLACE INTO meta (key_hash, file_path, expires_at, size, priority, last_accessed_at) VALUES (?,?,?,?,?,?)',
      );
      this._stmtSelect = this._db.prepare(
        'SELECT file_path, expires_at FROM meta WHERE key_hash = ?',
      );
      this._stmtDelete = this._db.prepare('DELETE FROM meta WHERE key_hash = ?');
      this._stmtExpire = this._db.prepare(
        'SELECT key_hash, file_path, size FROM meta WHERE expires_at <= ?',
      );
      this._stmtDelExp = this._db.prepare('DELETE FROM meta WHERE expires_at <= ?');
      this._stmtStats  = this._db.prepare(
        'SELECT COUNT(*) AS cnt, COALESCE(SUM(size), 0) AS bytes FROM meta',
      );
      this._stmtPruneChunk = this._db.prepare(
        'SELECT key_hash, file_path, size FROM meta ORDER BY priority ASC, last_accessed_at ASC LIMIT 500',
      );
      // Seed in-memory counters from the index — avoids startup walkCacheFiles().
      const row = this._stmtStats.get() as { cnt: number; bytes: number };
      this.fileCount      = row.cnt;
      this.diskUsageBytes = row.bytes;
      this.usageCounted   = true;
      this.opts.logger.debug('DiskTier: SQLite index ready', { entries: row.cnt });
    } catch (err) {
      this._db = this._stmtInsert = this._stmtSelect = this._stmtDelete =
        this._stmtExpire = this._stmtDelExp = this._stmtStats = this._stmtPruneChunk = null;
      this.opts.logger.warn('DiskTier: SQLite init failed, using file-only mode', {
        error: (err as Error).message,
      });
    }
  }

  private ensureUsageCounted(): void {
    if (this.usageCounted) return;
    this.usageCounted = true;
    // SQLite path: counts were already seeded in _initSqlite() — nothing more to do.
    if (this._db) return;
    try {
      this.ensureDir();
      let total = 0;
      const files = this.walkCacheFiles();
      this.fileCount = files.length;
      for (const filePath of files) {
        try { total += fs.statSync(filePath).size; } catch { /* ok */ }
      }
      this.diskUsageBytes = total;
    } catch { this.diskUsageBytes = 0; this.fileCount = 0; }
  }

  /**
   * SHA-256 hex digest of a key (pure CPU, no I/O).
   * Kept separate from path construction so callers can find files by prefix
   * without knowing which filename generation was used when the file was written.
   */
  private keyToHash(key: string): string {
    return crypto.createHash('sha256').update(key, 'utf8').digest('hex');
  }

  /**
   * Build the write path for a NEW file (V3 generation).
   * Encoding expiresAt in the filename lets purgeNextBucket() skip live entries
   * with zero file I/O — after readdirSync() it only needs a string parse.
   *
   *   {dir}/{hash[0..1]}/{hash}_{expiresAt-hex-12}
   *   e.g.  {dir}/e3/e3b0c442…abcd_018f7c3b5a00
   *
   * 12 hex digits ≈ 6 bytes ≈ year 10889 max.  Padded so length is always 77 chars.
   */
  private hashToWritePath(hash: string, expiresAt: number, setAt?: number, revision?: string): string {
    const expiry = Math.floor(expiresAt).toString(16).padStart(12, '0');
    if (setAt === undefined) return path.join(this.opts.dir, hash.slice(0, 2), `${hash}_${expiry}`);
    const written = Math.floor(setAt).toString(16).padStart(12, '0');
    const sequence = (++this.saveSequence).toString(16).padStart(12, '0');
    const identity = revision ? this.revisionSuffix(revision) : '';
    return path.join(this.opts.dir, hash.slice(0, 2), `${hash}_${expiry}_${written}_${sequence}_${crypto.randomBytes(6).toString('hex')}${identity}`);
  }

  /** Fixed, path-safe suffix lets cleanup select a revision without decoding its payload. */
  private revisionSuffix(revision: string): string {
    return `_r${crypto.createHash('sha256').update(revision).digest('hex')}`;
  }

  private findFilePaths(hash: string): string[] {
    const bucket = path.join(this.opts.dir, hash.slice(0, 2));
    try {
      return fs.readdirSync(bucket).filter(file => !file.endsWith('.tmp') && (file === hash || file.startsWith(hash + '_')))
        .map(file => path.join(bucket, file));
    } catch { return []; }
  }

  private fileWrittenAt(file: string): number {
    const parts = path.basename(file).split('_');
    return parts.length >= 4 ? parseInt(parts[2], 16) : fs.statSync(file).mtimeMs;
  }

  /**
   * Find the on-disk file for a key hash, handling all filename generations:
   *   V3 (current): "{hash}_{expiresHex12}" — 77 chars
   *   V1/V2 (older): "{hash}"              — 64 chars, no suffix
   * Returns null when the bucket dir does not exist or the key is absent.
   */
  private findFilePath(hash: string): string | null {
    let match: string | null = null;
    let newest = -Infinity;
    let sequence = -1;
    for (const file of this.findFilePaths(hash)) {
      try {
        const written = this.fileWrittenAt(file);
        const order = parseInt(path.basename(file).split('_')[3] ?? '0', 16);
        if (written > newest || (written === newest && order > sequence)) {
          match = file;
          newest = written;
          sequence = order;
        }
      } catch { /* raced with deletion */ }
    }
    return match;
  }

  private removeFile(filePath: string): void {
    try {
      const size = fs.statSync(filePath).size;
      fs.unlinkSync(filePath);
      this.diskUsageBytes = Math.max(0, this.diskUsageBytes - size);
      this.fileCount = Math.max(0, this.fileCount - 1);
    } catch { /* already gone or locked */ }
  }

  /**
   * Recursively list all cache file paths across the 2-level sharded subdirs.
   * Top-level entries that are not directories are skipped (e.g. stale flat
   * files written by older versions).
   */
  private walkCacheFiles(): string[] {
    const results: string[] = [];
    let topEntries: string[];
    try { topEntries = fs.readdirSync(this.opts.dir); } catch { return results; }
    for (const top of topEntries) {
      const topPath = path.join(this.opts.dir, top);
      try {
        if (!fs.statSync(topPath).isDirectory()) continue;
        for (const file of fs.readdirSync(topPath)) {
          results.push(path.join(topPath, file));
        }
      } catch { /* skip locked/gone */ }
    }
    return results;
  }

  private isForbidden(key: string): boolean {
    return this.opts.forbiddenPrefixes?.some(p => key.startsWith(p)) ?? false;
  }

  private encrypt(data: Buffer): Buffer {
    if (!this.opts.encryption) return data;
    // V1 envelope: DISK_MAGIC prefix wrapping the mode-aware CacheEncryption blob.
    return Buffer.concat([DISK_MAGIC, this.opts.encryption.encryptBuffer(data)]);
  }

  private decrypt(data: Buffer): Buffer {
    const mLen = DISK_MAGIC.length;
    if (data.length < mLen || !data.subarray(0, mLen).equals(DISK_MAGIC)) return data;
    if (!this.opts.encryption) throw new Error('DiskTier: entry is encrypted but no encryption configured');
    return this.opts.encryption.decryptBuffer(data.subarray(mLen));
  }

  /**
   * V2 encryption — returns the mode-aware encrypted payload (no magic prefix; the
   * magic + plaintext expiresAt live in the outer 16-byte header written by `save`).
   * Returns the buffer unchanged when no encryption instance is configured.
   */
  private encryptV2(data: Buffer, key: string): Buffer {
    if (!this.opts.encryption) return data;
    return this.opts.encryption.encryptBuffer(data, JSON.stringify(['tricache-disk-v2', key]));
  }

  /**
   * V2 decryption — inner payload after stripping the 16-byte header.
   * When an encryption instance is configured the format is the mode-aware
   * CacheEncryption blob (IV|TAG|CT for GCM, IV|CT for CTR, key⊕data for XOR);
   * without one the payload is raw msgpack.
   */
  private decryptV2(inner: Buffer, key: string): Buffer {
    if (!this.opts.encryption) return inner;
    return this.opts.encryption.decryptBuffer(inner, JSON.stringify(['tricache-disk-v2', key]));
  }

  // ── Public API ────────────────────────────────────────────────────────────

  /**
   * Spill an evicted L1 entry to disk.
   *
   * Returns after the queue caller completes or times out; this is not an fsync
   * durability guarantee. drain() separately waits for physical work. Callers
   * that treat the spill as fire-and-forget should do:
   *   `void disk.save(key, entry)`
   *
   * Implementation notes:
   *  - Serialization/compression/encryption run synchronously; CPU cost depends
   *    on payload shape and size. Index and version-cleanup work can also block.
   *  - Staging writes and rename use fs.promises. Bucket creation is coalesced,
   *    and failed staging cleanup has one owner in the physical task's finally.
   */
  async save(key: string, entry: DiskCacheEntry): Promise<void> {
    if (this.closed || this.diskQueue.isSaturated) return;
    if (entry.revision !== undefined && !isWriteRevision(entry.revision)) return;
    if (this.isForbidden(key)) return;
    if (entry.expiresAt <= Date.now()) return;

    this.ensureDir();
    if (!this.dirReady) return;
    this.ensureUsageCounted();

    // Periodic host volume check every 2000 writes
    if (++this._writeCounter % 2000 === 0) {
      this.checkHostVolumeHealth();
    }

    // Fast-shed incoming spills while host volume is low (<10%), pruning is active, or quota is reached
    if (this._hostVolumeLowSpace || this._isPruning || this.diskUsageBytes + this.reservedBytes >= this.opts.maxBytes) {
      this._spillsShedTotal++;
      return;
    }

    // High-watermark trigger (80%): fire non-blocking chunked prune down to 60%
    if (this.diskUsageBytes >= this.opts.maxBytes * 0.80 && !this._isPruning) {
      void this.triggerChunkedPrune();
    }

    // ── Synchronous phase: pack + encrypt (CPU-only, no I/O) ─────────────
    let final: Buffer;
    try {
      const { value: _value, ...storedEntry } = entry as DiskCacheEntry & { value?: unknown };
      const payload: DiskPayload = {
        version: DISK_TIER_VERSION,
        key,
        entry: {
          ...storedEntry,
          data: entry.data instanceof Uint8Array
            ? Buffer.from(entry.data)
            : entry.data,
        },
        writtenAt: Date.now(),
      };
      const packed = this.codec.encode(payload);
      if (packed.length > this.opts.entryMaxBytes) return;
      let toEncrypt = packed;
      if (this.opts.compression && this.opts.compression !== 'none' && packed.length > (this.opts.compressionThresholdBytes ?? 1024)) {
        toEncrypt = compressWithHeader(packed, this.opts.compression);
      }
      // V2 format: 16-byte plaintext header (magic + expiresAt) followed by the
      // encrypted-or-raw payload.  The plaintext expiresAt allows purgeNextBucket()
      // to check expiry with a 16-byte partial read — no decrypt or unpack needed.
      const header = Buffer.allocUnsafe(V2_HEADER_LEN);
      DISK_MAGIC_V2.copy(header, 0);
      header.writeBigUInt64LE(BigInt(Math.floor(entry.expiresAt)), 8);
      final = Buffer.concat([header, this.encryptV2(toEncrypt, key)]);
      if (final.length > this.opts.entryMaxBytes || this.diskUsageBytes + this.reservedBytes + final.length > this.opts.maxBytes) return;
    } catch (err) {
      this.opts.logger.debug('DiskTier: pack/encrypt failed', { key: key.slice(0, 50), error: (err as Error).message });
      return;
    }

    // ── Async phase: mkdir + write to same-dir tmp + atomic rename ────
    const hash     = this.keyToHash(key);
    const setAt = entry.setAt ?? Date.now();
    if ((this.pendingSaves.get(key)?.setAt ?? 0) > setAt) return;
    const filePath = this.hashToWritePath(hash, entry.expiresAt, setAt, entry.revision);
    const tmpPath  = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const token = Symbol(key);
    const epoch = this.epoch;
    this.pendingSaves.set(key, { token, setAt, revision: entry.revision });
    const current = () => !this.closed && this.epoch === epoch && this.pendingSaves.get(key)?.token === token;
    let started = false;
    let released = false;
    let accounted = false;
    const releaseReservation = () => {
      if (released) return;
      released = true;
      this.reservedBytes = Math.max(0, this.reservedBytes - final.length);
      this.reservedFiles = Math.max(0, this.reservedFiles - 1);
      if (this.pendingSaves.get(key)?.token === token) this.pendingSaves.delete(key);
    };

    // Optimistically reserve quota before queuing so concurrent spills respect the cap
    this.reservedBytes += final.length;
    this.reservedFiles++;

    if (this.diskUsageBytes >= this.opts.maxBytes * 0.80 && !this._isPruning) {
      void this.triggerChunkedPrune();
    }

    const result = await this.diskQueue.schedule(async () => {
      started = true;
      let cleanupTemporary = false;
      try {
        if (!current()) return false;
        const previous = this.findFilePath(hash);
        if (previous && this.fileWrittenAt(previous) > setAt) return false;
        await this.ensureBucket(hash);
        if (!current()) return false;
        cleanupTemporary = true; // A failed write can still leave a partial staging file.
        try {
          await fs.promises.writeFile(tmpPath, final, { mode: 0o600 });
        } catch (writeError: unknown) {
          // Another process/operator may remove a known bucket. Retry once after
          // invalidating its cached readiness; do not retry other filesystem errors.
          if ((writeError as { code?: string })?.code !== 'ENOENT' || !current()) throw writeError;
          this.readyBuckets.delete(hash.slice(0, 2));
          await this.ensureBucket(hash);
          if (!current()) return false;
          await fs.promises.writeFile(tmpPath, final, { mode: 0o600 });
        }
        if (!current()) return false;

        // Atomic rename with micro-retry loop for Windows NTFS handle release
        try {
          await fs.promises.rename(tmpPath, filePath);
        } catch (renameErr: unknown) {
          const code = (renameErr as { code?: string })?.code;
          if (code === 'EBUSY' || code === 'EPERM') {
            await new Promise<void>(resolve => setTimeout(resolve, 5));
            await fs.promises.rename(tmpPath, filePath);
          } else {
            throw renameErr;
          }
        }
        cleanupTemporary = false; // Successful rename consumed the staging path.

        if (!current()) {
          try { await fs.promises.unlink(filePath); } catch { /* already removed */ }
          return false;
        }

        // Remove all superseded versions, not just the one with the largest TTL.
        for (const previousPath of this.findFilePaths(hash)) {
          if (previousPath !== filePath) this.removeFile(previousPath);
        }
        this.diskUsageBytes += final.length;
        this.fileCount++;
        accounted = true;
        this.invalidatedKeys.delete(key);

        if (this._db) {
          const priority = typeof entry.priority === 'number' ? entry.priority : 2;
          const lastAccess = typeof entry.lastAccess === 'number' ? entry.lastAccess : Date.now();
          this._stmtInsert!.run(hash, filePath, entry.expiresAt, final.length, priority, lastAccess);
        }
        this.opts.logger.debug('DiskTier: entry saved', { key: key.slice(0, 50), bytes: final.length });
        return true;
      } catch (err) {
        if (accounted) this.removeFile(filePath);
        this.opts.logger.debug('DiskTier: save failed', { key: key.slice(0, 50), error: (err as Error).message });
        throw err;
      } finally {
        if (cleanupTemporary) {
          try { await fs.promises.unlink(tmpPath); } catch { /* removed, partially created, or never created */ }
        }
        releaseReservation();
        if (this.invalidatedKeys.has(key) && !this.pendingSaves.has(key)) this.delete(key, true);
      }
    });

    if (result === null && !started) {
      // Fast-dropped by BoundedDiskQueue backpressure / circuit breaker: rollback reservation
      releaseReservation();
    }
  }

  /** Load a key from disk, or return null on miss/expiry/corruption. */
  load(key: string): DiskCacheEntry | null {
    if (this.invalidatedKeys.has(key) || this.closed) return null;
    if (this.isForbidden(key)) return null;
    this.ensureDir();
    if (!this.dirReady) return null;

    const hash = this.keyToHash(key);
    let filePath: string | null;

    if (this._db) {
      // SQLite fast path: single B-tree lookup replaces readdirSync + filename scan.
      const row = this._stmtSelect!.get(hash) as { file_path: string; expires_at: number } | undefined;
      if (!row) return null;
      if (row.expires_at <= Date.now()) {
        this._stmtDelete!.run(hash);
        try {
          const sz = fs.statSync(row.file_path).size;
          fs.unlinkSync(row.file_path);
          this.diskUsageBytes -= Math.min(this.diskUsageBytes, sz);
          this.fileCount = Math.max(0, this.fileCount - 1);
        } catch { /* ok */ }
        return null;
      }
      filePath = row.file_path;
    } else {
      filePath = this.findFilePath(hash);
      if (!filePath) return null;
    }

    try {
      // V3 filename fast-path (file-only mode): expiresAt encoded in name avoids
      // opening the file when the entry is already stale.
      if (!this._db) {
        const filename = path.basename(filePath);
        if (filename.length >= 77 && filename[64] === '_') {
          const expiresAt = parseInt(filename.slice(65, 77), 16);
          if (expiresAt <= Date.now()) {
            try {
              const sz = fs.statSync(filePath).size;
              fs.unlinkSync(filePath);
              this.diskUsageBytes -= Math.min(this.diskUsageBytes, sz);
              this.fileCount = Math.max(0, this.fileCount - 1);
            } catch { /* ok */ }
            return null;
          }
        }
      }

      const stat = fs.statSync(filePath);
      if (stat.size > this.opts.entryMaxBytes) {
        fs.unlinkSync(filePath);
        this.diskUsageBytes -= Math.min(this.diskUsageBytes, stat.size);
        this.fileCount = Math.max(0, this.fileCount - 1);
        if (this._db) this._stmtDelete!.run(hash);
        return null;
      }

      const raw = fs.readFileSync(filePath);
      // Delete immediately — entry will be promoted back to L1
      for (const storedPath of this.findFilePaths(hash)) this.removeFile(storedPath);
      if (this._db) this._stmtDelete!.run(hash);
      return this.decodeLoadedPayload(key, raw);
    } catch (err) {
      if (this._db) try { this._stmtDelete!.run(hash); } catch { /* ok */ }
      this.opts.logger.debug('DiskTier: load failed', { key: key.slice(0, 50), error: (err as Error).message });
      return null;
    }
  }

  /**
   * Async variant of load() for the SQLite-indexed path.
   *
   * Disk hits sit directly on the request path in front of Redis. The sync
   * load() above blocks the event loop for readdir/stat/read/unlink; under
   * concurrent pressure those small stalls add up to tail latency. This
   * variant keeps the same consume-on-read and validation semantics but uses
   * fs.promises, and only removes the indexed file instead of scanning the
   * whole bucket. Superseded files remain unreachable through the index and
   * are removed by the existing expiry janitor.
   *
   * File-only mode (no node:sqlite) falls back to the synchronous path.
   */
  async loadAsync(key: string): Promise<DiskCacheEntry | null> {
    if (this.invalidatedKeys.has(key) || this.closed) return null;
    if (this.isForbidden(key)) return null;
    this.ensureDir();
    if (!this.dirReady) return null;
    if (!this._db) return this.load(key);

    const hash = this.keyToHash(key);
    let row: { file_path: string; expires_at: number } | undefined;
    try {
      row = this._stmtSelect!.get(hash) as { file_path: string; expires_at: number } | undefined;
    } catch { return null; }
    if (!row) return null;

    if (row.expires_at <= Date.now()) {
      if (this.deleteIndexRowIfCurrent(hash, row.file_path)) {
        try {
          const stat = await fs.promises.stat(row.file_path);
          await fs.promises.unlink(row.file_path);
          this.diskUsageBytes = Math.max(0, this.diskUsageBytes - stat.size);
          this.fileCount = Math.max(0, this.fileCount - 1);
        } catch { /* already gone */ }
      }
      return null;
    }

    let raw: Buffer;
    try {
      // Match the synchronous loader's admission check before allocating the payload.
      const stat = await fs.promises.stat(row.file_path);
      if (stat.size > this.opts.entryMaxBytes) {
        if (this.deleteIndexRowIfCurrent(hash, row.file_path)) {
          try {
            await fs.promises.unlink(row.file_path);
            this.diskUsageBytes = Math.max(0, this.diskUsageBytes - stat.size);
            this.fileCount = Math.max(0, this.fileCount - 1);
          } catch { /* already removed by another path */ }
        }
        return null;
      }
      raw = await fs.promises.readFile(row.file_path);
    } catch {
      // A newer spill may have replaced the row while readFile() ran. Only
      // remove the row when it still describes the file that failed to read.
      this.deleteIndexRowIfCurrent(hash, row.file_path);
      return null;
    }

    // Consume the indexed file. Only the caller that still owns the row removes
    // the file and adjusts accounting; a newer spill may have replaced it while
    // readFile() ran, and that newer entry must remain readable.
    if (this.deleteIndexRowIfCurrent(hash, row.file_path)) {
      try {
        await fs.promises.unlink(row.file_path);
        this.diskUsageBytes = Math.max(0, this.diskUsageBytes - raw.length);
        this.fileCount = Math.max(0, this.fileCount - 1);
      } catch { /* already removed by another path */ }
    }

    // Recheck in case the file grew after stat() or the limit changed while reading.
    if (raw.length > this.opts.entryMaxBytes) return null;

    try {
      return this.decodeLoadedPayload(key, raw);
    } catch (err) {
      this.opts.logger.debug('DiskTier: load failed', { key: key.slice(0, 50), error: (err as Error).message });
      return null;
    }
  }

  /**
   * Delete the index row for `hash` only if it still points at `filePath`.
   * The check and delete are synchronous, so a newer spill cannot slip between
   * them. Returns true when this caller removed the row.
   */
  private deleteIndexRowIfCurrent(hash: string, filePath: string): boolean {
    try {
      const latest = this._stmtSelect!.get(hash) as { file_path: string } | undefined;
      if (latest?.file_path !== filePath) return false;
      this._stmtDelete!.run(hash);
      return true;
    } catch {
      return false;
    }
  }

  /** Decode and validate a raw disk payload. Callers own file cleanup. */
  private decodeLoadedPayload(key: string, raw: Buffer): DiskCacheEntry | null {
    let decrypted: Buffer;
    if (raw.length >= V2_HEADER_LEN && raw.subarray(0, 8).equals(DISK_MAGIC_V2)) {
      // V2/V3: quick expiry guard from plaintext header before paying decrypt cost
      const expiresAt = Number(raw.readBigUInt64LE(8));
      if (expiresAt <= Date.now()) return null;
      try { decrypted = this.decryptV2(raw.subarray(V2_HEADER_LEN), key); } catch { return null; }
    } else {
      // V1 / legacy unencrypted — backward compat
      try { decrypted = this.decrypt(raw); } catch { return null; }
    }

    const uncompressed = decompressWithHeader(decrypted, this.opts.compression ?? 'brotli');
    const payload = this.codec.decode(uncompressed) as DiskPayload;
    if (!payload || payload.version !== DISK_TIER_VERSION || payload.key !== key) return null;
    if (payload.entry.revision !== undefined && !isWriteRevision(payload.entry.revision)) return null;
    if (payload.entry.expiresAt <= Date.now()) return null;

    const entry = payload.entry;
    if (entry.data instanceof Uint8Array) entry.data = Buffer.from(entry.data);

    this.opts.logger.debug('DiskTier: hit (→L1)', { key: key.slice(0, 50), ageMs: Date.now() - payload.writtenAt });
    return entry;
  }

  /** Synchronously fence queued/running saves while leaving filesystem cleanup deferred. */
  invalidate(key: string): void {
    this.pendingSaves.delete(key);
    this.invalidatedKeys.add(key);
  }

  /** Cancel and remove only the observed write; newer pending or stored spills survive. */
  deleteIfRevision(key: string, revision: string): void {
    if (this.closed || !isWriteRevision(revision)) return;
    if (this.pendingSaves.get(key)?.revision === revision) this.pendingSaves.delete(key);
    const hash = this.keyToHash(key);
    const suffix = this.revisionSuffix(revision);
    const files = new Set(this.findFilePaths(hash));
    if (this._db) {
      const row = this._stmtSelect!.get(hash) as { file_path: string } | undefined;
      if (row?.file_path.endsWith(suffix)) {
        files.add(row.file_path);
        this._stmtDelete!.run(hash);
      }
    }
    for (const file of files) if (file.endsWith(suffix)) this.removeFile(file);
  }

  /** Delete all versions; deferred cleanup must not cancel a newer save. */
  delete(key: string, invalidatedOnly = false): void {
    if (invalidatedOnly && (!this.invalidatedKeys.has(key) || this.pendingSaves.has(key))) return;
    if (!invalidatedOnly) this.pendingSaves.delete(key);
    const hash = this.keyToHash(key);
    const files = new Set(this.findFilePaths(hash));
    if (this._db) {
      const row = this._stmtSelect!.get(hash) as { file_path: string } | undefined;
      if (row?.file_path) files.add(row.file_path);
      this._stmtDelete!.run(hash);
    }
    for (const file of files) this.removeFile(file);
    this.invalidatedKeys.delete(key);
  }

  /** Purge all expired entries. Returns number deleted. */
  purgeExpired(): number {
    this.ensureDir();
    if (!this.dirReady) return 0;

    if (this._db) {
      // SQLite fast path: one indexed query finds all expired rows.
      const now     = Date.now();
      const expired = this._stmtExpire!.all(now) as Array<{ key_hash: string; file_path: string; size: number }>;
      for (const row of expired) {
        try {
          fs.unlinkSync(row.file_path);
          this.diskUsageBytes -= Math.min(this.diskUsageBytes, row.size);
          this.fileCount = Math.max(0, this.fileCount - 1);
        } catch { /* already gone */ }
      }
      if (expired.length > 0) this._stmtDelExp!.run(now);
      return expired.length;
    }

    const now = Date.now();
    let purged = 0;
    // One reusable header buffer — avoids per-file allocation inside the V2 fallback loop.
    const headerBuf = Buffer.allocUnsafe(V2_HEADER_LEN);
    for (const filePath of this.walkCacheFiles()) {
      const filename = path.basename(filePath);

      // Clean up orphaned .tmp files older than 5 minutes
      if (filename.endsWith('.tmp')) {
        try {
          const stat = fs.statSync(filePath);
          if (now - stat.mtimeMs > 5 * 60 * 1000) {
            fs.unlinkSync(filePath);
            purged++;
          }
        } catch { /* already gone */ }
        continue;
      }

      // ── V3 fast path: expiresAt encoded in filename, zero file I/O for live entries
      if (filename.length >= 77 && filename[64] === '_') {
        const expiresAt = parseInt(filename.slice(65, 77), 16);
        if (expiresAt <= now) {
          try {
            const sz = fs.statSync(filePath).size;
            fs.unlinkSync(filePath);
            this.diskUsageBytes -= Math.min(this.diskUsageBytes, sz);
            this.fileCount = Math.max(0, this.fileCount - 1);
            purged++;
          } catch { /* already gone */ }
        }
        continue;
      }

      // ── V2 header fast path: read only the 16-byte plaintext header ────────
      // NOTE: Modern TriCache disk files never read full payload data during eviction.
      // The 16-byte plaintext header (magic + expiresAt) allows checking TTL and unlinking
      // expired files with near-zero I/O overhead. Full readFileSync below is exclusively
      // for backward compatibility with ancient V1 files lacking the magic header.
      let fd = -1;
      try {
        fd = fs.openSync(filePath, 'r');
        const bytesRead = fs.readSync(fd, headerBuf, 0, V2_HEADER_LEN, 0);
        fs.closeSync(fd); fd = -1;

        if (bytesRead === V2_HEADER_LEN && headerBuf.subarray(0, 8).equals(DISK_MAGIC_V2)) {
          const expiresAt = Number(headerBuf.readBigUInt64LE(8));
          if (expiresAt <= now) {
            try {
              const sz = fs.statSync(filePath).size;
              fs.unlinkSync(filePath);
              this.diskUsageBytes -= Math.min(this.diskUsageBytes, sz);
              this.fileCount = Math.max(0, this.fileCount - 1);
              purged++;
            } catch { /* already gone */ }
          }
          continue;
        }

        // ── Legacy fallback path: V1 encrypted or pre-magic unencrypted ────────
        const stat = fs.statSync(filePath);
        if (stat.size > this.opts.entryMaxBytes) {
          fs.unlinkSync(filePath);
          this.diskUsageBytes -= Math.min(this.diskUsageBytes, stat.size);
          this.fileCount = Math.max(0, this.fileCount - 1);
          purged++;
          continue;
        }
        const raw = fs.readFileSync(filePath);
        let dec: Buffer;
        try { dec = this.decrypt(raw); } catch { fs.unlinkSync(filePath); this.diskUsageBytes -= Math.min(this.diskUsageBytes, stat.size); this.fileCount = Math.max(0, this.fileCount - 1); purged++; continue; }
        const payload = this.codec.decode(dec) as DiskPayload;
        if (!payload || payload.version !== DISK_TIER_VERSION || payload.entry.expiresAt <= now) {
          fs.unlinkSync(filePath);
          this.diskUsageBytes -= Math.min(this.diskUsageBytes, stat.size);
          this.fileCount = Math.max(0, this.fileCount - 1);
          purged++;
        }
      } catch { /* skip locked/gone */ } finally {
        if (fd >= 0) try { fs.closeSync(fd); } catch { /* ok */ }
      }
    }
    return purged;
  }

  /**
   * Purge expired entries.  Two modes depending on availability of SQLite:
   *
   * SQLite mode (Node 24 / Node 22 + --experimental-sqlite):
   *   One indexed query (`WHERE expires_at <= now`) replaces the entire bucket
   *   wheel.  All expired entries are found and deleted in a single pass — the
   *   128-minute stagger is no longer necessary.  `_nextJanitorBucket` is still
   *   incremented so tests that inspect the counter continue to work.
   *
   * File-only fallback:
   *   Original staggered bucket wheel — purges exactly one of 256 subdirectory
   *   buckets per call, spreading the O(fileCount) work across 256 ticks.
   *
   * Returns the number of entries deleted in this tick.
   */
  purgeNextBucket(): number {
    this.ensureDir();
    if (!this.dirReady) return 0;
    // Always advance the pointer — preserves observable state for tests and
    // metrics regardless of which code path runs below.
    this._nextJanitorBucket = (this._nextJanitorBucket + 1) % 256;

    if (this._db) {
      const now     = Date.now();
      const expired = this._stmtExpire!.all(now) as Array<{ key_hash: string; file_path: string; size: number }>;
      for (const row of expired) {
        try {
          fs.unlinkSync(row.file_path);
          this.diskUsageBytes -= Math.min(this.diskUsageBytes, row.size);
          this.fileCount = Math.max(0, this.fileCount - 1);
        } catch { /* already gone */ }
      }
      if (expired.length > 0) this._stmtDelExp!.run(now);

      // Belt-and-suspenders: scan one filesystem bucket for orphan files — files
      // written to disk before a crash between writeFile() and the SQLite INSERT.
      // V3 fast path: no file I/O for live entries (expiry is in the filename).
      // Expired orphans are unlinked here; they are invisible to the SQLite query.
      const orphanBucket  = (this._nextJanitorBucket - 1 + 256) % 256;
      const orphanBucketP = path.join(this.opts.dir, orphanBucket.toString(16).padStart(2, '0'));
      let orphanFiles: string[];
      try { orphanFiles = fs.readdirSync(orphanBucketP); } catch { return expired.length; }
      for (const file of orphanFiles) {
        if (file.endsWith('.tmp')) {
          const fp = path.join(orphanBucketP, file);
          try {
            const stat = fs.statSync(fp);
            if (now - stat.mtimeMs > 5 * 60 * 1000) {
              fs.unlinkSync(fp);
            }
          } catch { /* already gone */ }
          continue;
        }

        if (file.length >= 77 && file[64] === '_') {
          const expiresAt = parseInt(file.slice(65, 77), 16);
          if (expiresAt <= now) {
            const fp = path.join(orphanBucketP, file);
            try {
              const sz = fs.statSync(fp).size;
              fs.unlinkSync(fp);
              this.diskUsageBytes -= Math.min(this.diskUsageBytes, sz);
              this.fileCount = Math.max(0, this.fileCount - 1);
            } catch { /* already gone */ }
          }
        }
      }
      return expired.length;
    }

    // ── File-only fallback: one-bucket scan ───────────────────────────────
    const bucket     = (this._nextJanitorBucket - 1 + 256) % 256; // use the bucket we just advanced past
    const bucketHex  = bucket.toString(16).padStart(2, '0');
    const bucketPath = path.join(this.opts.dir, bucketHex);
    let files: string[];
    try { files = fs.readdirSync(bucketPath); } catch { return 0; }
    const now = Date.now();
    let purged = 0;
    // One reusable header buffer — avoids per-file allocation inside the V2 fallback loop.
    const headerBuf = Buffer.allocUnsafe(V2_HEADER_LEN);
    for (const file of files) {
      // Clean up orphaned .tmp files older than 5 minutes
      if (file.endsWith('.tmp')) {
        const fp = path.join(bucketPath, file);
        try {
          const stat = fs.statSync(fp);
          if (now - stat.mtimeMs > 5 * 60 * 1000) {
            fs.unlinkSync(fp);
            purged++;
          }
        } catch { /* already gone */ }
        continue;
      }

      // ── V3 fast path: expiresAt encoded in filename, zero file I/O for live entries
      // Filename format: {sha256-64-hex}_{expiresAt-12-hex} = 77 chars total.
      if (file.length >= 77 && file[64] === '_') {
        const expiresAt = parseInt(file.slice(65, 77), 16);
        if (expiresAt <= now) {
          const filePath = path.join(bucketPath, file);
          try {
            const sz = fs.statSync(filePath).size;
            fs.unlinkSync(filePath);
            this.diskUsageBytes -= Math.min(this.diskUsageBytes, sz);
            this.fileCount = Math.max(0, this.fileCount - 1);
            purged++;
          } catch { /* already gone */ }
        }
        continue; // live or just deleted — no further work
      }

      // ── V2 header path: open+read(16)+close ───────────────────────────────
      const filePath = path.join(bucketPath, file);
      let fd = -1;
      try {
        fd = fs.openSync(filePath, 'r');
        const bytesRead = fs.readSync(fd, headerBuf, 0, V2_HEADER_LEN, 0);
        fs.closeSync(fd); fd = -1;

        if (bytesRead === V2_HEADER_LEN && headerBuf.subarray(0, 8).equals(DISK_MAGIC_V2)) {
          const expiresAt = Number(headerBuf.readBigUInt64LE(8));
          if (expiresAt <= now) {
            try {
              const sz = fs.statSync(filePath).size;
              fs.unlinkSync(filePath);
              this.diskUsageBytes -= Math.min(this.diskUsageBytes, sz);
              this.fileCount = Math.max(0, this.fileCount - 1);
              purged++;
            } catch { /* already gone */ }
          }
          continue;
        }

        // ── Legacy path: V1 encrypted or pre-magic unencrypted ────────────
        const stat = fs.statSync(filePath);
        if (stat.size > this.opts.entryMaxBytes) {
          fs.unlinkSync(filePath);
          this.diskUsageBytes -= Math.min(this.diskUsageBytes, stat.size);
          this.fileCount = Math.max(0, this.fileCount - 1);
          purged++;
          continue;
        }
        const raw = fs.readFileSync(filePath);
        let dec: Buffer;
        try { dec = this.decrypt(raw); } catch { fs.unlinkSync(filePath); this.diskUsageBytes -= Math.min(this.diskUsageBytes, stat.size); this.fileCount = Math.max(0, this.fileCount - 1); purged++; continue; }
        const payload = this.codec.decode(dec) as DiskPayload;
        if (!payload || payload.version !== DISK_TIER_VERSION || payload.entry.expiresAt <= now) {
          fs.unlinkSync(filePath);
          this.diskUsageBytes -= Math.min(this.diskUsageBytes, stat.size);
          this.fileCount = Math.max(0, this.fileCount - 1);
          purged++;
        }
      } catch { /* skip locked/gone */ } finally {
        if (fd >= 0) try { fs.closeSync(fd); } catch { /* ok */ }
      }
    }
    return purged;
  }

  /** Delete every file in the disk cache. Returns the count deleted. */
  clear(): number {
    this.epoch++;
    this.pendingSaves.clear();
    this.invalidatedKeys.clear();
    this.ensureDir();
    if (!this.dirReady) return 0;
    let cleared = 0;
    for (const filePath of this.walkCacheFiles()) {
      try {
        const stat = fs.statSync(filePath);
        fs.unlinkSync(filePath);
        this.diskUsageBytes -= Math.min(this.diskUsageBytes, stat.size);
        this.fileCount = Math.max(0, this.fileCount - 1);
        cleared++;
      } catch { /* skip locked/gone */ }
    }
    if (this._db) {
      this._db.exec('DELETE FROM meta');
      this.diskUsageBytes = 0;
      this.fileCount      = 0;
    }
    return cleared;
  }

  /**
   * Proactively checks host volume free space via statfsSync.
   * If free space on the volume drops below 10%, pauses spills to prevent
   * Kubernetes pod eviction (DiskPressure / EphemeralStorageExceeded).
   */
  public checkHostVolumeHealth(): boolean {
    try {
      if (typeof fs.statfsSync === 'function') {
        const stats = fs.statfsSync(this.opts.dir);
        const total = Number(stats.blocks);
        const avail = Number(stats.bavail);
        if (total > 0) {
          const freeRatio = avail / total;
          if (freeRatio < 0.10) {
            if (!this._hostVolumeLowSpace) {
              this._hostVolumeLowSpace = true;
              this._hostVolumeLowSpacePauses++;
              this.opts.logger.warn(
                'DiskTier: host volume has <10% free space. Pausing disk cache spills to prevent Kubernetes eviction.',
                { dir: this.opts.dir, freePct: Number((freeRatio * 100).toFixed(1)) },
              );
            }
            return false;
          } else if (this._hostVolumeLowSpace) {
            this._hostVolumeLowSpace = false;
            this.opts.logger.info(
              'DiskTier: host volume space recovered (>=10% free). Resuming disk cache spills.',
              { dir: this.opts.dir, freePct: Number((freeRatio * 100).toFixed(1)) },
            );
            return true;
          }
        }
      }
    } catch {
      // statfs may fail if directory does not yet exist or is unmounted
    }
    return true;
  }

  /**
   * Non-blocking chunked pruning:
   * Evicts oldest entries in 500-entry chunks down to 60% watermark,
   * yielding to the event loop via setImmediate between chunks.
   */
  public async triggerChunkedPrune(): Promise<number> {
    if (this.closed) return 0;
    if (this._isPruning) return 0;
    this._isPruning = true;
    this._pruneRounds++;
    let prunedInThisRound = 0;

    try {
      this.ensureUsageCounted();
      const targetBytes = Math.floor(this.opts.maxBytes * 0.60);

      if (this._db && this._stmtPruneChunk) {
        while (!this.closed && this.diskUsageBytes > targetBytes) {
          const rows = this._stmtPruneChunk.all() as Array<{ key_hash: string; file_path: string; size: number }>;
          if (!rows || rows.length === 0) break;
          let progress = 0;

          for (const row of rows) {
            let removed = false;
            try {
              fs.unlinkSync(row.file_path);
              removed = true;
            } catch (error) {
              // Only ENOENT proves the indexed file no longer occupies storage.
              if ((error as { code?: string }).code !== 'ENOENT') continue;
            }
            try { this._stmtDelete!.run(row.key_hash); }
            catch { continue; } // Keep conservative accounting if index cleanup fails.
            this.diskUsageBytes -= Math.min(this.diskUsageBytes, row.size);
            this.fileCount = Math.max(0, this.fileCount - 1);
            progress++;
            if (removed) { this._entriesPruned++; prunedInThisRound++; }

            if (this.diskUsageBytes <= targetBytes) break;
          }

          if (progress === 0) break; // Permission/read-only errors must not create a retry loop.
          if (this.diskUsageBytes > targetBytes) {
            await new Promise<void>(resolve => setImmediate(resolve));
          }
        }
      } else {
        while (!this.closed && this.diskUsageBytes > targetBytes) {
          const files = this.walkCacheFiles();
          if (files.length === 0) break;
          const chunk = files.slice(0, 500);
          let progress = 0;

          for (const filePath of chunk) {
            try {
              const stat = fs.statSync(filePath);
              fs.unlinkSync(filePath);
              this.diskUsageBytes -= Math.min(this.diskUsageBytes, stat.size);
              this.fileCount = Math.max(0, this.fileCount - 1);
              this._entriesPruned++;
              prunedInThisRound++;
              progress++;
            } catch { /* already gone */ }

            if (this.diskUsageBytes <= targetBytes) break;
          }

          if (progress === 0) break;
          if (this.diskUsageBytes > targetBytes) {
            await new Promise<void>(resolve => setImmediate(resolve));
          }
        }
      }
    } finally {
      this._isPruning = false;
    }

    return prunedInThisRound;
  }

  get isPruning(): boolean {
    return this._isPruning;
  }

  get hostVolumeLowSpace(): boolean {
    return this._hostVolumeLowSpace;
  }

  get spillsShedTotal(): number {
    return this._spillsShedTotal;
  }

  getPruningStats(): {
    active: boolean;
    pruneRounds: number;
    entriesPruned: number;
    spillsShedTotal: number;
    hostVolumeLowSpacePauses: number;
  } {
    return {
      active: this._isPruning,
      pruneRounds: this._pruneRounds,
      entriesPruned: this._entriesPruned,
      spillsShedTotal: this._spillsShedTotal,
      hostVolumeLowSpacePauses: this._hostVolumeLowSpacePauses,
    };
  }

  get stats(): {
    files: number;
    sizeKB: number;
    maxKB: number;
    backpressure?: DiskBackpressureStats;
    pruning?: {
      active: boolean;
      pruneRounds: number;
      entriesPruned: number;
      spillsShedTotal: number;
      hostVolumeLowSpacePauses: number;
    };
  } {
    if (this._db) {
      // Query the index for authoritative counts — O(1) SQLite aggregate.
      const row = this._stmtStats!.get() as { cnt: number; bytes: number };
      this.fileCount      = row.cnt;
      this.diskUsageBytes = row.bytes;
    }
    return {
      files: this.fileCount,
      sizeKB: Math.round(this.diskUsageBytes / 1024),
      maxKB: Math.round(this.opts.maxBytes / 1024),
      backpressure: this.diskQueue.getStats(),
      pruning: this.getPruningStats(),
    };
  }

  /** Direct access to the bounded write queue for chaos diagnostics and canary controls. */
  get backpressure(): BoundedDiskQueue {
    return this.diskQueue;
  }

  /** Wait for admitted physical spill tasks, including work past its caller timeout. */
  async drain(timeoutMs = 8_000): Promise<boolean> {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('Drain timeout must be finite and non-negative');
    const deadline = performance.now() + timeoutMs;
    while (true) {
      const remaining = Math.max(0, deadline - performance.now());
      if (!await this.diskQueue.drain(remaining)) return false;
      // Slot release precedes save() reservation cleanup in its continuation.
      if (this.pendingSaves.size === 0 && this.diskQueue.getStats().activeWrites === 0 &&
          this.diskQueue.getStats().pendingWrites === 0) return true;
      if (performance.now() >= deadline) return false;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }

  /** Wait unboundedly for physical writes and their reservation cleanup before closing the index. */
  async whenIdle(): Promise<void> {
    while (true) {
      await this.diskQueue.whenIdle();
      await new Promise<void>(resolve => setImmediate(resolve));
      if (this.pendingSaves.size === 0 && this.pendingBuckets.size === 0 &&
          this.diskQueue.getStats().activeWrites === 0 && this.diskQueue.getStats().pendingWrites === 0) return;
    }
  }

  /** Whether a SQLite metadata index is active ('sqlite') or the disk is scanned directly ('file-only'). */
  get indexMode(): 'sqlite' | 'file-only' {
    return this._db ? 'sqlite' : 'file-only';
  }

  /** Release the SQLite connection (if open). Call during shutdown before deleting the cache directory. */
  close(): void {
    this.closed = true;
    this.epoch++;
    this.pendingSaves.clear();
    this.invalidatedKeys.clear();
    this.readyBuckets.clear();
    this.pendingBuckets.clear();
    if (this._db) {
      try { this._db.close(); } catch { /* ok */ }
      this._db = this._stmtInsert = this._stmtSelect = this._stmtDelete =
        this._stmtExpire = this._stmtDelExp = this._stmtStats = this._stmtPruneChunk = null;
    }
  }
}
