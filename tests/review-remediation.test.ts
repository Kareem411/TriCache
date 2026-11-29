import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CacheService } from '../src/cache-service.js';
import { CachePriority, type CacheOptions } from '../src/types.js';
import { SmartMemoryCache } from '../src/smart-memory-cache.js';
import { WasmBloomFilter } from '../src/wasm/bloom-filter-wasm.js';
import { AutoPipeliner } from '../src/adapters/auto-pipeliner.js';
import { EdgeCacheService } from '../src/edge/cache.js';
import type { IEdgeRemoteStorage } from '../src/edge/types.js';
import { UpstashRedisAdapter } from '../src/edge/adapters/upstash.js';
import { buildDeterministicKey } from '../src/http/utils.js';
import { TierLatencyWatchdog } from '../src/latency-watchdog.js';
import { MemoryRedis } from './helpers/memory-redis.js';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const caches: CacheService[] = [];
const directories: string[] = [];
function cache(options: CacheOptions = {}) {
  const instance = new CacheService({ disableDisk: true, disableRedis: true, oomProtection: false,
    compression: 'none', logger, ...options });
  caches.push(instance);
  return instance;
}
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await Promise.all(caches.splice(0).map(instance => instance.destroy()));
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('deep-review remaining correctness fixes', () => {
  it('keeps HTTP hosts, HTTP/2 authorities, ports and delimiter text separate', () => {
    const key = (host: string) => buildDeterministicKey({ url: '/catalog', headers: { host } });
    expect(key('one.example')).not.toBe(key('two.example'));
    expect(key('ONE.example')).toBe(key('one.example'));
    expect(key('one.example:8080')).not.toBe(key('one.example'));
    expect(key('one.example|x')).not.toBe(key('one.example'));
    expect(buildDeterministicKey({ url: '/catalog', headers: { ':authority': 'two.example', host: 'one.example' } })).toBe(key('two.example'));
    expect(buildDeterministicKey({ url: '/catalog', headers: { host: 'one.example', 'x-forwarded-host': 'two.example' } })).toBe(key('one.example'));
    expect(() => key('one.example\nHost: evil')).toThrow(/authority/);
  });

  it('hashes long UTF-8 keys in full without false negatives', () => {
    const bloom = new WasmBloomFilter();
    const prefix = 'x'.repeat(512);
    bloom.add(prefix + 'present');
    expect(bloom.mightContain(prefix + 'present')).toBe(true);
    expect(Array.from({ length: 20 }, (_, i) => bloom.mightContain(prefix + `absent-${i}`)).filter(Boolean)).toHaveLength(0);
    const keys = Array.from({ length: 200 }, (_, i) => '\u{1f600}'.repeat(200) + i);
    for (const key of keys) bloom.add(key);
    for (const key of keys) expect(bloom.mightContain(key)).toBe(true);
  });

  it('does not exempt CRITICAL values from coherence cutoffs', () => {
    const l1 = new SmartMemoryCache({ maxEntries: 10, maxBytes: 100000,
      categories: { default: { maxEntries: 10, maxSizeBytes: 100000 } }, logger });
    l1.set('auth:item', 'revoked', 60000, CachePriority.CRITICAL);
    expect(l1.evictSetBefore(Date.now() + 1)).toBe(1);
    expect(l1.has('auth:item')).toBe(false);
  });

  it('pipelines timed string and hash reads as single atomic script slots', async () => {
    const redis = new MemoryRedis();
    await redis.set('plain', 'value', 'PX', 10000);
    await redis.hset('hash', { d: 'data', e: 'deadline' });
    await redis.expire('hash', 20);
    const pipeliner = new AutoPipeliner(redis);
    const reads = await Promise.all([pipeliner.read('plain'), pipeliner.read('hash', true), pipeliner.read('missing')]);
    expect(reads[0]).toMatchObject({ raw: 'value' });
    expect(reads[0].ttlMs).toBeGreaterThan(0);
    expect(reads[1]).toMatchObject({ raw: { d: 'data', e: 'deadline' } });
    expect(reads[2]).toEqual({ raw: null, ttlMs: -2 });
    expect(pipeliner.stats.batchesDispatched).toBe(1);
    expect(redis.commands.filter(command => command === 'eval')).toHaveLength(3);
  });

  it('reads a legacy string through the typed path without a WRONGTYPE fallback', async () => {
    const redis = new MemoryRedis();
    await redis.set('plain', 'value', 'PX', 10000);
    const before = redis.commands.length;
    expect(await new AutoPipeliner(redis).read('plain', true)).toMatchObject({ raw: 'value' });
    expect(redis.commands.slice(before).filter(command => command === 'eval')).toEqual(['eval']);
  });

  it('falls back to an atomic transaction for drivers without pipeline scripts', async () => {
    const redis = new MemoryRedis();
    await redis.set('plain', 'value', 'PX', 10000);
    const pipeline = redis.pipeline.bind(redis);
    vi.spyOn(redis, 'pipeline').mockImplementation(() => { const result = pipeline(); delete result.eval; return result; });
    expect(await new AutoPipeliner(redis).read('plain')).toMatchObject({ raw: 'value' });
  });

  it('invalidates remote concrete tags discovered by a cold edge isolate', async () => {
    const data = new Map<string, string>();
    const remote: IEdgeRemoteStorage = {
      async get(key) { return data.get(key) ?? null; },
      async set(key, value) { data.set(key, value); },
      async delete(key) { data.delete(key); },
      async incrementTagVersion(key) { const next = Number(data.get(key) ?? 1) + 1; data.set(key, String(next)); return next; },
      async *scanKeys(prefix) { for (const key of data.keys()) if (key.startsWith(prefix)) yield key; },
    };
    const writer = new EdgeCacheService({ namespace: 'edge-review', remoteStorage: remote });
    const cold = new EdgeCacheService({ namespace: 'edge-review', remoteStorage: remote });
    await writer.set('item', 'old', 60, { tags: ['catalog:one'] });
    await cold.invalidateTag('catalog:*');
    expect(await cold.get('item')).toBeNull();
  });

  it('rejects unsupported remote wildcard discovery instead of silently succeeding', async () => {
    const remote = { get: async () => null, set: async () => {}, delete: async () => {} };
    const instance = new EdgeCacheService({ remoteStorage: remote });
    await expect(instance.invalidateTag('catalog:*')).rejects.toThrow(/scanKeys/);
  });

  it('requires explicit opt-in before an unscoped Upstash FLUSHDB', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ result: 'OK' })));
    const adapter = new UpstashRedisAdapter({ url: 'https://cache.test', token: 'test', fetch });
    await expect(adapter.clear()).rejects.toThrow(/dangerouslyFlushDatabase/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('compares every explicit singleton option and preserves resource identity', () => {
    const options = { namespace: 'review-singleton', disableDisk: true, disableRedis: true,
      strictSingleton: true, clockSkewToleranceMs: 5000, logger };
    const instance = CacheService.create(options);
    caches.push(instance);
    expect(() => CacheService.create({ ...options, clockSkewToleranceMs: 1 })).toThrow(/clockSkewToleranceMs/);
    expect(() => CacheService.create({ ...options, redisClient: new MemoryRedis() })).toThrow(/redisClient/);
    expect(CacheService.create({ namespace: options.namespace })).toBe(instance);
    expect(() => CacheService.create({ ...options, compression: 'none', adaptiveTtlMin: 10 })).toThrow(/compression/);
  });

  it('does not let mutation of a category config rewrite the singleton comparison baseline', () => {
    const categories = { default: { maxEntries: 20, maxSizeBytes: 100000 } };
    const options = { namespace: 'review-config-mutation', categoryLimits: categories, strictSingleton: true,
      disableDisk: true, disableRedis: true, logger };
    const instance = CacheService.create(options);
    caches.push(instance);
    categories.default.maxEntries = 21;
    expect(() => CacheService.create(options)).toThrow(/categoryLimits/);
  });

  it('aligns zero TTL across scalar origin fills, wrap and explicit set', async () => {
    const instance = cache();
    await instance.get('get', async () => 'value', 0);
    await instance.wrap('wrap', async () => 'value', { ttl: 0 });
    await instance.set('set', 'value', 0);
    for (const key of ['get', 'wrap', 'set']) expect(instance.ttl(key)).toBeGreaterThan(30000000);
  });

  it('filters known tag invalidations from local membership, iteration and touch', async () => {
    const instance = cache({ tagStrategy: 'generational' });
    await instance.set('item', 'old', 60, undefined, { tags: ['catalog'] });
    (instance as any).tagVersions.set('catalog', { version: 2, lastSyncedAt: performance.now() });
    expect(instance.has('item')).toBe(false);
    expect(instance.ttl('item')).toBeNull();
    expect([...instance.keys()]).toEqual([]);
    expect([...instance.values()]).toEqual([]);
    expect([...instance.entries()]).toEqual([]);
    expect(await instance.touch('item', 120)).toBe(false);
  });

  it('replaces local snapshots atomically and preserves the prior file on rename failure', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tricache-review-snapshot-'));
    directories.push(dir);
    const destination = path.join(dir, 'snapshot');
    const instance = cache({ snapshotPath: destination });
    await instance.set('item', 'old');
    expect(instance.writeSnapshot()).toBe(true);
    const before = fs.readFileSync(destination);
    await instance.set('item', 'new');
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('injected rename failure'); });
    expect(instance.writeSnapshot()).toBe(false);
    expect(fs.readFileSync(destination)).toEqual(before);
    expect(fs.readdirSync(dir)).toEqual(['snapshot']);
  });

  it('retires stale watchdog samples after a successful I/O canary', () => {
    const watchdog = new TierLatencyWatchdog({ cooldownMs: 0 });
    for (let n = 0; n < 32; n++) { watchdog.recordDisk(60); watchdog.recordRedis(1); }
    expect(watchdog.isDiskAllowed()).toBe(true);
    watchdog.onCanaryResult(true, 0.1);
    for (let n = 0; n < 32; n++) watchdog.recordRedis(1);
    expect(watchdog.getTelemetry().bypassStage).toBe(0);
  });
});
