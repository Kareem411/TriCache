import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CacheService } from '../src/cache-service';
import { CacheCodec } from '../src/codec';
import type { CacheOptions, DiskCacheEntry } from '../src/types';
import type { DiskTier } from '../src/disk-tier';
import type { SmartMemoryCache } from '../src/smart-memory-cache';
import type { SpillAdmissionShadow } from '../src/spill-admission-shadow';
import { MemoryRedis } from './helpers/memory-redis';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const codec = new CacheCodec(), caches: CacheService[] = [], directories: string[] = [];
function fixture(options: CacheOptions = {}) {
  const approved = process.platform === 'win32' && process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(fs.existsSync(approved) ? approved : os.tmpdir(), 'tricache-shadow-cache-'));
  directories.push(dir);
  const namespace = `shadow-${randomUUID()}`;
  const redis = new MemoryRedis();
  const cache = new CacheService({ namespace, logger, disableDisk: false, disableRedis: false, redisClient: redis,
    invalidationBackplane: false, oomProtection: false, compression: 'none', l1MaxEntries: 2, l1MaxBytes: 1024 * 1024,
    categoryLimits: { default: { maxEntries: 2, maxSizeBytes: 1024 * 1024 } }, diskCacheDir: dir, snapshotPath: path.join(dir, 'snapshot'),
    diskMaxBytes: 1024 * 1024, diskWriteTimeoutMs: 5000, spillAdmissionShadow: true, ...options });
  caches.push(cache);
  const internals = cache as unknown as { disk: DiskTier; l1: SmartMemoryCache; _spillShadow: SpillAdmissionShadow | null; _pendingSpillCount: number };
  return { cache, namespace, internals, redis };
}
function entry(overrides: Partial<DiskCacheEntry> = {}): DiskCacheEntry {
  const data = codec.encode('disk-value'), now = Date.now();
  return { data, size: data.length, isCompressed: true, expiresAt: now + 60000, setAt: now,
    hits: 1, lastAccess: now, priority: 2, ...overrides };
}
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const cache of caches.splice(0)) await cache.destroy();
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('CacheService spill shadow is opt-in and observational', () => {
  it('allocates no tracker or observer and adds no metric field when disabled', async () => {
    const { cache, internals, namespace } = fixture({ spillAdmissionShadow: false });
    const frequency = vi.spyOn(internals.l1, 'getFrequencyEstimate');
    await internals.disk.save(`${namespace}:item`, entry());
    expect(internals._spillShadow).toBeNull();
    expect(cache.metrics().disk).not.toHaveProperty('admissionShadow');
    expect(frequency).not.toHaveBeenCalled();
  });

  it('rejects unsupported options and explicit/runtime disk-disable combinations', () => {
    expect(() => new CacheService({ spillAdmissionShadow: true, disableDisk: true, logger })).toThrow('requires');
    expect(() => new CacheService({ spillAdmissionShadow: { maxTrackedEntries: 4097 }, logger })).toThrow('4096');
    vi.stubEnv('AWS_LAMBDA_FUNCTION_NAME', 'shadow-test');
    expect(() => new CacheService({ spillAdmissionShadow: true, logger })).toThrow('enabled disk tier');
  });

  it.each(['get', 'peek', 'mget'] as const)('credits only accepted version-matched %s disk hits and still stores proposed skips', async reader => {
    const { cache, internals, namespace } = fixture();
    await internals.disk.save(`${namespace}:item`, entry());
    expect(cache.metrics().disk.admissionShadow!.proposals.skip).toBe(1);
    const fetch = vi.fn(async () => 'unexpected');
    const value = reader === 'get' ? await cache.get('item', fetch) : reader === 'peek' ? await cache.peek('item') : (await cache.mget(['item']))[0];
    expect(value).toBe('disk-value'); expect(fetch).not.toHaveBeenCalled();
    expect(cache.metrics().disk.admissionShadow!.observations.skip.reused).toBe(1);
  });

  it('does not credit a soft-expired disk entry rejected by get without SWR', async () => {
    const { cache, internals, namespace } = fixture();
    await internals.disk.save(`${namespace}:item`, entry({ staleAt: Date.now() - 1 }));
    expect(await cache.get('item', async () => 'fresh')).toBe('fresh');
    expect(cache.metrics().disk.admissionShadow!.observations.skip.reused).toBe(0);
    expect(cache.metrics().disk.admissionShadow!.censored.removed).toBe(1);
  });

  it('censors exact and pattern invalidation without changing fresh results', async () => {
    const { cache, internals, namespace } = fixture();
    await internals.disk.save(`${namespace}:item:1`, entry());
    await internals.disk.save(`${namespace}:other`, entry());
    await cache.delete('item:1'); await cache.delete('item:*');
    const snapshot = cache.metrics().disk.admissionShadow!;
    expect(snapshot.tracked).toBe(0); expect(snapshot.censored.invalidation).toBe(2);
    expect(await cache.get('item:1', async () => 'fresh')).toBe('fresh');
  });

  it('does not credit disk entries rejected by generational tag fencing', async () => {
    const { cache, internals, namespace } = fixture({ tagStrategy: 'generational' });
    await internals.disk.save(`${namespace}:item`, entry({ tagVersions: { items: 0 } }));
    await cache.invalidateTag('items');
    expect(await cache.get('item', async () => 'fresh')).toBe('fresh');
    expect(cache.metrics().disk.admissionShadow!.observations.skip.reused).toBe(0);
  });

  it('keeps actual spills intact when tracking capacity is exhausted', async () => {
    const { cache, internals, namespace } = fixture({ spillAdmissionShadow: { maxTrackedEntries: 2 } });
    for (let index = 0; index < 20; index++) await internals.disk.save(`${namespace}:item:${index}`, entry());
    const snapshot = cache.metrics().disk.admissionShadow!;
    expect(snapshot).toMatchObject({ prepared: 20, tracked: 2, peakTracked: 2 });
    expect(snapshot.censored.capacity).toBe(18);
    expect(internals.disk.stats.files).toBe(20);
  });

  it.each([true, false])('censors watermark-pruned files before the observation window closes (SQLite allowed: %s)', async sqliteAllowed => {
    const { cache, internals, namespace } = fixture();
    if (!sqliteAllowed) (internals.disk as unknown as { _initSqlite(): void })._initSqlite = () => {};
    const data = codec.encode('x'.repeat(400000));
    for (let index = 0; index < 2; index++) await internals.disk.save(`${namespace}:large:${index}`, entry({ data, size: data.length }));
    expect(await internals.disk.triggerChunkedPrune()).toBeGreaterThan(0);
    const snapshot = cache.metrics().disk.admissionShadow!;
    expect(snapshot.censored.removed).toBeGreaterThan(0);
    expect(snapshot.observations.skip.noObservedReuseWithinWindow).toBe(0);
  });

  it('makes preparation/hit diagnostic failures fail-soft', async () => {
    const { cache, internals, namespace } = fixture();
    vi.spyOn(internals._spillShadow!, 'prepare').mockImplementation(() => { throw new Error('diagnostic failure'); });
    vi.spyOn(internals._spillShadow!, 'recordDiskHit').mockImplementation(() => { throw new Error('diagnostic failure'); });
    await internals.disk.save(`${namespace}:item`, entry());
    expect(await cache.get('item', async () => 'unexpected')).toBe('disk-value');
    expect(internals.disk.backpressure.getStats().spillsDropped).toBe(0);
  });

  it('observes real L1 eviction and leaves frequency estimation read-only', async () => {
    const { cache, internals } = fixture({ disableRedis: true });
    for (let index = 0; index < 10; index++) await cache.set(`item:${index}`, `value:${index}`, 60);
    const deadline = performance.now() + 5000;
    while (internals._pendingSpillCount || internals.disk.backpressure.getStats().activeWrites || internals.disk.backpressure.getStats().pendingWrites) {
      if (performance.now() >= deadline) throw new Error('Spill test failed to drain');
      await new Promise<void>(done => setImmediate(done));
    }
    const snapshot = cache.metrics().disk.admissionShadow!;
    expect(snapshot.prepared).toBeGreaterThan(0);
    expect(snapshot.proposals.reasons['redis-unavailable']).toBe(snapshot.prepared);
    const key = 'missing:probe', frequency = internals.l1.getFrequencyEstimate(key);
    expect(internals.l1.getFrequencyEstimate(key)).toBe(frequency);
  });

  it('clears retained diagnostic metadata on destroy', async () => {
    const { cache, internals, namespace } = fixture();
    await internals.disk.save(`${namespace}:item`, entry());
    await cache.destroy();
    const snapshot = internals._spillShadow!.snapshot();
    expect(snapshot.tracked).toBe(0); expect(snapshot.censored.shutdown).toBe(1);
  });

  it('runs both proposal policies on the same actual writes without adding Redis probes', async () => {
    const { cache, internals, namespace, redis } = fixture({ spillAdmissionShadow: { calibration: true } });
    await internals.disk.save(`${namespace}:item`, entry());
    expect(redis.commands).toEqual([]);
    const before = cache.metrics().disk.admissionShadow!;
    expect(before.observationVersion).toBe(2);
    expect(before.calibration).toMatchObject({ policyVersion: 'cohort-cost-v1', prepared: before.prepared, tracked: before.tracked });
    expect(await cache.get('item', async () => 'unexpected')).toBe('disk-value');
    expect(redis.commands).toEqual([]);
    const after = cache.metrics().disk.admissionShadow!;
    expect(after.byReason['low-reuse'].reused).toBe(1);
    expect(after.calibration!.byReason['insufficient-reuse-evidence'].reused).toBe(1);
    expect(after.calibration!.learning.cold.resolvedSamples).toBe(1);
  });

  it('allocates no calibration model when only v0 diagnostics were requested', () => {
    const { cache, internals } = fixture();
    expect((internals._spillShadow as unknown as { calibration: unknown }).calibration).toBeNull();
    expect(cache.metrics().disk.admissionShadow).not.toHaveProperty('calibration');
  });

  it.each(['get', 'peek', 'mget'] as const)('observes %s intent only for explicitly enabled exploration without additional Redis probes', async reader => {
    const { cache, internals, namespace, redis } = fixture({ spillAdmissionShadow: { calibration: true, exploration: true } });
    await internals.disk.save(`${namespace}:item`, entry());
    const observe = vi.spyOn(internals._spillShadow!, 'observeAccess');
    const value = reader === 'get' ? await cache.get('item', async () => 'unexpected') : reader === 'peek' ? await cache.peek('item') : (await cache.mget(['item']))[0];
    expect(value).toBe('disk-value'); expect(observe.mock.calls.some(([key]) => key === `${namespace}:item`)).toBe(true);
    if (reader !== 'mget') expect(redis.commands).toEqual([]); // mget's existing Redis-first path is unchanged.
    expect(cache.metrics().disk.admissionShadow!.exploration!.prepared).toBeGreaterThan(0);
  });

  it('does not hash or inspect demand when exploration was not requested', async () => {
    const { cache, internals, namespace } = fixture({ spillAdmissionShadow: { calibration: true } });
    await internals.disk.save(`${namespace}:item`, entry());
    const observe = vi.spyOn(internals._spillShadow!, 'observeAccess');
    expect(await cache.get('item', async () => 'unexpected')).toBe('disk-value');
    expect(observe).not.toHaveBeenCalled();
    expect(cache.metrics().disk.admissionShadow).not.toHaveProperty('exploration');
  });
});
