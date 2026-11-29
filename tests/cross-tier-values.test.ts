import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { CacheService } from '../src/cache-service.js';
import { CacheCodec } from '../src/codec.js';
import type { CacheOptions } from '../src/types.js';
import type { DiskTier } from '../src/disk-tier.js';
import type { SmartMemoryCache } from '../src/smart-memory-cache.js';
import { namespaceKey } from '../src/utils/namespace-key.js';
import { MemoryRedis } from './helpers/memory-redis.js';
import { makeTestTempDir } from './helpers/temp-dir.js';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const instances: CacheService[] = [];
const directories: string[] = [];
const namespace = 'cross-tier-values';
function cache(redis: MemoryRedis, options: CacheOptions = {}) {
  const instance = new CacheService({ namespace, redisClient: redis, disableRedis: false, disableDisk: true,
    invalidationBackplane: false, oomProtection: false, compression: 'none', logger, ...options });
  instances.push(instance);
  return instance;
}
function payload(padding = 0) {
  return { created: new Date('2026-11-27T12:34:56.789Z'), id: (1n << 100n) + 7n,
    bytes: Buffer.from([0, 128, 255]), typed: new Uint16Array([0, 256, 65535]),
    map: new Map<unknown, unknown>([['key', 9n], [7n, new Date(0)]]), set: new Set([1n, 2n]),
    optional: undefined, nil: null, nan: NaN, infinity: Infinity, regex: /cache/gi, padding: 'x'.repeat(padding) };
}
function local(instance: CacheService) { return (instance as unknown as { l1: SmartMemoryCache; disk: DiskTier }); }
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(instances.splice(0).map(instance => instance.destroy()));
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('Node cross-tier value codec', () => {
  it.each([
    { tagStrategy: 'set', autoPipeline: false, padding: 0 },
    { tagStrategy: 'set', autoPipeline: true, padding: 150_000 },
    { tagStrategy: 'generational', autoPipeline: false, padding: 0 },
    { tagStrategy: 'generational', autoPipeline: true, padding: 150_000 },
  ] as const)('preserves rich values in warm and cold reads: $tagStrategy / autoPipeline=$autoPipeline / padding=$padding', async options => {
    const redis = new MemoryRedis();
    const writer = cache(redis, options);
    const value = payload(options.padding);
    await writer.set('item', value, 60, undefined, { tags: ['items'] });
    expect(await writer.peek('item')).toEqual(value);
    expect(await writer.mget(['item'])).toEqual([value]);
    const peer = cache(redis, options);
    expect(await peer.get('item', async () => { throw new Error('unexpected origin'); })).toEqual(value);
    expect(await cache(redis, options).mget(['item'])).toEqual([value]);
    expect(await cache(redis, options).peek('item')).toEqual(value);
    const warmer = cache(redis, options);
    expect(await warmer.warmFromL2('item')).toBe(1);
    expect(warmer.getIfFresh('item')).toEqual(value);
  });

  it.each([
    { compression: 'none', encrypted: true },
    { compression: 'brotli', encrypted: false },
    { compression: 'brotli', encrypted: true },
  ] as const)('preserves rich payloads through workers: $compression / encryption=$encrypted', async ({ compression, encrypted }) => {
    const redis = new MemoryRedis();
    const options: CacheOptions = { compression, compressionThresholdBytes: 1, workerThreads: true, workerPoolSize: 1,
      workerThresholdBytes: 1, encryptionKey: encrypted ? Buffer.alloc(32, 11).toString('base64') : undefined };
    const writer = cache(redis, options), peer = cache(redis, options);
    const value = payload(150_000);
    await writer.set('item', value, 60);
    expect(await peer.peek('item')).toEqual(value);
    expect(writer.metrics().counters.errors).toBe(0);
  });

  it('uses the same codec for origin fills and conditional writes', async () => {
    const redis = new MemoryRedis();
    const writer = cache(redis);
    const value = payload();
    expect(await writer.get('origin', async () => value)).toEqual(value);
    expect(await writer.setIfAbsent('conditional', value)).toBe(true);
    const peer = cache(redis);
    expect(await peer.mget(['origin', 'conditional'])).toEqual([value, value]);
    expect(await cache(redis).setIfAbsent('conditional', 'replacement')).toBe(false);
  });

  it('preserves top-level BigInt, undefined and envelope-looking strings', async () => {
    const redis = new MemoryRedis();
    const writer = cache(redis);
    const values = [1n << 100n, undefined, 'mpk:v1:looks-like-an-envelope'];
    for (const [index, value] of values.entries()) await writer.set(`item:${index}`, value, 60);
    expect(await cache(redis).mget(values.map((_value, index) => `item:${index}`))).toEqual(values);
  });

  it('reads existing JSON values and rewrites only new values with the MessagePack envelope', async () => {
    const redis = new MemoryRedis();
    await redis.set(namespaceKey(namespace, 'legacy'), JSON.stringify({ value: 'old', created: '2026-11-27' }), 'EX', 60);
    const peer = cache(redis);
    expect(await peer.peek('legacy')).toEqual({ value: 'old', created: '2026-11-27' });
    await peer.set('new', payload(), 60);
    const raw = await redis.get(namespaceKey(namespace, 'new'));
    expect(raw).toMatch(/^mpk:v1:/);
    expect(new CacheCodec().decode(Buffer.from(raw!.slice('mpk:v1:'.length), 'base64'))).toEqual(payload());
  });

  it('allows standalone codec consumers to request legacy map-to-object decoding explicitly', () => {
    const codec = new CacheCodec({ mapsAsObjects: true });
    expect(codec.decode(codec.encode(new Map([['field', 7n]])))).toEqual({ field: 7n });
  });

  it.each([true, false])('applies serializeToJSON=%s to cold Redis persistence', async serializeToJSON => {
    const redis = new MemoryRedis();
    class Model { id = 7n; privateField = 'internal'; toJSON() { return { id: this.id }; } }
    await cache(redis, { serializeToJSON }).set('item', new Model(), 60);
    expect(await cache(redis, { serializeToJSON }).peek('item'))
      .toEqual(serializeToJSON ? { id: 7n } : { id: 7n, privateField: 'internal' });
  });

  it('preserves rich values across a real disk spill and local snapshot restore', async () => {
    const directory = makeTestTempDir('tricache-rich-values-');
    directories.push(directory);
    const options: CacheOptions = { disableRedis: true, disableDisk: false, diskCacheDir: directory,
      snapshotPath: path.join(directory, 'snapshot.msgpack') };
    const writer = cache(new MemoryRedis(), options);
    const value = payload();
    await writer.set('item', value, 60);
    await new Promise<void>(resolve => setImmediate(resolve));
    local(writer).l1.evictPercentage(1);
    await vi.waitFor(() => expect(local(writer).disk.stats.files).toBe(1));
    expect(await writer.peek('item')).toEqual(value);
    writer.writeSnapshot();
    const reader = cache(new MemoryRedis(), options);
    expect(await reader.peek('item')).toEqual(value);
  });

  it('reads newly encrypted disk spill with the physical cache key as authenticated context', async () => {
    const directory = makeTestTempDir('tricache-encrypted-spill-');
    directories.push(directory);
    const options: CacheOptions = { disableRedis: true, disableDisk: false, diskCacheDir: directory,
      encryptionKey: Buffer.alloc(32, 9).toString('base64'), compression: 'none' };
    const writer = cache(new MemoryRedis(), options);
    const value = payload();
    await writer.set('encrypted-item', value, 60);
    local(writer).l1.evictPercentage(1);
    await vi.waitFor(() => expect(local(writer).disk.stats.files).toBe(1));
    expect(await writer.peek('encrypted-item')).toEqual(value);
  });
});
