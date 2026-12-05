/**
 * CacheService — three-tier cache with stampede prevention and SWR.
 *
 * Architecture:
 *   L1  → SmartMemoryCache  (in-process RAM, always active, adaptive eviction)
 *   L1.5→ DiskTier          (NVMe overflow, evicted L1 entries, 2–100 µs)
 *   L2  → Redis / Valkey    (distributed, production-only by default, survives restarts)
 *   DB  → your fetchFunction (cache miss path)
 *
 * Key features:
 *   - Thundering-herd / cache-stampede prevention (inflight Promise registry)
 *   - Stale-While-Revalidate (serve stale instantly + revalidate in background)
 *   - AES-256-GCM encryption for L2 and disk data at rest
 *   - Cold-start snapshot: L1 is persisted to disk on SIGTERM and restored on startup
 *   - Process-level singleton (globalThis) survives hot reloads in frameworks like Next.js
 *   - Periodic cleanup of expired entries every 5 minutes
 */

import { Redis as RedisClient, Cluster as RedisCluster } from 'ioredis';
import { CacheCodec } from './codec.js';
import type { RemoteSnapshotOptions } from './remote-snapshot.js';
import type { CrossRegionRelayOptions, CrossRegionInvalidationEvent } from './cross-region.js';
import { isCrossRegionInvalidationEvent } from './cross-region.js';
import crypto from 'crypto';
import os    from 'os';
import { WorkerPool } from './worker-pool.js';
import v8    from 'node:v8';
import fs    from 'fs';
import path  from 'path';


import {
  CachePriority,
  CategoryLimit,
  SmartCacheEntry,
  DiskCacheEntry,
  CacheOptions,
  CacheMetrics,
  CachePingResult,
  ILogger,
  ICacheTracer,
  ICacheSpan,
  ICacheSpanLink,
  consoleLogger,
  WrapOptions,
  LockOptions,
  ICacheMeter,
  ICacheCounter,
  ICacheBatchObservableCallback,
  IRedisDriver,
  WTinyLfuStats,
  CachePresetType,
  CacheHealthStatus,
  InvalidateTagOptions,
  EvictionReason,
} from './types';
import { CacheEncryption, EnvelopeEncryption, type EncryptionMode } from './encryption';
import { SmartMemoryCache }  from './smart-memory-cache';
import { DiskTier, resolveDefaultDiskDir } from './disk-tier';
import { TierLatencyWatchdog } from './latency-watchdog';
import { resolveAutonomousL1MaxBytes, readCgroupMemoryLimit, readCgroupMemoryUsage } from './utils/cgroup';
import { redactDiagnostics } from './utils/diagnostics';
import { redisHashSlot } from './utils/redis-slot';
import { isWriteRevision } from './utils/write-revision.js';
import { CacheCapacityError, DependencyBudget, positiveLimit, WorkLimit } from './utils/work-limits.js';
import { CacheInvalidationUnavailableError } from './errors.js';
import { OriginCapacityLimiter } from './origin-capacity.js';
import { captureConfiguration, sameConfiguration } from './utils/config-comparison.js';
import { encodeNamespaceSegment, namespaceBackplaneChannel, namespaceDomainPrefix, namespaceKeyPrefix, namespaceSingletonKey, namespaceStreamKey } from './utils/namespace-key.js';
import { withDeadline } from './utils/deadline';
import { AutoPipeliner, readRedisValue } from './adapters/auto-pipeliner';
import { IpcTelemetryServer } from './ipc-telemetry.js';
import {
  compressBuffer,
  decompressBuffer,
  initZstd,
  PREFIX_COMPRESSED,
  PREFIX_ENC_COMPRESSED,
  type CompressionAlgorithm,
  type CustomCompressor,
} from './compression';
import {
  isWildcardTag,
  matchesTagPattern,
  isChildTag,
  expandHierarchicalTags,
} from './utils/tag-matcher.js';

// ─── Lua scripts ─────────────────────────────────────────────────────────────

const LUA_COMPARE_AND_DELETE = `
if redis.call('TYPE', KEYS[1]).ok ~= 'hash' then return 0 end
local currentRevision = redis.call('HGET', KEYS[1], 'r')
if currentRevision and currentRevision == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

const LUA_READ_CACHE_ENTRY = `
local kind = redis.call('TYPE', KEYS[1]).ok
if kind == 'string' then
  return { kind, redis.call('GET', KEYS[1]), redis.call('PTTL', KEYS[1]) }
elseif kind == 'hash' then
  return { kind, redis.call('HGETALL', KEYS[1]), redis.call('PTTL', KEYS[1]) }
end
return { 'none', false, -2 }
`;

const LUA_MAX_TAG_VERSION = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local floor = tonumber(ARGV[1])
if current < floor then redis.call('SET', KEYS[1], floor) return floor end
return current
`;

const LUA_RECEIVE_TAG_VERSION = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local next = math.max(current + 1, tonumber(ARGV[1]))
redis.call('SET', KEYS[1], next)
return next
`;

// One tag key per script keeps registration safe for Redis Cluster slots.
const LUA_REGISTER_TAG = `
local existed = redis.call('EXISTS', KEYS[1])
redis.call('SADD', KEYS[1], ARGV[1])
local ttl = redis.call('PTTL', KEYS[1])
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local deadline = tonumber(ARGV[2])
if existed == 0 or (ttl >= 0 and now + ttl < deadline) then
  redis.call('PEXPIREAT', KEYS[1], deadline)
end
return 1
`;

const LUA_TOUCH_CACHE_ENTRY = `
local kind = redis.call('TYPE', KEYS[1]).ok
if kind == 'hash' then
  if redis.call('HGET', KEYS[1], 'r') ~= ARGV[1] then return 0 end
  redis.call('HSET', KEYS[1], 'e', ARGV[2])
  if ARGV[4] and ARGV[4] ~= '' then redis.call('HSET', KEYS[1], 'd', ARGV[4]) end
elseif kind ~= 'string' then
  return 0
