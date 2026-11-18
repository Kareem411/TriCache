import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CacheService } from '../src/cache-service';
import { DiskTier } from '../src/disk-tier';
import { CacheCodec } from '../src/codec';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const caches: CacheService[] = [], dirs: string[] = [];
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const cache of caches.splice(0)) await cache.destroy();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it('destroy waits for an admitted physical spill before closing its index', async () => {
  const root = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(root, 'tricache-shutdown-')); dirs.push(dir);
  const cache = new CacheService({ disableRedis: true, disableDisk: false, diskCacheDir: dir,
    snapshotPath: path.join(dir, 'snapshot'), compression: 'none', logger }); caches.push(cache);
  const disk = (cache as unknown as { disk: DiskTier }).disk;
  const started = deferred(), release = deferred();
  const write = fs.promises.writeFile.bind(fs.promises);
  vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
    started.resolve(); await release.promise; return write(...args);
  });
  const codec = new CacheCodec(), data = codec.encode('persisted'), now = Date.now();
  const save = disk.save('key', { data, size: data.length, isCompressed: true, setAt: now,
    expiresAt: now + 60000, hits: 1, lastAccess: now, priority: 2 });
  const close = vi.spyOn(disk, 'close');
  await started.promise;
  const destroy = cache.destroy();
  try {
    await new Promise<void>(done => setImmediate(done));
    expect(close).not.toHaveBeenCalled();
    expect(disk.backpressure.getStats().activeWrites).toBe(1);
  } finally { release.resolve(); await save; await destroy; }
  expect(close).toHaveBeenCalledOnce();
  const reopened = new DiskTier({ dir, maxBytes: 1024 * 1024, entryMaxBytes: 65536, logger, codec });
  try { expect(codec.decode(reopened.load('key')!.data as Buffer)).toBe('persisted'); }
  finally { reopened.close(); }
});

it('snapshot flush includes a deferred L1 eviction before reporting completion', async () => {
  const root = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(root, 'tricache-flush-')); dirs.push(dir);
  const cache = new CacheService({ disableRedis: true, disableDisk: false, diskCacheDir: dir,
    snapshotPath: path.join(dir, 'snapshot'), l1MaxEntries: 1, l1EvictionWatermark: 1,
    compression: 'none', oomProtection: false, logger }); caches.push(cache);
  await cache.set('first', 'old resident', 60);
  await cache.set('second', 'new resident', 60);
  expect(await cache.flushSnapshotOnShutdown()).toBe(true);
  const disk = (cache as unknown as { disk: DiskTier }).disk;
  expect(disk.backpressure.getStats()).toMatchObject({ activeWrites: 0, pendingWrites: 0 });
  expect(disk.load('first')).not.toBeNull();
  expect(fs.existsSync(path.join(dir, 'snapshot'))).toBe(true);
});

it('defers index closure when physical work outlives the destroy wait budget', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const root = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(root, 'tricache-late-close-')); dirs.push(dir);
  const cache = new CacheService({ disableRedis: true, disableDisk: false, diskCacheDir: dir,
    snapshotPath: path.join(dir, 'snapshot'), compression: 'none', logger }); caches.push(cache);
  const disk = (cache as unknown as { disk: DiskTier }).disk;
  const started = deferred(), release = deferred(), closed = deferred();
  const write = fs.promises.writeFile.bind(fs.promises);
  vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
    started.resolve(); await release.promise; return write(...args);
  });
  const originalClose = disk.close.bind(disk);
  const close = vi.spyOn(disk, 'close').mockImplementation(() => { originalClose(); closed.resolve(); });
  const codec = new CacheCodec(), data = codec.encode('late'), now = Date.now();
  const save = disk.save('key', { data, size: data.length, isCompressed: true, setAt: now,
    expiresAt: now + 60000, hits: 1, lastAccess: now, priority: 2 });
  await started.promise;
  const destroy = cache.destroy();
  try {
    await vi.advanceTimersByTimeAsync(8001);
    await destroy;
    expect(close).not.toHaveBeenCalled();
    expect(disk.backpressure.getStats().activeWrites).toBe(1);
  } finally { release.resolve(); await save; await closed.promise; }
  expect(close).toHaveBeenCalledOnce();
  expect(disk.backpressure.getStats().activeWrites).toBe(0);
});
