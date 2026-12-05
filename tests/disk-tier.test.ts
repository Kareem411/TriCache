import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DiskTier } from '../src/disk-tier';
import { CachePriority, consoleLogger } from '../src/types';
import type { SmartCacheEntry } from '../src/types';
import { CacheEncryption } from '../src/encryption';
import { tmpdir } from 'os';
import { join } from 'path';
import fs, { rmSync } from 'fs';
import { pack, unpack } from 'msgpackr';

function tempDir() {
  return join(tmpdir(), `tricache-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

function makeEntry(value: string, ttlMs = 60_000): SmartCacheEntry {
  const data = pack(value);
  const size = data.byteLength;
  return {
    data,
    isCompressed:  true,
    expiresAt:     Date.now() + ttlMs,
    size,
    hits:          1,
    lastAccess:    Date.now(),
    priority:      CachePriority.NORMAL,
  };
}

async function saveForInspection(tier: DiskTier, key: string, entry: SmartCacheEntry): Promise<void> {
  await tier.save(key, entry);
  // save() bounds caller latency; drain() waits for the physical file and index.
  expect(await tier.drain()).toBe(true);
}

describe('DiskTier', () => {
  let dir: string;
  let disk: DiskTier;

  beforeEach(() => {
    dir  = tempDir();
    disk = new DiskTier({ dir, maxBytes: 10 * 1024 * 1024, entryMaxBytes: 1024 * 1024, forbiddenPrefixes: [], logger: consoleLogger });
  });

  afterEach(async () => {
    expect(await disk.drain()).toBe(true);
    disk.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  it('returns null for a key not on disk', () => {
    expect(disk.load('ghost')).toBeNull();
  });

  it('persists and reloads a value', async () => {
    const entry = makeEntry('hello world');
    await saveForInspection(disk, 'key1', entry);
    const loaded = disk.load('key1');
    expect(loaded).not.toBeNull();
    expect(unpack(loaded!.data as Buffer)).toBe('hello world');
  });

  it('loadAsync persists, reloads and consumes a value', async () => {
    await saveForInspection(disk, 'async-key', makeEntry('async hello'));
    const loaded = await disk.loadAsync('async-key');
    expect(loaded).not.toBeNull();
    expect(unpack(loaded!.data as Buffer)).toBe('async hello');
    // A disk hit is promoted back to L1, so the file must not be served twice.
    expect(await disk.loadAsync('async-key')).toBeNull();
    expect(disk.stats.files).toBe(0);
  });

  it('loadAsync returns null for a missing key', async () => {
    expect(await disk.loadAsync('async-ghost')).toBeNull();
  });

  it('loadAsync returns null and removes an expired entry', async () => {
    await saveForInspection(disk, 'async-expired', makeEntry('gone', 1));
    await new Promise(r => setTimeout(r, 20));
    expect(await disk.loadAsync('async-expired')).toBeNull();
    expect(disk.stats.files).toBe(0);
  });

  it.each([true, false])('loadAsync rejects oversized files before reading their payload (SQLite allowed: %s)', async sqlite => {
    if (!sqlite) (disk as unknown as { _initSqlite(): void })._initSqlite = () => {};
    await saveForInspection(disk, 'async-oversize', makeEntry('too large'));
    (disk as unknown as { opts: { entryMaxBytes: number } }).opts.entryMaxBytes = 1;
    const readSpy = vi.spyOn(fs.promises, 'readFile');
    const readSyncSpy = vi.spyOn(fs, 'readFileSync');
    try {
      expect(await disk.loadAsync('async-oversize')).toBeNull();
      expect(readSpy).not.toHaveBeenCalled();
      expect(readSyncSpy).not.toHaveBeenCalled();
      expect(disk.stats.files).toBe(0);
      expect(disk.stats.sizeKB).toBe(0);
      expect(await disk.loadAsync('async-oversize')).toBeNull();
    } finally {
      readSpy.mockRestore();
      readSyncSpy.mockRestore();
    }
  });

  it('loadAsync does not delete a newer spill when the indexed file vanishes', async () => {
    await saveForInspection(disk, 'async-race', makeEntry('old'));
    if (disk.indexMode !== 'sqlite') return;
    const hash = (disk as unknown as { keyToHash(key: string): string }).keyToHash('async-race');
    const stalePath = (disk as unknown as {
      _stmtSelect: { get(hash: string): { file_path: string } | undefined };
    })._stmtSelect.get(hash)!.file_path;

    const originalReadFile = fs.promises.readFile.bind(fs.promises);
    const readSpy = vi.spyOn(fs.promises, 'readFile').mockImplementation((async (...args: unknown[]) => {
      if (args[0] === stalePath) {
        // Replace the entry after loadAsync has selected the stale row.
        await saveForInspection(disk, 'async-race', makeEntry('new'));
      }
      return (originalReadFile as (...a: unknown[]) => Promise<Buffer>)(...args);
    }) as typeof fs.promises.readFile);
    try {
      expect(await disk.loadAsync('async-race')).toBeNull();
    } finally {
      readSpy.mockRestore();
    }

    const loaded = await disk.loadAsync('async-race');
    expect(loaded).not.toBeNull();
    expect(unpack(loaded!.data as Buffer)).toBe('new');
  });

  it('returns null for an expired entry', async () => {
    const entry = makeEntry('expired', 1); // 1 ms TTL
    await saveForInspection(disk, 'exp-key', entry);
    await new Promise(r => setTimeout(r, 20));
    expect(disk.load('exp-key')).toBeNull();
  });

  it('deletes a key from disk', async () => {
    await saveForInspection(disk, 'to-del', makeEntry('bye'));
    disk.delete('to-del');
    expect(disk.load('to-del')).toBeNull();
  });

  it('purgeExpired removes only expired entries (verifies by file count)', async () => {
    await saveForInspection(disk, 'live', makeEntry('ok', 60_000));
    await saveForInspection(disk, 'will-expire', makeEntry('bye', 500)); // 500ms TTL
    // Use disk.stats.files — counts across 2-level sharded subdirs correctly
    const beforeFiles = disk.stats.files;
    expect(beforeFiles).toBe(2);
    // Wait for the short-lived entry to expire — do NOT call load() first since load() consumes the file
    await new Promise(r => setTimeout(r, 600));
    // purgeExpired should detect expiry from the on-disk payload and remove it
    const n = disk.purgeExpired();
    expect(n).toBeGreaterThanOrEqual(1);
    const afterFiles = disk.stats.files;
    expect(afterFiles).toBeLessThan(beforeFiles);
    // 'live' key can still be loaded (file still on disk)
    expect(disk.load('live')).not.toBeNull();
  });

  it('survives a second DiskTier instance pointing at the same directory', async () => {
    await saveForInspection(disk, 'shared-key', makeEntry('shared-value'));
    // load() consumes the file (promotes to L1), so use a second instance to read it before consuming
    const disk2 = new DiskTier({ dir, maxBytes: 10 * 1024 * 1024, entryMaxBytes: 1024 * 1024, forbiddenPrefixes: [], logger: consoleLogger });
    expect(unpack(disk2.load('shared-key')!.data as Buffer)).toBe('shared-value');
  });

  it('encrypts and decrypts when encryption is supplied', async () => {
    const keyBase64 = Buffer.from('00'.repeat(32), 'hex').toString('base64');
    const enc = new CacheEncryption(keyBase64, consoleLogger, 'aes-256-gcm');
    const diskTier = new DiskTier({ dir: tempDir(), maxBytes: 10 * 1024 * 1024, entryMaxBytes: 1024 * 1024, forbiddenPrefixes: [], encryption: enc, logger: consoleLogger });
    await saveForInspection(diskTier, 'secret', makeEntry('sensitive-data'));
    expect(unpack(diskTier.load('secret')!.data as Buffer)).toBe('sensitive-data');
  });

  it('stats reflects stored files', async () => {
    await saveForInspection(disk, 's1', makeEntry('a'));
    await saveForInspection(disk, 's2', makeEntry('b'));
    // stats.files = file count on disk; stats.sizeKB tracks usage bytes (rounds to KB)
    expect(disk.stats.files).toBe(2);
    expect(disk.stats.maxKB).toBeGreaterThan(0);
  });

  it('handles fs.statSync errors during ensureUsageCounted gracefully', async () => {
    await saveForInspection(disk, 'file-a', makeEntry('payload-a'));
    await saveForInspection(disk, 'file-b', makeEntry('payload-b'));

    // Create a new DiskTier instance on the same directory
    const freshDisk = new DiskTier({
      dir,
      maxBytes: 10 * 1024 * 1024,
      entryMaxBytes: 1024 * 1024,
      forbiddenPrefixes: [],
      logger: consoleLogger,
    });
    // Force file-only mode to trigger ensureUsageCounted()
    (freshDisk as any)._db = null;
    (freshDisk as any).usageCounted = false;

    const origStatSync = fs.statSync;
    let thrown = false;
    const statSpy = vi.spyOn(fs, 'statSync').mockImplementation((filePath: any, options?: any) => {
      const stat = origStatSync(filePath, options as any);
      if (!stat.isDirectory() && !thrown) {
        thrown = true;
        throw new Error('ENOENT: file disappeared concurrently');
      }
      return stat;
    });

    try {
      (freshDisk as any).ensureUsageCounted();
      expect(freshDisk.stats.files).toBe(2);
      expect(freshDisk.stats.sizeKB).toBeGreaterThanOrEqual(0);
    } finally {
      statSpy.mockRestore();
    }
  });

  // ── purgeNextBucket (staggered disk janitor) ─────────────────────────────

  describe('purgeNextBucket', () => {
    it('advances bucket pointer and wraps at 256', () => {
      for (let i = 0; i < 257; i++) disk.purgeNextBucket();
      // After 257 calls the pointer wraps once and lands on 1
      expect((disk as any)._nextJanitorBucket).toBe(1);
    });

    it('removes expired entries across a full 256-bucket cycle', async () => {
      await saveForInspection(disk, 'expire-me', makeEntry('gone',  20));       // 20 ms TTL
      await saveForInspection(disk, 'keep-me',   makeEntry('here',  60_000));  // 60s TTL
      expect(disk.stats.files).toBe(2);

      await new Promise(r => setTimeout(r, 50)); // let TTL expire

      let purged = 0;
      for (let i = 0; i < 256; i++) purged += disk.purgeNextBucket();

      expect(purged).toBe(1);
      expect(disk.stats.files).toBe(1);
      // live entry is still accessible
      expect(disk.load('keep-me')).not.toBeNull();
    });

    it('does not remove live entries', async () => {
      await saveForInspection(disk, 'live1', makeEntry('a', 60_000));
      await saveForInspection(disk, 'live2', makeEntry('b', 60_000));

      let purged = 0;
      for (let i = 0; i < 256; i++) purged += disk.purgeNextBucket();

      expect(purged).toBe(0);
      expect(disk.stats.files).toBe(2);
    });

    it('keeps fileCount and diskUsageBytes consistent after purge', async () => {
      await saveForInspection(disk, 'exp', makeEntry('x', 1));
      await new Promise(r => setTimeout(r, 30));
      for (let i = 0; i < 256; i++) disk.purgeNextBucket();
      expect(disk.stats.files).toBe(0);
      expect(disk.stats.sizeKB).toBe(0);
    });

    it('returns 0 on an empty or non-existent bucket', () => {
      // No files saved — every bucket directory is absent
      const result = disk.purgeNextBucket();
      expect(result).toBe(0);
    });

    it('cleans up orphaned .tmp files older than 5 minutes during purgeNextBucket', async () => {
      await saveForInspection(disk, 'some-key', makeEntry('live-data', 60_000));
      // Artificially create a stale .tmp file in the bucket directory
      const bucket0 = join(dir, '00');
      fs.mkdirSync(bucket0, { recursive: true });
      const staleTmp = join(bucket0, 'orphaned-file.1234.123456789.abc.tmp');
      fs.writeFileSync(staleTmp, 'stale payload');
      // Set mtime to 10 minutes ago
      const tenMinsAgo = (Date.now() - 10 * 60 * 1000) / 1000;
      fs.utimesSync(staleTmp, tenMinsAgo, tenMinsAgo);

      expect(fs.existsSync(staleTmp)).toBe(true);
      for (let i = 0; i < 256; i++) disk.purgeNextBucket();
      expect(fs.existsSync(staleTmp)).toBe(false);
    });

    it('leaves active .tmp files younger than 5 minutes untouched', async () => {
      const bucket0 = join(dir, '00');
      fs.mkdirSync(bucket0, { recursive: true });
      const freshTmp = join(bucket0, 'fresh-file.1234.123456789.abc.tmp');
      fs.writeFileSync(freshTmp, 'in-flight payload');

      expect(fs.existsSync(freshTmp)).toBe(true);
      for (let i = 0; i < 256; i++) disk.purgeNextBucket();
      expect(fs.existsSync(freshTmp)).toBe(true);
      try { fs.unlinkSync(freshTmp); } catch {}
    });
  });

  // ── Corruption & Decryption Error Handling ─────────────────────────────────

  describe('corruption and decryption resilience', () => {
    it('waits for physical completion before inspecting a spill whose caller timed out', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let started!: () => void;
      let release!: () => void;
      const writing = new Promise<void>(resolve => { started = resolve; });
      const blocked = new Promise<void>(resolve => { release = resolve; });
      const write = fs.promises.writeFile.bind(fs.promises);
      const writeSpy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
        started();
        await blocked;
        return write(...args);
      });
      let inspected = false;
      const inspection = saveForInspection(disk, 'slow-spill', makeEntry('complete'))
        .then(() => { inspected = true; });
      try {
        await writing;
        await vi.advanceTimersByTimeAsync(501);
        expect(disk.backpressure.getStats()).toMatchObject({ activeWrites: 1, spillsDropped: 1 });
        expect(inspected).toBe(false);
      } finally {
        release();
        try { await inspection; }
        finally {
          vi.useRealTimers();
          await disk.drain();
          writeSpy.mockRestore();
        }
      }
      expect(inspected).toBe(true);
      expect(unpack(disk.load('slow-spill')!.data as Buffer)).toBe('complete');
    });

    it('returns null safely when encrypted payload is corrupted or tampered', async () => {
      const keyBase64 = Buffer.from('01'.repeat(32), 'hex').toString('base64');
      const enc = new CacheEncryption(keyBase64, consoleLogger, 'aes-256-gcm');
      const encDisk = new DiskTier({
        dir: tempDir(),
        maxBytes: 10 * 1024 * 1024,
        entryMaxBytes: 1024 * 1024,
        forbiddenPrefixes: [],
        encryption: enc,
        logger: consoleLogger,
      });

      try {
        await saveForInspection(encDisk, 'tamper-test', makeEntry('secret value'));

        // Locate the created file on disk
        const hash = (encDisk as any).keyToHash('tamper-test');
        const filePath = (encDisk as any).findFilePath(hash);
        expect(filePath).not.toBeNull();

        // Tamper with the ciphertext (flip bytes in the payload)
        const fileContent = fs.readFileSync(filePath!);
        fileContent[fileContent.length - 2] ^= 0xff;
        fs.writeFileSync(filePath!, fileContent);

        // Loading should catch decryption/tag failure and safely return null
        const loaded = encDisk.load('tamper-test');
        expect(loaded).toBeNull();
      } finally {
        encDisk.close();
        try { rmSync((encDisk as any).opts.dir, { recursive: true, force: true }); } catch {}
      }
    });

    it('returns null safely when file contains truncated or malformed payload', async () => {
      await saveForInspection(disk, 'malformed-key', makeEntry('valid value'));
      const hash = (disk as any).keyToHash('malformed-key');
      const filePath = (disk as any).findFilePath(hash);
      expect(filePath).not.toBeNull();

      // Write truncated garbage into the file
      fs.writeFileSync(filePath!, Buffer.from('GARBAGE'));

      expect(disk.load('malformed-key')).toBeNull();
    });

    it('returns null safely if entry key in payload does not match expected key', async () => {
      // A renamed file must reach payload validation rather than miss the SQLite index.
      (disk as unknown as { _initSqlite(): void })._initSqlite = () => {};
      // Save under 'original-key'
      await saveForInspection(disk, 'original-key', makeEntry('hello'));
      expect(disk.indexMode).toBe('file-only');
      const origHash = (disk as any).keyToHash('original-key');
      const origPath = (disk as any).findFilePath(origHash);
      expect(origPath).not.toBeNull();

      // Rename file to hash of 'different-key'
      const diffHash = (disk as any).keyToHash('different-key');
      const diffPath = (disk as any).hashToWritePath(diffHash, Date.now() + 60_000);
      fs.mkdirSync(require('path').dirname(diffPath), { recursive: true });
      fs.renameSync(origPath!, diffPath);

      // Loading 'different-key' should reject because payload.key !== key
      const readSpy = vi.spyOn(fs, 'readFileSync');
      try {
        expect(disk.load('different-key')).toBeNull();
        expect(readSpy).toHaveBeenCalledWith(diffPath);
      } finally {
        readSpy.mockRestore();
      }
    });
  });
});