end
return redis.call('PEXPIRE', KEYS[1], ARGV[3])
`;

// Positive TTL requests a fixed window, including repair of persistent counters.
// A zero TTL leaves existing expiry untouched and creates permanent counters.
const LUA_INCREMENT_COUNTER = `
local count = redis.call('INCR', KEYS[1])
local ttlMs = tonumber(ARGV[1])
if ttlMs > 0 and redis.call('PTTL', KEYS[1]) == -1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return count
`;

interface RedisCacheEntry<T> {
  value?: T;
  tagVersions?: Record<string, number>;
  tags?: string[];
  dependsOn?: string[];
  setAt?: number;
  revision?: string;
  expiresAt?: number;
  staleAt?: number;
  stale: boolean;
}

interface DependencyCascade {
  keys: string[];
  finish: () => void;
}

// ─── Snapshot constants ───────────────────────────────────────────────────────

const SNAPSHOT_VERSION         = 3;
const DEFAULT_SNAPSHOT_MAX_AGE = 2 * 60 * 60 * 1000; // 2 hours
/** ttl 0 ("indefinite", per the NestJS store contract) maps to a 1-year expiry. */
export const INDEFINITE_TTL_SECONDS = 31_536_000;
/** Keep discovery metadata beyond the latest known hard entry deadline. */
const TAG_REGISTRY_GRACE_MS    = 3_600_000;
/** Versioned Redis plaintext envelope, inside optional compression/encryption. */
const PREFIX_MSGPACK = 'mpk:v1:';
const SNAPSHOT_MAX_FILE_BYTES  = 220 * 1024 * 1024;   // 220 MB guard
/** Sentinel for an invalid tag-version payload shared by Pub/Sub and Streams. */
const INVALID_TAG_VERSION = Symbol('invalid-tag-version');

// ─── Default category limits ──────────────────────────────────────────────────

const DEFAULT_CATEGORY_LIMITS: Record<string, CategoryLimit> = {
  'default': { maxEntries: 500,  maxSizeBytes: 50 * 1024 * 1024 },
};

// ─── Default forbidden prefixes ───────────────────────────────────────────────

const DEFAULT_FORBIDDEN_PREFIXES = ['auth:', 'session:', 'mfa:', 'rate_limit:'] as const;

// ─── Glob regex cache (bounded LRU, max 256 compiled patterns) ───────────────
const GLOB_REGEX_CACHE_MAX = 256;
const globRegexCache = new Map<string, RegExp>();

function getGlobRegex(pattern: string): RegExp {
  let re = globRegexCache.get(pattern);
  if (re) {
    globRegexCache.delete(pattern);
    globRegexCache.set(pattern, re);
    return re;
  }

  // Escape special regex characters except '*', then collapse multiple consecutive '*' into '.*'
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*+/g, '.*');

  re = new RegExp('^' + escaped + '$');

  if (globRegexCache.size >= GLOB_REGEX_CACHE_MAX) {
    const oldestKey = globRegexCache.keys().next().value;
    if (oldestKey !== undefined) globRegexCache.delete(oldestKey);
  }
  globRegexCache.set(pattern, re);
  return re;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Circuit breaker — three-state (CLOSED → OPEN → HALF_OPEN) for L2 Redis
// ─────────────────────────────────────────────────────────────────────────────

const enum CBState { CLOSED, OPEN, HALF_OPEN }
class RedisCircuitOpenError extends Error {
  constructor() { super('tricache: L2 circuit breaker is open'); }
}

class L2CircuitBreaker {
  private state      = CBState.CLOSED;
  private failures   = 0;
  private openedAt   = performance.now();
  /** True while the single permitted HALF_OPEN probe is in flight. */
  private probing    = false;
  private probeSequence = 0;
  constructor(
    private readonly threshold:  number,
    private readonly cooldownMs: number,
  ) {}

  /**
   * Call before each Redis attempt. Returns false when the circuit is open.
   * In HALF_OPEN, only ONE probe is permitted at a time — concurrent callers
   * arriving while a probe is outstanding are rejected (return false) so a
   * recovering Redis node is not stampeded.
   */
  isAllowed(): boolean {
    if (this.state === CBState.CLOSED)    return true;
    if (this.state === CBState.HALF_OPEN) {
      if (this.probing) return false; // a probe is already in flight
      this.probing = true;
      this.probeSequence++;
      return true;                    // this caller is the one permitted probe
    }
    // OPEN: check if cooldown elapsed using monotonic clock (immune to NTP drift / leap seconds).
    // If tests manually inject wall-clock epoch ms into openedAt (> 1e12), compare against Date.now().
    const now = this.openedAt > 1_000_000_000_000 ? Date.now() : performance.now();
    if (now - this.openedAt >= this.cooldownMs) {
      this.state   = CBState.HALF_OPEN;
      this.probing = true;
      this.probeSequence++;
      return true; // probe
    }
    return false;
  }

  get probeToken(): number | null {
    return this.state === CBState.HALF_OPEN && this.probing ? this.probeSequence : null;
  }

  /** A cancelled publisher may release only the probe it actually acquired. */
  releaseProbe(token: number | null): void {
    if (token !== null && token === this.probeToken) this.probing = false;
  }

  /** Call on Redis success. */
  onSuccess(): void {
    this.failures = 0;
    this.probing  = false;
    this.state    = CBState.CLOSED;
  }

  /** Call on Redis failure. */
  onFailure(error?: unknown): void {
    if (error instanceof RedisCircuitOpenError) return;
    // An open circuit already rejected work. Rejections (and late failures from
    // older requests) must not postpone its next recovery opportunity.
    if (this.state === CBState.OPEN) return;
    this.failures++;
    this.probing = false;
    if (this.state === CBState.HALF_OPEN || this.failures >= this.threshold) {
      this.state    = CBState.OPEN;
      this.openedAt = performance.now();
      this.failures = 0;
    }
  }

  get isOpen(): boolean { return this.state === CBState.OPEN; }
  get currentState(): 'closed' | 'open' | 'half_open' {
    return this.state === CBState.CLOSED ? 'closed'
         : this.state === CBState.OPEN   ? 'open'
         :                                 'half_open';
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Priority inference — override by passing priority explicitly to get()
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Recursively freezes an object and all its nested properties.
 * Used only when `CacheOptions.frozen` is true (dev/test mode).
 * Already-frozen objects are skipped to avoid redundant traversal.
 */
function deepFreeze<T>(obj: T): T {
  if (obj === null || typeof obj !== 'object' || Object.isFrozen(obj)) return obj;
  Object.freeze(obj);
  for (const v of Object.values(obj as object)) deepFreeze(v);
  return obj;
}

// ─── Adaptive TTL latency tracker ────────────────────────────────────────────

/**
 * Lightweight per-key fetch-latency ring buffer.
 *
 * Each key gets a `Float64Array` of `samples` slots written in round-robin
 * order.  A separate `{ head, count }` object tracks the write pointer and
 * how many slots have been filled so far.  Once a key has ≥ 5 samples the
 * p95 percentile can be read back with `.p95(key)`.
 *
 * Total memory per key: 8 × samples bytes (Float64Array) + one small object.
 * With defaults (32 samples, 5 000 keys): ~1.3 MB worst-case.
 *
 * Key eviction: the internal Map preserves insertion order.  When `maxKeys`
 * is reached the oldest-inserted key is removed before the new one is added —
 * no extra LRU bookkeeping required.
 */
/** Per-key metadata stored alongside each ring buffer. */
interface LatencyMeta {
  head:  number;   // ring-buffer write pointer
  count: number;   // filled slots (≤ samples)
  p95:   number;   // cached p95 value (valid when !dirty && count ≥ 5)
  dirty: boolean;  // true when a new sample was written since last p95 computation
}

/** Fetch durations and internal TTL bounds are milliseconds; the multiplier is dimensionless. */
function resolveAdaptiveTtlMs(p95Ms: number, multiplier: number, minMs: number, maxMs: number): number {
  return Math.max(minMs, Math.min(maxMs, Math.round(p95Ms * multiplier)));
}

class LatencyTracker {
  private readonly samples: number;
  private readonly maxKeys: number;
  private readonly bufs    = new Map<string, Float64Array>();
  private readonly meta    = new Map<string, LatencyMeta>();
  /** Shared sort buffer — safe to reuse because JS is single-threaded. */
  private readonly scratch: Float64Array;

  constructor(samples: number, maxKeys: number) {
    this.samples = samples;
    this.maxKeys = maxKeys;
    this.scratch = new Float64Array(samples);
  }

  record(key: string, deltaMs: number): void {
    let buf = this.bufs.get(key);
    let m   = this.meta.get(key);
    if (buf === undefined) {
      if (this.bufs.size >= this.maxKeys) {
        // Evict oldest key (Map insertion order)
        const oldest = this.bufs.keys().next().value as string;
        this.bufs.delete(oldest);
        this.meta.delete(oldest);
      }
      buf = new Float64Array(this.samples);
      m   = { head: 0, count: 0, p95: 0, dirty: false };
      this.bufs.set(key, buf);
      this.meta.set(key, m);
    }
    buf[m!.head] = deltaMs;
    m!.head  = (m!.head + 1) % this.samples;
    if (m!.count < this.samples) m!.count++;
    m!.dirty = true; // new sample → cached p95 is stale
  }

  /**
   * Recomputes the p95 for the given key into `m.p95` and clears `m.dirty`.
   * Reuses the scratch storage; subarray views still allocate small wrapper objects.
   */
  private _computeP95(buf: Float64Array, m: LatencyMeta): void {
    const n = m.count;
    this.scratch.set(buf.subarray(0, n));
    const view = this.scratch.subarray(0, n);
    view.sort(); // TypedArray numeric sort — no comparator needed
    m.p95   = view[Math.ceil(n * 0.95) - 1];
    m.dirty = false;
  }

  /**
   * Returns the p95 fetch latency for `key` in milliseconds, or `null` when
   * fewer than 5 samples have been collected (not enough data yet).
   * Uses a dirty-flag cache — sort only runs when a new sample was recorded.
   */
  p95(key: string): number | null {
    const buf = this.bufs.get(key);
    const m   = this.meta.get(key);
    if (!buf || !m || m.count < 5) return null;
    if (m.dirty) this._computeP95(buf, m);
    return m.p95;
  }

  get trackedKeys(): number { return this.bufs.size; }

  /**
   * Top-20 slowest keys by p95, sorted descending.
   * Keys with < 5 samples are excluded (not enough data for a reliable p95).
   *
   * Only dirty keys (those with new samples since the last call) pay the sort
   * cost. Cached p95 reads are O(1), but the snapshot still allocates, scans
   * tracked keys, and sorts the rankings.
   */
  snapshot(
    prefixLen: number,
    multiplier: number,
    minMs: number,
    maxMs: number,
  ): Array<{ key: string; p95Ms: number; adaptedTtlSec: number }> {
    const out: Array<{ key: string; p95Ms: number; adaptedTtlSec: number }> = [];
    for (const [key, buf] of this.bufs) {
      const m = this.meta.get(key)!;
      if (m.count < 5) continue;
      if (m.dirty) this._computeP95(buf, m); // sort only when new sample arrived
      const p95       = m.p95;
      const adaptedMs = resolveAdaptiveTtlMs(p95, multiplier, minMs, maxMs);
      out.push({
        key:           prefixLen > 0 ? key.slice(prefixLen) : key,
        p95Ms:         Math.round(p95),
        adaptedTtlSec: Math.round(adaptedMs / 1_000),
      });
    }
    return out.sort((a, b) => b.p95Ms - a.p95Ms).slice(0, 20);
  }
}

/**
 * Escape a Prometheus label value per the text exposition format:
 * backslash, double quote, and newline are escaped; other characters pass through.
 * @see https://prometheus.io/docs/instrumenting/exposition_formats/
 */
function isGlobLineTerminator(value: string): boolean {
  return value === '\n' || value === '\r' || value === '\u2028' || value === '\u2029';
}

function escapePrometheusLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function inferPriority(cacheKey: string): CachePriority {
  if (cacheKey.includes('auth:') || cacheKey.includes('session:'))                                   return CachePriority.CRITICAL;
  if (cacheKey.includes('user:') || cacheKey.includes('org:') || cacheKey.includes('profile:'))      return CachePriority.HIGH;
  if (cacheKey.includes('analytics:') || cacheKey.includes('report:') || cacheKey.includes('stats:')) return CachePriority.LOW;
  return CachePriority.NORMAL;
}

// ─────────────────────────────────────────────────────────────────────────────
//  CacheService
// ─────────────────────────────────────────────────────────────────────────────

// ── Union type for single-node, Cluster, Sentinel, and pluggable Redis drivers ──
type AnyRedisClient = RedisClient | RedisCluster | IRedisDriver | any;

// ── Serverless environment detection ─────────────────────────────────────────
/**
 * Returns the name of the detected serverless/ephemeral-filesystem runtime,
 * or `null` when running in a regular persistent-disk environment.
 *
 * Detection is entirely env-var based — zero I/O, zero network, sub-microsecond.
 */
function detectServerlessRuntime(): string | null {
  if (process.env['AWS_LAMBDA_FUNCTION_NAME'])    return 'AWS Lambda';
  if (process.env['K_SERVICE'])                   return 'Google Cloud Run';
  if (process.env['FUNCTION_TARGET'])             return 'Google Cloud Functions';
  if (process.env['WEBSITE_INSTANCE_ID'])         return 'Azure Functions';
  if (process.env['FLY_APP_NAME'])                return 'Fly.io';
  if (process.env['RAILWAY_ENVIRONMENT'])         return 'Railway';
  if (process.env['VERCEL'])                      return 'Vercel';
  return null;
}

/**
 * Centralized static process termination bus.
 * Prevents MaxListenersExceededWarning by attaching at most ONE SIGTERM and ONE SIGINT
 * listener to process, broadcasting to all active CacheService instances.
 * Automatically detaches listeners when the instance count reaches 0, preventing
 * event loop / test runner hangs.
 */
export class ProcessTerminationBus {
  private static readonly instances = new Set<CacheService>();
  private static registered = false;
  private static sigtermHandler: (() => void) | null = null;
  private static sigintHandler: (() => void) | null = null;

  public static register(instance: CacheService): void {
    this.instances.add(instance);
    if (!this.registered) {
      this.registered = true;
      this.sigtermHandler = () => {
        for (const inst of this.instances) {
          try { inst._triggerShutdown(); } catch { /* ok */ }
        }
      };
      this.sigintHandler = () => {
        for (const inst of this.instances) {
          try { inst._triggerShutdown(); } catch { /* ok */ }
        }
      };
      process.on('SIGTERM', this.sigtermHandler);
      process.on('SIGINT',  this.sigintHandler);
    }
  }

  public static unregister(instance: CacheService): void {
    this.instances.delete(instance);
    if (this.instances.size === 0 && this.registered) {
      if (this.sigtermHandler) process.removeListener('SIGTERM', this.sigtermHandler);
      if (this.sigintHandler)  process.removeListener('SIGINT',  this.sigintHandler);
      this.sigtermHandler = null;
      this.sigintHandler = null;
      this.registered = false;
    }
  }

  /**
   * Flushes snapshots across all active registered cache instances concurrently.
   * Awaits both local disk and remote cloud snapshot uploads with timeout protection.
   *
   * @param timeoutMs Timeout in milliseconds per instance before aborting slow flushes. Default: 8000ms.
   */
  public static async flushAll(timeoutMs = 8_000): Promise<void> {
    if (this.instances.size === 0) return;
    const tasks = Array.from(this.instances).map(inst => inst.flushSnapshotOnShutdown(timeoutMs));
    await Promise.allSettled(tasks);
  }

  /** For testing diagnostics and assertions */
  public static get size(): number {
    return this.instances.size;
  }

  public static get isRegistered(): boolean {
    return this.registered;
  }
}

// ── Deep option merger ──────────────────────────────────────────────────────

function isPlainObject(item: unknown): item is Record<string, unknown> {
  return typeof item === 'object' && item !== null && item.constructor === Object;
}

export function deepMergeOptions(base: CacheOptions, overrides?: Partial<CacheOptions>): CacheOptions {
  if (!overrides) return { ...base };
  const output: Record<string, unknown> = { ...base };

  for (const key of Object.keys(overrides) as Array<keyof CacheOptions>) {
    const sourceVal = overrides[key];
    if (sourceVal === undefined) continue;
    const targetVal = output[key as string];

    if (isPlainObject(targetVal) && isPlainObject(sourceVal)) {
      output[key as string] = deepMergeOptions(targetVal as CacheOptions, sourceVal as Partial<CacheOptions>);
    } else {
      output[key as string] = sourceVal;
    }
  }

  return output as CacheOptions;
}

export class CacheService {
  private readonly _originWork: WorkLimit;
  private readonly _backgroundWork: WorkLimit;
  private readonly _originCapacityLimiter: OriginCapacityLimiter | undefined;
  private readonly _dependencyBudget: DependencyBudget;
  private readonly _dependencyReleases = new Map<string, () => void>();
  private readonly _dependencyExpirations = new Map<string, number>();
  private readonly _lifecycle = new AbortController();
  private readonly _singletonConfig: Record<string, unknown>;
  private readonly logger:     ILogger;
  private readonly enc:        CacheEncryption;
  private readonly codec:      CacheCodec;
  private readonly l1:         SmartMemoryCache;
  private readonly disk:       DiskTier;
  /** When true, all disk-tier and snapshot operations are skipped. */
  private _diskDisabled = false;
  /** Worker pool for off-main-thread AES-GCM (null when workerThreads is false or unavailable). */
  private _workerPool: WorkerPool | null = null;
  private readonly opts: {
    originCapacityLimiter: OriginCapacityLimiter | undefined;
    maxConcurrentFetches: number;
    maxBackgroundRefreshes: number;
    maxDependencyEdges: number;
    workerMaxPendingTasks: number;
    workerMaxPendingBytes: number;
    namespace: string;
    logger: ILogger; l1MaxBytes: number; l1MaxEntries: number;
    categoryLimits: Record<string, CategoryLimit>;
    forbiddenSnapshotPrefixes: readonly string[];
    diskCacheDir: string; diskMaxBytes: number; diskEntryMaxBytes: number;
    redisHost: string; redisPort: number; redisTls: boolean; disableRedis: boolean;
    encryptionKey: string | undefined; encryptionMode: 'aes-256-gcm' | 'aes-128-gcm' | 'aes-128-ctr' | 'xor' | undefined; snapshotPath: string; snapshotMaxAgeMs: number;
    invalidationBackplane: boolean;
    awaitInvalidationBackplane: boolean;
    rejectCachedReadsOnInvalidationLoss: boolean;
    lockFailClosed: boolean;
    oomProtection: boolean; oomHeapThreshold: number;
    oomCheckIntervalMs: number; oomEvictPercent: number;
    onMetrics: ((m: CacheMetrics) => void) | undefined;
    metricsIntervalMs: number;
    staleIfError: number;
    l2WriteMode: 'read-write' | 'read-only';
    instanceName: string;
    l1EvictionWatermark: number;
    ttlJitterFactor: number;
    tracer: ICacheTracer | undefined;
    meter: ICacheMeter | undefined;
    notFoundTtl: number;
    warmKeys: string | undefined;
    onHit: ((key: string, tier: 'l1' | 'disk' | 'l2') => void) | undefined;
    onMiss: ((key: string) => void) | undefined;
    frozen: boolean;
    adaptiveTtl: boolean;
    adaptiveTtlMinMs: number;
    adaptiveTtlMaxMs: number;
    adaptiveTtlMultiplier: number;
    workerThreads: boolean;
    workerThresholdBytes: number;
    workerPoolSize: number;
    backplaneMaxStalenessMs: number;
    disableDisk: boolean;
    redisClusterNodes: Array<{ host: string; port: number }> | undefined;
    redisSentinel: { name: string; sentinels: Array<{ host: string; port: number }> } | undefined;
    redisProtocol: 2 | 3 | undefined;
    useShardedPubSub: boolean;
    compression: CompressionAlgorithm;
    customCompressor?: CustomCompressor;
    compressionThresholdBytes: number;
    strictSingleton: boolean;
    failClosed: boolean;
    tagStrategy: 'set' | 'generational';
    tagVersionTtlMs: number;
    hierarchicalTags: boolean;
    tagHierarchyDelimiter: string;
    cloneStrategy: 'none' | 'structuredClone';
    backplaneMode: 'pubsub' | 'stream';
    backplaneStreamMaxLen: number;
    backplaneStreamBlockMs: number;
    backplaneStreamKey?: string;
    serializeToJSON: boolean;
    remoteSnapshot: RemoteSnapshotOptions | undefined;
    crossRegion: CrossRegionRelayOptions | undefined;
    redisClient?: IRedisDriver | any;
    redisSubClient?: IRedisDriver | any;
    diskMaxConcurrentWrites?: number;
    diskMaxPendingWrites?: number;
    diskWriteTimeoutMs?: number;
    diskCircuitBreakerThreshold?: number;
    diskCircuitBreakerCooldownMs?: number;
    redisCommandTimeoutMs?: number;
    clockSkewToleranceMs: number;
    l1AdmissionPolicy?: 'wtinylfu' | 'adaptive';
    diskLatencyWatchdog?: boolean;
    diskLatencyBypassRatio?: number;
    diskLatencyBypassMinMs?: number;
    diskLatencyBypassCooldownMs?: number;
    failReadinessOnDegraded?: boolean;
    autoPipeline: boolean;
    maxPipelineBatchSize: number;
    enableIpc: boolean;
    ipcSocketPath?: string;
  };
  /** Pre-computed once — opts.namespace never changes after construction. */
  private readonly _namespace:      string;
  private readonly _namespacePrefix: string;
  private readonly _dataPrefix: string;
  private readonly _tagSetPrefix: string;
  private readonly _tagVersionPrefix: string;
  private readonly _lockPrefix: string;
  private readonly prefixLen:       number;
  /** Pre-computed once — disableRedis and redisHost never change after construction. */
  private readonly _redisDisabled:  boolean;
  private readonly watchdog:        TierLatencyWatchdog;
  private pipeliner:                AutoPipeliner | null = null;
  private readonly inflight    = new Map<string, Promise<unknown>>();
  private readonly revalidating = new Set<string>();
  private readonly _l1Counters = new Map<string, { value: number; expiresAt: number }>();
  /** tag → Set of namespaced cache keys; maintained in-process for O(1) invalidateTag() */
  private readonly tagIndex    = new Map<string, Set<string>>();
  /** Reverse index of namespaced key → { tags, expiresAt } for bounded cleanup on eviction/delete */
  private readonly keyTags     = new Map<string, { tags: string[]; expiresAt: number }>();
  /** tag → { version, lastSyncedAt } for generational tag invalidation (bounded to 10,000 entries) */
  private readonly tagVersions = new Map<string, { version: number; lastSyncedAt: number; refreshEpoch?: number }>();
  /** Share active generation reads only; retain at most the tag-cache ceiling. */
  private readonly _tagVersionRefreshes = new Map<string, { epoch: number; fence: number; startedAt: number; promise: Promise<number> }>();
  private _tagRefreshEpoch = 0;
  /**
   * Dependency index: source glob pattern → Set of namespaced dependent keys.
   * When an exact-key delete matches a registered pattern, all dependents are cascaded.
   */
  private readonly dependencyIndex = new Map<string, Set<string>>();
  /** Reverse index of namespaced dependent key → source glob patterns */
  private readonly keyDependencies = new Map<string, string[]>();
  /** Active writers retain their dependency edges even before admission or after eviction. */
  private readonly _pendingDependencies = new Set<{ key: string; patterns: string[]; epoch: string }>();
  private readonly _cgroupMemoryLimit: number;
  private redis:               AnyRedisClient | null = null;
  private redisConnecting:     Promise<AnyRedisClient> | null = null;
  private readonly cb:         L2CircuitBreaker;
  /** In-process mutex lock map for single-process environments or Redis outages. */
  private _localLocks = new Map<string, Promise<void>>();
  /** Active OpenTelemetry monotonic counters. */
  private _otelMetrics: Partial<Record<string, ICacheCounter>> = {};
  private snapshotLoaded       = false;
  private _readyPromise:       Promise<void> = Promise.resolve();
  private cleanupInterval:     ReturnType<typeof setInterval> | null = null;
  private diskJanitorInterval: ReturnType<typeof setInterval> | null = null;
  private oomInterval:         ReturnType<typeof setInterval> | null = null;
  private metricsInterval:     ReturnType<typeof setInterval> | null = null;
  private remoteSnapshotInterval: ReturnType<typeof setInterval> | null = null;
  private _shutdownHandler:    (() => void) | null = null;
  private latencyTracker: LatencyTracker | null = null;
  private readonly instanceId:       string;
  private readonly backplaneChannel: string;
  private readonly backplaneStreamKey: string;
  private subClient:           AnyRedisClient | null = null;
  private streamClient:        AnyRedisClient | null = null;
  private _lastStreamId = '$';
  private _restoredSnapshot = false;
  private _backplaneAvailable = false;
  private _backplaneUnavailableReason = 'initializing';
  private _backplaneUnavailableSince: number | null = Date.now();
  private _backplaneStateSince = performance.now();
  private _lastBackplaneHeartbeatAt = 0;
  private _backplaneHeartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private _backplaneHeartbeat: { nonce: string; epoch: number; sentAt: number } | null = null;
  private _heartbeatPublishInFlight = false;
  private _backplaneSubscriptionReady = false;
  private _backplaneTransportEpoch = 0;
  private _retryBackplaneSubscription: (() => Promise<void>) | null = null;
  private _preparedBackplaneClient: AnyRedisClient | null = null;
  private _invalidationReadEpoch = 0;
  private _otelCleanup: (() => void) | null = null;
  private _streamRecovering = false;
  private readonly _backplaneDisposers: Array<() => void> = [];
  private _destroyed = false;
  private readonly _pendingDiskDeletes = new Set<string>();
  /** Active invalidations fence cold Redis reads until their asynchronous deletion settles. */
  private readonly _pendingRedisInvalidations = new Set<{ key: string; isPattern: boolean }>();
  private _globalEpoch = 0;
  private _pendingSpillCount = 0;
  private readonly _pendingSpills = new Set<{ key: string; revision?: string; cancelled: boolean }>();
  /** Strict reads trust only revisions spilled in this consumer epoch; bounded independently of disk size. */
  private readonly _protectedSpillRevisions = new Map<string, string>();
  private _suppressSpills = false;
  private _diskCleanupScheduled = false;
  private readonly _keyMutationEpochs = new Map<string, number>();
  /**
   * Pattern tombstones for disk tier.
   * Files in the disk tier are keyed by SHA-256 of namespacedKey.
   * Wildcard pattern deletes cannot scan the filesystem synchronously, so we maintain
   * pattern tombstones in memory to intercept subsequent disk reads and evict matching files.
   */
  private readonly _patternTombstones: Array<{ pattern: string; createdAt: number }> = [];
  private _diskInvalidatedBefore = 0;

  private _addPatternTombstone(pattern: string): void {
    const now = Date.now();
    while (this._patternTombstones.length > 0 && (now - this._patternTombstones[0].createdAt > 3_600_000)) {
      const forgotten = this._patternTombstones.shift()!;
      this._diskInvalidatedBefore = Math.max(this._diskInvalidatedBefore, forgotten.createdAt);
    }
    if (this._patternTombstones.length >= 2_000) {
      const forgotten = this._patternTombstones.shift()!;
      this._diskInvalidatedBefore = Math.max(this._diskInvalidatedBefore, forgotten.createdAt);
    }
    this._patternTombstones.push({ pattern, createdAt: now });
  }

  private _isTombstonedByPattern(namespacedKey: string, setAt = 0): boolean {
    if (this._diskInvalidatedBefore > 0 && setAt <= this._diskInvalidatedBefore) return true;
    if (this._patternTombstones.length === 0) return false;
    for (let i = this._patternTombstones.length - 1; i >= 0; i--) {
      if (setAt <= this._patternTombstones[i].createdAt && this._matchesGlob(namespacedKey, this._patternTombstones[i].pattern)) {
        return true;
      }
    }
    return false;
  }

  private _assertActive(operation: string): void {
    if (this._destroyed) {
      throw new Error(`TriCacheError: Cannot perform '${operation}' on a destroyed CacheService instance (namespace: '${this._namespace || "(default)"}').`);
    }
  }

  private _beginRedisInvalidation(key: string, isPattern: boolean): () => void {
    if (this._redisDisabled || this.opts.l2WriteMode !== 'read-write') return () => {};
    const invalidation = { key, isPattern };
    this._pendingRedisInvalidations.add(invalidation);
    // Distinct tokens keep overlapping invalidations fenced until every operation settles.
    return () => { this._pendingRedisInvalidations.delete(invalidation); };
  }

  private _isRedisReadInvalidated(key: string): boolean {
    for (const invalidation of this._pendingRedisInvalidations) {
      if (invalidation.isPattern ? this._matchesGlob(key, invalidation.key) : key === invalidation.key) return true;
    }
    return false;
  }

  private _bumpKeyMutation(namespacedKey: string): number {
    const next = (this._keyMutationEpochs.get(namespacedKey) ?? 0) + 1;
    this._keyMutationEpochs.set(namespacedKey, next);
    if (this._keyMutationEpochs.size > 50_000) {
      // Rotate a bounded fence era, rather than cancelling unrelated work on
      // every subsequent write once the map reaches capacity.
      this._globalEpoch++;
      this._keyMutationEpochs.clear();
      this._keyMutationEpochs.set(namespacedKey, next);
    }
    return next;
  }

  private _getKeyMutationEpoch(namespacedKey: string): string {
    return `${this._globalEpoch}:${this._keyMutationEpochs.get(namespacedKey) ?? 0}`;
  }

  /** Capture a commit fence before asynchronous computation outside the cache. */
  captureMutationFence(cacheKey: string): () => boolean {
    this._assertActive('captureMutationFence');
    const key = this.nk(cacheKey);
    const epoch = this._getKeyMutationEpoch(key);
    return () => !this._destroyed && this._getKeyMutationEpoch(key) === epoch;
  }

  /** Force tag re-sync without forgetting locally observed monotonic generations. */
  refreshTagVersions(): void {
    this._assertActive('refreshTagVersions');
    this._tagRefreshEpoch++;
    this._tagVersionRefreshes.clear();
  }

  private _fenceInvalidation(): void {
    this._globalEpoch++;
    this.inflight.clear();
  }

  private _invalidateDiskKey(key: string): void {
    this._protectedSpillRevisions.delete(key);
    if (this._diskDisabled) return;
    this.disk.invalidate(key);
    this._pendingDiskDeletes.add(key);
    this._scheduleDiskCleanup();
  }

  private _scheduleDiskCleanup(): void {
    if (this._diskCleanupScheduled || this._pendingDiskDeletes.size === 0) return;
    this._diskCleanupScheduled = true;
    setImmediate(() => {
      this._diskCleanupScheduled = false;
      if (this._destroyed) return;
      let processed = 0;
      for (const key of this._pendingDiskDeletes) {
        try { this.disk.delete(key, true); }
        finally { this._pendingDiskDeletes.delete(key); }
        if (++processed >= 16) break;
      }
      this._scheduleDiskCleanup();
    });
  }

  private _reserveDependencies(key: string, patterns: string[]): () => void {
    try { return this._dependencyBudget.reserve(key, patterns); }
    catch (error) {
      if (!(error instanceof CacheCapacityError)) throw error;
      this._sweepExpiredMetadata();
      return this._dependencyBudget.reserve(key, patterns);
    }
  }

  private _registerDependencies(key: string, patterns?: string[], expiresAt = Infinity): void {
    const release = this._reserveDependencies(key, patterns ?? []);
    this._removeKeyDependencies(key);
    if (!patterns?.length) { release(); return; }
    this._dependencyReleases.set(key, release);
    this._dependencyExpirations.set(key, expiresAt);
    const namespaced = [...new Set(patterns.map(pattern => this.nk(pattern)))];
    for (const pattern of namespaced) {
      const dependents = this.dependencyIndex.get(pattern) ?? new Set<string>();
      dependents.add(key);
      this.dependencyIndex.set(pattern, dependents);
    }
    this.keyDependencies.set(key, namespaced);
  }

  private _trackPendingDependencies(key: string, patterns?: string[], bumpMutation = false): () => void {
    if (!patterns?.length) {
      if (bumpMutation) this._bumpKeyMutation(key);
      return () => {};
    }
    const release = this._reserveDependencies(key, patterns);
    if (bumpMutation) this._bumpKeyMutation(key);
    const registration = { key, patterns: [...new Set(patterns.map(pattern => this.nk(pattern)))],
      epoch: this._getKeyMutationEpoch(key) };
    this._pendingDependencies.add(registration);
    return () => { this._pendingDependencies.delete(registration); release(); };
  }

  private _rememberTags(key: string, tags: string[], expiresAt: number): void {
    this._removeKeyTags(key);
    if (!tags.length) return;
    if (this.keyTags.size >= 100_000) {
      this._sweepExpiredMetadata();
      const oldest = this.keyTags.keys().next().value;
      if (this.keyTags.size >= 100_000 && oldest !== undefined) this._removeKeyTags(oldest);
    }
    const unique = [...new Set(tags)];
    for (const tag of unique) {
      const tagKey = this.tagIndexKey(tag);
      const members = this.tagIndex.get(tagKey) ?? new Set<string>();
      members.add(key);
      this.tagIndex.set(tagKey, members);
    }
    this.keyTags.set(key, { tags: unique, expiresAt });
  }

  private _restoreEntryMetadata(key: string, entry: { tags?: string[]; dependsOn?: string[]; expiresAt: number }): boolean {
    try {
      if (entry.dependsOn?.length) this._registerDependencies(key, entry.dependsOn, entry.expiresAt);
      if (entry.tags?.length) this._rememberTags(key, entry.tags, entry.expiresAt);
      return true;
    } catch (error) {
      this.l1.delete(key);
      if (!(error instanceof CacheCapacityError)) throw error;
      return false;
    }
  }

  private _removeKeyTags(namespacedKey: string): void {
    const entry = this.keyTags.get(namespacedKey);
    if (!entry) return;
    for (const tag of entry.tags) {
      const tagKey = this.tagIndexKey(tag);
      const members = this.tagIndex.get(tagKey);
      if (members) {
        members.delete(namespacedKey);
        if (members.size === 0) this.tagIndex.delete(tagKey);
      }
    }
    this.keyTags.delete(namespacedKey);
  }

  private _removeKeyDependencies(namespacedKey: string): void {
    this._dependencyReleases.get(namespacedKey)?.();
    this._dependencyReleases.delete(namespacedKey);
    this._dependencyExpirations.delete(namespacedKey);
    const patterns = this.keyDependencies.get(namespacedKey);
    if (patterns) {
      for (const pat of patterns) {
        const deps = this.dependencyIndex.get(pat);
        if (deps) {
          deps.delete(namespacedKey);
          if (deps.size === 0) this.dependencyIndex.delete(pat);
        }
      }
      this.keyDependencies.delete(namespacedKey);
    } else if (this.dependencyIndex.size > 0) {
      for (const [pat, deps] of this.dependencyIndex) {
        deps.delete(namespacedKey);
        if (deps.size === 0) this.dependencyIndex.delete(pat);
      }
    }
  }

  private _clearDependencyMetadata(): void {
    for (const release of this._dependencyReleases.values()) release();
    this._dependencyReleases.clear();
    this._dependencyExpirations.clear();
    this.dependencyIndex.clear();
    this.keyDependencies.clear();
  }

  private _notifyReadObserver(key: string, tier?: 'l1' | 'disk' | 'l2'): void {
    try {
      const result = tier ? this.opts.onHit?.(key, tier) : this.opts.onMiss?.(key);
      void Promise.resolve(result).catch(() => {});
    } catch { /* observers cannot change read results */ }
  }

  private async _runOrigin<T>(fetch: (signal?: AbortSignal) => Promise<T>, weight = 1): Promise<T> {
    this._assertActive('origin fetch');
    const release = this._originWork.acquire(weight);
    const limiter = this._originCapacityLimiter;
    if (!limiter) {
      try { return await fetch(); }
      finally { release(); }
    }

    let started = false;
    try {
      return await limiter.run(signal => {
        started = true;
        let physical: Promise<T>;
        try { physical = fetch(signal); }
        catch (error) { release(); throw error; }
        // Caller cancellation (including cache destruction) stops waiting, but
        // local and shared physical-work accounting release only on settlement.
        return Promise.resolve(physical).finally(release);
      }, { signal: this._lifecycle.signal, weight });
    } catch (error) {
      // A shared-budget rejection occurs before invoking the loader. If the
      // loader started, its physical promise owns the local reservation now.
      if (!started) release();
      throw error;
    }
  }

  private _handleL1Eviction(namespacedKey: string, reason: EvictionReason): void {
    const spilledToDisk = !this._diskDisabled && !this._suppressSpills && (
      reason === 'capacity' ||
      reason === 'category' ||
      reason === 'rebalance' ||
      reason === 'oom'
    );
    if (!spilledToDisk) {
      this._removeKeyTags(namespacedKey);
      this._removeKeyDependencies(namespacedKey);
    }
  }

  private _removePatternFromIndices(pattern: string): void {
    for (const k of Array.from(this.keyTags.keys())) {
      if (this._matchesGlob(k, pattern)) this._removeKeyTags(k);
    }
    for (const k of Array.from(this.keyDependencies.keys())) {
      if (this._matchesGlob(k, pattern)) this._removeKeyDependencies(k);
    }
    for (const k of Array.from(this._l1Counters.keys())) {
      if (this._matchesGlob(k, pattern)) this._l1Counters.delete(k);
    }
  }

  private _sweepExpiredMetadata(): void {
    const now = Date.now();
    for (const [key, expiresAt] of this._dependencyExpirations) {
      if (expiresAt <= now) this._removeKeyDependencies(key);
    }
    for (const [k, c] of this._l1Counters) {
      if (c.expiresAt <= now) this._l1Counters.delete(k);
    }
    for (const [k, meta] of this.keyTags) {
      if (meta.expiresAt <= now && !this.l1.has(k)) {
        this._removeKeyTags(k);
        this._removeKeyDependencies(k);
      }
    }
  }

  private _runOomCheck(): void {
    const heap = v8.getHeapStatistics();
    const heapUsed = heap.used_heap_size / heap.heap_size_limit;
    const cgroupUsed = Number.isFinite(this._cgroupMemoryLimit) && this._cgroupMemoryLimit > 0
      ? (readCgroupMemoryUsage() ?? process.memoryUsage().rss) / this._cgroupMemoryLimit
      : 0;
    const used = Math.max(heapUsed, cgroupUsed);
    if (used >= this.opts.oomHeapThreshold) {
      this._suppressSpills = cgroupUsed >= this.opts.oomHeapThreshold;
      let evicted: number;
      try { evicted = this.l1.evictPercentage(this.opts.oomEvictPercent); }
      finally { this._suppressSpills = false; }
      this.counters.oomEvictions++;
      this.counters.oomLastAt = Date.now();
      this.logger.warn('tricache OOM guard: emergency L1 eviction', {
        heapUsedPct: Math.round(heapUsed * 100),
        cgroupUsedPct: cgroupUsed > 0 ? Math.round(cgroupUsed * 100) : undefined,
        threshold:   Math.round(this.opts.oomHeapThreshold * 100),
        evicted,
      });
    }
  }
  private _ipcServer?: IpcTelemetryServer;
  /** Timestamp (Date.now()) when the backplane subscriber last lost its connection. */
  private _subDisconnectedAt:  number | null = null;
  /** Deduplication ring buffer for incoming and outgoing cross-region invalidations (loop prevention) */
  private readonly _seenCrossRegionEvents = new Map<string, number>();
  private counters = {
    gets:             0,
    l1Hits:           0,
    diskHits:         0,
    l2Hits:           0,
    fetches:          0,
    stampedes:        0,
    sets:             0,
    deletes:          0,
    swrRevalidations: 0,
    invSent:          0,
    invReceived:      0,
    invSkipped:       0,
    streamEntriesReceived: 0,
    streamReplays:    0,
    streamGaps:       0,
    invalidationReadRejections: 0,
    oomEvictions:     0,
    oomLastAt:        null as number | null,
    /** Times `increment()` hit a Redis error (fail-open by default, or fail-closed re-throw). */
    counterErrors:    0,
    /** Times a later `create(ns)` call passed options differing from the live singleton. */
    singletonDivergences: 0,
    startedAt:        Date.now(),
    bloomChecks:      0,
    bloomFalsePositives: 0,
    remoteSnapshotUploads:    0,
    remoteSnapshotDownloads:  0,
    remoteSnapshotErrors:     0,
    remoteSnapshotLastUploadedAt:   null as number | null,
    remoteSnapshotLastDownloadedAt: null as number | null,
    crossRegionSent:          0,
    crossRegionReceived:      0,
    crossRegionDeduplicated:  0,
    crossRegionErrors:        0,
  };

  /** One-time guard so the in-process increment() fallback warning fires only once. */
  private _incrementFallbackWarned = false;

  // ── Constructor (use CacheService.create() for the recommended singleton) ──

  constructor(options: CacheOptions = {}) {
    // Validate strict custom drivers before creating disk/worker/timer resources.
    if (options.rejectCachedReadsOnInvalidationLoss) {
      const deadline = options.backplaneMaxStalenessMs ?? 5_000;
      if (!Number.isFinite(deadline) || deadline <= 0) {
        throw new TypeError('rejectCachedReadsOnInvalidationLoss requires a finite positive backplaneMaxStalenessMs');
      }
      const explicitRedis = Boolean(options.redisClient || options.redisHost || options.redisClusterNodes?.length || options.redisSentinel);
      const redisDisabled = options.disableRedis ?? (!explicitRedis && process.env.NODE_ENV !== 'production');
      const redisConfigured = Boolean(options.redisClient || (options.redisHost ?? process.env.REDIS_HOST) || options.redisClusterNodes?.length || options.redisSentinel);
      if (redisDisabled || !redisConfigured || options.invalidationBackplane === false) {
        throw new TypeError('rejectCachedReadsOnInvalidationLoss requires active Redis and an invalidation backplane');
      }
      const sharded = Boolean(options.useShardedPubSub && options.redisClusterNodes?.length);
      const publisher = options.redisClient;
      const publish = options.backplaneMode === 'stream' ? 'xadd' : sharded ? 'spublish' : 'publish';
      if (publisher && typeof publisher[publish] !== 'function') {
        throw new TypeError(`rejectCachedReadsOnInvalidationLoss requires a Redis driver supporting ${publish}`);
      }
      if (publisher || options.redisSubClient) {
        const sub = options.redisSubClient ?? publisher?.duplicate?.();
        const methods = ['on', 'removeListener', 'disconnect', ...(options.backplaneMode === 'stream'
          ? ['xread', 'xrange', 'xrevrange'] : [sharded ? 'ssubscribe' : 'subscribe'])];
        if (!sub || sub === publisher || methods.some(method => typeof sub[method] !== 'function')) {
          if (sub && sub !== publisher && !options.redisSubClient) sub.disconnect?.();
          throw new TypeError(`rejectCachedReadsOnInvalidationLoss requires a distinct invalidation subscriber supporting ${methods.join(', ')}`);
        }
        this._preparedBackplaneClient = sub;
      }
    }
    positiveLimit(options.workerMaxPendingTasks, 256, 'workerMaxPendingTasks');
    positiveLimit(options.workerMaxPendingBytes, 64 * 1024 * 1024, 'workerMaxPendingBytes');
    this._originCapacityLimiter = options.originCapacityLimiter;
    this._originWork = new WorkLimit(positiveLimit(options.maxConcurrentFetches, 1024, 'maxConcurrentFetches'), 'origin work');
    this._backgroundWork = new WorkLimit(positiveLimit(options.maxBackgroundRefreshes, 64, 'maxBackgroundRefreshes'), 'background refreshes');
    this._dependencyBudget = new DependencyBudget(positiveLimit(options.maxDependencyEdges, 100_000, 'maxDependencyEdges'));
    const logger = options.logger ?? consoleLogger;
    this.logger  = logger;
    this._cgroupMemoryLimit = readCgroupMemoryLimit();

    // Resolve namespace: trim whitespace, default to empty string
    const ns = options.namespace?.trim() ?? '';

    // Resolve encryption key: option > env var
    const encKeyRaw = options.encryptionKey ?? process.env.CACHE_ENCRYPTION_KEY;
    this.enc = new CacheEncryption(
      encKeyRaw,
      logger,
      options.encryptionMode,
      options.previousEncryptionKey,
      options.previousEncryptionMode,
      { strictKeyValidation: options.strictKeyValidation ?? true,
        allowLegacyPlaintextRead: options.allowLegacyPlaintextRead ?? false },
    );

    const namespacePrefix = namespaceKeyPrefix(ns);
    const dataPrefix = namespaceDomainPrefix(ns, 'data');

    // Snapshot policies operate on stored keys, so scope bare prefixes to the
    // same collision-free namespace keyspace used by all storage tiers.
    const rawForbidden = options.forbiddenSnapshotPrefixes ?? [...DEFAULT_FORBIDDEN_PREFIXES];
    const forbiddenPrefixes = rawForbidden.map(prefix => `${dataPrefix}${prefix}`);

    // Normalised options with defaults
    this.opts = {
      originCapacityLimiter: options.originCapacityLimiter,
      maxConcurrentFetches: this._originWork.maximum,
      maxBackgroundRefreshes: this._backgroundWork.maximum,
      maxDependencyEdges: options.maxDependencyEdges ?? 100_000,
      workerMaxPendingTasks: options.workerMaxPendingTasks ?? 256,
      workerMaxPendingBytes: options.workerMaxPendingBytes ?? 64 * 1024 * 1024,
      namespace:                ns,
      logger,
      l1MaxBytes:               options.l1MaxBytes   ?? resolveAutonomousL1MaxBytes(),
      l1MaxEntries:             options.l1MaxEntries ?? 2_000,
      categoryLimits:           { ...DEFAULT_CATEGORY_LIMITS, ...options.categoryLimits },
      forbiddenSnapshotPrefixes: forbiddenPrefixes,
      // Namespace-isolated defaults: separate dir / snapshot per namespace so
      // two instances with different namespaces never share cache files.
      // Automatically probes /dev/shm tmpfs on Linux (>=256MB capacity and >=128MB free) for off-heap RAM speed.
      diskCacheDir:             options.diskCacheDir ?? resolveDefaultDiskDir(ns, logger).dir,
      diskMaxBytes:             options.diskMaxBytes    ?? 500 * 1024 * 1024,
      diskEntryMaxBytes:        options.diskEntryMaxBytes ?? 10 * 1024 * 1024,
      redisHost:                options.redisHost  ?? process.env.REDIS_HOST ?? '',
      redisPort:                options.redisPort  ?? 6379,
      redisTls:                 options.redisTls   ?? (process.env.NODE_ENV === 'production'),
      disableRedis:            options.disableRedis ?? (() => {
        // Auto-disable L2 only when the caller passed NO connectivity config at
        // all (and we're outside production). An explicitly provided host /
        // cluster / sentinel must enable Redis regardless of NODE_ENV — the old
        // env-only check silently ignored a configured redisHost in dev/staging.
        // The REDIS_HOST env fallback does NOT count as explicit: CI exports it
        // globally and unit tests rely on L2 staying off unless asked for.
        const explicitConfig = Boolean(
          options.redisClient || options.redisHost || options.redisClusterNodes?.length || options.redisSentinel,
        );
        return !explicitConfig && process.env.NODE_ENV !== 'production';
      })(),
      encryptionKey:            encKeyRaw,
      encryptionMode:           options.encryptionMode,
      snapshotPath:             options.snapshotPath ?? path.join(
        os.tmpdir(), `tricache-snapshot-v3-${encodeNamespaceSegment(ns)}.msgpack`),
      snapshotMaxAgeMs:         options.snapshotMaxAgeMs ?? DEFAULT_SNAPSHOT_MAX_AGE,
      invalidationBackplane:    options.invalidationBackplane ?? true,
      awaitInvalidationBackplane: options.awaitInvalidationBackplane ?? false,
      rejectCachedReadsOnInvalidationLoss: options.rejectCachedReadsOnInvalidationLoss ?? false,
      lockFailClosed:           options.lockFailClosed ?? false,
      oomProtection:            options.oomProtection      ?? true,
      oomHeapThreshold:         options.oomHeapThreshold   ?? 0.85,
      oomCheckIntervalMs:       options.oomCheckIntervalMs ?? 10_000,
      oomEvictPercent:          options.oomEvictPercent    ?? 0.20,
      onMetrics:                options.onMetrics,
      metricsIntervalMs:        options.metricsIntervalMs  ?? 60_000,
      staleIfError:             options.staleIfError       ?? 0,
      l2WriteMode:              options.l2WriteMode        ?? 'read-write',
      instanceName:             options.instanceName       ?? '',
      l1EvictionWatermark:      Math.min(Math.max(options.l1EvictionWatermark ?? 0.9, 0), 1),
      ttlJitterFactor:          Math.min(Math.max(options.ttlJitterFactor ?? 0, 0), 1),
      tracer:                   options.tracer,
      meter:                    options.meter,
      notFoundTtl:              options.notFoundTtl ?? 0,
      warmKeys:                 options.warmKeys,
      onHit:                    options.onHit,
      onMiss:                   options.onMiss,
      frozen:                   options.frozen ?? false,
      adaptiveTtl:              options.adaptiveTtl ?? false,
      adaptiveTtlMinMs:         (options.adaptiveTtlMin ?? 10)     * 1_000,
      adaptiveTtlMaxMs:         (options.adaptiveTtlMax ?? 86_400) * 1_000,
      adaptiveTtlMultiplier:    options.adaptiveTtlMultiplier ?? 20,
      workerThreads:            options.workerThreads       ?? false,
      workerThresholdBytes:     options.workerThresholdBytes ?? 131_072, // 128 KB
      workerPoolSize:           options.workerPoolSize       ?? 0,       // 0 = auto (min(4, cpus))
      backplaneMaxStalenessMs:  options.backplaneMaxStalenessMs ?? 5_000,
      disableDisk:              options.disableDisk ?? false,
      redisClusterNodes:        options.redisClusterNodes,
      redisSentinel:            options.redisSentinel,
      redisProtocol:            options.redisProtocol,
      useShardedPubSub:         options.useShardedPubSub ?? false,
      compression:              options.compression ?? 'zstd',
      customCompressor:         options.customCompressor,
      compressionThresholdBytes: options.compressionThresholdBytes ?? 1024,
      strictSingleton:          options.strictSingleton ?? false,
      failClosed:               options.failClosed ?? false,
      tagStrategy:              options.tagStrategy ?? 'set',
      tagVersionTtlMs:          options.tagVersionTtlMs ?? 5_000,
      hierarchicalTags:         options.hierarchicalTags ?? false,
      tagHierarchyDelimiter:    options.tagHierarchyDelimiter ?? ':',
      cloneStrategy:            options.cloneStrategy ?? 'none',
      backplaneMode:            options.backplaneMode ?? 'pubsub',
      backplaneStreamMaxLen:    options.backplaneStreamMaxLen ?? 10_000,
      backplaneStreamBlockMs:   options.backplaneStreamBlockMs ?? 2_000,
      backplaneStreamKey:       options.backplaneStreamKey,
      serializeToJSON:          options.serializeToJSON ?? true,
      remoteSnapshot:           options.remoteSnapshot,
      crossRegion:              options.crossRegion,
      redisClient:              options.redisClient,
      redisSubClient:           options.redisSubClient,
      diskMaxConcurrentWrites:  options.diskMaxConcurrentWrites,
      diskMaxPendingWrites:     options.diskMaxPendingWrites,
      diskWriteTimeoutMs:       options.diskWriteTimeoutMs,
      diskCircuitBreakerThreshold: options.diskCircuitBreakerThreshold,
      diskCircuitBreakerCooldownMs: options.diskCircuitBreakerCooldownMs,
      redisCommandTimeoutMs:    options.redisCommandTimeoutMs,
      clockSkewToleranceMs:     Number.isFinite(options.clockSkewToleranceMs)
        ? Math.max(0, options.clockSkewToleranceMs as number)
        : 250,
      l1AdmissionPolicy:        options.l1AdmissionPolicy,
      diskLatencyWatchdog:      options.diskLatencyWatchdog ?? true,
      diskLatencyBypassRatio:   options.diskLatencyBypassRatio ?? 1.5,
      diskLatencyBypassMinMs:   options.diskLatencyBypassMinMs ?? 10,
      diskLatencyBypassCooldownMs: options.diskLatencyBypassCooldownMs ?? 30_000,
      failReadinessOnDegraded:  options.failReadinessOnDegraded ?? false,
      autoPipeline:             options.autoPipeline ?? true,
      maxPipelineBatchSize:     options.maxPipelineBatchSize ?? 100,
      enableIpc:                options.enableIpc ?? false,
      ipcSocketPath:            options.ipcSocketPath,
    };

    this.codec = new CacheCodec({
      useToJSON:  this.opts.serializeToJSON,
      useRecords: true,
      moreTypes:  true,
    });

    // Circuit breaker for L2 Redis
    const cbThreshold  = options.l2CircuitBreakerThreshold  ?? 5;
    const cbCooldownMs = options.l2CircuitBreakerCooldownMs ?? 30_000;
    this.cb = new L2CircuitBreaker(cbThreshold, cbCooldownMs);

    // Adaptive TTL latency tracker (only allocated when the feature is enabled)
    if (this.opts.adaptiveTtl) {
      const samples = options.adaptiveTtlSamples ?? 32;
      const maxKeys = options.adaptiveTtlMaxKeys ?? 5_000;
      this.latencyTracker = new LatencyTracker(samples, maxKeys);
    }

    // ── Fix 3: Serverless / ephemeral-disk detection ──────────────────────────
    // Resolve disk-disabled flag: explicit option wins; else auto-detect runtime.
    let diskDisabled = this.opts.disableDisk;
    if (options.disableDisk === undefined) {
      const serverless = detectServerlessRuntime();
      if (serverless !== null) {
        diskDisabled = true;
        logger.warn('tricache: disk tier auto-disabled (ephemeral filesystem detected)', {
          runtime: serverless,
          hint:    'Set disableDisk: false to override, or disableDisk: true to silence this warning',
        });
      }
    } else if (diskDisabled) {
      logger.info('tricache: disk tier explicitly disabled (disableDisk: true)');
    }
    this._diskDisabled = diskDisabled;

    this._singletonConfig = captureConfiguration({
      ...options, ...this.opts,
      disableDisk: diskDisabled, disableRedis: this.opts.disableRedis,
      forbiddenSnapshotPrefixes: rawForbidden,
      encryptionMode: options.encryptionMode ?? 'aes-256-gcm',
      strictKeyValidation: options.strictKeyValidation ?? true,
      allowLegacyPlaintextRead: options.allowLegacyPlaintextRead ?? false,
      l1AdmissionPolicy: options.l1AdmissionPolicy ?? 'adaptive',
      l2CircuitBreakerThreshold: cbThreshold, l2CircuitBreakerCooldownMs: cbCooldownMs,
      adaptiveTtlMin: this.opts.adaptiveTtlMinMs / 1000,
      adaptiveTtlMax: this.opts.adaptiveTtlMaxMs / 1000,
      adaptiveTtlSamples: options.adaptiveTtlSamples ?? 32,
      adaptiveTtlMaxKeys: options.adaptiveTtlMaxKeys ?? 5_000,
      redisProtocol: options.redisProtocol ?? 3,
      redisCommandTimeoutMs: options.redisCommandTimeoutMs ?? 2500,
      diskMaxConcurrentWrites: options.diskMaxConcurrentWrites ?? Math.min(4, Math.max(1, Math.floor((os.availableParallelism?.() ?? 4) / 4))),
      diskMaxPendingWrites: options.diskMaxPendingWrites ?? 512,
      diskWriteTimeoutMs: options.diskWriteTimeoutMs ?? 500,
      diskCircuitBreakerThreshold: options.diskCircuitBreakerThreshold ?? 5,
      diskCircuitBreakerCooldownMs: options.diskCircuitBreakerCooldownMs ?? 5000,
    });

    // L1.5 disk tier (always constructed for metrics shape; ops are no-ops when disabled)
    this.disk = new DiskTier({
      dir:               this.opts.diskCacheDir,
      maxBytes:          this.opts.diskMaxBytes,
      entryMaxBytes:     this.opts.diskEntryMaxBytes,
      forbiddenPrefixes: forbiddenPrefixes,
      encryption:       this.enc.isEnabled ? this.enc : null,
      compression:      this.opts.compression,
      compressionThresholdBytes: this.opts.compressionThresholdBytes,
      logger,
      codec:            this.codec,
      diskMaxConcurrentWrites:      this.opts.diskMaxConcurrentWrites,
      diskMaxPendingWrites:         this.opts.diskMaxPendingWrites,
      diskWriteTimeoutMs:           this.opts.diskWriteTimeoutMs,
      diskCircuitBreakerThreshold:  this.opts.diskCircuitBreakerThreshold,
      diskCircuitBreakerCooldownMs: this.opts.diskCircuitBreakerCooldownMs,
    });

    this._namespace     = ns;
    this._namespacePrefix = namespacePrefix;
    this._dataPrefix = dataPrefix;
    this._tagSetPrefix = namespaceDomainPrefix(ns, 'tag-set');
    this._tagVersionPrefix = namespaceDomainPrefix(ns, 'tag-version');
    this._lockPrefix = namespaceDomainPrefix(ns, 'lock');
    this.prefixLen      = this._dataPrefix.length;
    // disableRedis takes unconditional precedence; otherwise, L2 is active when
    // at least one of host / cluster nodes / sentinel is configured.
    this._redisDisabled = this.opts.disableRedis
      || (!this.opts.redisClient && !this.opts.redisHost && !this.opts.redisClusterNodes?.length && !this.opts.redisSentinel);

    this.watchdog = new TierLatencyWatchdog({
      enabled: options.diskLatencyWatchdog ?? true,
      minDiskBypassMs: options.diskLatencyBypassMinMs ?? 10,
      bypassRatio: options.diskLatencyBypassRatio ?? 1.5,
      cooldownMs: options.diskLatencyBypassCooldownMs ?? 30_000,
      redisCutoffMs: 15,
      redisRecoveryFloorMs: 10,
      minSamples: 16,
      disableRedis: this._redisDisabled,
    });

    // L1 in-memory cache
    this.l1 = new SmartMemoryCache({
      maxBytes:   this.opts.l1MaxBytes,
      maxEntries: this.opts.l1MaxEntries,
      categories: this.opts.categoryLimits,
      keyPrefixLength: this.prefixLen,
      evictionWatermark: this.opts.l1EvictionWatermark,
      admissionPolicy: this.opts.l1AdmissionPolicy,
      codec:      this.codec,
      diskSpill: (key: string, entry: SmartCacheEntry) => {
        if (this._diskDisabled || this._suppressSpills || !this._cachedReadAllowed()) return;
        if (this._pendingSpillCount >= (this.opts.diskMaxPendingWrites ?? 512)) return;
        const epoch = this._getKeyMutationEpoch(key);
        const spill = { key, revision: entry.revision, cancelled: false };
        this._pendingSpills.add(spill);
        this._pendingSpillCount++;
        // Defer disk.save() entirely to the next event-loop tick so the synchronous
        // preamble inside save() (SHA-256 keyToPath + msgpackr pack) does not block
        // the l1.set() → smartEvict → diskSpill call chain.  Mirrors what the
        // backplane handler already does for remote invalidations.
        setImmediate(() => {
          this._pendingSpillCount--;
          this._pendingSpills.delete(spill);
          if (!spill.cancelled && !this._destroyed && this._cachedReadAllowed() && this._getKeyMutationEpoch(key) === epoch) {
            if (this._strictInvalidationReadProtectionEnabled()) {
              if (!entry.revision) return;
              this._protectedSpillRevisions.delete(key);
              if (this._protectedSpillRevisions.size >= 50_000) {
                this._protectedSpillRevisions.delete(this._protectedSpillRevisions.keys().next().value!);
              }
              this._protectedSpillRevisions.set(key, entry.revision);
            }
            void this.disk.save(key, entry as unknown as DiskCacheEntry);
          }
        });
      },
      onEviction: (key: string, reason: EvictionReason) => {
        this._handleL1Eviction(key, reason);
        try { void Promise.resolve(options.onEviction?.(key, reason)).catch(() => {}); } catch { /* observers cannot break eviction */ }
      },
      logger,
    });

    // Load snapshot once per process
    if (this._strictInvalidationReadProtectionEnabled() && !this._diskDisabled) this.disk.clear();
    if (!this.snapshotLoaded) {
      this.snapshotLoaded = true;
      if (!this._diskDisabled) this.loadSnapshot(); // Fix 3: skip in ephemeral environments
    }

    // Graceful shutdown: persist L1 to disk via centralized ProcessTerminationBus.
    // The library must NEVER call process.exit() — that decision belongs to the host application.
    this._shutdownHandler = () => {
      this._triggerShutdown();
    };
    ProcessTerminationBus.register(this);

    // ── Fix 1: Worker thread pool for off-main-thread AES-GCM & Compression ──
    if (this.opts.workerThreads) {
      try {
        const encRef = this.enc.toWorkerInit();
        this._workerPool = new WorkerPool({
          keyBase64:     encRef.keyBase64,
          mode:          encRef.mode as never,
          prevKeyBase64: encRef.prevKeyBase64,
          prevMode:      encRef.prevMode as never,
          allowLegacyPlaintextRead: encRef.allowLegacyPlaintextRead,
          compression:   this.opts.compression,
          compressionThresholdBytes: this.opts.compressionThresholdBytes,
          size:          this.opts.workerPoolSize || undefined,
          maxPendingTasks: options.workerMaxPendingTasks,
          maxPendingBytes: this.opts.workerMaxPendingBytes,
        });
        if (this._workerPool.isAvailable) {
          logger.info('tricache: worker-thread encryption pool active', {
            threshold: `${this.opts.workerThresholdBytes / 1024} KB`,
          });
        } else {
          this._workerPool = null;
          logger.warn('tricache: worker-thread pool requested but unavailable; using main-thread crypto');
        }
      } catch {
        this._workerPool = null;
        logger.warn('tricache: worker-thread pool init failed; using main-thread crypto');
      }
    }

    // Periodic L1 cleanup (5 min): expires stale entries and rebalances frequency counters.
    // Disk cleanup is handled entirely by the janitor below — purgeExpired() is NOT called
    // here to avoid a synchronous O(fileCount) event-loop stall at scale.
    this.cleanupInterval = setInterval(() => {
      const cleaned = this.l1.cleanup();
      this._sweepExpiredMetadata();
      if (cleaned > 0) this.logger.debug('Periodic L1 cleanup', { cleaned });
    }, 5 * 60 * 1000);
    if (this.cleanupInterval.unref) this.cleanupInterval.unref(); // don't block process exit

    // Disk janitor (Fix 3: skip when disk is disabled)
    if (!this._diskDisabled) {
      this.diskJanitorInterval = setInterval(() => {
        const purged = this.disk.purgeNextBucket();
        if (purged > 0) this.logger.debug('Disk janitor tick', { purged });
      }, 30_000);
      if (this.diskJanitorInterval.unref) this.diskJanitorInterval.unref();
    }

    // OOM protection: evict coldest L1 entries when heap or container RSS pressure rises
    if (this.opts.oomProtection) {
      this.oomInterval = setInterval(() => {
        this._runOomCheck();
      }, this.opts.oomCheckIntervalMs);
      if (this.oomInterval.unref) this.oomInterval.unref();
    }

    // Metrics callback
    if (this.opts.onMetrics && this.opts.metricsIntervalMs > 0) {
      this.metricsInterval = setInterval(() => {
        try { void Promise.resolve(this.opts.onMetrics!(this.metrics())).catch(() => {}); } catch { /* never crash process */ }
      }, this.opts.metricsIntervalMs);
      if (this.metricsInterval.unref) this.metricsInterval.unref();
    }

    // Periodic remote snapshot upload (if configured)
    if (this.opts.remoteSnapshot?.intervalMs && this.opts.remoteSnapshot.intervalMs > 0) {
      this.remoteSnapshotInterval = setInterval(() => {
        void this.writeRemoteSnapshot();
      }, this.opts.remoteSnapshot.intervalMs);
      if (this.remoteSnapshotInterval.unref) this.remoteSnapshotInterval.unref();
    }

    // Backplane: assign instance ID + channel + streamKey, then subscribe
    this.instanceId         = crypto.randomBytes(8).toString('hex');
    this.backplaneChannel   = namespaceBackplaneChannel(ns);
    this.backplaneStreamKey = namespaceStreamKey(ns, options.backplaneStreamKey);
    const startBackplane = () => withDeadline(this.initBackplane(), this.opts.redisCommandTimeoutMs ?? 2500, 'Backplane initialization')
      .catch(error => {
        if (this._destroyed) return;
        this._setBackplaneUnavailable('initialization_failed');
        this.logger.warn('Backplane initialization failed; continuing with local degradation', { error: (error as Error).message });
      });

    // Auto-warm from remote snapshot or L2 if configured; ready() waits for completion.
    const startupPromises: Promise<void>[] = [];
    if (this.opts.compression === 'zstd') {
      startupPromises.push(initZstd().then(() => undefined));
    }
    if (this.opts.remoteSnapshot) {
      startupPromises.push(this.loadRemoteSnapshot().then(() => undefined));
    }
    if (this.opts.warmKeys && !this._strictInvalidationReadProtectionEnabled()) {
      startupPromises.push(this.warmFromL2(this.opts.warmKeys).then(() => undefined));
    }
    // Hydrate before replaying a snapshot's stream cursor; otherwise replay could
    // run first and a late snapshot download could restore already-invalidated data.
    const backplaneReady = this.opts.remoteSnapshot || this.opts.warmKeys
      ? Promise.all(startupPromises).then(startBackplane) : startBackplane();
    this._readyPromise = Promise.all([...startupPromises, backplaneReady]).then(async () => {
      if (this.opts.warmKeys && this._strictInvalidationReadProtectionEnabled() && this._cachedReadAllowed()) {
        await this.warmFromL2(this.opts.warmKeys);
      }
    });

    // Native OpenTelemetry metrics integration
    if (this.opts.meter) {
      this._initOtelMetrics(this.opts.meter);
      const otel = this._otelMetrics;
      const nsAttr = this._namespace ? { namespace: this._namespace } : undefined;
      const targetCounters = this.counters;

      this.counters = new Proxy(targetCounters, {
        set(target, prop, value, receiver) {
          const oldVal = (target as any)[prop];
          const ok = Reflect.set(target, prop, value, receiver);
          if (typeof prop === 'string' && typeof value === 'number' && typeof oldVal === 'number') {
            const diff = value - oldVal;
            if (diff > 0 && otel[prop]) {
              try { otel[prop]!.add(diff, nsAttr); } catch { /* Telemetry must never fail a cache operation. */ }
            }
          }
          return ok;
        },
      });
    }

    // Local IPC telemetry server (Unix domain socket or Windows named pipe)
    if (this.opts.enableIpc) {
      this._ipcServer = new IpcTelemetryServer(this, this.opts.ipcSocketPath);
      this._ipcServer.start().catch((err) => {
        this.logger.warn('Failed to start IPC telemetry server', { error: (err as Error).message });
      });
    }
  }

  // ── Singleton factory & Presets ───────────────────────────────────────────

  /**
   * Pre-configured production presets tailored for specific deployment environments.
   *
   * - `'nextjs'`: W-TinyLFU, zero-copy cloneStrategy: 'none' (React 19 RSC stream optimized),
   *               generational tags, and Redis stream backplane.
   * - `'microservice'`: High-throughput Node.js microservice with W-TinyLFU, Streams backplane,
   *                     TTL jitter, and L2 circuit breaking.
   * - `'serverless'`: Stateless Lambda / Cloud Run isolate with memory-only L1, fast timeouts,
   *                   and Pub/Sub backplane.
   * - `'enterprise-hardened'`: Zero-trust production setup with generational tagging, Streams backplane,
   *                            fail-closed rate-limits, strict singleton assertions, and 80% OOM guard.
   *
   * @param type The preset identifier ('nextjs' | 'microservice' | 'serverless' | 'enterprise-hardened')
   * @param overrides Optional configuration overrides merged deeply over preset defaults
   * @returns Singleton CacheService instance configured according to the preset
   */
  static preset(type: CachePresetType, overrides?: Partial<CacheOptions>): CacheService {
    const PRESETS: Record<CachePresetType, CacheOptions> = {
      'nextjs': {
        l1AdmissionPolicy: 'wtinylfu',
        cloneStrategy: 'none',
        tagStrategy: 'generational',
        tagVersionTtlMs: 2_000,
        backplaneMode: 'stream',
        staleIfError: 300,
        compression: 'none',
      },
      'microservice': {
        l1AdmissionPolicy: 'wtinylfu',
        backplaneMode: 'stream',
        ttlJitterFactor: 0.15,
        l2CircuitBreakerThreshold: 5,
        l2CircuitBreakerCooldownMs: 15_000,
      },
      'serverless': {
        disableDisk: true,
        l1AdmissionPolicy: 'wtinylfu',
        backplaneMode: 'pubsub',
        redisCommandTimeoutMs: 1_000,
      },
      'enterprise-hardened': {
        l1AdmissionPolicy: 'wtinylfu',
        tagStrategy: 'generational',
        backplaneMode: 'stream',
        strictSingleton: true,
        strictKeyValidation: true,
        lockFailClosed: true,
        failClosed: true,
        oomProtection: true,
        oomHeapThreshold: 0.80,
      },
    };

    const base = PRESETS[type];
    if (!base) {
      throw new Error(`tricache: unknown preset '${type}'. Supported presets: 'nextjs', 'microservice', 'serverless', 'enterprise-hardened'`);
    }

    const merged = deepMergeOptions(base, overrides);
    return CacheService.create(merged);
  }

  /**
   * Get (or create) the process-level singleton CacheService instance.
   *
   * Options are only applied on first call — subsequent calls return the
   * existing instance regardless of options passed. When the new options differ
   * from what the existing singleton was built with, this is a silent no-op by
   * default; set `strictSingleton: true` to throw instead, or watch the
   * `singletonDivergences` metric for detection.
   *
   * When `namespace` is set the singleton is keyed by namespace, so two calls
   * with different namespaces return independent instances.
   */
  static create(options?: CacheOptions): CacheService {
    const g   = globalThis as Record<string, unknown>;
    const key = CacheService.globalKey(options);
    if (!g[key]) {
      g[key] = new CacheService(options);
      return g[key] as CacheService;
    }

    // Singleton already exists for this namespace — detect & surface divergence.
    const existing = g[key] as CacheService;
    const diff = CacheService.optionsDiff(options ?? {}, existing._singletonConfig);
    if (diff.length > 0) {
      existing.bumpSingletonDivergence();
      const msg = `tricache: singleton already initialised for namespace '${existing.options.namespace || '(default)'}' — ignoring divergent options: ${diff.join(', ')}`;
      if (existing.options.strictSingleton) {
        throw new Error(`strictSingleton: ${msg}`);
      }
      (existing.options.logger ?? consoleLogger).warn(msg, { divergentOptions: diff });
    }
    return existing;
  }

  /**
   * Keys that, if set differently on a later `create()` call, represent a
   * meaningful configuration divergence worth flagging (security/correctness
   * relevant — not cosmetic, e.g. log level).
   */
  /** Returns the names of options that differ between `a` and the live `b`. */
  private static optionsDiff(a: CacheOptions, b: Record<string, unknown>): string[] {
    const out: string[] = [];
    for (const k of Object.keys(a) as Array<keyof CacheOptions>) {
      let av = a[k];
      const bv = (b as Record<string, unknown>)[k as string];
      // Treat undefined (not passed) as "no opinion" — only flag explicit conflicts.
      if (av === undefined) continue;
      if (k === 'namespace' && typeof av === 'string') av = av.trim();
      if (!sameConfiguration(av, bv, k)) out.push(String(k));
    }
    return out;
  }

  /** Increment the singleton-divergence counter (surfaced in `metrics()`). */
  bumpSingletonDivergence(): void {
    this.counters.singletonDivergences++;
  }

  /** Sanitized diagnostic view; retain the original options/adapters to reuse configuration. */
  get options(): CacheOptions {
    const o = this.opts;
    return {
      namespace:           o.namespace,
      logger:              { debug: o.logger.debug.bind(o.logger), info: o.logger.info.bind(o.logger), warn: o.logger.warn.bind(o.logger), error: o.logger.error.bind(o.logger) },
      l1MaxBytes:          o.l1MaxBytes,
      l1MaxEntries:        o.l1MaxEntries,
      maxConcurrentFetches: o.maxConcurrentFetches,
      maxBackgroundRefreshes: o.maxBackgroundRefreshes,
      originCapacityLimiter: o.originCapacityLimiter,
      maxDependencyEdges: o.maxDependencyEdges,
      workerMaxPendingTasks: o.workerMaxPendingTasks,
      workerMaxPendingBytes: o.workerMaxPendingBytes,
      redisHost:           o.redisHost,
      redisPort:           o.redisPort,
      redisTls:            o.redisTls,
      disableRedis:        this._redisDisabled,
      redisClusterNodes:   o.redisClusterNodes,
      redisSentinel:       o.redisSentinel,
      // Never surface key material through diagnostics — a JSON.stringify of
      // this object previously leaked the raw encryption key.
      encryptionKey:       o.encryptionKey ? '[REDACTED]' : undefined,
      encryptionMode:      o.encryptionMode,
      l2WriteMode:         o.l2WriteMode,
      instanceName:        o.instanceName,
      frozen:              o.frozen,
      adaptiveTtl:         o.adaptiveTtl,
      invalidationBackplane: o.invalidationBackplane,
      awaitInvalidationBackplane: o.awaitInvalidationBackplane,
      lockFailClosed:      o.lockFailClosed,
      strictSingleton:     o.strictSingleton,
      // Nonsecret timing configuration. Framework adapters read the effective
      // value here instead of re-deriving defaults from their own inputs.
      clockSkewToleranceMs: o.clockSkewToleranceMs,
      remoteSnapshot:      redactDiagnostics(o.remoteSnapshot),
      crossRegion:         redactDiagnostics(o.crossRegion),
    } as CacheOptions;
  }

  /**
   * Async factory — accepts a Promise that resolves to CacheOptions.
   * Useful when config is fetched from a secret store at startup.
   *
   * @example
   * const cache = await CacheService.createAsync(fetchSecrets());
   */
  static async createAsync(options: Promise<CacheOptions> | CacheOptions): Promise<CacheService> {
    const resolved = await options;
    return CacheService.create(resolved);
  }

  /** Replace the singleton (useful in tests). */
  static reset(options?: CacheOptions): CacheService {
    const g   = globalThis as Record<string, unknown>;
    const key = CacheService.globalKey(options);
    const existing = g[key] as CacheService | undefined;
    if (existing) existing.destroy();
    g[key] = new CacheService(options);
    return g[key] as CacheService;
  }

  /** Derive the globalThis key for a given set of options. */
  private static globalKey(options?: { namespace?: string }): string {
    const ns = options?.namespace?.trim() ?? '';
    return namespaceSingletonKey(ns);
  }

  // ── Redis connection ──────────────────────────────────────────────────────

  /**
   * Encode the namespace, data domain, and raw key as an unambiguous v3 key.
   *
   * Callers always receive and provide logical keys in the public API.
   */
  private nk(key: string): string {
    return `${this._dataPrefix}${key}`;
  }

  private tagIndexKey(tag: string): string {
    return `${this._tagSetPrefix}${tag}`;
  }

  private tagIndexPrefix(): string {
    return this._tagSetPrefix;
  }

  private tagVersionKey(tag: string): string {
    return `${this._tagVersionPrefix}${tag}`;
  }

  private tagVersionPrefix(): string {
    return this._tagVersionPrefix;
  }

  private lockKey(key: string): string {
    return `${this._lockPrefix}${key}`;
  }

  private undk(key: string): string {
    return key.startsWith(this._dataPrefix) ? key.slice(this._dataPrefix.length) : key;
  }

  /**
   * Validate a snapshot write timestamp before age/skew arithmetic.
   *
   * NaN and non-numeric values previously made every comparison false, so a
   * malformed timestamp skipped both the future-skew and maximum-age gates.
   * Missing or invalid values are rejected outright rather than treated as 0.
   */
  private _snapshotWrittenAt(value: unknown, label: string): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      this.logger.warn(`${label} rejected: writtenAt is not a finite non-negative number`, {
        writtenAtType: typeof value,
      });
      return null;
    }
    return value;
  }

  /** Apply TTL jitter: multiply ttlMs by (1 ± jitterFactor). */
  private _jitterTtl(ttlMs: number): number {
    const j = this.opts.ttlJitterFactor;
    if (j === 0) return ttlMs;
    const rand = (crypto.randomInt(0, 100_000) / 50_000) - 1; // uniform [-1.0, +1.0)
    return Math.round(ttlMs * (1 + rand * j));
  }

  /** Shared no-op span for the common case where no tracer is configured.
   *  Using a singleton avoids allocating a fresh object literal on every get/set/delete call. */
  private static readonly _nullSpan: ICacheSpan = {
    setAttribute() { return this; },
    setStatus()    { return this; },
    recordException() { return this; },
    end()          {},
  };

  /** Start an OTEL-compatible span if a tracer is configured. Returns a no-op span otherwise. */
  private _startSpan(name: string, links?: ICacheSpanLink[]): ICacheSpan {
    if (this.opts.tracer) {
      const span = this.opts.tracer.startSpan(name, links?.length ? { links } : undefined);
      if (this.opts.namespace) {
        span.setAttribute('cache.namespace', this.opts.namespace);
      }
      return span;
    }
    return CacheService._nullSpan;
  }

  private createDedicatedRedisClient(): AnyRedisClient {
    if (this._preparedBackplaneClient) return this._preparedBackplaneClient;
    if (this.opts.redisSubClient) {
      return this.opts.redisSubClient;
    }
    if (this.opts.redisClient && typeof this.opts.redisClient.duplicate === 'function') {
      return this.opts.redisClient.duplicate();
    }
    if (this.opts.redisClient && !this.opts.redisHost && !this.opts.redisClusterNodes?.length && !this.opts.redisSentinel) {
      throw new Error('Invalidation backplane requires redisSubClient or a driver supporting duplicate()');
    }
    if (this.opts.redisClusterNodes?.length) {
      return new RedisCluster(this.opts.redisClusterNodes, {
        redisOptions: {
          tls:                  this.opts.redisTls ? {} : undefined,
          connectTimeout:       10_000,
          commandTimeout:       Math.max(this.opts.redisCommandTimeoutMs ?? 2500, this.opts.backplaneStreamBlockMs + 500),
          maxRetriesPerRequest: null as unknown as number,
          ...(this.opts.redisProtocol && { protocol: this.opts.redisProtocol }),
        },
      });
    } else if (this.opts.redisSentinel) {
      return new RedisClient({
        sentinels:            this.opts.redisSentinel.sentinels,
        name:                 this.opts.redisSentinel.name,
        tls:                  this.opts.redisTls ? {} : undefined,
        connectTimeout:       10_000,
        commandTimeout:       Math.max(this.opts.redisCommandTimeoutMs ?? 2500, this.opts.backplaneStreamBlockMs + 500),
        lazyConnect:          true,
        maxRetriesPerRequest: null as unknown as number,
        enableAutoPipelining: false,
        retryStrategy:        (times: number) => Math.min(times * 50, 2_000),
        ...(this.opts.redisProtocol && { protocol: this.opts.redisProtocol }),
      });
    } else {
      return new RedisClient({
        host:                 this.opts.redisHost,
        port:                 this.opts.redisPort,
        tls:                  this.opts.redisTls ? {} : undefined,
        connectTimeout:       10_000,
        commandTimeout:       Math.max(this.opts.redisCommandTimeoutMs ?? 2500, this.opts.backplaneStreamBlockMs + 500),
        lazyConnect:          true,
        maxRetriesPerRequest: null as unknown as number,
        enableAutoPipelining: false,
        family:               4,
        retryStrategy:        (times: number) => Math.min(times * 50, 2_000),
        ...(this.opts.redisProtocol && { protocol: this.opts.redisProtocol }),
      });
    }
  }

  private _listenBackplane(client: AnyRedisClient, event: string, listener: (...args: any[]) => void): void {
    if (this._destroyed) return;
    client.on?.(event, listener);
    this._backplaneDisposers.push(() => client.removeListener?.(event, listener));
  }

  private _strictInvalidationReadProtectionEnabled(): boolean {
    return this.opts.rejectCachedReadsOnInvalidationLoss && this.opts.invalidationBackplane && !this._redisDisabled;
  }

  private _setBackplaneUnavailable(reason: string): void {
    if (this._destroyed && reason !== 'destroyed') return;
    const wasAvailable = this._backplaneAvailable;
    this._backplaneAvailable = false;
    this._backplaneUnavailableReason = reason;
    this._backplaneHeartbeat = null;
    if (this._backplaneUnavailableSince === null) {
      this._backplaneUnavailableSince = Date.now();
      this._backplaneStateSince = performance.now();
    }
    if (this._strictInvalidationReadProtectionEnabled() && wasAvailable) {
      this._invalidationReadEpoch++;
      this._flushLocalCacheAfterInvalidationRecovery();
    }
  }

  private _flushLocalCacheAfterInvalidationRecovery(): void {
    this._fenceInvalidation();
    for (const spill of this._pendingSpills) spill.cancelled = true;
    this._protectedSpillRevisions.clear();
    this._suppressSpills = true;
    try { this.l1.clear(); }
    finally { this._suppressSpills = false; }
    if (!this._diskDisabled) {
      try { this.disk.clear(); }
      catch (error) { this.logger.debug('Backplane recovery: disk cleanup failed', { error: (error as Error).message }); }
    }
    this.tagIndex.clear();
    this.keyTags.clear();
    this.tagVersions.clear();
    this._tagRefreshEpoch++;
    this._tagVersionRefreshes.clear();
    this._l1Counters.clear();
    this._clearDependencyMetadata();
    this._pendingDiskDeletes.clear();
    this._patternTombstones.length = 0;
    this._diskInvalidatedBefore = Date.now();
  }

  private _setBackplaneAvailable(): void {
    if (this._destroyed) return;
    if (this._strictInvalidationReadProtectionEnabled() && !this._backplaneAvailable) {
      this._flushLocalCacheAfterInvalidationRecovery();
    }
    this._backplaneAvailable = true;
    this._backplaneUnavailableReason = '';
    this._backplaneUnavailableSince = null;
    this._backplaneStateSince = performance.now();
  }

  private _rejectCachedRead(): never {
    this.counters.invalidationReadRejections++;
    throw new CacheInvalidationUnavailableError(
      this._backplaneUnavailableReason || 'read_crossed_invalidation_loss',
      this._backplaneUnavailableSince,
    );
  }

  private _ensureCachedReadAllowed(epoch?: number): void {
    if (!this._strictInvalidationReadProtectionEnabled()) return;
    if (!this._cachedReadAllowed(epoch)) this._rejectCachedRead();
  }

  /** Shared admission/commit/response fence. Health checks must also evaluate elapsed deadlines. */
  private _cachedReadAllowed(epoch?: number): boolean {
    if (!this._strictInvalidationReadProtectionEnabled()) return true;
    this._checkBackplaneDeadline();
    return !this._destroyed && this._backplaneAvailable && (epoch === undefined || epoch === this._invalidationReadEpoch);
  }

  private _checkBackplaneDeadline(): void {
    if (this._strictInvalidationReadProtectionEnabled() && this._backplaneAvailable &&
        performance.now() - this._lastBackplaneHeartbeatAt >= this.opts.backplaneMaxStalenessMs) {
      this._setBackplaneUnavailable('heartbeat_timeout');
    }
  }

  private _startBackplaneHeartbeat(): void {
    if (this._destroyed || !this._strictInvalidationReadProtectionEnabled() || this._backplaneHeartbeatInterval) return;
    const deadline = this.opts.backplaneMaxStalenessMs;
    const interval = Math.max(1, Math.min(1_000, Math.floor(deadline / 3)));
    this._backplaneHeartbeatInterval = setInterval(() => {
      if (this._destroyed) return;
      this._checkBackplaneDeadline();
      if (!this._backplaneSubscriptionReady) void this._retryBackplaneSubscription?.();
      void this._publishBackplaneHeartbeat();
    }, interval);
    if (this._backplaneHeartbeatInterval.unref) this._backplaneHeartbeatInterval.unref();
  }

  private async _publishBackplaneHeartbeat(): Promise<void> {
    if (this._destroyed || !this._strictInvalidationReadProtectionEnabled() || !this._backplaneSubscriptionReady || this._heartbeatPublishInFlight) return;
    const now = performance.now();
    if (this._backplaneHeartbeat && now - this._backplaneHeartbeat.sentAt < this.opts.backplaneMaxStalenessMs) return;
    const probe = { nonce: crypto.randomUUID(), epoch: this._invalidationReadEpoch, sentAt: now };
    this._backplaneHeartbeat = probe;
    this._heartbeatPublishInFlight = true;
    let probeToken: number | null = null;
    try {
      const client = await this.getRedis(token => { probeToken = token; });
      if (this._destroyed || this._backplaneHeartbeat !== probe) {
        this.cb.releaseProbe(probeToken);
        return;
      }
      if (this.opts.backplaneMode === 'stream') {
        await (client as any).xadd(this.backplaneStreamKey, 'MAXLEN', '~', String(this.opts.backplaneStreamMaxLen), '*',
          'op', 'heartbeat', 'key', '', 'src', this.instanceId, 'nonce', probe.nonce);
      } else {
        const payload = JSON.stringify({ op: 'heartbeat', key: '', src: this.instanceId, nonce: probe.nonce });
        const isClusterSharded = Boolean(this.opts.useShardedPubSub && this.opts.redisClusterNodes?.length);
        if (isClusterSharded && typeof (client as any).spublish === 'function') await (client as any).spublish(this.backplaneChannel, payload);
        else await client.publish(this.backplaneChannel, payload);
      }
      this.cb.onSuccess();
    } catch (error) {
      this.cb.onFailure(error);
      if (!this._destroyed && this._backplaneHeartbeat === probe) this._setBackplaneUnavailable('heartbeat_publish_failed');
      this.logger.debug('Backplane heartbeat failed', { error: (error as Error).message });
    } finally {
      this._heartbeatPublishInFlight = false;
    }
  }

  private _acceptBackplaneHeartbeat(src: unknown, nonce: unknown): void {
    if (!this._strictInvalidationReadProtectionEnabled() || this._destroyed || !this._backplaneSubscriptionReady) return;
    // Evaluate expiry before accepting a delayed callback after an event-loop pause.
    this._checkBackplaneDeadline();
    const probe = this._backplaneHeartbeat;
    if (src !== this.instanceId || !probe || nonce !== probe.nonce || probe.epoch !== this._invalidationReadEpoch ||
        performance.now() - probe.sentAt >= this.opts.backplaneMaxStalenessMs) return;
    this._backplaneHeartbeat = null;
    this._lastBackplaneHeartbeatAt = probe.sentAt;
    this._setBackplaneAvailable();
  }

  private _protectedConsumerDisconnected(reason: string): void {
    this._backplaneTransportEpoch++;
    this._backplaneSubscriptionReady = false;
    this._setBackplaneUnavailable(reason);
  }

  private async _initProtectedPubSub(sub: AnyRedisClient): Promise<void> {
    const sharded = Boolean(this.opts.useShardedPubSub && this.opts.redisClusterNodes?.length);
    let subscribing: Promise<void> | null = null;
    const subscribe = (): Promise<void> => {
      if (this._destroyed || this._backplaneSubscriptionReady) return Promise.resolve();
      if (subscribing) return subscribing;
      const epoch = this._backplaneTransportEpoch;
      const work = Promise.resolve().then(async () => {
        if (typeof sub.connect === 'function' && (sub.isOpen === false || sub.status === 'wait')) await sub.connect();
        if (this._destroyed || epoch !== this._backplaneTransportEpoch) return;
        if (sharded) await (sub as any).ssubscribe(this.backplaneChannel);
        else await sub.subscribe(this.backplaneChannel);
        if (this._destroyed || epoch !== this._backplaneTransportEpoch) return;
        this._backplaneSubscriptionReady = true;
        await this._publishBackplaneHeartbeat();
      }).catch(error => {
        if (!this._destroyed && epoch === this._backplaneTransportEpoch) this._setBackplaneUnavailable('subscription_failed');
        this.logger.debug('Backplane subscription failed', { error: (error as Error).message });
      }).finally(() => { if (subscribing === work) subscribing = null; });
      subscribing = work;
      return work;
    };
    for (const event of ['close', 'end', 'reconnecting']) {
      this._listenBackplane(sub, event, () => this._protectedConsumerDisconnected('subscriber_disconnected'));
    }
    this._listenBackplane(sub, 'error', () => this._protectedConsumerDisconnected('subscriber_error'));
    this._listenBackplane(sub, 'ready', () => {
      // A new ready event can precede automatic resubscription in Redis drivers.
      if (this._backplaneSubscriptionReady) this._protectedConsumerDisconnected('subscriber_reconnecting');
      void subscribe();
    });
    this._listenBackplane(sub, sharded ? 'smessage' : 'message', (channel: string, message: string) => {
      if (channel === this.backplaneChannel && this._backplaneSubscriptionReady && !this._destroyed) this._handleBackplaneMessage(message);
    });
    this._retryBackplaneSubscription = subscribe;
    this._startBackplaneHeartbeat();
    await subscribe();
  }

  private async initBackplane(): Promise<void> {
    if (this._destroyed || !this.opts.invalidationBackplane || this._redisDisabled) return;

    if (this.opts.backplaneMode === 'stream') {
      if (this.streamClient) return;
      await this._startStreamConsumer();
      return;
    }

    if (this.subClient) return;

    const sub = this.createDedicatedRedisClient();
    this.subClient = sub;
    if (this._strictInvalidationReadProtectionEnabled()) {
      await this._initProtectedPubSub(sub);
      return;
    }

    this._listenBackplane(sub, 'error', (e: Error) => {
      this._checkAndLogResp3Hint(e);
      this.logger.debug('Backplane subscriber error', { error: e.message });
    });

    // ── Staleness fence — track disconnect time ──────────────────────
    this._listenBackplane(sub, 'close', () => {
      this._setBackplaneUnavailable('subscriber_disconnected');
      if (this._subDisconnectedAt === null) {
        this._subDisconnectedAt = Date.now();
        this.logger.debug('Backplane: subscriber disconnected', { at: this._subDisconnectedAt });
      }
    });

    this._listenBackplane(sub, 'ready', () => {
      if (this._subDisconnectedAt !== null && this.opts.backplaneMaxStalenessMs > 0) {
        const gapMs = Date.now() - this._subDisconnectedAt;
        if (gapMs > this.opts.backplaneMaxStalenessMs) {
          const evicted = this.l1.evictSetBefore(this._subDisconnectedAt);
          this.logger.warn('Backplane: reconnect after gap — flushed potentially stale L1 entries', {
            gapMs, evicted,
            hint: 'Increase backplaneMaxStalenessMs or set to 0 to disable the fence',
          });
        }
        this._subDisconnectedAt = null;
      }
      this._setBackplaneAvailable();
    });

    const isClusterSharded = Boolean(this.opts.useShardedPubSub && this.opts.redisClusterNodes?.length);

    if (isClusterSharded) {
      this._listenBackplane(sub, 'smessage', (_channel: string, message: string) => {
        this._handleBackplaneMessage(message);
      });
      if (typeof sub.connect === 'function' && (sub.isOpen === false || sub.status === 'wait')) await sub.connect();
      await (sub as unknown as { ssubscribe: (c: string) => Promise<unknown> })
        .ssubscribe(this.backplaneChannel)
        .then(() => this.logger.info('Backplane: sharded subscribed', {
          channel: this.backplaneChannel, instanceId: this.instanceId,
        }));
    } else {
      this._listenBackplane(sub, 'message', (_channel: string, message: string) => {
        this._handleBackplaneMessage(message);
      });
      if (typeof sub.connect === 'function' && (sub.isOpen === false || sub.status === 'wait')) await sub.connect();
      if (this._destroyed) return;
      await sub.subscribe(this.backplaneChannel)
        .then(() => this.logger.info('Backplane: subscribed', {
          channel: this.backplaneChannel, instanceId: this.instanceId,
        }));
    }

    this._setBackplaneAvailable();
  }

  private _resetAfterStreamGap(): void {
    this.counters.streamGaps++;
    this._setBackplaneUnavailable('stream_gap');
    this._fenceInvalidation();
    this.l1.clear();
    this.tagIndex.clear();
    this.keyTags.clear();
    this.tagVersions.clear();
    this._clearDependencyMetadata();
    this._diskInvalidatedBefore = Math.max(this._diskInvalidatedBefore, Date.now());
    this._addPatternTombstone(this.nk('*'));
    this._lastStreamId = '0-0';
  }

  private async _startStreamConsumer(): Promise<void> {
    if (this._destroyed) return;
    const strict = this._strictInvalidationReadProtectionEnabled();
    let initialized = false;
    this._streamRecovering ||= this._lastStreamId !== '$' && this._lastStreamId !== '0-0';
    const sub = this.streamClient ?? this.createDedicatedRedisClient();
    this.streamClient = sub;
    if (typeof sub.xread !== 'function') throw new Error('backplaneMode: stream requires a driver supporting XREAD');

    if (typeof (sub as any).on === 'function') {
      this._listenBackplane(sub, 'error', (e: Error) => {
        if (strict) { initialized = false; this._protectedConsumerDisconnected('subscriber_error'); }
        this.logger.debug('Backplane stream consumer error', { error: e.message });
      });

      this._listenBackplane(sub, 'close', () => {
        if (strict) { initialized = false; this._protectedConsumerDisconnected('subscriber_disconnected'); }
        this._streamRecovering = true;
        if (!strict) this._setBackplaneUnavailable('subscriber_disconnected');
        if (this._subDisconnectedAt === null) {
          this._subDisconnectedAt = Date.now();
          this.logger.debug('Backplane stream: consumer disconnected', { at: this._subDisconnectedAt });
        }
      });

      if (strict) for (const event of ['end', 'reconnecting']) {
        this._listenBackplane(sub, event, () => {
          initialized = false;
          this._streamRecovering = true;
          this._protectedConsumerDisconnected('subscriber_disconnected');
        });
      }

      this._listenBackplane(sub, 'ready', () => {
        if (this._subDisconnectedAt !== null) {
          this.logger.debug('Backplane stream: consumer reconnected, resuming stream read', { lastId: this._lastStreamId });
          this._subDisconnectedAt = null;
        }
      });
    }

    const checkGap = async () => {
      if (this._lastStreamId === '$' || this._lastStreamId === '0-0' || typeof sub.xrange !== 'function') return;
      const first = await sub.xrange(this.backplaneStreamKey, '-', '+', 'COUNT', 1);
      const firstId = first?.[0]?.[0] as string | undefined;
      if (!firstId) { if (strict) this._resetAfterStreamGap(); return; }
      const [firstMs, firstSequence] = firstId.split('-').map(BigInt);
      const [lastMs, lastSequence] = this._lastStreamId.split('-').map(BigInt);
      if (firstMs > lastMs || (firstMs === lastMs && firstSequence > lastSequence)) {
        this._resetAfterStreamGap();
        return;
      }
      if (strict) {
        const latest = await sub.xrevrange(this.backplaneStreamKey, '+', '-', 'COUNT', 1);
        const [latestMs, latestSequence] = (latest?.[0]?.[0] ?? '0-0').split('-').map(BigInt);
        if (latestMs < lastMs || (latestMs === lastMs && latestSequence < lastSequence)) this._resetAfterStreamGap();
      }
    };
    const apply = (response: Array<[string, Array<[string, string[]]>]> | null) => {
      if (this._destroyed || !response) return;
      const heartbeats: Array<[unknown, unknown]> = [];
      if (this._streamRecovering && response.some(([, entries]) => entries.length > 0)) {
        this.counters.streamReplays++;
        this._streamRecovering = false;
      }
      for (const [, entries] of response) {
        for (const [id, fields] of entries) {
          this._lastStreamId = id;
          this.counters.streamEntriesReceived++;
          this._processStreamEntry(fields, (src, nonce) => heartbeats.push([src, nonce]));
        }
      }
      // Replay must finish applying the entire response before any proof reopens reads.
      for (const [src, nonce] of heartbeats) this._acceptBackplaneHeartbeat(src, nonce);
    };
    const initialize = async () => {
      const transportEpoch = this._backplaneTransportEpoch;
      if (typeof sub.connect === 'function' && (sub.isOpen === false || sub.status === 'wait')) await sub.connect();
      if (this._destroyed) return;
      if (this._lastStreamId === '$') {
        if (this._restoredSnapshot) this._resetAfterStreamGap(); // Legacy snapshot without a replay cursor.
        else if (typeof sub.xrevrange === 'function') {
          const latest = await sub.xrevrange(this.backplaneStreamKey, '+', '-', 'COUNT', 1);
          this._lastStreamId = latest?.[0]?.[0] ?? '0-0';
        } else this._lastStreamId = '0-0'; // Never repeatedly use the moving '$' cursor.
      }
      if (typeof sub.xrange === 'function') {
        await checkGap();
        const response = await sub.xread('STREAMS', this.backplaneStreamKey, this._lastStreamId);
        if (this._destroyed || (strict && transportEpoch !== this._backplaneTransportEpoch)) return;
        this._backplaneSubscriptionReady = true;
        apply(response);
      }
      initialized = true;
      if (strict) {
        this._backplaneSubscriptionReady = true;
        this._startBackplaneHeartbeat();
        void this._publishBackplaneHeartbeat();
      } else this._setBackplaneAvailable();
    };
    try { await initialize(); }
    catch (error) {
      if (this._destroyed) return;
      this._setBackplaneUnavailable('initialization_failed');
      this.logger.warn('Backplane stream initialization failed; retrying in consumer loop', { error: (error as Error).message });
    }

    // Continuous async worker loop
    const runLoop = async () => {
      while (!this._destroyed && !this._redisDisabled) {
        try {
          if (!initialized) await initialize();
          if (this._destroyed) break;
          if (!initialized) continue;
          const transportEpoch = this._backplaneTransportEpoch;
          await checkGap();
          const res = await (sub as any).xread(
            'BLOCK', this.opts.backplaneStreamBlockMs,
            'STREAMS', this.backplaneStreamKey, this._lastStreamId,
          ) as Array<[string, Array<[string, string[]]>]> | null;

          if (this._destroyed) break;
          if (strict) {
            if (transportEpoch !== this._backplaneTransportEpoch) continue;
            await checkGap();
            if (this._destroyed || transportEpoch !== this._backplaneTransportEpoch) continue;
          } else this._setBackplaneAvailable();

          if (res && res.length > 0) {
            apply(res);
            if (!strict) this._setBackplaneAvailable();
          } else {
            // Idle timeout without messages — yield briefly before next long-poll
            await new Promise(resolve => setTimeout(resolve, 10));
          }
        } catch (err) {
          if (this._destroyed) break;
          const msg = (err as Error).message ?? '';
          if (msg.includes('NOGROUP') || msg.includes('smaller than') || msg.includes('trimmed')) {
            this._resetAfterStreamGap();
          }
          if (strict) { initialized = false; this._protectedConsumerDisconnected('consumer_error'); }
          else this._setBackplaneUnavailable('consumer_error');
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      }
    };

    void runLoop();
  }

  /**
   * Validate + apply one XREAD stream entry. `fields` is the flat ioredis
   * shape [name, value, name, value, …]. Mirrors the schema rules of the
   * pubsub path (`_handleBackplaneMessage`): op must be a known operation,
   * key/src must be non-empty strings, tagVersion must parse to a finite
   * number. Invalid entries are logged and dropped — never applied.
   */
  /** @internal Exposed for testing. */
  _processStreamEntry(fields: string[], deferHeartbeat?: (src: unknown, nonce: unknown) => void): void {
    let op = '';
    let key = '';
    let src = '';
    let tagVersionRaw: string | undefined;
    let nonce: string | undefined;

    for (let i = 0; i + 1 < fields.length; i += 2) {
      const f = fields[i];
      const v = fields[i + 1];
      if (f === 'op') op = v;
      else if (f === 'key') key = v;
      else if (f === 'src') src = v;
      else if (f === 'tagVersion') tagVersionRaw = v;
      else if (f === 'nonce') nonce = v;
    }

    if (op === 'heartbeat') {
      if (deferHeartbeat) deferHeartbeat(src, nonce);
      else this._acceptBackplaneHeartbeat(src, nonce);
      return;
    }

    const validOp =
      op === 'del' ||
      op === 'del-glob' ||
      op === 'tag_incr' ||
      op === 'tag_pattern_incr' ||
      op === 'tag_pattern_del';
    if (!validOp || typeof key !== 'string' || !key || typeof src !== 'string' || !src ||
        ((op === 'del' || op === 'del-glob') && !key.startsWith(this._dataPrefix))) {
      this.logger.warn('Backplane: rejected invalid stream entry', {
        op: String(op).slice(0, 40),
        key: typeof key === 'string' ? key.slice(0, 100).replace(/[\r\n\t]/g, ' ') : String(key),
      });
      return;
    }

    // Reject partial numeric strings rather than truncating them with parseInt().
    const tagVersion = this._parseTagVersion(tagVersionRaw, key, 'stream entry');
    if (tagVersion === INVALID_TAG_VERSION) return;

    if (src === this.instanceId) {
      this.counters.invSkipped++;
      return;
    }

    this.counters.invReceived++;
    this._completeBackplaneCascade(this._applyInvalidationEvent(op, key, tagVersion));
  }

  private _applyInvalidationEvent(op: string, key: string, tagVersion?: number): DependencyCascade | undefined {
    if (op === 'del') {
      const cascade = this._cascadeDependencies(key);
      this._bumpKeyMutation(key);
      this.inflight.delete(key);
      this._invalidateDiskKey(key);
      this.l1.delete(key);
      this._removeKeyTags(key);
      this._removeKeyDependencies(key);
      this._l1Counters.delete(key);
      this.logger.debug('Backplane: invalidation applied', { op, key: key.slice(0, 60) });
      return cascade;
    } else if (op === 'del-glob') {
      const cascade = this._cascadeDependenciesForPattern(key);
      this._fenceInvalidation();
      this.l1.deletePattern(key);
      const pfx = key.endsWith('*') ? key.slice(0, -1) : key;
      for (const liveKey of this.l1.liveKeys()) {
        if (liveKey.startsWith(pfx)) {
          this._bumpKeyMutation(liveKey);
        }
      }
      for (const inflightKey of Array.from(this.inflight.keys())) {
        if (inflightKey.startsWith(pfx)) {
          this._bumpKeyMutation(inflightKey);
          this.inflight.delete(inflightKey);
        }
      }
      this._addPatternTombstone(key);
      this._removePatternFromIndices(key);
      if (key === this.nk('*')) {
        this.tagIndex.clear();
        this.keyTags.clear();
        this.tagVersions.clear();
        this._clearDependencyMetadata();
      }
      return cascade;
    } else if (op === 'tag_incr') {
      this._fenceInvalidation();
      const tag = key;
      const ver = typeof tagVersion === 'number' ? tagVersion : ((this.tagVersions.get(tag)?.version ?? 0) + 1);
      this._setLocalTagVersion(tag, ver, performance.now());
    } else if (op === 'tag_pattern_incr') {
      this._fenceInvalidation();
      const pattern = key;
      const now = performance.now();
      for (const [tag, info] of this.tagVersions) {
        if (matchesTagPattern(pattern, tag)) {
          this._setLocalTagVersion(tag, info.version + 1, now);
        }
      }
      this.l1.scan((k, entry) => {
        if (entry.tagVersions) {
          for (const tag of Object.keys(entry.tagVersions)) {
            if (matchesTagPattern(pattern, tag)) {
              this.l1.delete(k);
              this._bumpKeyMutation(k);
              break;
            }
          }
        }
      }, 0);
    } else if (op === 'tag_pattern_del') {
      this._fenceInvalidation();
      const pattern = key;
      const matchedTagKeys: string[] = [];
      const prefix = this.tagIndexPrefix();
      for (const [tagKey, members] of this.tagIndex) {
        const tag = tagKey.startsWith(prefix) ? tagKey.slice(prefix.length) : tagKey;
        if (matchesTagPattern(pattern, tag)) {
          matchedTagKeys.push(tagKey);
          for (const k of members) {
            this.l1.delete(k);
            this._bumpKeyMutation(k);
            this._invalidateDiskKey(k);
          }
        }
      }
      for (const tagKey of matchedTagKeys) {
        this.tagIndex.delete(tagKey);
      }
    }
    this.logger.debug('Backplane: invalidation applied', { op, key: key.slice(0, 60) });
  }

  /**
   * Parse an optional tag version from either transport.
   *
   * Pub/Sub previously forwarded any numeric value (including `1.5`) while
   * Streams rejected non-integers, so the two transports disagreed on the same
   * logical payload. Both now share this validation: absent means "no version",
   * and anything present must be a non-negative safe integer.
   */
  private _parseTagVersion(value: unknown, key: string, source: string): number | undefined | typeof INVALID_TAG_VERSION {
    if (value === undefined) return undefined;
    if (typeof value === 'string') {
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        this.logger.warn(`Backplane: rejected ${source} with non-numeric tagVersion`, { key });
        return INVALID_TAG_VERSION;
      }
      return parsed;
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      this.logger.warn(`Backplane: rejected ${source} with non-numeric tagVersion`, { key });
      return INVALID_TAG_VERSION;
    }
    return value;
  }

  /** @internal Exposed for testing. Applies a raw backplane JSON message to local state. */
  _handleBackplaneMessage(message: string): void {
    try {
      const msg = JSON.parse(message);
      if (msg?.op === 'heartbeat' && typeof msg.src === 'string') {
        this._acceptBackplaneHeartbeat(msg.src, msg.nonce);
        return;
      }
      if (
        !msg ||
        typeof msg !== 'object' ||
        Array.isArray(msg) ||
        typeof msg.src !== 'string' ||
        typeof msg.key !== 'string' ||
        ((msg.op === 'del' || msg.op === 'del-glob') && !msg.key.startsWith(this._dataPrefix)) ||
        (msg.op !== 'del' && msg.op !== 'del-glob' && msg.op !== 'tag_incr' && msg.op !== 'tag_pattern_incr' && msg.op !== 'tag_pattern_del')
      ) {
        this.logger.warn('Backplane: rejected invalid pubsub message format', {
          raw: typeof message === 'string' ? message.slice(0, 100).replace(/[\r\n\t]/g, ' ') : String(message),
        });
        return;
      }
      const tagVersion = this._parseTagVersion(msg.tagVersion, msg.key, 'pubsub message');
      if (tagVersion === INVALID_TAG_VERSION) return;
      if (msg.src === this.instanceId) {
        this.counters.invSkipped++;
        return; // own message — our L1 is already current
      }
      this.counters.invReceived++;
      this._completeBackplaneCascade(this._applyInvalidationEvent(msg.op, msg.key, tagVersion));
    } catch {
      this.logger.warn('Backplane: malformed message JSON parse failed');
    }
  }

  private async publishInvalidation(
    op: 'del' | 'del-glob' | 'tag_incr' | 'tag_pattern_incr' | 'tag_pattern_del',
    key: string,
    tagVersion?: number,
    isCrossRegionRelay = false,
    isExplicitInvalidation = false,
  ): Promise<void> {
    if (this.opts.l2WriteMode === 'read-only') return;
    if (!isCrossRegionRelay && this.opts.crossRegion) {
      const shouldBroadcast = isExplicitInvalidation || Boolean(this.opts.crossRegion.broadcastOnSet);
      if (shouldBroadcast) {
        if (this.opts.awaitInvalidationBackplane) {
          await this._broadcastCrossRegion(op, key, tagVersion);
        } else {
          void this._broadcastCrossRegion(op, key, tagVersion);
        }
      }
    }
    if (!this.opts.invalidationBackplane || this._redisDisabled) return;
    try {
      const client = await this.getRedis();

      if (this.opts.backplaneMode === 'stream') {
        const args: string[] = [
          this.backplaneStreamKey,
          'MAXLEN', '~', String(this.opts.backplaneStreamMaxLen),
          '*',
          'op', op,
          'key', key,
          'src', this.instanceId,
        ];
        if (typeof tagVersion === 'number') {
          args.push('tagVersion', String(tagVersion));
        }
        await (client as any).xadd(...args);
        this.cb.onSuccess();
        this.counters.invSent++;
        return;
      }

      const payload = JSON.stringify({ op, key, src: this.instanceId, tagVersion });
      const isClusterSharded = Boolean(this.opts.useShardedPubSub && this.opts.redisClusterNodes?.length);
      if (isClusterSharded && typeof (client as unknown as { spublish?: unknown }).spublish === 'function') {
        await (client as unknown as { spublish: (c: string, m: string) => Promise<unknown> }).spublish(
          this.backplaneChannel,
          payload,
        );
      } else {
        await client.publish(
          this.backplaneChannel,
          payload,
        );
      }
      this.cb.onSuccess();
      this.counters.invSent++;
    } catch (err) {
      this.cb.onFailure(err);
      this.logger.warn('Backplane invalidation publish failed', { op, key, error: (err as Error).message });
      if (this.opts.awaitInvalidationBackplane) {
        throw err;
      }
    }
  }

  private _markCrossRegionEventSeen(id: string): void {
    const maxDedup = this.opts.crossRegion?.dedupCacheSize ?? 10_000;
    if (this._seenCrossRegionEvents.size >= maxDedup) {
      const oldestKey = this._seenCrossRegionEvents.keys().next().value;
      if (oldestKey !== undefined) this._seenCrossRegionEvents.delete(oldestKey);
    }
    this._seenCrossRegionEvents.set(id, Date.now());
  }

  private _isCrossRegionEventSeen(id: string): boolean {
    return this._seenCrossRegionEvents.has(id);
  }

  private async _broadcastCrossRegion(
    op: 'del' | 'del-glob' | 'tag_incr' | 'tag_pattern_incr' | 'tag_pattern_del',
    key: string,
    tagVersion?: number,
  ): Promise<void> {
    const cr = this.opts.crossRegion;
    if (!cr) return;
    try {
      const eventId = crypto.randomUUID();
      this._markCrossRegionEventSeen(eventId);
      const event: CrossRegionInvalidationEvent = {
        id: eventId,
        originRegion: cr.currentRegion,
        originInstanceId: this.instanceId,
        op,
        key,
        tagVersion,
        timestamp: Date.now(),
        namespace: this._namespace,
      };
      await cr.relay.broadcast(event);
      this.counters.crossRegionSent++;
      this.logger.debug('Cross-region invalidation broadcast', { op, key, region: cr.currentRegion });
    } catch (err) {
      this.counters.crossRegionErrors++;
      this.logger.warn('Cross-region invalidation broadcast failed', { error: (err as Error).message });
      if (this.opts.awaitInvalidationBackplane) throw err;
    }
  }

  /**
   * Receives an invalidation event from another region (e.g. via HTTP webhook or broker subscriber).
   * Validates origin, deduplicates to prevent loops, applies locally to L1/disk,
   * and fans out to the local Redis backplane so all regional peers invalidate as well.
   *
   * Returns true if the event was accepted and applied, or false if ignored/deduplicated.
   */
  async receiveCrossRegionInvalidation(event: CrossRegionInvalidationEvent): Promise<boolean> {
    this._assertActive('receiveCrossRegionInvalidation');
    const cr = this.opts.crossRegion;
    if (!cr) return false;

    // Reject malformed event
    if (!isCrossRegionInvalidationEvent(event)) {
      this.counters.crossRegionErrors++;
      this.logger.warn('Cross-region: rejected invalid event payload');
      return false;
    }

    // Ignore events originating from our own region (prevents echo loops)
    if (event.originRegion === cr.currentRegion) {
      this.counters.crossRegionDeduplicated++;
      return false;
    }

    // Ignore duplicate event IDs (already processed)
    if (this._isCrossRegionEventSeen(event.id)) {
      this.counters.crossRegionDeduplicated++;
      return false;
    }

    // If namespaces don't match, ignore
    if ((event.namespace ?? '') !== this._namespace) {
      return false;
    }
    if ((event.op === 'del' || event.op === 'del-glob') && !event.key.startsWith(this._dataPrefix)) return false;
    this._markCrossRegionEventSeen(event.id);

    this.counters.crossRegionReceived++;

    const tagPrefix = this.tagIndexPrefix();
    const localTags = new Set([...this.tagVersions.keys(), ...[...this.tagIndex.keys()].map(key =>
      key.startsWith(tagPrefix) ? key.slice(tagPrefix.length) : key,
    )]);
    let version = event.tagVersion;
    if (event.op === 'tag_incr') version = Math.max((this.tagVersions.get(event.key)?.version ?? 0) + 1, version ?? 0);
    const cascade = this._applyInvalidationEvent(event.op, event.key, version);
    try {
      if (!this._redisDisabled && this.opts.l2WriteMode === 'read-write') {
        const client = await this.getRedis();
        if (event.op === 'del' || event.op === 'del-glob') {
          await this._deleteRedisKeys(client, event.op === 'del'
            ? [event.key, ...(cascade?.keys ?? [])] : await this._scanKeys(client, event.key));
        } else if (event.op === 'tag_incr') {
          version = Number(await client.eval(LUA_RECEIVE_TAG_VERSION, 1, this.tagVersionKey(event.key), String(version)));
          this._setLocalTagVersion(event.key, version);
        } else {
          const matched = await this._resolveMatchingTags(event.key, false);
          for (const tag of localTags) if (matchesTagPattern(event.key, tag)) matched.add(tag);
          for (const tag of matched) {
            if (event.op === 'tag_pattern_incr') {
              const floor = this.tagVersions.get(tag)?.version ?? 1;
              const next = Number(await client.eval(LUA_RECEIVE_TAG_VERSION, 1, this.tagVersionKey(tag), String(floor)));
              this._setLocalTagVersion(tag, next);
              await this.publishInvalidation('tag_incr', tag, next, true);
            } else {
              const tagKey = this.tagIndexKey(tag);
              const members = await client.smembers(tagKey) as string[];
              this._removeTagMembersLocal(members);
              await this._deleteRedisKeys(client, [...members, tagKey]);
              await Promise.all(members.map(key => this.publishInvalidation('del', key, undefined, true)));
            }
          }
        }
        this.cb.onSuccess();
      }
      if (event.op === 'del') {
        await this._publishKeyInvalidations([event.key, ...(cascade?.keys ?? [])], true);
      } else {
        await this.publishInvalidation(event.op, event.key, version, true);
      }
    } catch (error) {
      this._seenCrossRegionEvents.delete(event.id);
      this.counters.crossRegionErrors++;
      this.logger.warn('Cross-region regional invalidation failed', { error: (error as Error).message });
      if (this.opts.awaitInvalidationBackplane) throw error;
      return false;
    } finally {
      cascade?.finish();
    }

    this.logger.info('Cross-region invalidation applied', {
      op: event.op,
      key: event.key,
      originRegion: event.originRegion,
    });
    return true;
  }

  private _setLocalTagVersion(tag: string, version: number, now = performance.now()): void {
    const existing = this.tagVersions.get(tag)?.version ?? 0;
    const finalVersion = Math.max(existing, version);
    if (this.tagVersions.size >= 10_000 && !this.tagVersions.has(tag)) {
      const oldestKey = this.tagVersions.keys().next().value;
      if (oldestKey !== undefined) this.tagVersions.delete(oldestKey);
    }
    this.tagVersions.set(tag, { version: finalVersion, lastSyncedAt: now, refreshEpoch: this._tagRefreshEpoch });
  }

  private async _isGenerationalEntryStale(tagVersions?: Record<string, number>): Promise<boolean> {
    if (!tagVersions) return false;
    const tags = Object.keys(tagVersions);
    if (tags.length === 0) return false;
    const currentVers = await Promise.all(tags.map(tag => this._getTagVersion(tag)));
    for (let i = 0; i < tags.length; i++) {
      if (currentVers[i] > tagVersions[tags[i]]) return true;
    }
    return false;
  }

  private async _deleteRedisKeys(client: AnyRedisClient, keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    const CHUNK_SIZE = 1_000;
    if (client instanceof RedisCluster) {
      const groups = new Map<string, string[]>();
      for (const key of keys) {
        const slot = redisHashSlot(key);
        const master = client.slots?.[slot]?.[0] ?? String(slot);
        const members = groups.get(master) ?? [];
        members.push(key);
        groups.set(master, members);
      }
      await Promise.all([...groups.values()].map(async members => {
        for (let offset = 0; offset < members.length; offset += CHUNK_SIZE) {
          const pipeline = client.pipeline();
          for (const key of members.slice(offset, offset + CHUNK_SIZE)) pipeline.del(key);
          const result = await pipeline.exec();
          if (!result || result.some(([error]) => error)) throw new Error('Redis Cluster delete failed');
        }
      }));
      return;
    }
    for (let i = 0; i < keys.length; i += CHUNK_SIZE) {
      const chunk = keys.slice(i, i + CHUNK_SIZE);
      await client.del(...chunk);
    }
  }

  private async _parseRedisHash<T>(
    k: string,
    hashData: Record<string, string>,
  ): Promise<RedisCacheEntry<T> | null> {
    if (!hashData || !hashData.d) return null;
    const revision = isWriteRevision(hashData.r) ? hashData.r : undefined;
    let storedTagVersions: Record<string, number> = {};
    if (hashData.tv) {
      try {
        const parsed = JSON.parse(hashData.tv);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
            Object.values(parsed).some(version => !Number.isSafeInteger(version) || Number(version) < 0)) return null;
        storedTagVersions = parsed;
      } catch { return null; }
    }
    const value = await this._decryptAndDeserialize<T>(hashData.d, this._redisContext(k, hashData));
    if (await this._isGenerationalEntryStale(storedTagVersions)) {
      this._deleteIfStale(k, revision);
      return { stale: true };
    }
    const expiresAt = Number(hashData.e);
    const staleAt = Number(hashData.s);
    let tags: string[] | undefined;
    let dependsOn: string[] | undefined;
    try {
      const parsedTags = hashData.tags ? JSON.parse(hashData.tags) : Object.keys(storedTagVersions);
      const parsedDependencies = hashData.deps ? JSON.parse(hashData.deps) : undefined;
      if (Array.isArray(parsedTags) && parsedTags.every(tag => typeof tag === 'string')) tags = parsedTags;
      if (Array.isArray(parsedDependencies) && parsedDependencies.every(pattern => typeof pattern === 'string')) dependsOn = parsedDependencies;
    } catch { return null; }
    return { value, tagVersions: storedTagVersions, stale: false, tags, dependsOn, revision, setAt: Number(hashData.t) || undefined,
      expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : undefined,
      staleAt: Number.isFinite(staleAt) && staleAt > 0 ? staleAt : undefined };
  }

  private async _readRedisEntry<T>(
    client: AnyRedisClient,
    k: string,
    allowAutoPipeline = false,
  ): Promise<RedisCacheEntry<T> | null> {
    if (this._isRedisReadInvalidated(k)) return null;
    const readStartedAt = Date.now();
    const read = async (hash: boolean) => allowAutoPipeline && this.opts.autoPipeline && this.pipeliner
      ? this.pipeliner.read(k, hash)
      : readRedisValue(client, k, hash);
    const withExpiry = (entry: RedisCacheEntry<T> | null, ttlMs?: number): RedisCacheEntry<T> | null => {
      if (!entry || ttlMs === -2 || ttlMs === 0) return null;
      if (ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0) {
        entry.expiresAt = Math.min(entry.expiresAt ?? Infinity, readStartedAt + ttlMs);
      }
      return entry.expiresAt !== undefined && entry.expiresAt <= Date.now() ? null : entry;
    };
    const readHash = async (): Promise<RedisCacheEntry<T> | null> => {
      const { raw: hashData, ttlMs } = await read(true);
      if (typeof hashData === 'string') {
        const value = await this._decryptAndDeserialize<T>(hashData, this._redisContext(k));
        return withExpiry({ value, stale: false }, ttlMs);
      }
      return hashData?.d ? withExpiry(await this._parseRedisHash<T>(k, hashData), ttlMs) : null;
    };
    const supportsHashes = typeof client.hgetall === 'function';
    if (this.opts.tagStrategy === 'generational' && supportsHashes) {
      try { return await readHash(); }
      catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('WRONGTYPE')) throw err;
        // Fall through to GET if key was stored as a plain string without tags
      }
    }

    try {
      const { raw, ttlMs } = await read(false);
      if (typeof raw === 'string') {
        const value = await this._decryptAndDeserialize<T>(raw, this._redisContext(k));
        return withExpiry({ value, stale: false }, ttlMs);
      }
      // The typed atomic read can discover a hash even when the caller asked
      // for the ordinary string path. Preserve the old WRONGTYPE fallback
      // behavior without issuing a second Redis read.
      return raw?.d ? withExpiry(await this._parseRedisHash<T>(k, raw), ttlMs) : null;
    } catch (err) {
      // Set-tagged values carry tags/deadlines in the shared Node hash envelope.
      // Keep the single GET path for ordinary untagged values.
      const message = err instanceof Error ? err.message : String(err);
      if (!supportsHashes || !message.includes('WRONGTYPE')) throw err;
      return readHash();
    }
  }

  private _getTagVersion(tag: string): Promise<number> {
    const now = performance.now();
    const local = this.tagVersions.get(tag);
    if (local && (local.refreshEpoch ?? 0) === this._tagRefreshEpoch && (now - local.lastSyncedAt < this.opts.tagVersionTtlMs)) {
      return Promise.resolve(local.version);
    }
    if (this._redisDisabled) {
      const version = local?.version ?? 0;
      this._setLocalTagVersion(tag, version, now);
      return Promise.resolve(version);
    }

    const epoch = this._tagRefreshEpoch, fence = this._globalEpoch;
    // A zero TTL requires a new observation per caller. A positive TTL bounds
    // the age of shared observations just as it bounds completed metadata.
    if (this.opts.tagVersionTtlMs <= 0) return this._refreshTagVersion(tag, local?.version ?? 0, now, epoch, fence);
    const pending = this._tagVersionRefreshes.get(tag);
    if (pending?.epoch === epoch && pending.fence === fence && now - pending.startedAt < this.opts.tagVersionTtlMs) {
      return pending.promise.then(version => Math.max(version, this.tagVersions.get(tag)?.version ?? 0));
    }
    const refresh = { epoch, fence, startedAt: now, promise: this._refreshTagVersion(tag, local?.version ?? 0, now, epoch, fence) };
    if (this._tagVersionRefreshes.size < 10_000 || pending) this._tagVersionRefreshes.set(tag, refresh);
    return refresh.promise.then(version => Math.max(version, this.tagVersions.get(tag)?.version ?? 0)).finally(() => {
      // An older completion cannot delete a newer refresh after an explicit reset.
      if (this._tagVersionRefreshes.get(tag) === refresh) this._tagVersionRefreshes.delete(tag);
    });
  }

  private async _refreshTagVersion(tag: string, fallback: number, now: number, epoch: number, fence: number): Promise<number> {
    if (!this._redisDisabled) {
      try {
        const client = await this.getRedis();
        const raw = await client.get(this.tagVersionKey(tag));
        const parsed = raw ? Number(raw) : 0;
        if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error('Invalid Redis tag generation');
        const version = Math.max(this.tagVersions.get(tag)?.version ?? 0, parsed);
        if (this.opts.l2WriteMode === 'read-write') {
          if (raw === null) await client.set(this.tagVersionKey(tag), String(version), 'NX');
          else if (version > parsed) await client.eval(LUA_MAX_TAG_VERSION, 1, this.tagVersionKey(tag), String(version));
        }
        if (!this._destroyed && this._tagRefreshEpoch === epoch && this._globalEpoch === fence) {
          this._setLocalTagVersion(tag, version, now);
        }
        this.cb.onSuccess();
        return Math.max(version, this.tagVersions.get(tag)?.version ?? 0);
      } catch {
        /* fallback to local */
      }
    }
    return Math.max(fallback, this.tagVersions.get(tag)?.version ?? 0);
  }

  private async _readRedisBatch<T>(client: AnyRedisClient, keys: string[]): Promise<Map<string, RedisCacheEntry<T>>> {
    const entries = new Map<string, RedisCacheEntry<T>>();
    const groups = new Map<string, string[]>();
    for (const key of new Set(keys)) {
      if (this._isRedisReadInvalidated(key)) continue;
      const group = client instanceof RedisCluster ? client.slots[redisHashSlot(key)]?.[0] ?? String(redisHashSlot(key)) : 'single';
      const members = groups.get(group) ?? [];
      members.push(key);
      groups.set(group, members);
    }
    await Promise.all([...groups.values()].map(async members => {
      for (let offset = 0; offset < members.length; offset += 1000) {
        const chunk = members.slice(offset, offset + 1000);
        const pipeline = typeof client.pipeline === 'function' ? client.pipeline() : client.multi();
        const timedScripts = typeof pipeline.eval === 'function';
        const hashes = this.opts.tagStrategy === 'generational' && typeof pipeline.hgetall === 'function';
        for (const key of chunk) {
          if (timedScripts) pipeline.eval(LUA_READ_CACHE_ENTRY, 1, key);
          else if (hashes) pipeline.hgetall(key);
          else pipeline.get(key);
        }
        const startedAt = Date.now();
        const start = performance.now();
        const results = await pipeline.exec() as Array<[Error | null, unknown]> | null;
        this.watchdog.recordRedis(performance.now() - start);
        if (!results) throw new Error('Redis batch read aborted');
        for (let index = 0; index < chunk.length; index++) {
          try {
            if (this._isRedisReadInvalidated(chunk[index])) continue;
            const tuple = results[index];
            if (!tuple) continue;
            let [error, raw] = tuple;
            let ttl: number | undefined;
            if (error?.message?.includes('WRONGTYPE')) {
              const fallback = await this._readRedisEntry<T>(client, chunk[index]);
              if (fallback && !fallback.stale) entries.set(chunk[index], fallback);
              continue;
            }
            if (error) continue;
            if (timedScripts) {
              if (!Array.isArray(raw) || raw[0] === 'none') continue;
              const kind = raw[0];
              ttl = Number(raw[2]);
              const payload = raw[1];
              if (kind === 'hash') {
                if (!Array.isArray(payload) || payload.length % 2 !== 0) continue;
                raw = Object.fromEntries(Array.from({ length: payload.length / 2 }, (_unused, i) => [String(payload[i * 2]), String(payload[i * 2 + 1])]));
              } else if (kind === 'string') raw = payload;
              else continue;
              if (ttl === -2 || ttl === 0) continue;
            }
            const entry = typeof raw === 'string'
              ? { value: await this._decryptAndDeserialize<T>(raw, this._redisContext(chunk[index])), stale: false } as RedisCacheEntry<T>
              : raw && typeof raw === 'object' && 'd' in raw
                ? await this._parseRedisHash<T>(chunk[index], raw as Record<string, string>) : null;
            if (!entry || entry.stale) continue;
            if (ttl !== undefined && ttl > 0) entry.expiresAt = Math.min(entry.expiresAt ?? Infinity, startedAt + ttl);
            if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) continue;
            entries.set(chunk[index], entry);
          } catch (error) {
            this.logger.debug('mget: skipping invalid remote entry', { key: chunk[index], error: (error as Error).message });
          }
        }
      }
    }));
    this.cb.onSuccess();
    return entries;
  }

  private _promoteRedisEntry<T>(key: string, entry: RedisCacheEntry<T>, fallbackTtlMs: number, priority: CachePriority, readEpoch?: number): boolean {
    this._ensureCachedReadAllowed(readEpoch);
    if (this._isRedisReadInvalidated(key)) return false;
    const expiresAt = entry.expiresAt ?? Date.now() + fallbackTtlMs;
    if (expiresAt <= Date.now()) return false;
    const admitted = this.l1.set(key, entry.value, expiresAt - Date.now(), priority, entry.staleAt, undefined,
      entry.tagVersions, entry.setAt, entry.tags, entry.dependsOn, entry.revision);
    if (admitted && !this._restoreEntryMetadata(key, { ...entry, expiresAt })) return false;
    return true;
  }

  private async _readDiskEntry<T>(key: string, epoch: string, readEpoch?: number): Promise<{ value: T; entry: DiskCacheEntry } | null> {
    this._ensureCachedReadAllowed(readEpoch);
    if (this._diskDisabled || this._pendingDiskDeletes.has(key) || !this.watchdog.isDiskAllowed()) return null;
    const start = performance.now();
    const entry = this.disk.load(key);
    const elapsed = performance.now() - start;
    this.watchdog.recordDisk(elapsed);
    this.watchdog.onCanaryResult(true, elapsed); // A clean miss also demonstrates responsive I/O.
    if (!entry || (this._strictInvalidationReadProtectionEnabled() &&
        (!entry.revision || this._protectedSpillRevisions.get(key) !== entry.revision)) ||
        this._isTombstonedByPattern(key, entry.setAt ?? 0) || await this._isGenerationalEntryStale(entry.tagVersions) ||
        this._destroyed || this._getKeyMutationEpoch(key) !== epoch || entry.expiresAt <= Date.now()) return null;
    this._ensureCachedReadAllowed(readEpoch);
    this.l1.importEntries([{ key, entry: entry as SmartCacheEntry }], this.opts.forbiddenSnapshotPrefixes);
    const hit = this.l1.get(key);
    const value = hit ? hit.value as T : entry.isCompressed
      ? this.codec.decode<T>(entry.data as Buffer) : JSON.parse(entry.data as string) as T;
    if (!this._restoreEntryMetadata(key, entry)) return null;
    this._protectedSpillRevisions.delete(key);
    return { value, entry };
  }

  /** Common write policy and metadata across get/set/revalidation/draining. */
  private async _writeRedisEntry(
    key: string, data: unknown, expiresAt: number, setAt: number, revision: string, tagVersions?: Record<string, number>,
    staleAt?: number, tags?: string[], dependsOn?: string[], canCommit: () => boolean = () => true, packed?: Buffer,
  ): Promise<void> {
    if (this._redisDisabled || this.opts.l2WriteMode !== 'read-write' || !canCommit() || this._destroyed) return;
    const client = await this.getRedis();
    if (this.opts.tagStrategy === 'set' && tags?.length) {
      await this._registerTags(key, tags, expiresAt);
      if (!canCommit() || this._destroyed) return;
    }
    const useHash = (this.opts.tagStrategy === 'generational' && (tagVersions || typeof client.hgetall === 'function')) ||
      (tags?.length && typeof client.hgetall === 'function');
    const hash: Record<string, string> | undefined = useHash
      ? { t: String(setAt), r: revision, tv: JSON.stringify(tagVersions ?? {}), e: String(expiresAt) } : undefined;
    if (hash) {
      if (staleAt !== undefined) hash.s = String(staleAt);
      if (tags?.length) hash.tags = JSON.stringify(tags);
      if (dependsOn?.length) hash.deps = JSON.stringify(dependsOn);
    }
    const encoded = packed ?? this.codec.encode(data);
    const stored = await this._serializeAndEncrypt(PREFIX_MSGPACK + encoded.toString('base64'), this._redisContext(key, hash));
    if (!canCommit() || this._destroyed) return;
    // Plain legacy Redis strings cannot carry SWR metadata: expire them at soft TTL.
    const remaining = (useHash ? expiresAt : staleAt ?? expiresAt) - Date.now();
    if (remaining <= 0) return;
    const ttl = Math.max(1, Math.ceil(remaining / 1000));
    if (useHash) {
      const transaction = client.multi();
      transaction.del(key); // Safely migrate legacy string values into a hash.
      transaction.hset(key, { ...hash!, d: stored });
      transaction.expire(key, ttl);
      const result = await transaction.exec();
      if (!result || result.some(([error]: [Error | null, unknown]) => error)) throw new Error('Redis cache write transaction failed');
    } else if (this.opts.autoPipeline && this.pipeliner) {
      if (typeof client.pttl === 'function' && typeof client.set === 'function') await this.pipeliner.setpx(key, Math.ceil(remaining), stored);
      else await this.pipeliner.setex(key, ttl, stored);
    } else {
      if (typeof client.pttl === 'function' && typeof client.set === 'function') await client.set(key, stored, 'PX', Math.ceil(remaining));
      else await client.setex(key, ttl, stored);
    }
    this.cb.onSuccess();
  }

  private _deleteIfStale(k: string, revision: string | undefined): void {
    // No timestamp fallback: revisionless entries are rejected as stale but left
    // for expiry/replacement because their write identity was never observed.
    if (!isWriteRevision(revision)) return;
    this.l1.deleteIfRevision(k, revision);
    for (const spill of this._pendingSpills) {
      if (spill.key === k && spill.revision === revision) spill.cancelled = true;
    }
    if (!this._diskDisabled) this.disk.deleteIfRevision(k, revision);
    if (!this._redisDisabled && this.opts.l2WriteMode === 'read-write') {
      void this.getRedis().then(client => {
        return client.eval(LUA_COMPARE_AND_DELETE, 1, k, revision);
      }).catch(() => {});
    }
  }

  /**
   * Serialize payload for L2 Redis storage applying compression and encryption as configured.
   * Offloads to worker thread if pool is active and payload exceeds threshold.
   */
  private _redisContext(key: string, hash?: Record<string, string>): string {
    return JSON.stringify(hash
      ? ['tricache-redis-v2', key, 'hash', hash.t, hash.r, hash.tv, hash.e, hash.s, hash.tags, hash.deps]
      : ['tricache-redis-v2', key, 'string']);
  }

  private async _serializeAndEncrypt(serialized: string, context?: string): Promise<string> {
    const isCompressed = (this.opts.customCompressor || (this.opts.compression && this.opts.compression !== 'none')) && serialized.length > this.opts.compressionThresholdBytes;
    if (this._workerPool && !this.opts.customCompressor && (this.enc.isEnabled || isCompressed) && serialized.length > this.opts.workerThresholdBytes) {
      return this._workerPool.encrypt(serialized, context);
    }
    if (isCompressed) {
      const compressed = compressBuffer(Buffer.from(serialized, 'utf8'), this.opts.compression, this.opts.customCompressor);
      if (this.enc.isEnabled) {
        const encrypted = this.enc.encryptBuffer(compressed, context);
        return PREFIX_ENC_COMPRESSED + encrypted.toString('base64');
      }
      return PREFIX_COMPRESSED + compressed.toString('base64');
    }
    return this.enc.isEnabled ? this.enc.encrypt(serialized, context) : serialized;
  }

  /**
   * Deserialize raw L2 Redis entry applying decryption and decompression as needed.
   * Offloads to worker thread if pool is active and payload exceeds threshold.
   */
  private async _decryptAndDeserialize<T>(raw: string, context?: string): Promise<T> {
    this.enc.assertReadPolicy(raw, context);
    let plain: string;
    if (this._workerPool && !this.opts.customCompressor && raw.length > this.opts.workerThresholdBytes) {
      plain = await this._workerPool.decrypt(raw, context);
    } else if (raw.startsWith(PREFIX_ENC_COMPRESSED)) {
      const encBuf = Buffer.from(raw.slice(PREFIX_ENC_COMPRESSED.length), 'base64');
      const decBuf = this.enc.decryptBuffer(encBuf, context);
      const decompressed = decompressBuffer(decBuf, this.opts.compression !== 'none' ? this.opts.compression : 'brotli', this.opts.customCompressor);
      plain = decompressed.toString('utf8');
    } else if (raw.startsWith(PREFIX_COMPRESSED)) {
      const cmpBuf = Buffer.from(raw.slice(PREFIX_COMPRESSED.length), 'base64');
      const decompressed = decompressBuffer(cmpBuf, this.opts.compression !== 'none' ? this.opts.compression : 'brotli', this.opts.customCompressor);
      plain = decompressed.toString('utf8');
    } else if (/^(?:enc|a128):v[12]:/.test(raw) || this.enc.isEnabled) {
      plain = this.enc.decrypt(raw, context);
    } else {
      plain = raw;
    }
    if (plain.startsWith(PREFIX_MSGPACK)) return this.codec.decode<T>(Buffer.from(plain.slice(PREFIX_MSGPACK.length), 'base64'));
    return plain === 'undefined' ? undefined as T : JSON.parse(plain) as T;
  }

  /**
   * Scan all keys matching `pattern` across single-node or Cluster clients.
   * For Cluster, iterates every master node independently (SCAN is node-local).
   */
  private async _scanKeys(client: AnyRedisClient, pattern: string): Promise<string[]> {
    const keys: string[] = [];
    if (client instanceof RedisCluster) {
      const masters = client.nodes('master');
      await Promise.all(masters.map((node: RedisClient) =>
        new Promise<void>((resolve, reject) => {
          const stream = node.scanStream({ match: pattern, count: 100 });
          stream.on('data',  (chunk: string[]) => keys.push(...chunk));
          stream.on('end',   resolve);
          stream.on('error', reject);
        }),
      ));
    } else if (typeof (client as any).scanStream === 'function') {
      await new Promise<void>((resolve, reject) => {
        const stream = (client as any).scanStream({ match: pattern, count: 100 });
        stream.on('data',  (chunk: string[]) => keys.push(...chunk));
        stream.on('end',   resolve);
        stream.on('error', reject);
      });
    } else if (typeof (client as any).scanIterator === 'function') {
      for await (const key of (client as any).scanIterator({ MATCH: pattern, COUNT: 100 })) {
        keys.push(key);
      }
    } else if (typeof (client as any).scan === 'function') {
      let cursor = '0';
      do {
        const res = await (client as any).scan(cursor, 'MATCH', pattern, 'COUNT', 100);
        cursor = String(res[0]);
        const chunk = res[1] as string[];
        if (chunk?.length) keys.push(...chunk);
      } while (cursor !== '0');
    }
    return keys;
  }

  private _checkAndLogResp3Hint(err: Error): void {
    const msg = err?.message || '';
    if (
      !this.opts.redisProtocol &&
      (msg.includes('unknown command') ||
       msg.includes('HELLO') ||
       msg.includes('protocol error') ||
       msg.includes('ProtocolError') ||
       msg.includes('Connection is closed'))
    ) {
      this.logger.warn(
        'Redis connection/protocol error detected. If your Redis endpoint or proxy (e.g. Twemproxy, Envoy, older ElastiCache) does not support RESP3, set redisProtocol: 2 in CacheOptions to force RESP2 compatibility.',
        { hint: 'redisProtocol: 2', originalError: msg },
      );
    }
  }

  private async getRedis(onProbe?: (token: number | null) => void): Promise<AnyRedisClient> {
    this._assertActive('getRedis');
    if (!this.cb.isAllowed()) throw new RedisCircuitOpenError();
    onProbe?.(this.cb.probeToken);
    if (this.redis) return this.redis;
    if (this.redisConnecting) return this.redisConnecting;

    if (this.opts.redisClient) {
      const client = this.opts.redisClient;
      if (typeof client.connect === 'function' && client.isOpen === false) {
        await client.connect();
      }
      this.cb.onSuccess();
      this.redis = client;
      this.pipeliner = new AutoPipeliner(client, {
        enabled: this.opts.autoPipeline,
        maxBatchSize: this.opts.maxPipelineBatchSize,
      });
      return client;
    }

    this.redisConnecting = (async () => {
      let client: AnyRedisClient | null = null;
      try {
        // ── Fix 4: Cluster / Sentinel / single-node connection factory ──────
        if (this.opts.redisClusterNodes?.length) {
          // Redis Cluster — ioredis handles slot routing and multi-node pooling.
          client = new RedisCluster(this.opts.redisClusterNodes, {
            redisOptions: {
              tls:                  this.opts.redisTls ? {} : undefined,
              connectTimeout:       10_000,
              commandTimeout:       this.opts.redisCommandTimeoutMs ?? 2_500,
              maxRetriesPerRequest: 3,
              keepAlive:            30_000,
              ...(this.opts.redisProtocol && { protocol: this.opts.redisProtocol }),
            },
            enableAutoPipelining: true,
            retryDelayOnClusterDown: 200,
            retryDelayOnFailover:    1_000,
          });
          client.on('connect',      () => this.logger.info('Redis Cluster connected'));
          client.on('error',        (e: Error) => {
            this._checkAndLogResp3Hint(e);
            this.logger.error('Redis Cluster error', {}, e);
          });
          client.on('reconnecting', () => this.logger.debug('Redis Cluster reconnecting'));
        } else if (this.opts.redisSentinel) {
          // Redis Sentinel — ioredis monitors master via sentinel topology.
          client = new RedisClient({
            sentinels:             this.opts.redisSentinel.sentinels,
            name:                  this.opts.redisSentinel.name,
            tls:                   this.opts.redisTls ? {} : undefined,
            connectTimeout:        10_000,
            commandTimeout:        this.opts.redisCommandTimeoutMs ?? 2_500,
            lazyConnect:           false,
            maxRetriesPerRequest:  3,
            enableAutoPipelining:  true,
            keepAlive:             30_000,
            retryStrategy: (times: number) => Math.min(times * 50, 2_000),
            ...(this.opts.redisProtocol && { protocol: this.opts.redisProtocol }),
          });
          client.on('connect',      () => this.logger.info('Redis Sentinel connected', { name: this.opts.redisSentinel!.name }));
          client.on('error',        (e: Error) => {
            this._checkAndLogResp3Hint(e);
            this.logger.error('Redis Sentinel error', { name: this.opts.redisSentinel!.name }, e);
          });
          client.on('reconnecting', () => this.logger.debug('Redis Sentinel reconnecting'));
        } else {
          // Single-node (original path)
          client = new RedisClient({
            host:                  this.opts.redisHost,
            port:                  this.opts.redisPort,
            tls:                   this.opts.redisTls ? {} : undefined,
            connectTimeout:        10_000,
            commandTimeout:        this.opts.redisCommandTimeoutMs ?? 2_500,
            lazyConnect:           false,
            maxRetriesPerRequest:  3,
            enableAutoPipelining:  true,
            keepAlive:             30_000,
            family:                4,
            retryStrategy: (times: number) => Math.min(times * 50, 2_000),
            ...(this.opts.redisProtocol && { protocol: this.opts.redisProtocol }),
          });
          client.on('connect',      () => this.logger.info('Redis connected', { host: this.opts.redisHost }));
          client.on('error',        (e: Error) => {
            this._checkAndLogResp3Hint(e);
            this.logger.error('Redis error', { host: this.opts.redisHost }, e);
          });
          client.on('reconnecting', () => this.logger.debug('Redis reconnecting'));
        }

        const pendingClient = client;
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const cleanupListeners = () => {
            pendingClient.removeListener?.('ready', onReady);
            pendingClient.removeListener?.('error', onError);
          };
          const onReady = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanupListeners();
            resolve();
          };
          const onError = (e: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanupListeners();
            this._checkAndLogResp3Hint(e);
            reject(e);
          };
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanupListeners();
            reject(new Error('Redis connection timeout'));
          }, 15_000);
          if (timer.unref) timer.unref();

          pendingClient.once('ready', onReady);
          pendingClient.once('error', onError);
        });

        if (this._destroyed) {
          try { client.disconnect(); } catch { /* ok */ }
          this._assertActive('getRedis');
        }

        this.cb.onSuccess();
        this.redis = client;
        this.pipeliner = new AutoPipeliner(client, {
          enabled: this.opts.autoPipeline,
          maxBatchSize: this.opts.maxPipelineBatchSize,
        });
        this.redisConnecting = null;
        return client;
      } catch (err) {
        try { client?.disconnect(); } catch { /* ok */ }
        this.cb.onFailure();
        this.redisConnecting = null; // allow retry on next call — fixes the cached-rejection bug
        this._checkAndLogResp3Hint(err as Error);
        throw err;
      }
    })();

    return this.redisConnecting;
  }

  // ── Snapshot (cold-start persistence) ────────────────────────────────────

  /**
   * Writes the cold-start snapshot to disk.
   * NOTE: fs.writeFileSync is INTENTIONAL here: this method is invoked during SIGTERM/SIGINT
   * process termination hooks where asynchronous I/O would risk the Node.js event loop dying or
   * process.exit() being called before the snapshot is physically written to disk.
   *
   * @returns `true` when a snapshot was written (or when there was nothing to write),
   *          `false` when the write failed. Callers that report shutdown success must
   *          check this value.
   */
  writeSnapshot(altPath?: string): boolean {
    let staging: string | undefined;
    try {
      const entries = this.l1.exportEntries(this.opts.forbiddenSnapshotPrefixes);
      if (entries.length === 0) return true;

      const payload = { version: SNAPSHOT_VERSION, namespace: this._namespacePrefix, writtenAt: Date.now(), entries,
        streamId: this.opts.backplaneMode === 'stream' && this._lastStreamId !== '$' ? this._lastStreamId : undefined };
      const packed  = this.codec.encode(payload);
      const final   = this.enc.isEnabled ? this.enc.encryptBuffer(packed, this._namespacePrefix + 'snapshot-v1') : packed;
      const dest    = altPath ?? this.opts.snapshotPath;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      staging = `${dest}.${process.pid}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(staging, final, { mode: 0o600, flag: 'wx' });
      fs.renameSync(staging, dest);
      staging = undefined;
      this.logger.info('Cache snapshot written', {
        path: dest, entries: entries.length,
        sizeKB: Math.round(final.length / 1024), encrypted: this.enc.isEnabled,
      });
      return true;
    } catch (err) {
      this.logger.warn('Cache snapshot write failed', { error: (err as Error).message });
      return false;
    } finally {
      if (staging) try { fs.unlinkSync(staging); } catch { /* staging may not exist */ }
    }
  }

  /**
   * Loads cold-start snapshot from disk into L1 memory.
   * NOTE: fs.readFileSync is INTENTIONAL here: this method is invoked synchronously inside the
   * CacheService constructor so that the cache is atomically populated before any subsequent
   * cache.get() or cache.set() operations run, eliminating cold-start race conditions.
   */
  loadSnapshot(): void {
    if (this._strictInvalidationReadProtectionEnabled() || this._destroyed) return;
    const snapshotPath = this.opts.snapshotPath;
    try {
      if (!fs.existsSync(snapshotPath)) return;

      const stat = fs.statSync(snapshotPath);
      if (stat.size > SNAPSHOT_MAX_FILE_BYTES) {
        this.logger.warn('Snapshot rejected: exceeds size limit', { sizeBytes: stat.size });
        fs.unlinkSync(snapshotPath);
        return;
      }

      const raw = fs.readFileSync(snapshotPath);
      fs.unlinkSync(snapshotPath); // delete immediately — don't leave cache data on disk

      let buf: Buffer;
      try { buf = this.enc.decryptBuffer(raw, this._namespacePrefix + 'snapshot-v1'); } catch (e) {
        this.logger.warn('Snapshot rejected: decryption failed', { error: (e as Error).message });
        return;
      }

      const snapshot = this.codec.decode(buf) as {
        version?: number; namespace?: string; writtenAt?: number;
        entries?: Array<{ key: string; entry: SmartCacheEntry }>;
        streamId?: string;
      };

      if (!snapshot || snapshot.version !== SNAPSHOT_VERSION || snapshot.namespace !== this._namespacePrefix) {
        this.logger.warn('Snapshot rejected: version or namespace mismatch', {
          got: snapshot?.version, namespaceMatches: snapshot?.namespace === this._namespacePrefix,
        });
        return;
      }

      const now = Date.now();
      const writtenAt = this._snapshotWrittenAt(snapshot.writtenAt, 'Snapshot');
      if (writtenAt === null) return;
      const tolerance = this.opts.clockSkewToleranceMs ?? 250;
      if (writtenAt - now > tolerance) {
        this.logger.warn('Snapshot rejected: timestamp too far in future (exceeds clock skew tolerance)', {
          writtenAt, now, skewMs: writtenAt - now, tolerance,
        });
        return;
      }

      const ageMs = Math.max(0, now - writtenAt);
      if (ageMs > this.opts.snapshotMaxAgeMs) {
        this.logger.warn('Snapshot rejected: too old', { ageMinutes: Math.round(ageMs / 60000) });
        return;
      }

      if (!Array.isArray(snapshot.entries)) {
        this.logger.warn('Snapshot rejected: entries is not an array');
        return;
      }
      if (snapshot.entries.some(item => !item || typeof item.key !== 'string' || !item.key.startsWith(this._dataPrefix))) {
        this.logger.warn('Snapshot rejected: entry outside namespace');
        return;
      }

      const loaded = this.l1.importEntries(snapshot.entries, this.opts.forbiddenSnapshotPrefixes);
      this._restoredSnapshot ||= loaded > 0;
      if (typeof snapshot.streamId === 'string' && /^\d{1,20}-\d{1,20}$/.test(snapshot.streamId)) this._lastStreamId = snapshot.streamId;
      for (const { key, entry } of snapshot.entries) if (this.l1.has(key)) this._restoreEntryMetadata(key, entry);
      this.logger.info('Cache snapshot loaded (L1 is warm)', {
        loaded, total: snapshot.entries.length,
        sizeKB: this.l1.getStats().sizeKB,
      });
    } catch (err) {
      this.logger.warn('Snapshot load failed — starting cold', { error: (err as Error).message });
      try { fs.unlinkSync(snapshotPath); } catch { /* ok */ }
    }
  }

  // ── Remote Snapshot (cold-start persistence for stateless containers) ───────

  /**
   * Persists the cold-start snapshot to remote blob storage (S3, GCS, R2, HTTP).
   * Can be awaited during graceful application shutdown (e.g. Kubernetes preStop or NestJS shutdown).
   * Returns true if a snapshot was successfully exported and written; false otherwise.
   */
  async writeRemoteSnapshot(): Promise<boolean> {
    if (!this.opts.remoteSnapshot) return false;
    try {
      const entries = this.l1.exportEntries(this.opts.forbiddenSnapshotPrefixes);
      if (entries.length === 0) return false;

      const payload = { version: SNAPSHOT_VERSION, namespace: this._namespacePrefix, writtenAt: Date.now(), entries,
        streamId: this.opts.backplaneMode === 'stream' && this._lastStreamId !== '$' ? this._lastStreamId : undefined };
      const packed  = this.codec.encode(payload);
      let final: Buffer;
      if (this.opts.remoteSnapshot.envelope) {
        final = await EnvelopeEncryption.encrypt(packed, this.opts.remoteSnapshot.envelope);
      } else {
        final = this.enc.isEnabled ? this.enc.encryptBuffer(packed, this._namespacePrefix + 'snapshot-v1') : packed;
      }

      if (this._destroyed) return false;
      await this.opts.remoteSnapshot.adapter.put(final, { signal: this._lifecycle.signal });
      if (this._destroyed) return false;
      this.counters.remoteSnapshotUploads++;
      this.counters.remoteSnapshotLastUploadedAt = Date.now();
      this.logger.info('Remote cache snapshot uploaded', {
        entries:   entries.length,
        sizeKB:    Math.round(final.length / 1024),
        encrypted: Boolean(this.opts.remoteSnapshot.envelope || this.enc.isEnabled),
      });
      return true;
    } catch (err) {
      this.counters.remoteSnapshotErrors++;
      this.logger.warn('Remote cache snapshot upload failed', { error: (err as Error).message });
      return false;
    }
  }

  /**
   * Hydrates L1 memory from remote blob storage (S3, GCS, R2, HTTP).
   * Called automatically during startup (chained into `cache.ready()`).
   * Returns the number of entries successfully imported.
   */
  async loadRemoteSnapshot(): Promise<number> {
    if (!this.opts.remoteSnapshot || this._strictInvalidationReadProtectionEnabled() || this._destroyed) return 0;
    const maxAgeMs = this.opts.remoteSnapshot.maxAgeMs ?? this.opts.snapshotMaxAgeMs ?? DEFAULT_SNAPSHOT_MAX_AGE;
    const epoch = this._globalEpoch;
    try {
      const raw = await this.opts.remoteSnapshot.adapter.get({ signal: this._lifecycle.signal });
      if (this._destroyed) return 0;
      if (this._destroyed || this._globalEpoch !== epoch) return 0;
      if (!raw || raw.length === 0) {
        this.logger.debug('Remote snapshot not found or empty — starting cold');
        return 0;
      }

      const rawBuf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      if (rawBuf.length > SNAPSHOT_MAX_FILE_BYTES) throw new Error('Remote snapshot exceeds size limit');
      let buf: Buffer;
      try {
        if (EnvelopeEncryption.isEnvelope(rawBuf)) {
          if (!this.opts.remoteSnapshot.envelope) {
            throw new Error('Remote snapshot is envelope-encrypted but no envelope options (privateKey or kmsDecrypt) were configured');
          }
          buf = await EnvelopeEncryption.decrypt(rawBuf, this.opts.remoteSnapshot.envelope);
        } else {
          buf = this.enc.decryptBuffer(rawBuf, this._namespacePrefix + 'snapshot-v1');
        }
      } catch (e) {
        this.counters.remoteSnapshotErrors++;
        this.logger.warn('Remote snapshot rejected: decryption failed', { error: (e as Error).message });
        return 0;
      }

      const snapshot = this.codec.decode(buf) as {
        version?: number;
        namespace?: string;
        writtenAt?: number;
        entries?: Array<{ key: string; entry: SmartCacheEntry }>;
        streamId?: string;
      };

      if (!snapshot || snapshot.version !== SNAPSHOT_VERSION || snapshot.namespace !== this._namespacePrefix) {
        this.counters.remoteSnapshotErrors++;
        this.logger.warn('Remote snapshot rejected: version or namespace mismatch', {
          got: snapshot?.version, namespaceMatches: snapshot?.namespace === this._namespacePrefix,
        });
        return 0;
      }

      const now = Date.now();
      const writtenAt = this._snapshotWrittenAt(snapshot.writtenAt, 'Remote');
      if (writtenAt === null) {
        this.counters.remoteSnapshotErrors++;
        return 0;
      }
      const tolerance = this.opts.clockSkewToleranceMs ?? 250;
      if (writtenAt - now > tolerance) {
        this.counters.remoteSnapshotErrors++;
        this.logger.warn('Remote snapshot rejected: timestamp too far in future (exceeds clock skew tolerance)', {
          writtenAt, now, skewMs: writtenAt - now, tolerance,
        });
        return 0;
      }

      const ageMs = Math.max(0, now - writtenAt);
      if (maxAgeMs <= 0 || ageMs > maxAgeMs) {
        this.counters.remoteSnapshotErrors++;
        this.logger.warn('Remote snapshot rejected: too old', { ageMinutes: Math.round(ageMs / 60000) });
        return 0;
      }

      if (!Array.isArray(snapshot.entries)) {
        this.counters.remoteSnapshotErrors++;
        this.logger.warn('Remote snapshot rejected: entries is not an array');
        return 0;
      }
      if (snapshot.entries.some(item => !item || typeof item.key !== 'string' || !item.key.startsWith(this._dataPrefix))) {
        this.counters.remoteSnapshotErrors++;
        this.logger.warn('Remote snapshot rejected: entry outside namespace');
        return 0;
      }

      if (this._destroyed || this._globalEpoch !== epoch) return 0;
      const eligible = snapshot.entries.filter(item => item && !this._keyMutationEpochs.has(item.key));
      if (this._destroyed) return 0;
      const loaded = this.l1.importEntries(eligible, this.opts.forbiddenSnapshotPrefixes);
      this._restoredSnapshot ||= loaded > 0;
      if (typeof snapshot.streamId === 'string' && /^\d{1,20}-\d{1,20}$/.test(snapshot.streamId)) this._lastStreamId = snapshot.streamId;
      for (const { key, entry } of eligible) if (this.l1.has(key)) this._restoreEntryMetadata(key, entry);
      this.counters.remoteSnapshotDownloads++;
      this.counters.remoteSnapshotLastDownloadedAt = Date.now();
      this.logger.info('Remote cache snapshot loaded (L1 hydrated)', {
        loaded,
        total:  snapshot.entries.length,
        sizeKB: this.l1.getStats().sizeKB,
      });
      return loaded;
    } catch (err) {
      this.counters.remoteSnapshotErrors++;
      this.logger.warn('Remote snapshot load failed — starting cold', { error: (err as Error).message });
      return 0;
    }
  }

  // ── Core get (L1 → L1.5 → L2 → fetch) ───────────────────────────────────

  /**
   * Get a value from cache, or fetch and cache it.
   *
   * @param cacheKey     - Unique key identifying this value
   * @param fetchFn      - Called on a cache miss; its return value is cached and returned
   * @param ttlSeconds   - How long to cache the value (default: 300 s = 5 min)
   * @param opts.priority    - Override the auto-inferred eviction priority
   * @param opts.swr         - Stale-While-Revalidate grace seconds.
   * @param opts.refreshAhead - 0–1 fraction of TTL elapsed at which a background recompute
   *                            is triggered proactively while the caller still receives the
   *                            cached value. E.g. `0.8` starts refreshing at 80 % of TTL.
   *                            Requires `fetchFn` to be stable across calls.
   * @param opts.xfetchBeta  - Enable XFetch (probabilistic early expiration). Higher values
   *                            recompute more aggressively before expiry. Typical range: 0.5–2.
   *                            Complementary to refreshAhead — uses recompute cost (delta) to
   *                            decide probabilistically rather than at a fixed threshold.
   * @param opts.notFoundTtl - Override TTL in seconds for `null`/`undefined` fetch results.
   *                            Caches negative lookups to avoid repeated DB hits for missing keys.
   */
  async get<T>(
    cacheKey:   string,
    fetchFn:    (signal?: AbortSignal) => Promise<T>,
    ttlSeconds: number = 300,
    opts: {
      priority?:    CachePriority;
      swr?:         number;
      refreshAhead?: number; // 0–1: trigger background recompute at this fraction of TTL elapsed
      xfetchBeta?:  number;  // > 0: XFetch probabilistic early expiration (uses stored delta)
      notFoundTtl?: number;  // seconds; cache null/undefined results with this TTL instead
      /**
       * Tags to associate with this cache entry when fetchFn populates it on a miss.
       * Tags are registered in the in-process `tagIndex` and (if Redis is enabled) mirrored
       * via `SADD` so that `invalidateTag()` covers disk-spill and multi-instance nodes.
       * On an L1/L2 hit the tags are already registered — this field is a no-op for hits.
       */
      tags?:        string[];
      /** Dependency patterns registered when a miss populates the entry. */
      dependsOn?: string[];
    } = {},
  ): Promise<T> {
    this._assertActive('get');
    this._ensureCachedReadAllowed();
    const readProtectionEpoch = this._invalidationReadEpoch;
    if (ttlSeconds === 0) ttlSeconds = INDEFINITE_TTL_SECONDS;
    if (!Number.isFinite(ttlSeconds) || ttlSeconds < 0) throw new TypeError('Cache TTL must be finite and non-negative');
    const span = this._startSpan('tricache.get');
    if (this.opts.tracer) span.setAttribute('cache.key_prefix', cacheKey.split(':')[0]);
    const k = this.nk(cacheKey); // namespaced data key used for all storage
    this.counters.gets++;

    // Normalize all opts fields to plain locals once. Every opts.XXX read
    // elsewhere in this function would hit a polymorphic IC when callers pass
    // different option shapes: {}, { swr }, { refreshAhead }, { tags }, etc.
    // Reading everything here collapses all downstream accesses to fast
    // monomorphic local-variable reads regardless of call-site variety.
    const optDependencies = opts.dependsOn ?? this.keyDependencies.get(k)?.map(pattern => this.undk(pattern));
    const optSwr          = opts.swr          ?? 0;
    const optPriority     = opts.priority;
    const optRefreshAhead = opts.refreshAhead;
    const optXfetchBeta   = opts.xfetchBeta;
    const optNotFoundTtl  = opts.notFoundTtl;
    const optTags         = opts.tags
      ? (this.opts.hierarchicalTags ? expandHierarchicalTags(opts.tags, this.opts.tagHierarchyDelimiter) : opts.tags)
      : undefined;

    // L1: in-memory (fastest path)
    const l1Hit = this.l1.get(k);
    if (l1Hit !== null) {
      const isGenerationalStale = await this._isGenerationalEntryStale(l1Hit.tagVersions);
      this._ensureCachedReadAllowed(readProtectionEpoch);

      if (isGenerationalStale) {
        this._deleteIfStale(k, l1Hit.revision);
      } else if (!l1Hit.isStale || optSwr > 0) {
        if (l1Hit.isStale) {
          const swrGraceMs = optSwr * 1_000;
          if (swrGraceMs > 0 && !this.revalidating.has(k) && this.l1.getEntry(k)?.revision === l1Hit.revision) {
            const priority = optPriority ?? inferPriority(cacheKey);
            this.revalidating.add(k);
            void this._revalidate(
              k,
              fetchFn,
              ttlSeconds * 1_000,
              swrGraceMs,
              priority,
              l1Hit.tagVersions ?? (optTags ? Object.fromEntries(optTags.map(t => [t, 0])) : undefined),
              l1Hit.dependsOn,
            );
            this.counters.swrRevalidations++;
            this.logger.debug('SWR: serving stale, revalidating', { cacheKey });
          } else {
            this.logger.debug('L1 hit');
          }
        } else {
          this.logger.debug('L1 hit');
          // Refresh-ahead and XFetch: proactively recompute a fresh entry before it expires.
          // l1Hit already carries expiresAt/ttlMs/delta — no second Map lookup needed.
          const ra = optRefreshAhead;
          const xb = optXfetchBeta;
          if (ra || xb) {
            const now       = l1Hit.fetchedAt ?? Date.now();
            const remaining = l1Hit.expiresAt - now;
            const entryTtl  = l1Hit.ttlMs ?? ttlSeconds * 1_000;

            const shouldRefreshAhead = ra ? remaining <= entryTtl * (1 - ra) : false;
            const shouldXFetch = xb && l1Hit.delta != null
              ? remaining <= l1Hit.delta * xb * -Math.log(Math.random())
              : false;

            if ((shouldRefreshAhead || shouldXFetch) && !this.revalidating.has(k) && this.l1.getEntry(k)?.revision === l1Hit.revision) {
              const priority = optPriority ?? inferPriority(cacheKey);
              this.revalidating.add(k);
              void this._revalidate(
                k,
                fetchFn,
                entryTtl,
                optSwr * 1_000,
                priority,
                l1Hit.tagVersions ?? (optTags ? Object.fromEntries(optTags.map(t => [t, 0])) : undefined),
                l1Hit.dependsOn,
              );
              this.counters.swrRevalidations++;
              this.logger.debug(
                shouldXFetch ? 'XFetch: proactive background recompute' : 'Refresh-ahead: proactive background recompute',
                { cacheKey, remainingMs: remaining, ttlMs: entryTtl },
              );
            }
          }
        }
        this.counters.l1Hits++;
        this._notifyReadObserver(cacheKey, 'l1');
        if (this.opts.frozen) deepFreeze(l1Hit.value);
        span.setAttribute('cache.hit', true)
          .setAttribute('cache.item.tier', 'memory')
          .setAttribute('cache.hit_tier', 'l1')
          .end();
        this._ensureCachedReadAllowed(readProtectionEpoch);
        return this._prepareReadValue(l1Hit.value as T, readProtectionEpoch);
      }
    }

    const ttlMs      = this._jitterTtl(ttlSeconds * 1_000);
    const swrGraceMs = optSwr * 1_000;
    const priority   = optPriority ?? inferPriority(cacheKey);

    // ── Singleflight Shielding on the Probabilistic Path ────────────────────────
    // Coalesce identical concurrent keys onto an inflight Promise BEFORE evaluating
    // the watchdog's probabilistic coin-flip. Ensures 10 concurrent requests for a cold key
    // during an EBS stall coalesce into a single execution rather than splitting across tiers.
    const existing = this.inflight.get(k);
    if (existing) {
      this.counters.stampedes++;
      this.logger.debug('Stampede prevented — coalescing onto inflight fetch/read', { cacheKey });
      span.setAttribute('cache.hit', true)
        .setAttribute('cache.stampede_coalesced', true)
        .end();
      const value = await existing as T;
      this._ensureCachedReadAllowed(readProtectionEpoch);
      return this._prepareReadValue(value, readProtectionEpoch);
    }

    const mutationEpochAtStart = this._getKeyMutationEpoch(k);
    const finishDependencies = this._trackPendingDependencies(k, optDependencies);
    const executionPromise: Promise<T> = Promise.resolve().then(async () => {
      try {
        // ── Tier 1.5: disk tier (evicted L1 entries) — protected by latency watchdog ──
        const diskHit = await this._readDiskEntry<T>(k, mutationEpochAtStart, readProtectionEpoch);
        if (diskHit && (diskHit.entry.staleAt === undefined || diskHit.entry.staleAt > Date.now() || optSwr > 0)) {
          this._ensureCachedReadAllowed(readProtectionEpoch);
          this.counters.diskHits++;
          this._notifyReadObserver(cacheKey, 'disk');
          span.setAttribute('cache.hit', true).setAttribute('cache.item.tier', 'disk').setAttribute('cache.hit_tier', 'disk');
          if (diskHit.entry.staleAt !== undefined && diskHit.entry.staleAt <= Date.now() && optSwr > 0 && !this.revalidating.has(k)) {
            this.revalidating.add(k);
            this.counters.swrRevalidations++;
            void this._revalidate(k, fetchFn, ttlMs, swrGraceMs, priority,
              diskHit.entry.tagVersions ?? Object.fromEntries((diskHit.entry.tags ?? []).map(tag => [tag, 0])),
              diskHit.entry.dependsOn);
          }
          this._ensureCachedReadAllowed(readProtectionEpoch);
          return diskHit.value;
        }

        // ── Tier 2: Redis (distributed, production-only by default) ──
        if (!this._redisDisabled) {
          try {
            const client = await this.getRedis();
            const redisStart = performance.now();
            const redisHit = await this._readRedisEntry<T>(client, k, true);
            this._ensureCachedReadAllowed(readProtectionEpoch);
            const redisElapsed = performance.now() - redisStart;
            this.watchdog.recordRedis(redisElapsed);
            this.cb.onSuccess();
            if (redisHit && !redisHit.stale && (redisHit.staleAt === undefined || redisHit.staleAt > Date.now() || optSwr > 0)) {
              const parsed = redisHit.value;
              if (this._getKeyMutationEpoch(k) !== mutationEpochAtStart) {
                this.logger.debug('Aborting L2 promotion — key was mutated or deleted during Redis read', { cacheKey });
                span.setAttribute('cache.aborted_mutation_race', true);
                const current = this.l1.get(k);
                const liveVal = (current && !current.isStale)
                  ? current.value as T
                  : parsed;
                return liveVal as T;
              }
              if (!this._promoteRedisEntry(k, redisHit, ttlMs, priority, readProtectionEpoch)) throw new Error('Redis entry expired during promotion');
              this._ensureCachedReadAllowed(readProtectionEpoch);
              this.counters.l2Hits++;
              this._notifyReadObserver(cacheKey, 'l2');
              this.logger.debug(redisHit.tagVersions ? 'L2 hit (Redis hash)' : 'L2 hit (Redis)', { cacheKey });
              span.setAttribute('cache.hit', true)
                .setAttribute('cache.item.tier', 'remote')
                .setAttribute('cache.hit_tier', 'l2');
              if (redisHit.staleAt !== undefined && redisHit.staleAt <= Date.now() && optSwr > 0 && !this.revalidating.has(k)) {
                this.revalidating.add(k);
                this.counters.swrRevalidations++;
                void this._revalidate(k, fetchFn, ttlMs, swrGraceMs, priority, redisHit.tagVersions, redisHit.dependsOn);
              }
              return parsed as T;
            }
          } catch (err) {
            if (err instanceof CacheInvalidationUnavailableError) throw err;
            this.cb.onFailure(err);
            this.logger.debug('Redis unavailable, continuing to fetch', { cacheKey, error: (err as Error).message });
          }
        }

        // Cache MISS across all tiers: fetchFn
        this._ensureCachedReadAllowed(readProtectionEpoch);
        span.setAttribute('cache.hit', false).setAttribute('cache.hit_tier', 'miss');
        this._notifyReadObserver(cacheKey);

        this.counters.fetches++;
        // Capture generations before origin work, never stamp an old result with
        // versions discovered only after the fetch has completed.
        const tagSnapshot = this.opts.tagStrategy === 'generational' && optTags?.length
          ? Object.fromEntries(await Promise.all(optTags.map(async tag => [tag, await this._getTagVersion(tag)])))
          : undefined;
        this._ensureCachedReadAllowed(readProtectionEpoch);
        const fetchStart  = Date.now();
        let data: T;
        try {
          data = this._prepareWriteValue(await this._runOrigin(fetchFn));
        } catch (fetchErr) {
          span.setStatus({
            code: 2,
            message: fetchErr instanceof Error ? fetchErr.message : String(fetchErr),
          });
          span.recordException?.(fetchErr);
          throw fetchErr;
        }
        const delta       = Date.now() - fetchStart;
        this._ensureCachedReadAllowed(readProtectionEpoch);

        // Negative caching: null/undefined results get their own (shorter) TTL
        const notFoundTtlMs = (optNotFoundTtl ?? this.opts.notFoundTtl) * 1_000;
        let effectiveTtl  = (data == null && notFoundTtlMs > 0) ? notFoundTtlMs : ttlMs;

        if (this.latencyTracker && data != null) {
          this.latencyTracker.record(k, delta);
          const p95 = this.latencyTracker.p95(k);
          if (p95 !== null) {
            effectiveTtl = Math.min(effectiveTtl, resolveAdaptiveTtlMs(
              p95,
              this.opts.adaptiveTtlMultiplier,
              this.opts.adaptiveTtlMinMs,
              this.opts.adaptiveTtlMaxMs,
            ));
          }
        }

        const staleAt  = swrGraceMs > 0 ? Date.now() + effectiveTtl : undefined;
        const storeTtl = swrGraceMs > 0 ? effectiveTtl + swrGraceMs : effectiveTtl;

        const activeTagVersions = tagSnapshot;
        if (optTags?.length && this.opts.tagStrategy === 'generational' && await this._isGenerationalEntryStale(tagSnapshot)) return data;
        this._ensureCachedReadAllowed(readProtectionEpoch);

        if (this._getKeyMutationEpoch(k) !== mutationEpochAtStart) {
          this.logger.debug('Aborting in-flight cache commit — key was mutated or deleted during fetch', { cacheKey });
          span.setAttribute('cache.aborted_mutation_race', true);
          const current = this.l1.get(k);
          if (current && !current.isStale) {
            const freshVal = current.value as T;
            return freshVal;
          }
          return data;
        }

        const writeTs = Date.now();
        const revision = crypto.randomUUID();
        this._invalidateDiskKey(k);
        const packed = this.codec.encode(data);
        this.l1.setPacked(k, packed, data, storeTtl, priority, staleAt, delta, activeTagVersions, writeTs, optTags, optDependencies, revision);
        const admitted = this.l1.getEntry(k);
        const expiresAt = admitted?.revision === revision ? admitted.expiresAt : writeTs + storeTtl;
        this._restoreEntryMetadata(k, { tags: optTags, dependsOn: optDependencies, expiresAt });

        if (!this._redisDisabled && this.opts.l2WriteMode === 'read-write') {
          try {
            await this._writeRedisEntry(k, data, expiresAt, writeTs, revision, activeTagVersions, staleAt, optTags, optDependencies,
              () => this._cachedReadAllowed(readProtectionEpoch) && this._getKeyMutationEpoch(k) === mutationEpochAtStart, packed);
            this.cb.onSuccess();
            this.logger.debug('Cached L1+L2', { cacheKey, ttlSeconds, encrypted: this.enc.isEnabled });
          } catch (err) {
            this.cb.onFailure(err);
            this.logger.debug('Cached L1 only (Redis unavailable)', { cacheKey });
          }
        } else {
          this.logger.debug('Cached L1', { cacheKey });
        }

        return data;
      } finally {
        finishDependencies();
        if (this.inflight.get(k) === executionPromise) this.inflight.delete(k);
        span.end();
      }
    });

    this.inflight.set(k, executionPromise);
    return this._prepareReadValue(await executionPromise, readProtectionEpoch);
  }

  /**
   * Graceful shutdown flusher for Kubernetes preStop hooks, NestJS onApplicationShutdown,
   * or manual microservice teardown.
   *
   * Flushes both local disk and remote cloud snapshots (S3/R2/GCS), returning a Promise
   * that resolves when the upload completes or after `timeoutMs` expires.
   *
   * @param timeoutMs Maximum time permitted for snapshot persistence before timing out. Default: 8000ms.
   */
  async flushSnapshotOnShutdown(timeoutMs = 8_000): Promise<boolean> {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('Shutdown timeout must be finite and non-negative');
    const deadline = performance.now() + timeoutMs;
    let timedOut = false;
    const flusher = async (): Promise<boolean> => {
      let localOk = true;
      let remoteOk = true;

      if (!this._diskDisabled) {
        localOk = await this._drainPendingDiskWork(timeoutMs);
        if (!localOk) this.logger.warn('flushSnapshotOnShutdown: disk writes did not drain before snapshot deadline');
        if (!localOk || timedOut || this._destroyed || performance.now() >= deadline) return false;
        // writeSnapshot() swallows its own error and returns a boolean; the
        // previous try/catch could never observe a failure and always reported
        // success even when the destination was unwritable.
        localOk = this.writeSnapshot();
        if (!localOk) this.logger.warn('flushSnapshotOnShutdown: disk snapshot write failed');
      }

      if (this.opts.remoteSnapshot && this.opts.remoteSnapshot.saveOnShutdown !== false) {
        if (timedOut || this._destroyed || performance.now() >= deadline) return false;
        try {
          remoteOk = await this.writeRemoteSnapshot();
        } catch (err) {
          remoteOk = false;
          this.logger.warn('flushSnapshotOnShutdown: remote snapshot upload failed', { error: (err as Error).message });
        }
      }

      return localOk && remoteOk;
    };

    let timer: NodeJS.Timeout | null = null;
    try {
      return await Promise.race([
        flusher(),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            this.logger.warn(`flushSnapshotOnShutdown timed out after ${timeoutMs}ms`);
            resolve(false);
          }, timeoutMs);
          if (timer.unref) timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async _drainPendingDiskWork(timeoutMs: number): Promise<boolean> {
    if (this._diskDisabled) return true;
    const deadline = performance.now() + timeoutMs;
    while (true) {
      if (this._pendingSpillCount > 0) {
        if (performance.now() >= deadline) return false;
        await new Promise<void>(resolve => setImmediate(resolve));
        continue;
      }
      const remaining = Math.max(0, deadline - performance.now());
      if (!await this.disk.drain(remaining)) return false;
      if (this._pendingSpillCount === 0 && this.disk.backpressure.getStats().activeWrites === 0 &&
          this.disk.backpressure.getStats().pendingWrites === 0) return true;
      if (performance.now() >= deadline) return false;
    }
  }

  /**
   * Internal graceful shutdown trigger invoked by ProcessTerminationBus.
   */
  _triggerShutdown(): void {
    if (!this._diskDisabled) this.writeSnapshot();
    if (this.opts.remoteSnapshot && this.opts.remoteSnapshot.saveOnShutdown !== false) {
      void this.flushSnapshotOnShutdown();
    }
  }

  /**
   * Universal fetch-and-cache wrapper with an ergonomic options object.
   *
   * Drop-in ergonomic alternative to `get()` matching developer expectations
   * from `cache-manager` and `keyv`.
   *
   * @param cacheKey - Unique cache key.
   * @param fetchFn  - Executed on a cache miss to retrieve fresh data.
   * @param options  - Optional configuration object (TTL, SWR, tags, priority, etc.).
   *
   * @example
   * const user = await cache.wrap(`user:${id}`, () => db.user.findUnique({ where: { id } }), {
   *   ttl: 300,
   *   swr: 60,
   *   tags: ['users'],
   * });
   */
  wrap<T>(cacheKey: string, fetchFn: (signal?: AbortSignal) => Promise<T>, options?: WrapOptions): Promise<T> {
    const ttl = options?.ttl ?? 300;
    return this.get<T>(cacheKey, fetchFn, ttl, options);
  }

  private async _revalidate<T>(
    cacheKey:  string,
    fetchFn:   (signal?: AbortSignal) => Promise<T>,
    ttlMs:     number,
    swrGraceMs: number,
    priority:  CachePriority,
    knownTagVersions?: Record<string, number>,
    knownDependencies?: string[],
  ): Promise<void> {
    const startEpoch = this._getKeyMutationEpoch(cacheKey);
    const readProtectionEpoch = this._invalidationReadEpoch;
    const previous = this.l1.getEntry(cacheKey);
    const tags = previous?.tags ?? Object.keys(knownTagVersions ?? {});
    const dependencies = previous?.dependsOn ?? knownDependencies;
    let finishDependencies = () => {};
    let finishBackground = () => {};
    try {
      this._ensureCachedReadAllowed(readProtectionEpoch);
      finishBackground = this._backgroundWork.acquire();
      finishDependencies = this._trackPendingDependencies(cacheKey, dependencies);
      const fetchStart = Date.now();
      const data       = this._prepareWriteValue(await this._runOrigin(fetchFn));
      const delta      = Date.now() - fetchStart;
      const staleAt    = Date.now() + ttlMs;

      // Invalidation fence: if the key was deleted or mutated while fetchFn was in-flight, abort commit!
      if (this._destroyed || !this._cachedReadAllowed(readProtectionEpoch) || this._getKeyMutationEpoch(cacheKey) !== startEpoch) {
        this.logger.debug('SWR: aborting revalidation commit — key was mutated or deleted during fetch', { cacheKey });
        return;
      }

      // Keep the latency tracker current during SWR background revalidations too
      if (this.latencyTracker && data != null) this.latencyTracker.record(cacheKey, delta);

      let activeTagVersions: Record<string, number> | undefined;
      const l1Existing = this.l1.get(cacheKey);
      const tagVersionsSource = l1Existing?.tagVersions ?? knownTagVersions;
      if (this.opts.tagStrategy === 'generational' && tagVersionsSource) {
        const tags = Object.keys(tagVersionsSource);
        const vers = await Promise.all(tags.map(tag => this._getTagVersion(tag)));
        activeTagVersions = {};
        for (let i = 0; i < tags.length; i++) {
          activeTagVersions[tags[i]] = vers[i];
        }
        if (knownTagVersions) {
          for (const t of tags) {
            if (knownTagVersions[t] !== undefined && activeTagVersions[t] !== knownTagVersions[t]) {
              this.logger.debug('SWR: aborting revalidation commit — tag version bumped during revalidation', { cacheKey, tag: t });
              return;
            }
          }
        }
      }

      if (this._destroyed || !this._cachedReadAllowed(readProtectionEpoch) || this._getKeyMutationEpoch(cacheKey) !== startEpoch) {
        this.logger.debug('SWR: aborting revalidation commit — key was mutated or deleted during tag resolution', { cacheKey });
        return;
      }

      const writeTs = Date.now();
      const revision = crypto.randomUUID();
      this._invalidateDiskKey(cacheKey);
      const packed = this.codec.encode(data);
      this.l1.setPacked(cacheKey, packed, data, ttlMs + swrGraceMs, priority, staleAt, delta, activeTagVersions, writeTs, tags, dependencies, revision);
      const admitted = this.l1.getEntry(cacheKey);
      const expiresAt = admitted?.revision === revision ? admitted.expiresAt : writeTs + ttlMs + swrGraceMs;
      this._restoreEntryMetadata(cacheKey, { tags, dependsOn: dependencies, expiresAt });

      if (!this._redisDisabled && this.opts.l2WriteMode === 'read-write') {
        try {
          await this._writeRedisEntry(cacheKey, data, expiresAt, writeTs, revision, activeTagVersions, staleAt, tags, dependencies,
            () => this._cachedReadAllowed(readProtectionEpoch) && this._getKeyMutationEpoch(cacheKey) === startEpoch, packed);
        } catch { /* ok */ }
      }
      this.logger.debug('SWR: revalidation complete', { cacheKey });
    } catch (err) {
      if (!(err instanceof CacheCapacityError) && !this._destroyed && this._cachedReadAllowed(readProtectionEpoch) && previous && this.opts.staleIfError > 0 && this._getKeyMutationEpoch(cacheKey) === startEpoch) {
        const additionalMs = this.opts.staleIfError * 1_000;
        const horizon = (previous.setAt ?? 0) + (previous.ttlMs ?? 0) + additionalMs;
        if (this.l1.getEntry(cacheKey)?.revision === previous.revision && this.l1.bumpExpiry(cacheKey, additionalMs, horizon)) {
          const retained = this.l1.getEntry(cacheKey);
          if (retained?.dependsOn?.length) this._dependencyExpirations.set(cacheKey, retained.expiresAt);
          if (retained?.tags?.length) {
            this._rememberTags(cacheKey, retained.tags, retained.expiresAt);
            if (this.opts.tagStrategy === 'set') await this._registerTags(cacheKey, retained.tags, retained.expiresAt);
          }
        }
        this.logger.debug('SWR: revalidation failed, stale-if-error extending expiry', {
          cacheKey, staleIfErrorSecs: this.opts.staleIfError,
        });
      } else {
        this.logger.debug('SWR: revalidation failed', { cacheKey, error: (err as Error).message });
      }
    } finally {
      finishDependencies();
      finishBackground();
      this.revalidating.delete(cacheKey);
    }
  }

  // ── Explicit set / delete ─────────────────────────────────────────────────

  /** Explicitly write a value into L1 (+ L2 in production). */
  async set<T>(cacheKey: string, data: T, ttlSeconds = 300, priority?: CachePriority, opts?: { tags?: string[]; dependsOn?: string[] }): Promise<void> {
    return this._set(cacheKey, data, ttlSeconds, priority, opts);
  }

  private async _set<T>(cacheKey: string, data: T, ttlSeconds = 300, priority?: CachePriority,
    opts?: { tags?: string[]; dependsOn?: string[] }, readEpoch?: number): Promise<void> {
    this._assertActive('set');
    if (readEpoch !== undefined) this._ensureCachedReadAllowed(readEpoch);
    data = this._prepareWriteValue(data);
    const span  = this._startSpan('tricache.set');
    if (this.opts.tracer) {
      span.setAttribute('cache.key_prefix', cacheKey.split(':')[0]);
      span.setAttribute('cache.ttl', ttlSeconds);
    }
    let finishDependencies = () => {};
    try {
      // ttl 0 = indefinite (documented contract, used by the NestJS store): map to
      // a far-future expiry instead of computing expiresAt = now + 0ms, which
      // created an instantly-expired entry that could never be read.
      const effectiveTtlSeconds = ttlSeconds > 0 ? ttlSeconds : (ttlSeconds === 0 ? INDEFINITE_TTL_SECONDS : ttlSeconds);
      const ttlMs = this._jitterTtl(effectiveTtlSeconds * 1_000);
      const p     = priority ?? inferPriority(cacheKey);
      const k     = this.nk(cacheKey);
      const existingEntry = this.l1.getEntry(k);
      const requestedTags = opts?.tags ?? existingEntry?.tags ?? this.keyTags.get(k)?.tags;
      const requestedDependencies = opts?.dependsOn ?? existingEntry?.dependsOn;
      finishDependencies = this._trackPendingDependencies(k, requestedDependencies, true);
      const epoch = this._getKeyMutationEpoch(k);
      this.inflight.delete(k);
      this._invalidateDiskKey(k);
      this.counters.sets++;

      let activeTagVersions: Record<string, number> | undefined;
      const tagsToRegister = requestedTags?.length
        ? (this.opts.hierarchicalTags ? expandHierarchicalTags(requestedTags, this.opts.tagHierarchyDelimiter) : requestedTags)
        : undefined;

      if (tagsToRegister?.length && this.opts.tagStrategy === 'generational') {
        const vers = await Promise.all(tagsToRegister.map(tag => this._getTagVersion(tag)));
        activeTagVersions = {};
        for (let i = 0; i < tagsToRegister.length; i++) {
          activeTagVersions[tagsToRegister[i]] = vers[i];
        }
      }

      if (readEpoch !== undefined) this._ensureCachedReadAllowed(readEpoch);
      if (this._destroyed || this._getKeyMutationEpoch(k) !== epoch) return;
      const writeTs = Date.now();
      const revision = crypto.randomUUID();
      const packed = this.codec.encode(data);
      this.l1.setPacked(k, packed, data, ttlMs, p, undefined, undefined, activeTagVersions, writeTs, tagsToRegister, requestedDependencies, revision);
      const admitted = this.l1.getEntry(k);
      const expiresAt = admitted?.revision === revision ? admitted.expiresAt : writeTs + ttlMs;
      this._rememberTags(k, tagsToRegister ?? [], expiresAt);

      // Register dependency patterns: when any key matching a pattern is deleted,
      // this key (k) is automatically cascaded.
      this._registerDependencies(k, requestedDependencies, expiresAt);

      if (!this._redisDisabled && this.opts.l2WriteMode === 'read-write') {
        try {
          await this._writeRedisEntry(k, data, expiresAt, writeTs, revision, activeTagVersions, undefined, tagsToRegister, requestedDependencies,
            () => (readEpoch === undefined || this._cachedReadAllowed(readEpoch)) && this._getKeyMutationEpoch(k) === epoch, packed);
          this.cb.onSuccess();
        } catch (err) {
          this.cb.onFailure(err);
          this.logger.debug('set: Redis unavailable', { cacheKey, error: (err as Error).message });
        }
      }

      if (this.opts.awaitInvalidationBackplane) {
        await this.publishInvalidation('del', k);
      } else {
        void this.publishInvalidation('del', k);
      }
    } catch (err) {
      span.setStatus({ code: 2, message: err instanceof Error ? err.message : String(err) });
      span.recordException?.(err);
      throw err;
    } finally {
      finishDependencies();
      span.end();
    }
  }

  /**
   * Retain remote discovery through the entry's hard deadline plus cleanup grace.
   * Each atomic registration initializes new sets and only extends expiring sets;
   * existing persistent sets retain their unknown member lifetimes. Local metadata
   * is maintained at admission/retention changes. Redis failure remains best effort.
   */
  private async _registerTags(k: string, tags: string[], expiresAt: number): Promise<void> {
    const deadline = Math.ceil(expiresAt) + TAG_REGISTRY_GRACE_MS;
    if (!Number.isSafeInteger(deadline) || deadline <= 0) return;
    const uniqueTags = Array.from(new Set(tags));
    if (!this._redisDisabled && this.opts.l2WriteMode === 'read-write') {
      try {
        const client = await this.getRedis();
        const results = await Promise.allSettled(uniqueTags.map(tag =>
          client.eval(LUA_REGISTER_TAG, 1, this.tagIndexKey(tag), k, String(deadline))));
        const failed = results.find(result => result.status === 'rejected');
        if (failed?.status === 'rejected') throw failed.reason;
        this.cb.onSuccess();
      } catch (err) {
        this.cb.onFailure(err);
        this.logger.debug('Tag registry registration failed', { error: (err as Error).message });
      }
    }
  }

  /**
   * Delete one key or a glob pattern (supports `*` wildcard).
   *
   * @example
   * await cache.delete('user:abc:profile');       // exact key
   * await cache.delete('user:abc:*');              // all keys for user abc
   */
  async delete(cacheKey: string): Promise<void> {
    this._assertActive('delete');
    const span      = this._startSpan('tricache.delete');
    if (this.opts.tracer) span.setAttribute('cache.key_prefix', cacheKey.split(':')[0]);
    let finishInvalidation = () => {};
    let cascade: DependencyCascade | undefined;
    try {
      const isPattern = cacheKey.includes('*');
      const k         = this.nk(cacheKey);
      finishInvalidation = this._beginRedisInvalidation(k, isPattern);
      this.counters.deletes++;

      if (isPattern) {
        cascade = this._cascadeDependenciesForPattern(k);
        this._fenceInvalidation();
        const pfx = k.endsWith('*') ? k.slice(0, -1) : k;
        for (const liveKey of this.l1.liveKeys()) {
          if (liveKey.startsWith(pfx)) {
            this._bumpKeyMutation(liveKey);
          }
        }
        for (const inflightKey of Array.from(this.inflight.keys())) {
          if (inflightKey.startsWith(pfx)) {
            this._bumpKeyMutation(inflightKey);
            this.inflight.delete(inflightKey);
          }
        }
        this._addPatternTombstone(k);
        this.l1.deletePattern(k);
        this._removePatternFromIndices(k);
        for (const ktKey of Array.from(this.keyTags.keys())) {
          if (this._matchesGlob(ktKey, k)) this._removeKeyTags(ktKey);
        }
        for (const kdKey of Array.from(this.keyDependencies.keys())) {
          if (this._matchesGlob(kdKey, k)) this._removeKeyDependencies(kdKey);
        }
      } else {
        // Resolve the graph before L1 eviction callbacks remove dependency edges.
        cascade = this._cascadeDependencies(k);
        this._bumpKeyMutation(k);
        this.inflight.delete(k);
        this.l1.delete(k);
        this._invalidateDiskKey(k);
        this._removeKeyTags(k);
        this._removeKeyDependencies(k);
        this._l1Counters.delete(k);
      }

      if (!this._redisDisabled && this.opts.l2WriteMode === 'read-write') {
        try {
          const client = await this.getRedis();
          if (isPattern) {
            const keys = await this._scanKeys(client, k);
            await this._deleteRedisKeys(client, [...new Set([...keys, ...(cascade?.keys ?? [])])]);
          } else {
            if (cascade?.keys.length) {
              await this._deleteRedisKeys(client, [k, ...cascade.keys]);
            } else if (this.opts.autoPipeline && this.pipeliner) {
              await this.pipeliner.del(k);
            } else {
              await client.del(k);
            }
          }
          this.cb.onSuccess();
        } catch (err) {
          this.cb.onFailure(err);
          this.logger.debug('delete: Redis unavailable', { cacheKey, error: (err as Error).message });
        }
      }

      const publication = isPattern
        ? this._publishPatternAndKeyInvalidations(k, cascade?.keys ?? [])
        : this._publishKeyInvalidations([k, ...(cascade?.keys ?? [])]);
      if (this.opts.awaitInvalidationBackplane) await publication;
      else void publication;
    } catch (err) {
      span.setStatus({ code: 2, message: err instanceof Error ? err.message : String(err) });
      span.recordException?.(err);
      throw err;
    } finally {
      cascade?.finish();
      finishInvalidation();
      span.end();
    }
  }

  // ── Counter (distributed rate limiting) ──────────────────────────────────

  /**
   * Distributed counter.
   *
   * When Redis is active, one single-key script increments and applies missing
   * expiry, returning the new fleet-wide value. A positive TTL starts a fixed
   * window only when no expiry exists; subsequent increments do not extend it.
   * Omitted/zero TTL creates a permanent counter and preserves existing expiry.
   * Positive fractional seconds round up to milliseconds. Invalid TTLs reject
   * before mutation. On a Redis error it increments `counters.errors`
   * and, by default, fails OPEN — returning `0` so a caller's
   * `if (count > LIMIT) reject()` guard does NOT reject during an outage. Set
   * `failClosed: true` to re-throw the error instead, enforcing the limit even
   * when Redis is unavailable.
   *
   * When Redis is disabled (or `disableRedis: true`), this maintains an
   * IN-PROCESS counter with the same TTL semantics so dev/test rate-limiting
   * works locally. The returned value is the local count (1, 2, 3, …), NOT 0 —
   * a one-time warning is logged because rate-limiting is then per-instance, not
   * fleet-wide.
   */
  async increment(cacheKey: string, ttlSeconds?: number): Promise<number> {
    this._assertActive('increment');
    const ttlMs = ttlSeconds === undefined ? 0 : Math.ceil(ttlSeconds * 1_000);
    if ((ttlSeconds !== undefined && (!Number.isFinite(ttlSeconds) || ttlSeconds < 0)) ||
        !Number.isSafeInteger(ttlMs) || !Number.isSafeInteger(Date.now() + ttlMs)) {
      throw new RangeError('Counter TTL must be finite, non-negative, and fit an integer-millisecond deadline');
    }
    const k = this.nk(cacheKey);

    if (this._redisDisabled || this.opts.l2WriteMode === 'read-only') {
      if (!this._incrementFallbackWarned) {
        this._incrementFallbackWarned = true;
        this.logger.warn(
          'tricache: increment() using in-process counter — rate limiting is NOT fleet-wide (Redis disabled)',
          { cacheKey },
        );
      }
      const now   = Date.now();
      const entry = this._l1Counters.get(k);
      if (entry && entry.expiresAt > now) {
        if (!Number.isSafeInteger(entry.value + 1)) throw new RangeError('Counter value exceeds the safe integer range');
        if (ttlMs > 0 && entry.expiresAt === Infinity) entry.expiresAt = now + ttlMs;
        entry.value++;
        return entry.value;
      }
      if (this._l1Counters.size >= 50_000 && !this._l1Counters.has(k)) {
        for (const [ck, cv] of this._l1Counters) {
          if (cv.expiresAt <= now) this._l1Counters.delete(ck);
        }
        if (this._l1Counters.size >= 50_000) {
          const oldest = this._l1Counters.keys().next().value;
          if (oldest !== undefined) this._l1Counters.delete(oldest);
        }
      }
      this._l1Counters.set(k, { value: 1, expiresAt: ttlMs > 0 ? now + ttlMs : Infinity });
      return 1;
    }

    try {
      const client = await this.getRedis();
      const result = await client.eval(LUA_INCREMENT_COUNTER, 1, k, String(ttlMs));
      const count = typeof result === 'number' ? result
        : typeof result === 'string' && result.trim() !== '' ? Number(result) : NaN;
      if (!Number.isSafeInteger(count)) throw new Error('Invalid Redis counter result: expected a safe integer');
      this.cb.onSuccess();
      return count;
    } catch (err) {
      this.counters.counterErrors++;
      this.cb.onFailure(err);
      this.logger.error('increment: Redis error', { cacheKey }, err as Error);
      if (this.opts.failClosed) throw err;
      return 0;
    }
  }

  // ── Clear / Rebalance / TTL ────────────────────────────────────────────────

  /**
   * Flush all cached entries, or only those whose key starts with `prefix`.
   *
   * @example
   * await cache.clear();           // flush everything
   * await cache.clear('user:abc'); // flush all keys for one user
   */
  async clear(prefix?: string): Promise<void> {
    this._assertActive('clear');
    const span = this._startSpan('tricache.clear');
    if (this.opts.tracer) span.setAttribute('cache.prefix', prefix || '*');
    let finishInvalidation = () => {};
    let cascade: DependencyCascade | undefined;
    try {
      this.counters.deletes++;
      const k = prefix
        ? this.nk(prefix.includes('*') ? prefix : `${prefix}*`)
        : undefined;
      finishInvalidation = this._beginRedisInvalidation(k ?? this.nk('*'), true);

      if (k) {
        cascade = this._cascadeDependenciesForPattern(k);
        this._fenceInvalidation();
        const pfx = k.endsWith('*') ? k.slice(0, -1) : k;
        for (const liveKey of this.l1.liveKeys()) {
          if (liveKey.startsWith(pfx)) {
            this._bumpKeyMutation(liveKey);
          }
        }
        for (const inflightKey of Array.from(this.inflight.keys())) {
          if (inflightKey.startsWith(pfx)) {
            this._bumpKeyMutation(inflightKey);
            this.inflight.delete(inflightKey);
          }
        }
        this._addPatternTombstone(k);
        this.l1.deletePattern(k);
        this._removePatternFromIndices(k);
      } else {
        this._globalEpoch++;
        this.inflight.clear();
        this._patternTombstones.length = 0;
        this.l1.clear();
        if (!this._diskDisabled) this.disk.clear();
        this._l1Counters.clear();
        this.tagIndex.clear();
        this.keyTags.clear();
        this.tagVersions.clear();
        this._clearDependencyMetadata();
        this._pendingDiskDeletes.clear();
        this._keyMutationEpochs.clear();
      }

      if (!this._redisDisabled && this.opts.l2WriteMode === 'read-write') {
        try {
          const client  = await this.getRedis();
          const pattern = k ?? `${this._dataPrefix}*`;
          const keys    = await this._scanKeys(client, pattern);
          await this._deleteRedisKeys(client, [...new Set([...keys, ...(cascade?.keys ?? [])])]);
        } catch (err) {
          this.logger.debug('clear: Redis unavailable', { error: (err as Error).message });
        }
      }

      const publication = this._publishPatternAndKeyInvalidations(k ?? `${this._dataPrefix}*`, cascade?.keys ?? []);
      if (this.opts.awaitInvalidationBackplane) await publication;
      else void publication;
    } catch (err) {
      span.setStatus({ code: 2, message: err instanceof Error ? err.message : String(err) });
      span.recordException?.(err);
      throw err;
    } finally {
      cascade?.finish();
      finishInvalidation();
      span.end();
    }
  }

  /**
   * Evict L1 entries that violate the current category or global capacity limits.
   * Useful after a write burst or after adding stricter `categoryLimits`.
   * Returns the number of entries evicted.
   */
  rebalance(): number {
    this._assertActive('rebalance');
    return this.l1.rebalance();
  }

  /**
   * Return the remaining TTL in seconds for a key currently in L1.
   * Returns null if the key is absent from L1 or has already expired.
   * Only reflects L1 state — does not query Redis or disk.
   */
  ttl(cacheKey: string): number | null {
    this._assertActive('ttl');
    this._ensureCachedReadAllowed();
    const key = this.nk(cacheKey);
    return this._isLocallyInvalidated(this.l1.getEntry(key)) ? null : this.l1.ttl(key);
  }

  /**
   * Return true if the key exists in L1 and has not expired.
   * Bloom-filter fast path — no fetch, no disk or Redis round-trip.
   */
  has(cacheKey: string): boolean {
    this._assertActive('has');
    this._ensureCachedReadAllowed();
    const key = this.nk(cacheKey);
    return !this._isLocallyInvalidated(this.l1.getEntry(key)) && this.l1.has(key);
  }

  // ── Iteration ─────────────────────────────────────────────────────────────

  /**
   * Lazily yield every non-expired L1 key, stripped of its namespace prefix.
   *
   * @example
   * for (const key of cache.keys()) console.log(key);
   */
  *keys(): Generator<string> {
    this._assertActive('keys');
    this._ensureCachedReadAllowed();
    const readEpoch = this._invalidationReadEpoch;
    const prefix = this._dataPrefix;
    for (const key of this.l1.liveKeys()) {
      if (!key.startsWith(prefix)) continue;
      if (this._isLocallyInvalidated(this.l1.getEntry(key))) continue;
      this._ensureCachedReadAllowed(readEpoch);
      yield key.slice(prefix.length);
      this._ensureCachedReadAllowed(readEpoch);
    }
    this._ensureCachedReadAllowed(readEpoch);
  }

  /**
   * Lazily yield every non-expired L1 value.
   * Each value is the cached (pre-deserialized) JS object — no unpack overhead.
   *
   * @example
   * for (const val of cache.values<User>()) console.log(val.id);
   */
  *values<T = unknown>(): Generator<T> {
    this._assertActive('values');
    this._ensureCachedReadAllowed();
    const readEpoch = this._invalidationReadEpoch;
    const prefix = this._dataPrefix;
    for (const [key, entry] of this.l1.liveEntries()) {
      if (!key.startsWith(prefix)) continue;
      if (this._isLocallyInvalidated(entry)) continue;
      yield this._prepareReadValue(this.l1.resolveValue(entry) as T, readEpoch);
      this._ensureCachedReadAllowed(readEpoch);
    }
    this._ensureCachedReadAllowed(readEpoch);
  }

  /**
   * Lazily yield every non-expired L1 [key, value] pair.
   * Keys are stripped of their namespace prefix.
   *
   * @example
   * for (const [key, val] of cache.entries<User>()) console.log(key, val.id);
   */
  *entries<T = unknown>(): Generator<[string, T]> {
    this._assertActive('entries');
    this._ensureCachedReadAllowed();
    const readEpoch = this._invalidationReadEpoch;
    const prefix = this._dataPrefix;
    for (const [key, entry] of this.l1.liveEntries()) {
      if (!key.startsWith(prefix)) continue;
      if (this._isLocallyInvalidated(entry)) continue;
      yield [key.slice(prefix.length), this._prepareReadValue(this.l1.resolveValue(entry) as T, readEpoch)];
      this._ensureCachedReadAllowed(readEpoch);
    }
    this._ensureCachedReadAllowed(readEpoch);
  }

  /**
   * High-throughput bulk scan over all live L1 entries.
   *
   * Compared with `entries()` this avoids generator frame overhead, per-entry
   * `[key, value]` tuple allocation, and the `key.slice()` allocation when the
   * caller uses the `offset` parameter instead of pre-slicing.
   *
   * ```typescript
   * // Zero extra string allocations — use rawKey + offset directly:
   * cache.scan((rawKey, value, offset) => {
   *   const key = rawKey.slice(offset); // allocate only if needed
   *   sync(key, value as User);
   * });
   * ```
   *
   * @param fn Called once per live L1 entry.
   *           `rawKey`  — key with namespace prefix still attached.
   *           `value`   — deserialized cached value.
   *           `offset`  — `rawKey.slice(offset)` gives the bare key without namespace.
   */
  scan<T = unknown>(fn: (rawKey: string, value: T, offset: number) => void): void {
    this._assertActive('scan');
    this._ensureCachedReadAllowed();
    const readEpoch = this._invalidationReadEpoch;
    const prefixLen = this._dataPrefix.length;
    this.l1.scan((key, entry, pfx) => {
      if (this._isLocallyInvalidated(entry)) return;
      fn(key, this._prepareReadValue(this.l1.resolveValue(entry) as T, readEpoch), pfx);
      this._ensureCachedReadAllowed(readEpoch);
    }, prefixLen);
    this._ensureCachedReadAllowed(readEpoch);
  }

  /**
    * Extend the TTL of a key in L1 and Redis without fetching.
   * Returns `false` if the key is absent or already expired.
   *
   * @param newTtlSeconds - The new TTL from now, in seconds.
   */
  async touch(cacheKey: string, newTtlSeconds: number): Promise<boolean> {
    this._assertActive('touch');
    this._ensureCachedReadAllowed();
    const readEpoch = this._invalidationReadEpoch;
    if (!Number.isFinite(newTtlSeconds) || newTtlSeconds <= 0) throw new Error('touch TTL must be finite and positive');
    const k   = this.nk(cacheKey);
    if (this._isLocallyInvalidated(this.l1.getEntry(k))) return false;
    const epoch = this._getKeyMutationEpoch(k);
    const hit = this.l1.touch(k, newTtlSeconds * 1_000);
    const entry = this.l1.getEntry(k);
    const expiresAt = entry?.expiresAt;
    if (hit && entry?.tags?.length) {
      this._rememberTags(k, entry.tags, expiresAt!);
      if (this.opts.tagStrategy === 'set') await this._registerTags(k, entry.tags, expiresAt!);
    }
    if (hit && entry?.dependsOn?.length) this._dependencyExpirations.set(k, expiresAt!);
    if (hit && !this._redisDisabled && this.opts.l2WriteMode === 'read-write') {
      try {
        const client = await this.getRedis();
        if (this._destroyed || this._getKeyMutationEpoch(k) !== epoch) return this._prepareReadValue(hit, readEpoch);
        if (entry && typeof client.pttl === 'function' && typeof client.eval === 'function') {
          let replacement = '';
          if (this.enc.isEnabled && (this.enc.mode === 'aes-256-gcm' || this.enc.mode === 'aes-128-gcm') && typeof client.hgetall === 'function') {
            let hash: Record<string, string> | undefined;
            try { hash = await client.hgetall(k); }
            catch (error) { if (!(error instanceof Error) || !error.message.includes('WRONGTYPE')) throw error; }
            if (hash?.d) {
              if (hash.r !== entry.revision) return this._prepareReadValue(hit, readEpoch);
              const value = await this._decryptAndDeserialize(hash.d, this._redisContext(k, hash));
              hash.e = String(expiresAt);
              replacement = await this._serializeAndEncrypt(PREFIX_MSGPACK + this.codec.encode(value).toString('base64'), this._redisContext(k, hash));
            }
          }
          if (this._destroyed || this._getKeyMutationEpoch(k) !== epoch) return this._prepareReadValue(hit, readEpoch);
          await client.eval(LUA_TOUCH_CACHE_ENTRY, 1, k, entry.revision ?? '', String(expiresAt), String(Math.ceil(newTtlSeconds * 1000)), replacement);
        } else await client.expire(k, Math.ceil(newTtlSeconds));
        this.cb.onSuccess();
      } catch { /* ok */ }
    }
    return this._prepareReadValue(hit, readEpoch);
  }

  /**
   * Return the cached value from L1 **only if it is fresh** (not in the SWR grace window).
   * Returns `null` when the key is absent, expired, or stale — without triggering a fetch.
   *
   * @example
   * const fresh = cache.getIfFresh('user:123');
   * if (fresh !== null) return fresh; // serve from L1, no network hop
   */
  private _isLocallyInvalidated(entry: SmartCacheEntry | undefined): boolean {
    return Boolean(entry?.tagVersions && Object.entries(entry.tagVersions).some(([tag, version]) =>
      (this.tagVersions.get(tag)?.version ?? 0) > version));
  }

  getIfFresh<T = unknown>(cacheKey: string): T | null {
    this._assertActive('getIfFresh');
    this._ensureCachedReadAllowed();
    const readEpoch = this._invalidationReadEpoch;
    const k     = this.nk(cacheKey);
    const entry = this.l1.getEntry(k);
    if (!entry) return null;
    const now = Date.now();
    if (entry.expiresAt <= now) return null;               // expired
    if (entry.staleAt !== undefined && entry.staleAt < now) return null; // in SWR grace
    if (entry.tagVersions && Object.entries(entry.tagVersions).some(([tag, version]) => (this.tagVersions.get(tag)?.version ?? 0) > version)) return null;
    return this._prepareReadValue((entry.value !== undefined ? entry.value : this.codec.decode(entry.data)) as T, readEpoch);
  }

  private _prepareWriteValue<T>(value: T): T {
    return this.opts.cloneStrategy === 'structuredClone' && value !== null && typeof value === 'object'
      ? structuredClone(value) : value;
  }

  private _prepareReadValue<T>(val: T, readEpoch?: number): T {
    if (this.opts.frozen) deepFreeze(val);
    const result = (this.opts.cloneStrategy === 'structuredClone' && val != null && typeof val === 'object')
      ? structuredClone(val)
      : val;
    this._ensureCachedReadAllowed(readEpoch);
    return result;
  }

  /**
   * Origin-free read across L1, optional disk, and Redis without invoking a fetcher.
   * Returns the cached value if found and valid, or `null` if absent / expired.
   * Promotes hits and updates metrics/access policy; it can perform stale cleanup.
   *
   * @example
   * const val = await cache.peek<User>('user:123');
   */
  async peek<T = unknown>(cacheKey: string): Promise<T | null> {
    this._assertActive('peek');
    this._ensureCachedReadAllowed();
    const readProtectionEpoch = this._invalidationReadEpoch;
    const k = this.nk(cacheKey);
    const epoch = this._getKeyMutationEpoch(k);
    this.counters.gets++;

    // 1. L1 RAM
    const l1Hit = this.l1.get(k);
    if (l1Hit !== null) {
      if (await this._isGenerationalEntryStale(l1Hit.tagVersions)) {
        this._deleteIfStale(k, l1Hit.revision);
      } else {
        this._ensureCachedReadAllowed(readProtectionEpoch);
        this.counters.l1Hits++;
        return this._prepareReadValue(l1Hit.value as T, readProtectionEpoch);
      }
    }

    // 2. L1.5 Disk
    const diskHit = await this._readDiskEntry<T>(k, epoch, readProtectionEpoch);
    if (diskHit) {
      this._ensureCachedReadAllowed(readProtectionEpoch);
      this.counters.diskHits++;
      return this._prepareReadValue(diskHit.value, readProtectionEpoch);
    }

    // 3. L2 Redis
    if (!this._redisDisabled) {
      try {
        const client = await this.getRedis();
        const redisStart = performance.now();
        const redisHit = await this._readRedisEntry<T>(client, k);
        this._ensureCachedReadAllowed(readProtectionEpoch);
        const redisElapsed = performance.now() - redisStart;
        this.watchdog.recordRedis(redisElapsed);
        this.cb.onSuccess();
        if (redisHit && !redisHit.stale) {
          const parsed = redisHit.value;
          if (this._destroyed || this._getKeyMutationEpoch(k) !== epoch) return null;
          if (!this._promoteRedisEntry(k, redisHit, 60_000, inferPriority(cacheKey), readProtectionEpoch)) return null;
          this._ensureCachedReadAllowed(readProtectionEpoch);
          this.counters.l2Hits++;
          return this._prepareReadValue(parsed as T, readProtectionEpoch);
        }
      } catch (err) {
        if (err instanceof CacheInvalidationUnavailableError) throw err;
        this.cb.onFailure(err);
        this.logger.debug('peek: Redis read failed', { cacheKey, error: (err as Error).message });
      }
    }

    this._ensureCachedReadAllowed(readProtectionEpoch);
    return null;
  }

  /**
   * Batch get — fetches multiple keys, using L1 where hot and calling `fetchFn` for misses.
   * Preserves input ordering. Uses inflight coalescing per key.
   *
   * @param keys    - Array of cache keys.
   * @param fetchFn - Called with only the keys that missed L1.
   * @param ttl     - TTL in seconds for newly fetched values. Accepts a per-key function
   *                  `(key) => number` so heterogeneous TTLs can be batched in one call.
   */
  async mget<T>(
    keys: string[],
    fetchFn?: (missKeys: string[], signal?: AbortSignal) => Promise<Record<string, T> | Map<string, T>>,
    ttl: number | ((key: string) => number) = 300,
    priority?: CachePriority,
  ): Promise<(T | undefined)[]> {
    this._assertActive('mget');
    this._ensureCachedReadAllowed();
    const readProtectionEpoch = this._invalidationReadEpoch;
    this.counters.gets += keys.length;
    const epochs = new Map(keys.map(key => [this.nk(key), this._getKeyMutationEpoch(this.nk(key))]));
    const span = this._startSpan('tricache.mget');
    const finishDependencies: Array<() => void> = [];
    if (this.opts.tracer) {
      span.setAttribute('cache.batch.size', keys.length);
    }
    try {
      const result: (T | undefined)[] = Array.from({ length: keys.length });
      const missIndexes: number[] = [];
      const missKeys:   string[]  = [];
      const refillMetadata = new Map<string, { tags?: string[]; dependsOn?: string[] }>();

      // ── Tier 1: L1 (in-memory) ──
      const now = Date.now();
      for (let i = 0; i < keys.length; i++) {
        const k = this.nk(keys[i]);
        const entry = this.l1.getEntry(k);
        if (entry && entry.expiresAt > now && (entry.staleAt === undefined || entry.staleAt > now)) {
          if (await this._isGenerationalEntryStale(entry.tagVersions)) {
            const tags = entry.tags ?? (entry.tagVersions ? Object.keys(entry.tagVersions) : this.keyTags.get(k)?.tags);
            const dependsOn = entry.dependsOn ?? this.keyDependencies.get(k)?.map(pattern => this.undk(pattern));
            if (tags?.length || dependsOn?.length) {
              refillMetadata.set(keys[i], {
                ...(tags?.length && { tags: [...tags] }),
                ...(dependsOn?.length && { dependsOn: [...dependsOn] }),
              });
              finishDependencies.push(this._trackPendingDependencies(k, dependsOn));
            }
            this._deleteIfStale(k, entry.revision);
            missIndexes.push(i);
            missKeys.push(keys[i]);
          } else {
            this.l1.recordAccess(k, entry);
            const val = (entry.value !== undefined ? entry.value : this.codec.decode(entry.data)) as T;
            result[i] = this._prepareReadValue(val, readProtectionEpoch);
            this.counters.l1Hits++;
          }
        } else {
          missIndexes.push(i);
          missKeys.push(keys[i]);
        }
      }

      if (missKeys.length === 0) {
        if (this.opts.tracer) {
          span.setAttribute('cache.hits', keys.length);
          span.setAttribute('cache.misses', 0);
          span.setAttribute('cache.l1_hits', keys.length);
          span.setAttribute('cache.l2_hits', 0);
        }
        this._ensureCachedReadAllowed(readProtectionEpoch);
        return result;
      }

      let l2HitCount = 0;
      // ── Tier 2: L2 (Redis) — fetch all remaining misses in one pipeline ──
      if (!this._redisDisabled) {
        try {
          const client = await this.getRedis();
          const nsKeys = missKeys.map(k => this.nk(k));
          const remoteEntries = await this._readRedisBatch<T>(client, nsKeys);
          this._ensureCachedReadAllowed(readProtectionEpoch);

          for (let j = 0; j < missKeys.length; j++) {
            const idx = missIndexes[j];
            const k = nsKeys[j];
            const entry = remoteEntries.get(k);
            if (entry && (entry.staleAt === undefined || entry.staleAt > Date.now()) &&
                !this._destroyed && this._getKeyMutationEpoch(k) === epochs.get(k)) {
              const p = priority ?? inferPriority(missKeys[j]);
              const ttlVal = typeof ttl === 'function' ? ttl(missKeys[j]) : ttl;
              if (!this._promoteRedisEntry(k, entry, this._jitterTtl(ttlVal * 1_000), p, readProtectionEpoch)) continue;
              this.counters.l2Hits++;
              l2HitCount++;
              result[idx] = this._prepareReadValue(entry.value as T, readProtectionEpoch);
              missIndexes[j] = -1;
              missKeys[j] = '';
            }
          }
          // Compact the still-missing arrays.
          const remainingIdx = missIndexes.filter(i => i >= 0);
          const remainingKeys = missKeys.filter((_key, index) => missIndexes[index] >= 0);
          missIndexes.length = 0; missKeys.length = 0;
          missIndexes.push(...remainingIdx);
          missKeys.push(...remainingKeys);
        } catch (err) {
          if (err instanceof CacheInvalidationUnavailableError) throw err;
          this.cb.onFailure(err);
          this.logger.debug('mget: Redis unavailable, continuing to disk/fetch', { error: (err as Error).message });
        }
      }

      // ── Tier 1.5: disk spill (evicted L1 entries) ──
      if (!this._diskDisabled && missKeys.length > 0) {
        for (let j = missKeys.length - 1; j >= 0; j--) {
          const k = this.nk(missKeys[j]);
          const diskHit = await this._readDiskEntry<T>(k, epochs.get(k)!, readProtectionEpoch);
          if (diskHit && (diskHit.entry.staleAt === undefined || diskHit.entry.staleAt > Date.now())) {
            this.counters.diskHits++;
            result[missIndexes[j]] = this._prepareReadValue(diskHit.value, readProtectionEpoch);
            missIndexes.splice(j, 1);
            missKeys.splice(j, 1);
          }
        }
      }

      // ── Tier 3: fetchFn for whatever still missed ──
      this._ensureCachedReadAllowed(readProtectionEpoch);
      if (missKeys.length > 0 && fetchFn) {
        const owned = new Map<string, { promise: Promise<unknown>; resolve(value: T | undefined): void; reject(error: unknown): void }>();
        const waiting: Promise<void>[] = [];
        for (let j = 0; j < missKeys.length; j++) {
          const key = missKeys[j];
          const namespaced = this.nk(key);
          let promise = this.inflight.get(namespaced);
          if (!promise) {
            let resolve!: (value: T | undefined) => void;
            let reject!: (error: unknown) => void;
            promise = new Promise<T | undefined>((yes, no) => { resolve = yes; reject = no; });
            owned.set(key, { promise, resolve, reject });
            this.inflight.set(namespaced, promise);
          } else {
            this.counters.stampedes++;
          }
          const index = missIndexes[j];
          waiting.push(promise.then(value => { result[index] = this._prepareReadValue(value as T | undefined, readProtectionEpoch); }));
        }
        // Observe coalesced failures immediately while the originating batch is still running.
        const settled = Promise.allSettled(waiting);
        try {
          if (owned.size > 0) {
            this.counters.fetches++;
            const fetched = await this._runOrigin(signal => signal
              ? fetchFn([...owned.keys()], signal)
              : fetchFn([...owned.keys()]), owned.size);
            this._ensureCachedReadAllowed(readProtectionEpoch);
            await Promise.all([...owned].map(async ([key, entry]) => {
              const value = fetched instanceof Map ? fetched.get(key) : Object.hasOwn(fetched, key) ? fetched[key] : undefined;
              if (!this._destroyed && this._getKeyMutationEpoch(this.nk(key)) === epochs.get(this.nk(key))) {
                const resolvedTtl = value == null && this.opts.notFoundTtl > 0 ? this.opts.notFoundTtl : typeof ttl === 'function' ? ttl(key) : ttl;
                if (value !== undefined || this.opts.notFoundTtl > 0) {
                  await this._set(key, value === undefined && this.opts.notFoundTtl > 0 ? null : value, resolvedTtl, priority,
                    refillMetadata.get(key), readProtectionEpoch);
                }
              }
              entry.resolve(value);
            }));
          }
          const outcomes = await settled;
          const failed = outcomes.find(outcome => outcome.status === 'rejected');
          if (failed?.status === 'rejected') throw failed.reason;
        } catch (error) {
          for (const entry of owned.values()) entry.reject(error);
          throw error;
        } finally {
          for (const [key, entry] of owned) {
            const namespaced = this.nk(key);
            if (this.inflight.get(namespaced) === entry.promise) this.inflight.delete(namespaced);
          }
        }
      }

      if (this.opts.tracer) {
        const finalMisses = missKeys.length;
        const totalHits = keys.length - finalMisses;
        span.setAttribute('cache.hits', totalHits);
        span.setAttribute('cache.misses', finalMisses);
        span.setAttribute('cache.l2_hits', l2HitCount);
      }

      this._ensureCachedReadAllowed(readProtectionEpoch);
      return result;
    } catch (err) {
      span.setStatus({ code: 2, message: err instanceof Error ? err.message : String(err) });
      span.recordException?.(err);
      throw err;
    } finally {
      for (const finish of finishDependencies) finish();
      span.end();
    }
  }

  /**
   * Returns a Promise that resolves once the cache is fully initialised and any
   * startup warming configured via `warmKeys` has completed.
   *
   * Without `warmKeys`, resolves immediately. With `warmKeys`, resolves once
   * `warmFromL2(warmKeys)` finishes — ideal for k8s readiness probes.
   *
   * @example
   * const cache = CacheService.create({ warmKeys: 'user:*' });
   * await cache.ready(); // gate traffic until warm
   */
  ready(): Promise<void> {
    return this._readyPromise;
  }

  /**
   * Batch write — set multiple entries in a single call.
   * TTL jitter is applied per-entry when `ttlJitterFactor` > 0.
   *
   * @example
   * await cache.mset({
   *   'user:1': { value: { name: 'Alice' }, ttl: 300 },
   *   'user:2': { value: { name: 'Bob'   }, ttl: 300, priority: CachePriority.HIGH },
   * });
   */
  async mset<T = unknown>(
    entries: Record<string, { value: T; ttl?: number; priority?: CachePriority; tags?: string[]; dependsOn?: string[] }>,
  ): Promise<void> {
    this._assertActive('mset');
    const span = this._startSpan('tricache.mset');
    const keys = Object.keys(entries);
    if (this.opts.tracer) {
      span.setAttribute('cache.batch.size', keys.length);
    }
    try {
      await Promise.all(keys.map(key => {
        const { value, ttl = 300, priority, tags, dependsOn } = entries[key];
        const hasOpts = tags !== undefined || dependsOn !== undefined;
        return this.set(key, value, ttl, priority, hasOpts ? { tags, dependsOn } : undefined);
      }));
    } catch (err) {
      span.setStatus({ code: 2, message: err instanceof Error ? err.message : String(err) });
      span.recordException?.(err);
      throw err;
    } finally {
      span.end();
    }
  }

  /**
   * Batch delete — delete multiple exact keys in a single call.
   * Glob patterns are not supported; use `delete('prefix:*')` for patterns.
   *
   * @example
   * await cache.mdel(['user:1', 'user:2', 'user:3']);
   */
  async mdel(keys: string[]): Promise<void> {
    this._assertActive('mdel');
    const span = this._startSpan('tricache.mdel');
    if (this.opts.tracer) {
      span.setAttribute('cache.batch.size', keys.length);
    }
    try {
      await Promise.all(keys.map(k => this.delete(k)));
    } catch (err) {
      span.setStatus({ code: 2, message: err instanceof Error ? err.message : String(err) });
      span.recordException?.(err);
      throw err;
    } finally {
      span.end();
    }
  }

  /**
   * Warm L1 from L2 (Redis) by scanning for keys matching a glob pattern and
   * pulling them into L1. Useful on startup to eliminate cold-start penalty when
   * the local snapshot is unavailable or too stale.
   *
   * Returns the number of keys loaded into L1.
   *
   * @example
   * // In your startup hook (e.g. ECS task, k8s readiness probe):
   * const loaded = await cache.warmFromL2('org:*');
   * console.log(`Warmed ${loaded} keys from Redis`);
   */
  async warmFromL2(pattern: string, opts?: { priority?: CachePriority }): Promise<number> {
    this._assertActive('warmFromL2');
    this._ensureCachedReadAllowed();
    const readEpoch = this._invalidationReadEpoch;
    if (this._redisDisabled) return 0;
    try {
      const client  = await this.getRedis();
      const nsPattern = this.nk(pattern);

      // Collect all matching keys via SCAN (handles single-node and Cluster)
      const matchedKeys = (await this._scanKeys(client, nsPattern)).filter(key => key.startsWith(this._dataPrefix));
      this._ensureCachedReadAllowed(readEpoch);

      if (matchedKeys.length === 0) {
        this.cb.onSuccess();
        return 0;
      }

      // Fetch values in a pipeline and load into L1
      const epochs = new Map(matchedKeys.map(key => [key, this._getKeyMutationEpoch(key)]));
      const results = await this._readRedisBatch<unknown>(client, matchedKeys);
      this._ensureCachedReadAllowed(readEpoch);
      let loaded = 0;
      for (const key of matchedKeys) {
        const entry = results.get(key);
        if (!entry || this._destroyed || this._getKeyMutationEpoch(key) !== epochs.get(key)) continue;
        if (this._promoteRedisEntry(key, entry, 10 * 60 * 1000, opts?.priority ?? inferPriority(this.undk(key)), readEpoch) && this.l1.has(key)) loaded++;
      }

      this.logger.info('warmFromL2 complete', {
        pattern, matched: matchedKeys.length, loaded,
      });
      this._ensureCachedReadAllowed(readEpoch);
      return loaded;
    } catch (err) {
      if (err instanceof CacheInvalidationUnavailableError) throw err;
      this._ensureCachedReadAllowed(readEpoch);
      this.cb.onFailure(err);
      this.logger.debug('warmFromL2: Redis unavailable', { error: (err as Error).message });
      return 0;
    }
  }

  /**
   * Discovers all concrete tag names in the system that match `tag` either via
   * glob wildcards ('*' or '?') or parent-child hierarchy cascading.
   * Scans local in-memory indices (tagIndex, tagVersions, L1 entries) and Redis (if connected).
   */
  private async _resolveMatchingTags(tag: string, shouldCascade: boolean): Promise<Set<string>> {
    const isPattern = isWildcardTag(tag);
    const delim = this.opts.tagHierarchyDelimiter;
    const matched = new Set<string>();

    const tagMatches = (t: string): boolean => {
      if (t === tag) return true;
      if (isPattern && matchesTagPattern(tag, t)) return true;
      if (shouldCascade && isChildTag(tag, t, delim)) return true;
      return false;
    };

    if (shouldCascade && !isPattern) {
      matched.add(tag);
    }

    // 1. Scan in-process tagIndex (set strategy)
    const tagPrefix = this.tagIndexPrefix();
    for (const tagKey of this.tagIndex.keys()) {
      const t = tagKey.startsWith(tagPrefix) ? tagKey.slice(tagPrefix.length) : tagKey;
      if (tagMatches(t)) matched.add(t);
    }

    // 2. Scan in-process tagVersions (generational strategy)
    for (const t of this.tagVersions.keys()) {
      if (tagMatches(t)) matched.add(t);
    }

    // 3. Scan in-process L1 entries for any active tags
    this.l1.scan((_k, entry) => {
      if (entry.tagVersions) {
        for (const t of Object.keys(entry.tagVersions)) {
          if (tagMatches(t)) matched.add(t);
        }
      }
    }, 0);

    // 4. Scan Redis if connected
    if (!this._redisDisabled) {
      try {
        const client = await this.getRedis();
        if (this.opts.tagStrategy === 'generational') {
          const redisPattern = isPattern
            ? this.tagVersionKey(tag)
            : `${this.tagVersionKey(tag)}${delim}*`;
          const scannedKeys = await this._scanKeys(client, redisPattern);
          const pfx = this.tagVersionPrefix();
          for (const sk of scannedKeys) {
            const t = sk.startsWith(pfx) ? sk.slice(pfx.length) : sk;
            if (tagMatches(t)) matched.add(t);
          }
        } else {
          const redisPattern = isPattern
            ? this.tagIndexKey(tag)
            : `${this.tagIndexKey(tag)}${delim}*`;
          const scannedKeys = await this._scanKeys(client, redisPattern);
          const pfx = this.tagIndexPrefix();
          for (const sk of scannedKeys) {
            const t = sk.startsWith(pfx) ? sk.slice(pfx.length) : sk;
            if (tagMatches(t)) matched.add(t);
          }
        }
      } catch (err) {
        this.logger.debug('_resolveMatchingTags: Redis scan failed', { tag, error: (err as Error).message });
      }
    }

    return matched;
  }

  private async _publishTagInvalidation(
    op: 'del' | 'tag_incr' | 'tag_pattern_incr' | 'tag_pattern_del',
    key: string,
    tagVersion?: number,
  ): Promise<void> {
    if (this.opts.awaitInvalidationBackplane) {
      await this.publishInvalidation(op, key, tagVersion, false, true);
    } else {
      void this.publishInvalidation(op, key, tagVersion, false, true);
    }
  }

  private _removeTagMembersLocal(keys: Iterable<string>): void {
    const keyList = Array.isArray(keys) ? keys : Array.from(keys);
    for (const k of keyList) {
      this.l1.delete(k);
      this._bumpKeyMutation(k);
      this._removeKeyTags(k);
      this._removeKeyDependencies(k);
      this._invalidateDiskKey(k);
    }
  }

  /**
   * Executes invalidation for a single already-resolved concrete tag without
   * wildcard/cascade re-resolution, avoiding mutual recursion with invalidateTags().
   */
  private async _invalidateConcreteTag(tag: string): Promise<void> {
    this._fenceInvalidation();
    if (this.opts.tagStrategy === 'generational') {
      let newVer = 1;
      if (!this._redisDisabled && this.opts.l2WriteMode === 'read-write') {
        try {
          const client = await this.getRedis();
          newVer = await client.incr(this.tagVersionKey(tag));
        } catch (err) {
          this.logger.debug('invalidateTag: Redis unavailable', { tag, error: (err as Error).message });
          const current = this.tagVersions.get(tag)?.version ?? 0;
          newVer = current + 1;
        }
      } else {
        const current = this.tagVersions.get(tag)?.version ?? 0;
        newVer = current + 1;
      }
      this._setLocalTagVersion(tag, newVer, performance.now());
      await this._publishTagInvalidation('tag_incr', tag, newVer);
      return;
    }

    const tagKey  = this.tagIndexKey(tag);
    const members = new Set(this.tagIndex.get(tagKey) ?? []);

    this.tagIndex.delete(tagKey);
    this._removeTagMembersLocal(members);

    if (!this._redisDisabled && this.opts.l2WriteMode === 'read-write') {
      try {
        const client = await this.getRedis();
        const redisMembers: string[] = await client.smembers(tagKey);
        for (const key of redisMembers) members.add(key);
        this._removeTagMembersLocal(redisMembers);
        const toDelete = [...new Set([...members, ...redisMembers, tagKey])];
        await this._deleteRedisKeys(client, toDelete);
      } catch (err) {
        this.logger.debug('invalidateTag: Redis unavailable', { tag, error: (err as Error).message });
      }
    }
    await Promise.all([...members].map(key => this._publishTagInvalidation('del', key)));
    await this._publishTagInvalidation('tag_pattern_del', tag);
  }

  /**
   * Executes invalidation for an array of already-resolved concrete tags
   * without re-entering wildcard/cascade resolution or invalidateTag().
   */
  private async _invalidateConcreteTags(tags: string[]): Promise<void> {
    if (tags.length === 0) return;
    if (tags.length === 1) {
      await this._invalidateConcreteTag(tags[0]);
      return;
    }
    this._fenceInvalidation();

    if (this.opts.tagStrategy === 'generational') {
      const now = performance.now();
      if (!this._redisDisabled && this.opts.l2WriteMode === 'read-write') {
        try {
          const client = await this.getRedis();
          const pl = client.pipeline();
          for (const tag of tags) pl.incr(this.tagVersionKey(tag));
          const results = await pl.exec() as Array<[Error | null, number]>;
          for (let i = 0; i < tags.length; i++) {
            const [err, newVer] = results[i] ?? [null, null];
            const ver = (!err && typeof newVer === 'number') ? newVer : (this.tagVersions.get(tags[i])?.version ?? 0) + 1;
            this._setLocalTagVersion(tags[i], ver, now);
            await this._publishTagInvalidation('tag_incr', tags[i], ver);
          }
          return;
        } catch (err) {
          this.logger.debug('invalidateTags: Redis unavailable', { tags, error: (err as Error).message });
        }
      }
      for (const tag of tags) {
        const ver = (this.tagVersions.get(tag)?.version ?? 0) + 1;
        this._setLocalTagVersion(tag, ver, now);
        await this._publishTagInvalidation('tag_incr', tag, ver);
      }
      return;
    }

    // In-process: collect all member keys across all tags and remove from L1 + disk
    const tagKeys: string[] = [];
    const allMembers = new Set<string>();
    for (const tag of tags) {
      const tagKey = this.tagIndexKey(tag);
      tagKeys.push(tagKey);
      const members = this.tagIndex.get(tagKey) ?? new Set<string>();
      for (const k of members) allMembers.add(k);
      this.tagIndex.delete(tagKey);
    }
    this._removeTagMembersLocal(allMembers);

    if (!this._redisDisabled && this.opts.l2WriteMode === 'read-write') {
      try {
        const client = await this.getRedis();
        // Single round-trip: pipeline SMEMBERS for all tag keys
        const pl = client.pipeline();
        for (const tagKey of tagKeys) pl.smembers(tagKey);
        const smResults = await pl.exec() as Array<[Error | null, string[] | null]>;

        // Merge Redis members into the master delete set
        const toDelete: string[] = [...allMembers];
        for (const [err, redisMembers] of smResults) {
          if (!err && redisMembers) {
            for (const k of redisMembers) { if (!allMembers.has(k)) toDelete.push(k); allMembers.add(k); }
          }
        }
        // Chunk/cluster-safe DEL for all member keys + tag keys
        const keysToRemove = [...toDelete, ...tagKeys];
        await this._deleteRedisKeys(client, keysToRemove);
        this._removeTagMembersLocal(allMembers);
      } catch (err) {
        this.logger.debug('invalidateTags: Redis unavailable', { tags, error: (err as Error).message });
      }
    }
    await Promise.all([...allMembers].map(key => this._publishTagInvalidation('del', key)));
    for (const tag of tags) await this._publishTagInvalidation('tag_pattern_del', tag);
  }

  /**
   * Invalidate all keys associated with a tag, wildcard glob pattern, or hierarchical namespace.
   * Deletes from L1, disk, and Redis (both the keyed values and the tag metadata).
   *
   * @param tag Tag name or wildcard glob pattern (e.g. `'catalog'`, `'org:123:*'`, `'*:comments'`).
   * @param opts Optional invalidation options, including `{ cascade: true }` to invalidate child namespaces.
   *
   * @example
   * await cache.set('product:1', data, 60, undefined, { tags: ['catalog'] });
   * await cache.invalidateTag('catalog'); // clears product:1 and any other tagged entries
   *
   * @example
   * // Wildcard pattern invalidation
   * await cache.invalidateTag('org:123:*');
   *
   * @example
   * // Hierarchical tag cascading (clears 'org:123' and all child tags like 'org:123:dept:456')
   * await cache.invalidateTag('org:123', { cascade: true });
   */
  async invalidateTag(tag: string, opts?: InvalidateTagOptions): Promise<void> {
    this._assertActive('invalidateTag');
    const span = this._startSpan('tricache.invalidate_tag');
    if (this.opts.tracer) {
      span.setAttribute('cache.tag', tag);
      span.setAttribute('cache.tag_strategy', this.opts.tagStrategy);
      if (opts?.cascade) span.setAttribute('cache.cascade', true);
    }
    try {
      const isPattern = isWildcardTag(tag);
      const shouldCascade = Boolean(opts?.cascade || this.opts.hierarchicalTags);

      if (isPattern || shouldCascade) {
        const matchedTags = await this._resolveMatchingTags(tag, shouldCascade);
        const delim = this.opts.tagHierarchyDelimiter;
        const broadcastPattern = isPattern ? tag : `${tag}${delim}*`;

        if (matchedTags.size > 0) {
          await this._invalidateConcreteTags(Array.from(matchedTags));
        }

        // Broadcast wildcard invalidation across backplane and cross-region
        const op = this.opts.tagStrategy === 'generational' ? 'tag_pattern_incr' : 'tag_pattern_del';
        await this._publishTagInvalidation(op, broadcastPattern);
        return;
      }

      // Fast-path: single discrete tag
      await this._invalidateConcreteTag(tag);
    } catch (err) {
      span.setStatus({ code: 2, message: err instanceof Error ? err.message : String(err) });
      span.recordException?.(err);
      throw err;
    } finally {
      span.end();
    }
  }

  /**
   * Invalidate all keys associated with any of the given tags in a single operation.
   * Supports discrete tags, wildcard glob patterns, and hierarchical cascading.
   * Combines multiple tag invalidations into Redis pipeline round-trips.
   *
   * @param tags Array of tag names or wildcard patterns (e.g. `['case:acme', 'org:*']`).
   * @param opts Optional invalidation options, including `{ cascade: true }`.
   *
   * @example
   * await cache.invalidateTags(['case:acme', 'org:acme', 'ai-chat:*']);
   */
  async invalidateTags(tags: string[], opts?: InvalidateTagOptions): Promise<void> {
    this._assertActive('invalidateTags');
    if (tags.length === 0) return;

    const hasWildcards = tags.some(t => isWildcardTag(t));
    const shouldCascade = Boolean(opts?.cascade || this.opts.hierarchicalTags);

    if (hasWildcards || shouldCascade) {
      const allResolvedTags = new Set<string>();
      const broadcastPatterns = new Set<string>();
      const delim = this.opts.tagHierarchyDelimiter;

      for (const t of tags) {
        const tIsPattern = isWildcardTag(t);
        if (tIsPattern || shouldCascade) {
          broadcastPatterns.add(tIsPattern ? t : `${t}${delim}*`);
          const resolved = await this._resolveMatchingTags(t, shouldCascade);
          for (const rt of resolved) allResolvedTags.add(rt);
        } else {
          allResolvedTags.add(t);
        }
      }

      if (allResolvedTags.size > 0) {
        await this._invalidateConcreteTags(Array.from(allResolvedTags));
      }

      const op = this.opts.tagStrategy === 'generational' ? 'tag_pattern_incr' : 'tag_pattern_del';
      for (const pattern of broadcastPatterns) {
        await this._publishTagInvalidation(op, pattern);
      }
      return;
    }

    await this._invalidateConcreteTags(Array.from(new Set(tags)));
  }

  /**
   * Get the current generational tag version for a tag (synced with Redis when due).
   */
  async getTagVersion(tag: string): Promise<number> {
    return this._getTagVersion(tag);
  }

  /**
   * Measure L1 / disk / Redis latency.
   * Useful for health checks and dashboards.
   *
   * @returns `{ l1, disk, l2 }` latencies in milliseconds.
   *          `l2` is `null` when Redis is disabled.
   */
  async ping(): Promise<CachePingResult> {
    this._assertActive('ping');
    // L1: measure a has() call
    const t0 = Date.now();
    this.l1.has('__ping__');
    const l1 = Date.now() - t0;

    // Disk: measure a stats access
    const t1 = Date.now();
    void this.disk.stats;
    const disk = Date.now() - t1;

    // L2: PING command
    let l2: number | null = null;
    if (!this._redisDisabled) {
      let client: AnyRedisClient;
      try {
        client = await this.getRedis();
      } catch {
        // Admission rejection is not a failed Redis command. In particular it
        // must not release another caller's half-open probe reservation.
        return { l1, disk, l2: null };
      }
      try {
        const t2 = Date.now();
        await client.ping();
        this.cb.onSuccess();
        l2 = Date.now() - t2;
      } catch {
        this.cb.onFailure();
        l2 = null;
      }
    }

    return { l1, disk, l2 };
  }

  /**
   * Health and readiness diagnostics for container orchestrators (e.g. Kubernetes, ECS, Nomad).
   *
   * ─────────────────────────────────────────────────────────────────────────────
   * ⚠️  CRITICAL CONTAINER PROBE SEMANTICS (Liveness vs. Readiness):
   * ─────────────────────────────────────────────────────────────────────────────
   * ❌ NEVER bind `degraded` checks or `cache.health()` to your Liveness Probe (/livez, /healthz).
   *    If an SRE hooks degraded status into liveness, a storage-starved or EBS-throttled pod
   *    will be killed by the kubelet, triggering a cluster-wide cascading restart shockwave.
   *    Liveness probes must only check that the event loop / process is alive.
   *
   * ✅ BIND degraded checks strictly to your Readiness Probe (/ready, /readyz).
   *    A degraded cache (e.g. EBS latency spike, quota watermark pruning, or open Redis circuit)
   *    can shed traffic at the ingress load balancer while the Node.js process remains
   *    alive to drain in-flight promises and heal its local storage.
   *
   * By default, `healthy` remains `true` even when degraded (graceful local degradation).
   * Set `failReadinessOnDegraded: true` in CacheOptions if you want your Readiness probe
   * to route ingress traffic away while degraded.
   * ─────────────────────────────────────────────────────────────────────────────
   */
  health(): CacheHealthStatus {
    this._checkBackplaneDeadline();
    const watchdogTel = this.watchdog.getTelemetry();
    const diskPruning = !this._diskDisabled && this.disk.isPruning;
    const diskLowSpace = !this._diskDisabled && this.disk.hostVolumeLowSpace;
    const circuitOpen = this.cb.isOpen;
    const latencyBypass = watchdogTel.bypassActive;

    const backplaneUnavailable = this.opts.invalidationBackplane && !this._redisDisabled && !this._backplaneAvailable;
    const degraded = this._destroyed || circuitOpen || latencyBypass || diskPruning || diskLowSpace || backplaneUnavailable;
    const healthy = !this._destroyed && (this.opts.failReadinessOnDegraded ? !degraded : true);

    const reasons: string[] = [];
    if (circuitOpen) reasons.push('redis_circuit_breaker_open');
    if (latencyBypass) reasons.push(`disk_latency_bypass_stage_${watchdogTel.bypassStage}`);
    if (diskPruning) reasons.push('disk_quota_watermark_pruning_active');
    if (diskLowSpace) reasons.push('disk_host_volume_low_space');
    if (backplaneUnavailable) reasons.push('invalidation_backplane_unavailable');
    if (this._destroyed) reasons.push('cache_destroyed');

    return {
      healthy,
      degraded,
      reasons,
      details: {
        redisConnected: !this._destroyed && !circuitOpen && !!this.redis && (this.redis.status === 'ready' || this.redis.isOpen === true),
        backplaneReady: this._backplaneAvailable,
        circuitBreakerState: this.cb.currentState,
        diskPruningActive: diskPruning,
        diskHostVolumeLowSpace: diskLowSpace,
        invalidationReadProtection: {
          enabled: this._strictInvalidationReadProtectionEnabled(),
          active: this._strictInvalidationReadProtectionEnabled() && !this._backplaneAvailable,
          reason: this._strictInvalidationReadProtectionEnabled() && !this._backplaneAvailable ? this._backplaneUnavailableReason : undefined,
          since: this._strictInvalidationReadProtectionEnabled() && !this._backplaneAvailable ? this._backplaneUnavailableSince : null,
          durationMs: this._strictInvalidationReadProtectionEnabled() && !this._backplaneAvailable ? Math.max(0, performance.now() - this._backplaneStateSince) : 0,
          deadlineMs: this._strictInvalidationReadProtectionEnabled() ? this.opts.backplaneMaxStalenessMs : undefined,
        },
        watchdog: watchdogTel,
      },
    };
  }

  /**
   * Direct access to the internal tier latency watchdog instance.
   * Used for diagnostics, canary probes, and control-loop tuning.
   */
  getLatencyWatchdog(): TierLatencyWatchdog {
    return this.watchdog;
  }

  /**
   * Export all live L1 entries to Redis via a single pipeline.
   * Useful for warming a new Redis instance or for zero-downtime failover.
   * Returns the number of keys written.
   */
  async drainToL2(): Promise<number> {
    this._assertActive('drainToL2');
    this._ensureCachedReadAllowed();
    const readEpoch = this._invalidationReadEpoch;
    if (this._redisDisabled || this.opts.l2WriteMode === 'read-only') return 0;
    try {
      const entries = this.l1.exportEntries([]);
      if (entries.length === 0) return 0;
      let written = 0;
      await Promise.all(entries.map(async ({ key, entry }) => {
        const epoch = this._getKeyMutationEpoch(key);
        if (entry.expiresAt <= Date.now()) return;
        await this._writeRedisEntry(key, this.l1.resolveValue(entry), entry.expiresAt, entry.setAt ?? Date.now(), entry.revision ?? crypto.randomUUID(),
          entry.tagVersions, entry.staleAt, entry.tags, entry.dependsOn, () => this._cachedReadAllowed(readEpoch) && this._getKeyMutationEpoch(key) === epoch);
        written++;
      }));
      this._ensureCachedReadAllowed(readEpoch);
      return written;
    } catch (err) {
      if (err instanceof CacheInvalidationUnavailableError) throw err;
      this._ensureCachedReadAllowed(readEpoch);
      this.logger.debug('drainToL2: Redis unavailable', { error: (err as Error).message });
      return 0;
    }
  }

  // ── Stats ─────────────────────────────────────────────────────────────

  stats() {
    return {
      l1:   this.l1.getStats(),
      disk: this.disk.stats,
    };
  }

  // ── Conditional write ─────────────────────────────────────────────────

  /**
   * Write `value` only if the key is not already cached.
   * Returns `true` if the write happened, `false` if the key already existed.
   *
   * When Redis is available, atomicity is guaranteed via `SET NX EX` so this
   * is safe to use for idempotency keys and "first writer wins" patterns across
   * multiple instances. L1 is populated on success.
   *
   * @example
   * const claimed = await cache.setIfAbsent('idempotency:req_abc', payload, 300);
   * if (!claimed) return res.status(409).json({ error: 'duplicate request' });
   */
  async setIfAbsent<T>(cacheKey: string, value: T, ttlSeconds = 300, priority?: CachePriority): Promise<boolean> {
    this._assertActive('setIfAbsent');
    value = this._prepareWriteValue(value);
    const k = this.nk(cacheKey);

    // Fast path: L1 check (process-local, no network hop)
    if (this.l1.has(k)) return false;
    const packed = this.codec.encode(value);

    if (!this._redisDisabled && this.opts.l2WriteMode === 'read-write') {
      try {
        const client     = await this.getRedis();
        const toStore    = await this._serializeAndEncrypt(PREFIX_MSGPACK + packed.toString('base64'), this._redisContext(k));
        // SET key value EX ttl NX — atomic; returns 'OK' on success, null if key exists
        const result     = await client.set(k, toStore, 'EX', ttlSeconds, 'NX');
        this.cb.onSuccess();
        if (result === null) return false; // already exists in Redis
      } catch (err) {
        this.cb.onFailure(err);
        this.logger.debug('setIfAbsent: Redis unavailable, falling back to L1 check', { cacheKey, error: (err as Error).message });
        // Re-check L1 after Redis failure — another thread may have won the race
        if (this.l1.has(k)) return false;
      }
    }

    if (this._destroyed) return false;
    const ttlMs = this._jitterTtl(ttlSeconds * 1_000);
    const p     = priority ?? inferPriority(cacheKey);
    this._bumpKeyMutation(k);
    this._invalidateDiskKey(k);
    this.l1.setPacked(k, packed, value, ttlMs, p);
    this.counters.sets++;
    return true;
  }

  // ── Distributed / In-Process Mutex Lock ───────────────────────────────────

  /**
   * Acquire a distributed (or in-process) mutual exclusion lock on `resourceKey`,
   * execute `fn`, and automatically release the lock on completion or error.
   *
   * When Redis is connected, uses `SET lock:<key> <token> NX EX <ttl>` with
   * safe Lua token release (`if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`).
   * When Redis is disabled, uses an in-process promise-chain mutex to ensure thread-safety.
   *
   * @param resourceKey Unique lock name / resource identifier (e.g. `'cron:nightly-sync'`).
   * @param fn Task to run exclusively while holding the lock.
   * @param options TTL, acquire timeout, and retry polling intervals.
   */
  async lock<T>(
    resourceKey: string,
    fn: () => Promise<T>,
    options?: LockOptions,
  ): Promise<T> {
    this._assertActive('lock');
    const ttlSeconds     = Math.max(1, options?.ttl ?? 30);
    const acquireTimeout = Math.max(0, options?.acquireTimeout ?? 5_000);
    const retryInterval  = Math.max(10, options?.retryInterval ?? 100);

    const lockKey = this.lockKey(resourceKey);
    const token   = crypto.randomUUID();
    const deadline = Date.now() + acquireTimeout;

    let acquired = false;

    if (!this._redisDisabled && this.opts.l2WriteMode === 'read-write') {
      // ── Acquire phase ONLY. Redis-side failures here may fall back to the
      // in-process mutex below. fn() is deliberately NOT inside this try: a
      // business exception must propagate to the caller exactly once — the old
      // control flow caught it HERE and re-ran fn() under the weaker local lock
      // AFTER the distributed lock had already been released (double side-effects).
      let client: AnyRedisClient | null = null;
      try {
        client = await this.getRedis();
        while (Date.now() <= deadline) {
          const res = await client.set(lockKey, token, 'EX', ttlSeconds, 'NX');
          if (res === 'OK') {
            acquired = true;
            break;
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          await new Promise(r => setTimeout(r, Math.min(retryInterval, remaining)));
        }

        if (!acquired) {
          throw new Error(`Failed to acquire lock for resource "${resourceKey}" within ${acquireTimeout}ms`);
        }
      } catch (err) {
        if ((err as Error).message.startsWith('Failed to acquire lock')) throw err;
        const failClosed = options?.failClosedOnRedisError ?? this.opts.lockFailClosed;
        if (failClosed) {
          throw new Error(`Distributed lock acquisition failed for resource "${resourceKey}" due to Redis error: ${(err as Error).message}`);
        }
        this.logger.debug('Distributed lock: Redis error, falling back to in-process mutex', {
          resourceKey, error: (err as Error).message,
        });
        client = null;
      }

      if (client !== null && acquired) {
        // ── Execution phase: OUTSIDE every fallback catch. An error thrown by
        // fn() propagates directly to the caller and is NEVER retried under the
        // local mutex. Release always runs; the TTL is the safety net if the
        // release call itself fails.
        try {
          return await fn();
        } finally {
          try {
            const LUA_RELEASE_LOCK = `
              if redis.call("get", KEYS[1]) == ARGV[1] then
                return redis.call("del", KEYS[1])
              else
                return 0
              end
            `;
            await client.eval(LUA_RELEASE_LOCK, 1, lockKey, token);
          } catch { /* ok — TTL expiry covers us */ }
        }
      }
    }

    // In-process lock fallback
    let unlock: () => void = () => {};
    const lockPromise = new Promise<void>(resolve => { unlock = resolve; });

    while (Date.now() <= deadline) {
      const existing = this._localLocks.get(lockKey);
      if (!existing) {
        this._localLocks.set(lockKey, lockPromise);
        acquired = true;
        break;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await Promise.race([
        existing,
        new Promise(r => setTimeout(r, Math.min(retryInterval, remaining))),
      ]);
    }

    if (!acquired) {
      throw new Error(`Failed to acquire lock for resource "${resourceKey}" within ${acquireTimeout}ms`);
    }

    try {
      return await fn();
    } finally {
      unlock();
      if (this._localLocks.get(lockKey) === lockPromise) {
        this._localLocks.delete(lockKey);
      }
    }
  }

  // ── OpenTelemetry Metrics Integration ──────────────────────────────────────

  private _initOtelMetrics(meter: ICacheMeter): void {
    try {
      this._otelMetrics.gets = meter.createCounter('tricache.gets.total', { description: 'Total cache get operations' });
      this._otelMetrics.l1Hits = meter.createCounter('tricache.l1.hits', { description: 'L1 RAM cache hits' });
      this._otelMetrics.l2Hits = meter.createCounter('tricache.l2.hits', { description: 'L2 Redis cache hits' });
      this._otelMetrics.diskHits = meter.createCounter('tricache.disk.hits', { description: 'L1.5 disk cache hits' });
      this._otelMetrics.fetches = meter.createCounter('tricache.fetches', { description: 'Cache miss fetch calls' });
      this._otelMetrics.stampedes = meter.createCounter('tricache.stampedes.prevented', { description: 'Coalesced duplicate inflight requests' });
      this._otelMetrics.sets = meter.createCounter('tricache.sets.total', { description: 'Total set operations' });
      this._otelMetrics.deletes = meter.createCounter('tricache.deletes.total', { description: 'Total delete operations' });
      this._otelMetrics.swrRevalidations = meter.createCounter('tricache.swr.revalidations', { description: 'SWR background revalidations' });
      this._otelMetrics.invalidationReadRejections = meter.createCounter('tricache.invalidation.read.rejections', { description: 'Reads rejected by invalidation protection' });

      const gL1Entries = meter.createObservableGauge('tricache.l1.entries', { description: 'Current L1 entry count' });
      const gL1Bytes   = meter.createObservableGauge('tricache.l1.bytes', { description: 'Current L1 memory usage in bytes' });
      const gDiskFiles = meter.createObservableGauge('tricache.disk.files', { description: 'Current L1.5 disk file count' });
      const gDiskBytes = meter.createObservableGauge('tricache.disk.bytes', { description: 'Current L1.5 disk size in bytes' });
      const gBloomFpr  = meter.createObservableGauge('tricache.bloom.fpr', { description: 'Bloom filter false-positive rate' });

      const observables = [gL1Entries, gL1Bytes, gDiskFiles, gDiskBytes, gBloomFpr];
      const callback: ICacheBatchObservableCallback = (observableResult) => {
        if (this._destroyed) return;
        const stats = this.stats();
        const l1 = stats.l1;
        const disk = stats.disk;
        const checks = this.counters.bloomChecks;
        const fps = this.counters.bloomFalsePositives;
        const fpr = checks > 0 ? fps / checks : 0;
        const attrs = this._namespace ? { namespace: this._namespace } : undefined;

        observableResult.observe(gL1Entries, l1.entries, attrs);
        observableResult.observe(gL1Bytes, l1.sizeBytes, attrs);
        observableResult.observe(gDiskFiles, disk.files, attrs);
        observableResult.observe(gDiskBytes, disk.sizeKB * 1024, attrs);
        observableResult.observe(gBloomFpr, fpr, attrs);
      };
      meter.addBatchObservableCallback(callback, observables);
      this._otelCleanup = () => meter.removeBatchObservableCallback?.(callback, observables);
    } catch (err) {
      this.logger.warn('Failed to initialize OpenTelemetry metrics meter', { error: (err as Error).message });
    }
  }

  // ── Hot key introspection ─────────────────────────────────────────────

  /**
   * Return the top-N live L1 keys by historical access frequency.
   * Powered by the Count-Min Sketch — includes evicted-then-re-admitted keys
   * whose historical frequency exceeds their current in-memory hit count.
   *
   * Useful for diagnosing what is driving L1 pressure without any extra data
   * collection overhead.
   *
   * @param n - Maximum number of keys to return. Default: 10.
   *
   * @example
   * cache.hotKeys(5).forEach(({ key, hits, sizeBytes }) =>
   *   console.log(key, hits, (sizeBytes / 1024).toFixed(1) + ' KB'));
   */
  hotKeys(n = 10): Array<{ key: string; hits: number; sizeBytes: number }> {
    const prefixLen = this._dataPrefix.length;
    return this.l1.hotKeys(n).map(({ key, hits, sizeBytes }) => ({
      key: prefixLen > 0 ? key.slice(prefixLen) : key,
      hits,
      sizeBytes,
    }));
  }

  // ── Dependency cascade helpers ────────────────────────────────────────

  /**
   * Test whether `key` (a concrete namespaced key) matches `pattern` (a glob
   * pattern that may contain `*` wildcards).
   */
  private _matchesGlob(key: string, pattern: string): boolean {
    if (!pattern.includes('*')) return key === pattern;
    return getGlobRegex(pattern).test(key);
  }

  /**
   * When an exact key `deletedKey` is removed, cascade to every dependent key
   * that was registered via `dependsOn` and whose source pattern matches.
   * Collect the complete closure before mutating indices, including current pending
   * writers. Fence all affected work synchronously; callers release Redis read
   * fences only after remote deletion has settled.
   */
  private _cascadeDependencies(deletedKey: string): DependencyCascade {
    return this._cascadeDependencyClosure(deletedKey, pattern => this._matchesGlob(deletedKey, pattern), deletedKey);
  }

  private _cascadeDependenciesForPattern(deletedPattern: string): DependencyCascade {
    return this._cascadeDependencyClosure(deletedPattern, pattern => this._globPatternsIntersect(deletedPattern, pattern));
  }

  private _cascadeDependencyClosure(trigger: string, matchesInitialPattern: (dependencyPattern: string) => boolean,
    skipInitialKey?: string): DependencyCascade {
    const graph = new Map<string, Set<string>>();
    for (const [pattern, dependents] of this.dependencyIndex) graph.set(pattern, new Set(dependents));
    for (const registration of this._pendingDependencies) {
      if (this._getKeyMutationEpoch(registration.key) !== registration.epoch) continue;
      for (const pattern of registration.patterns) {
        const dependents = graph.get(pattern) ?? new Set<string>();
        dependents.add(registration.key);
        graph.set(pattern, dependents);
      }
    }

    const visited = new Set(skipInitialKey ? [skipInitialKey] : []);
    const queue = [trigger];
    for (let i = 0; i < queue.length; i++) {
      for (const [pattern, dependents] of graph) {
        if (i === 0 ? !matchesInitialPattern(pattern) : !this._matchesGlob(queue[i], pattern)) continue;
        for (const dependent of dependents) {
          if (visited.has(dependent)) continue;
          visited.add(dependent);
          queue.push(dependent);
        }
      }
    }

    const keys = queue.slice(1);
    const finishers = keys.map(key => this._beginRedisInvalidation(key, false));
    for (const key of keys) {
      this._bumpKeyMutation(key);
      this.inflight.delete(key);
      this._invalidateDiskKey(key);
      this.l1.delete(key);
      this._removeKeyTags(key);
      this._removeKeyDependencies(key);
      this.logger.debug('Dependency cascade: invalidated dependent key', {
        trigger: trigger.slice(0, 60), dependent: key.slice(0, 60),
      });
    }
    return { keys, finish: () => { for (const finish of finishers) finish(); } };
  }

  /** Whether two `*`-only globs can match at least one common string. */
  private _globPatternsIntersect(left: string, right: string): boolean {
    const pending: Array<[number, number]> = [[0, 0]];
    const seen = new Set<string>();
    while (pending.length > 0) {
      const [i, j] = pending.pop()!;
      const state = `${i}:${j}`;
      if (seen.has(state)) continue;
      seen.add(state);
      if (i === left.length && j === right.length) return true;
      const leftToken = left[i], rightToken = right[j];
      if (leftToken === '*') pending.push([i + 1, j]);
      if (rightToken === '*') pending.push([i, j + 1]);
      const tokensOverlap = leftToken !== undefined && rightToken !== undefined && (
        leftToken === '*' ? rightToken === '*' || !isGlobLineTerminator(rightToken)
          : rightToken === '*' ? !isGlobLineTerminator(leftToken) : leftToken === rightToken);
      if (tokensOverlap) pending.push([leftToken === '*' ? i : i + 1, rightToken === '*' ? j : j + 1]);
    }
    return false;
  }

  private async _publishPatternAndKeyInvalidations(pattern: string, dependentKeys: string[]): Promise<void> {
    const results = await Promise.allSettled([
      this.publishInvalidation('del-glob', pattern, undefined, false, true),
      ...dependentKeys.filter(key => !this._matchesGlob(key, pattern))
        .map(key => this.publishInvalidation('del', key, undefined, false, true)),
    ]);
    const failed = results.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }

  /** Attempt every publication even when an awaited transport rejects one key. */
  private async _publishKeyInvalidations(keys: string[], isCrossRegionRelay = false): Promise<void> {
    const results = await Promise.allSettled(keys.map(key =>
      this.publishInvalidation('del', key, undefined, isCrossRegionRelay, true)));
    const failed = results.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }

  /** A peer's 'del' can accompany a set: remove dependent Redis values, never the source. */
  private _completeBackplaneCascade(cascade: DependencyCascade | undefined): void {
    if (!cascade?.keys.length) return;
    const complete = async () => {
      try {
        if (!this._redisDisabled && this.opts.l2WriteMode === 'read-write') {
          try {
            await this._deleteRedisKeys(await this.getRedis(), cascade.keys);
            this.cb.onSuccess();
          } catch (error) {
            this.cb.onFailure(error);
            this.logger.warn('Dependency cascade: Redis deletion failed', { error: (error as Error).message });
          }
        }
        await this._publishKeyInvalidations(cascade.keys);
      } finally {
        cascade.finish();
      }
    };
    void complete().catch(error => {
      this.logger.warn('Dependency cascade: publication failed', { error: (error as Error).message });
    });
  }


  // ── Observability ──────────────────────────────────────────────────────────────────

  /** Return a full metrics snapshot. */
  metrics(): CacheMetrics {
    this._checkBackplaneDeadline();
    const c   = this.counters;
    const l1s = this.l1.getStats();
    const div = (n: number, d: number) => (d > 0 ? n / d : 0);

    return {
      namespace: this.opts.namespace,
      uptimeMs:  Date.now() - c.startedAt,
      work: {
        origin: this._originWork.metrics(),
        background: this._backgroundWork.metrics(),
      },
      ...(this._originCapacityLimiter && { originCapacity: this._originCapacityLimiter.metrics() }),

      gets: {
        total:             c.gets,
        l1Hits:            c.l1Hits,
        l1HitRate:         div(c.l1Hits,  c.gets),
        diskHits:          c.diskHits,
        diskHitRate:       div(c.diskHits, c.gets),
        l2Hits:            c.l2Hits,
        l2HitRate:         div(c.l2Hits,  c.gets),
        fetches:           c.fetches,
        fetchRate:         div(c.fetches,  c.gets),
        stampedePrevented: c.stampedes,
      },

      sets:          { total: c.sets },
      deletes:       { total: c.deletes },
      revalidations: { total: c.swrRevalidations },
      counters: {
        errors:           c.counterErrors,
        singletonDivergences: c.singletonDivergences,
        invalidationReadRejections: c.invalidationReadRejections,
      },

      bloom: {
        checksTotal:       l1s.bloom.checks,
        falsePositives:    l1s.bloom.falsePositives,
        falsePositiveRate: div(l1s.bloom.falsePositives, l1s.bloom.absentChecks),
      },

      compression: {
        entriesCompressed:   l1s.compression.compressed,
        entriesUncompressed: l1s.compression.uncompressed,
        bytesSaved:          l1s.compression.bytesSaved,
      },

      backplane: {
        enabled:  this.opts.invalidationBackplane && !this._redisDisabled,
        mode:     this.opts.backplaneMode,
        readProtectionEnabled: this._strictInvalidationReadProtectionEnabled(),
        readProtectionActive: this._strictInvalidationReadProtectionEnabled() && !this._backplaneAvailable,
        readProtectionReason: this._strictInvalidationReadProtectionEnabled() && !this._backplaneAvailable
          ? this._backplaneUnavailableReason : undefined,
        readProtectionSince: this._strictInvalidationReadProtectionEnabled() && !this._backplaneAvailable
          ? this._backplaneUnavailableSince : null,
        readProtectionDurationMs: this._strictInvalidationReadProtectionEnabled() && !this._backplaneAvailable
          ? Math.max(0, performance.now() - this._backplaneStateSince) : 0,
        readProtectionDeadlineMs: this._strictInvalidationReadProtectionEnabled() ? this.opts.backplaneMaxStalenessMs : undefined,
        sent:     c.invSent,
        received: c.invReceived,
        skipped:  c.invSkipped,
        streamEntriesReceived: c.streamEntriesReceived,
        streamReplays:         c.streamReplays,
        streamGaps:            c.streamGaps,
      },

      l2CircuitBreaker: {
        state: this.cb.currentState,
      },

      oom: {
        enabled:         this.opts.oomProtection,
        evictions:       c.oomEvictions,
        lastTriggeredAt: c.oomLastAt,
      },
      ...(this.opts.remoteSnapshot && {
        remoteSnapshot: {
          enabled: true,
          uploads: c.remoteSnapshotUploads,
          downloads: c.remoteSnapshotDownloads,
          errors: c.remoteSnapshotErrors,
          lastUploadedAt: c.remoteSnapshotLastUploadedAt,
          lastDownloadedAt: c.remoteSnapshotLastDownloadedAt,
        },
      }),
      ...(this.opts.crossRegion && {
        crossRegion: {
          enabled: true,
          currentRegion: this.opts.crossRegion.currentRegion,
          sent: c.crossRegionSent,
          received: c.crossRegionReceived,
          deduplicated: c.crossRegionDeduplicated,
          errors: c.crossRegionErrors,
        },
      }),

      l1: {
        entries:   l1s.entries,
        sizeBytes: this.l1.memoryUsage,
        maxBytes:  this.opts.l1MaxBytes,
      },
      disk: {
        ...this.disk.stats,
        disabled: this._diskDisabled,
        latencyWatchdog: this.watchdog.getTelemetry(),
      },
      ...(this.latencyTracker && {
        adaptiveTtl: {
          enabled: true as const,
          trackedKeys: this.latencyTracker.trackedKeys,
          slowestKeys: this.latencyTracker.snapshot(
            this._dataPrefix.length,
            this.opts.adaptiveTtlMultiplier,
            this.opts.adaptiveTtlMinMs,
            this.opts.adaptiveTtlMaxMs,
          ),
        },
      }),
      ...(this.pipeliner && {
        pipelining: this.pipeliner.stats,
      }),
    };
  }

  /** Return auto-pipelining metrics, or null if pipelining is disabled. */
  getPipelinerStats() {
    return this.pipeliner ? this.pipeliner.stats : null;
  }

  /**
   * Convert a `CacheMetrics` snapshot to Prometheus text exposition format.
   * Paste the result into your `/metrics` endpoint.
   *
   * @param m      - Snapshot returned by `cache.metrics()`
   * @param prefix - Metric name prefix. Default: `"tricache"`
   */
  static toPrometheusText(m: CacheMetrics, prefix = 'tricache', instanceName?: string): string {
    if (!/^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(prefix)) {
      throw new TypeError(`Invalid Prometheus metric prefix '${prefix}': must match [a-zA-Z_:][a-zA-Z0-9_:]*`);
    }
    const parts: string[] = [];
    if (m.namespace) parts.push(`namespace="${escapePrometheusLabel(m.namespace)}"`);
    if (instanceName) parts.push(`instance="${escapePrometheusLabel(instanceName)}"`);
    const lbl  = parts.length ? `{${parts.join(',')}}` : '';
    const lines: string[] = [];

    const counter = (name: string, val: number, help: string) => {
      lines.push(`# HELP ${prefix}_${name}_total ${help}`);
      lines.push(`# TYPE ${prefix}_${name}_total counter`);
      lines.push(`${prefix}_${name}_total${lbl} ${val}`);
    };
    const gauge = (name: string, val: number, help: string) => {
      lines.push(`# HELP ${prefix}_${name} ${help}`);
      lines.push(`# TYPE ${prefix}_${name} gauge`);
      lines.push(`${prefix}_${name}${lbl} ${val}`);
    };

    counter('gets',                m.gets.total,             'Total get() calls');
    counter('l1_hits',             m.gets.l1Hits,            'L1 RAM cache hits');
    counter('disk_hits',           m.gets.diskHits,          'L1.5 disk tier hits');
    counter('l2_hits',             m.gets.l2Hits,            'L2 Redis hits');
    counter('fetches',             m.gets.fetches,           'fetchFn calls (cache misses)');
    counter('stampedes_prevented', m.gets.stampedePrevented, 'Coalesced duplicate inflight requests');
    counter('sets',                m.sets.total,             'Total set() calls');
    counter('deletes',             m.deletes.total,          'Total delete() calls');
    counter('swr_revalidations',   m.revalidations.total,    'Stale-While-Revalidate background refreshes');

    if (m.work) {
      gauge('origin_work_active', m.work.origin.active, 'Per-cache active physical origin work reservations');
      gauge('origin_work_capacity', m.work.origin.capacity, 'Per-cache origin work admission capacity');
      counter('origin_work_rejected', m.work.origin.rejected, 'Per-cache origin work admission rejections');
      gauge('background_work_active', m.work.background.active, 'Per-cache active background refresh reservations');
      gauge('background_work_capacity', m.work.background.capacity, 'Per-cache background refresh admission capacity');
      counter('background_work_rejected', m.work.background.rejected, 'Per-cache background refresh admission rejections');
    }

    gauge('l1_hit_rate',   m.gets.l1HitRate,   'Fraction of gets served from L1 RAM (0-1)');
    gauge('disk_hit_rate', m.gets.diskHitRate, 'Fraction of gets served from disk (0-1)');
    gauge('l2_hit_rate',   m.gets.l2HitRate,   'Fraction of gets served from Redis (0-1)');
    gauge('fetch_rate',    m.gets.fetchRate,   'Fraction of gets calling fetchFn (0-1)');

    gauge('l1_entries',    m.l1.entries,   'Current L1 entry count');
    gauge('l1_size_bytes', m.l1.sizeBytes, 'Current L1 used bytes');
    gauge('disk_files',    m.disk.files,   'Current L1.5 disk file count');
    const breakerStates = { closed: 0, half_open: 1, open: 2 } as const;
    if (m.l2CircuitBreaker) {
      gauge('l2_circuit_state', breakerStates[m.l2CircuitBreaker.state],
        'Local Redis circuit state (0: closed, 1: half-open probe, 2: open)');
    }

    if (m.disk.latencyWatchdog) {
      gauge('disk_latency_bypass_stage', m.disk.latencyWatchdog.bypassStage, 'Disk latency watchdog bypass stage (0: normal, 1: 25%, 2: 75%, 3: 100%)');
      gauge('disk_p95_ms', m.disk.latencyWatchdog.diskP95Ms, 'Disk read p95 latency in ms');
      gauge('redis_p95_ms', m.disk.latencyWatchdog.redisP95Ms, 'Redis read p95 latency in ms');
      counter('disk_bypassed_events', m.disk.latencyWatchdog.bypassedTotal, 'Total disk bypass activation events');
    }
    if (m.disk.pruning) {
      counter('disk_spills_shed', m.disk.pruning.spillsShedTotal, 'Total disk spills shed due to pruning or low disk space');
      counter('disk_prune_rounds', m.disk.pruning.pruneRounds, 'Total high-watermark disk prune rounds');
      counter('disk_entries_pruned', m.disk.pruning.entriesPruned, 'Total entries removed by watermark pruning');
      counter('disk_low_space_pauses', m.disk.pruning.hostVolumeLowSpacePauses, 'Total times spills paused due to <10% host volume space');
    }

    gauge('bloom_false_positive_rate', m.bloom.falsePositiveRate,
      'Bloom filter false-positive rate; increase capacity if > 0.01');
    gauge('compression_bytes_saved', m.compression.bytesSaved,
      'Approximate bytes saved by msgpackr compression');

    if (m.backplane.enabled) {
      counter('backplane_sent',     m.backplane.sent,     'Invalidation messages sent via Pub/Sub');
      counter('backplane_received', m.backplane.received, 'Invalidation messages received from peers');
      gauge('backplane_read_protection_enabled', m.backplane.readProtectionEnabled ? 1 : 0,
        'Strict cached-read protection enabled (1: enabled, 0: disabled)');
      gauge('backplane_read_protection_active', m.backplane.readProtectionActive ? 1 : 0,
        'Strict cached-read protection active (1: cached reads rejected, 0: available)');
      gauge('backplane_read_protection_duration_seconds', (m.backplane.readProtectionDurationMs ?? 0) / 1000,
        'Monotonic time spent with the strict read gate closed');
      gauge('backplane_read_protection_deadline_seconds', (m.backplane.readProtectionDeadlineMs ?? 0) / 1000,
        'Configured consumer proof deadline (zero when protection is disabled)');
      counter('invalidation_read_rejections', m.counters.invalidationReadRejections ?? 0,
        'Cached reads rejected while invalidation was unavailable');
    }
    if (m.oom.enabled) {
      counter('oom_evictions', m.oom.evictions,
        'Emergency L1 eviction rounds triggered by heap pressure');
    }
    if (m.remoteSnapshot?.enabled) {
      counter('remote_snapshot_uploads',   m.remoteSnapshot.uploads,   'Total remote snapshot uploads');
      counter('remote_snapshot_downloads', m.remoteSnapshot.downloads, 'Total remote snapshot downloads');
      counter('remote_snapshot_errors',    m.remoteSnapshot.errors,    'Total remote snapshot errors');
    }
    if (m.crossRegion?.enabled) {
      counter('cross_region_sent',         m.crossRegion.sent,         'Total cross-region invalidations broadcast');
      counter('cross_region_received',     m.crossRegion.received,     'Total cross-region invalidations received');
      counter('cross_region_deduplicated', m.crossRegion.deduplicated, 'Total cross-region invalidations deduplicated or self-filtered');
      counter('cross_region_errors',       m.crossRegion.errors,       'Total cross-region relay errors');
    }

    return lines.join('\n');
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  /**
   * Dynamically rotate the active encryption key at runtime without restarting.
   * Installs the new key as primary for all subsequent writes, while preserving
   * the previous key for seamless fallback decryption of existing cache entries.
   */
  async rotateEncryptionKey(newKeyBase64: string, newMode?: EncryptionMode): Promise<void> {
    this._assertActive('rotateEncryptionKey');
    this.enc.rotateKey(newKeyBase64, newMode);
    if (this._workerPool) {
      await this._workerPool.drainAndReinit({
        ...this.enc.toWorkerInit(),
        size: this.opts.workerPoolSize || undefined,
        compression: this.opts.compression,
        compressionThresholdBytes: this.opts.compressionThresholdBytes,
        maxPendingTasks: this.opts.workerMaxPendingTasks,
        maxPendingBytes: this.opts.workerMaxPendingBytes,
      });
    }
    this.logger.info('tricache: encryption key rotated dynamically', { mode: this.enc.mode });
  }

  /** Close Redis connections and stop all background timers. */
  async destroy(): Promise<void> {
    this._destroyed = true;
    this._lifecycle.abort();
    this._fenceInvalidation();
    this._setBackplaneUnavailable('destroyed');
    this._retryBackplaneSubscription = null;
    this._backplaneSubscriptionReady = false;
    const preparedBackplaneClient = this._preparedBackplaneClient;
    this._preparedBackplaneClient = null;
    if (this._backplaneHeartbeatInterval) {
      clearInterval(this._backplaneHeartbeatInterval);
      this._backplaneHeartbeatInterval = null;
    }
    this.l1.clear();
    try { this._otelCleanup?.(); } catch { /* fail-soft telemetry teardown */ }
    this._otelCleanup = null;
    this.tagVersions.clear();
    for (const dispose of this._backplaneDisposers.splice(0)) dispose();
    this._tagVersionRefreshes.clear();
    this._pendingDiskDeletes.clear();
    this._pendingRedisInvalidations.clear();
    this._pendingSpills.clear();
    this._protectedSpillRevisions.clear();
    this._keyMutationEpochs.clear();
    this.inflight.clear();
    this.revalidating.clear();
    this._l1Counters.clear();
    this.tagIndex.clear();
    this.keyTags.clear();
    this._clearDependencyMetadata();
    this._pendingDependencies.clear();
    const g = globalThis as Record<string, unknown>;
    const key = CacheService.globalKey(this.opts);
    if (g[key] === this) {
      delete g[key];
    }
    if (this.cleanupInterval)        clearInterval(this.cleanupInterval);
    if (this.diskJanitorInterval)     clearInterval(this.diskJanitorInterval);
    if (this.oomInterval)             clearInterval(this.oomInterval);
    if (this.metricsInterval)         clearInterval(this.metricsInterval);
    if (this.remoteSnapshotInterval) {
      clearInterval(this.remoteSnapshotInterval);
      this.remoteSnapshotInterval = null;
    }
    ProcessTerminationBus.unregister(this);
    this._shutdownHandler = null;
    if (preparedBackplaneClient && !this.opts.redisSubClient &&
        preparedBackplaneClient !== this.subClient && preparedBackplaneClient !== this.streamClient) {
      try { await preparedBackplaneClient.disconnect(); } catch { /* unused owned subscriber */ }
    }
    if (this._workerPool) {
      await this._workerPool.destroy();
      this._workerPool = null;
    }
    if (this.subClient) {
      if (this.opts.redisSubClient) {
        try { await this.subClient.unsubscribe?.(this.backplaneChannel); } catch { /* caller connection remains owned by caller */ }
      }
      if (!this.opts.redisSubClient) {
        try { this.subClient.disconnect(); } catch { /* ok */ }
      }
      this.subClient = null;
    }
    if (this.streamClient) {
      if (!this.opts.redisSubClient) try { this.streamClient.disconnect(); } catch { /* ok */ }
      this.streamClient = null;
    }
    if (this.redis) {
      if (!this.opts.redisClient) {
        try { await this.redis.disconnect(); } catch { /* ok */ }
      }
      this.redis = null;
    }
    if (this._ipcServer) {
      await this._ipcServer.close();
      this._ipcServer = undefined;
    }
    if (!this._diskDisabled) {
      const drained = await this._drainPendingDiskWork(8_000);
      if (drained) this.disk.close();
      else {
        this.logger.warn('destroy: disk work did not drain; deferring disk index close until physical writes settle');
        void this.disk.whenIdle().then(() => this.disk.close());
      }
    }
  }

  /**
   * Return the active IPC telemetry server instance, if enabled.
   */
  getIpcServer(): IpcTelemetryServer | undefined {
    return this._ipcServer;
  }

  /**
   * Return real-time telemetry and metrics for the Window TinyLFU admission policy.
   * Returns `undefined` if W-TinyLFU admission is not active.
   */
  getWTinyLfuStats(): WTinyLfuStats | undefined {
    return this.l1.getWTinyLfuStats();
  }

}
