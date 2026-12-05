import { afterEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import { CacheService } from '../src/cache-service.js';
import type { CacheOptions } from '../src/types.js';
import type { SmartMemoryCache } from '../src/smart-memory-cache.js';
import { namespaceDomainKey, namespaceKey } from '../src/utils/namespace-key.js';
import { MemoryRedis } from './helpers/memory-redis.js';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const instances: CacheService[] = [];
const namespace = 'tag-lifetime';
const graceMs = 3_600_000;
const tagKey = (tag = 'catalog') => namespaceDomainKey(namespace, 'tag-set', tag);
const dataKey = (key: string) => namespaceKey(namespace, key);
function cache(redis: MemoryRedis, options: CacheOptions = {}) {
  const instance = new CacheService({ namespace, redisClient: redis, disableRedis: false, disableDisk: true,
    invalidationBackplane: false, oomProtection: false, compression: 'none', tagStrategy: 'set', logger, ...options });
  instances.push(instance);
  return instance;
}
function l1(instance: CacheService) {
  return (instance as unknown as { l1: SmartMemoryCache }).l1;
}
function clock() {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  return (milliseconds: number) => { now += milliseconds; };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}
async function revalidated(instance: CacheService) {
  await vi.waitFor(() => expect((instance as unknown as { revalidating: Set<string> }).revalidating.size).toBe(0));
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(instances.splice(0).map(instance => instance.destroy()));
});

describe('set-tag registry deadlines', () => {
  it('retains long-lived members after a short write and a cold wildcard invalidation', async () => {
    const advance = clock();
    const redis = new MemoryRedis();
    await cache(redis).set('long', 'long', 10_000, undefined, { tags: ['catalog:child'] });
    const deadline = redis.state.expires.get(tagKey('catalog:child'))!;
    advance(1000);
    await cache(redis).set('short', 'short', 1, undefined, { tags: ['catalog:child'] });
    expect(redis.state.expires.get(tagKey('catalog:child'))).toBe(deadline);
    advance(graceMs + 2000);
    await cache(redis).invalidateTag('catalog:*');
    expect(await cache(redis).peek('long')).toBeNull();
  });

  it('establishes expiry for a newly created registry and extends it for longer members', async () => {
    clock();
    const redis = new MemoryRedis();
    const instance = cache(redis);
    await instance.set('short', 'short', 1.25, undefined, { tags: ['catalog'] });
    expect(redis.state.expires.get(tagKey())).toBe(l1(instance).getEntry(dataKey('short'))!.expiresAt + graceMs);
    await instance.set('long', 'long', 7200, undefined, { tags: ['catalog'] });
    expect(redis.state.expires.get(tagKey())).toBe(l1(instance).getEntry(dataKey('long'))!.expiresAt + graceMs);
    expect(await redis.smembers(tagKey())).toEqual([dataKey('short'), dataKey('long')]);
  });

  it('preserves a pre-existing persistent registry with unknown member lifetimes', async () => {
    const redis = new MemoryRedis();
    await redis.sadd(tagKey(), dataKey('legacy-member'));
    await cache(redis).set('short', 'short', 1, undefined, { tags: ['catalog'] });
    expect(await redis.pttl(tagKey())).toBe(-1);
    expect(await redis.smembers(tagKey())).toEqual([dataKey('legacy-member'), dataKey('short')]);
  });

  it('keeps the longest deadline when a delayed short registration executes last', async () => {
    clock();
    const redis = new MemoryRedis();
    const started = deferred(), release = deferred();
    const evaluate = redis.eval.bind(redis);
    vi.spyOn(redis, 'eval').mockImplementationOnce(async (script, numkeys, ...args) => {
      started.resolve();
      await release.promise;
      return evaluate(script, numkeys, ...args);
    });
    const short = cache(redis).set('short', 'short', 1, undefined, { tags: ['catalog'] });
    let deadline: number | undefined;
    try {
      await started.promise;
      await cache(redis).set('long', 'long', 10_000, undefined, { tags: ['catalog'] });
      deadline = redis.state.expires.get(tagKey());
    } finally { release.resolve(); await short; }
    expect(redis.state.expires.get(tagKey())).toBe(deadline);
    expect((await redis.smembers(tagKey())).sort()).toEqual([dataKey('long'), dataKey('short')].sort());
  });

  it('does not shift registry deadlines when asynchronous serialization delays persistence', async () => {
    const advance = clock();
    const redis = new MemoryRedis();
    const instance = cache(redis);
    const started = deferred(), release = deferred();
    vi.spyOn(instance as unknown as { _serializeAndEncrypt(value: string): Promise<string> }, '_serializeAndEncrypt')
      .mockImplementationOnce(async value => { started.resolve(); await release.promise; return value; });
    const writing = instance.set('item', 'value', 10_000, undefined, { tags: ['catalog'] });
    let deadline: number | undefined;
    try {
      await started.promise;
      deadline = l1(instance).getEntry(dataKey('item'))!.expiresAt + graceMs;
      advance(120_000);
    } finally { release.resolve(); await writing; }
    expect(redis.state.expires.get(tagKey())).toBe(deadline);
  });

  it.each(['set', 'get'] as const)('uses the admitted hard expiry when %s serialization advances the clock', async operation => {
    const advance = clock();
    const redis = new MemoryRedis();
    const instance = cache(redis);
    const codec = (instance as unknown as { codec: { encode(value: unknown): Buffer } }).codec;
    const encode = codec.encode.bind(codec);
    vi.spyOn(codec, 'encode').mockImplementationOnce(value => { advance(5000); return encode(value); });
    if (operation === 'set') await instance.set('item', 'value', 7200, undefined, { tags: ['catalog'] });
    else await instance.get('item', async () => 'value', 7200, { tags: ['catalog'] });
    const expiry = l1(instance).getEntry(dataKey('item'))!.expiresAt;
    expect(redis.state.expires.get(tagKey())).toBe(expiry + graceMs);
    expect(Number(redis.state.hashes.get(dataKey('item'))!.e)).toBe(expiry);
  });

  it('fences a value write if deletion occurs while its tag registry registration is pending', async () => {
    const redis = new MemoryRedis();
    const instance = cache(redis);
    const started = deferred(), release = deferred();
    const evaluate = redis.eval.bind(redis);
    vi.spyOn(redis, 'eval').mockImplementationOnce(async (script, numkeys, ...args) => {
      started.resolve();
      await release.promise;
      return evaluate(script, numkeys, ...args);
    });
    const writing = instance.set('item', 'old', 60, undefined, { tags: ['catalog'] });
    try { await started.promise; await instance.delete('item'); }
    finally { release.resolve(); await writing; }
    expect(instance.has('item')).toBe(false);
    expect(await cache(redis).peek('item')).toBeNull();
  });

  it.each([1000, 99000])('uses the actual jittered deadline for set() with randomInt=%s', async random => {
    clock();
    vi.spyOn(crypto, 'randomInt').mockImplementation(() => random);
    const redis = new MemoryRedis();
    const instance = cache(redis, { ttlJitterFactor: 0.5 });
    await instance.set('item', 'value', 7200, undefined, { tags: ['catalog'] });
    expect(redis.state.expires.get(tagKey())).toBe(l1(instance).getEntry(dataKey('item'))!.expiresAt + graceMs);
  });

  it('retains registry discovery for the entire SWR hard lifetime', async () => {
    const advance = clock();
    const redis = new MemoryRedis();
    const instance = cache(redis);
    await instance.get('item', async () => 'old', 1, { tags: ['catalog'], swr: 7200 });
    const hardExpiry = l1(instance).getEntry(dataKey('item'))!.expiresAt;
    expect(redis.state.expires.get(tagKey())).toBe(hardExpiry + graceMs);
    advance(2000);
    expect(await instance.get('item', async () => 'fresh', 1, { tags: ['catalog'], swr: 7200 })).toBe('old');
    await revalidated(instance);
    expect(redis.state.expires.get(tagKey())).toBe(l1(instance).getEntry(dataKey('item'))!.expiresAt + graceMs);
  });

  it('keeps a touched long-lived member discoverable without shortening on a later short touch', async () => {
    const advance = clock();
    const redis = new MemoryRedis();
    const instance = cache(redis);
    await instance.set('long', 'long', 1, undefined, { tags: ['catalog'] });
    await instance.set('short', 'short', 1, undefined, { tags: ['catalog'] });
    expect(await instance.touch('long', 10_000)).toBe(true);
    const deadline = l1(instance).getEntry(dataKey('long'))!.expiresAt + graceMs;
    expect(redis.state.expires.get(tagKey())).toBe(deadline);
    expect(await instance.touch('short', 2)).toBe(true);
    expect(redis.state.expires.get(tagKey())).toBe(deadline);
    advance(graceMs + 2000);
    await cache(redis).invalidateTag('catalog');
    expect(await cache(redis).peek('long')).toBeNull();
  });

  it.each(['get', 'peek', 'mget', 'warm'] as const)('retains tags on a cold %s so touch() can extend registry lifetime on another replica', async operation => {
    const advance = clock();
    const redis = new MemoryRedis();
    await cache(redis).set('item', 'value', 60, undefined, { tags: ['catalog'] });
    const peer = cache(redis);
    if (operation === 'get') expect(await peer.get('item', async () => 'unexpected')).toBe('value');
    else if (operation === 'peek') expect(await peer.peek('item')).toBe('value');
    else if (operation === 'mget') expect(await peer.mget(['item'])).toEqual(['value']);
    else expect(await peer.warmFromL2('item')).toBe(1);
    expect(l1(peer).getEntry(dataKey('item'))?.tags).toEqual(['catalog']);
    expect(await peer.touch('item', 10_000)).toBe(true);
    expect(redis.state.expires.get(tagKey())).toBe(l1(peer).getEntry(dataKey('item'))!.expiresAt + graceMs);
    advance(graceMs + 100_000);
    await cache(redis).invalidateTag('catalog');
    expect(await cache(redis).peek('item')).toBeNull();
  });

  it('renews tag registry and local metadata when stale-if-error extends retention', async () => {
    const advance = clock();
    const redis = new MemoryRedis();
    const instance = cache(redis, { staleIfError: 10_000 });
    const options = { swr: 60, tags: ['catalog'] };
    await instance.get('item', async () => 'old', 1, options);
    advance(2000);
    expect(await instance.get('item', async () => { throw new Error('origin unavailable'); }, 1, options)).toBe('old');
    await revalidated(instance);
    const expiry = l1(instance).getEntry(dataKey('item'))!.expiresAt;
    const local = instance as unknown as { keyTags: Map<string, { expiresAt: number }> };
    expect(local.keyTags.get(dataKey('item'))?.expiresAt).toBe(expiry);
    expect(redis.state.expires.get(tagKey())).toBe(expiry + graceMs);
  });

  it('restores remote tag discovery when draining a tagged L1 after Redis data loss', async () => {
    clock();
    const redis = new MemoryRedis();
    const instance = cache(redis);
    await instance.set('item', 'value', 10_000, undefined, { tags: ['catalog'] });
    await redis.del(tagKey(), dataKey('item'));
    expect(await instance.drainToL2()).toBe(1);
    expect(await redis.smembers(tagKey())).toEqual([dataKey('item')]);
    expect(redis.state.expires.get(tagKey())).toBe(l1(instance).getEntry(dataKey('item'))!.expiresAt + graceMs);
    await cache(redis).invalidateTag('catalog');
    expect(await cache(redis).peek('item')).toBeNull();
  });

  it('attempts all tag registrations when one fails and keeps data writes best effort', async () => {
    const redis = new MemoryRedis();
    const debug = vi.fn();
    const instance = cache(redis, { logger: { ...logger, debug } });
    const evaluate = redis.eval.bind(redis);
    vi.spyOn(redis, 'eval').mockImplementation(async (script, numkeys, ...args) => {
      if (script.includes("redis.call('SADD'")) {
        expect(numkeys).toBe(1);
        if (args[0] === tagKey('failed')) throw new Error('registry unavailable');
      }
      return evaluate(script, numkeys, ...args);
    });
    await expect(instance.set('item', 'value', 60, undefined, { tags: ['failed', 'healthy'] })).resolves.toBeUndefined();
    expect(await redis.smembers(tagKey('healthy'))).toEqual([dataKey('item')]);
    expect(await cache(redis).peek('item')).toBe('value');
    expect(debug).toHaveBeenCalledWith('Tag registry registration failed', { error: 'registry unavailable' });
  });

  it.each(['read-only', 'disabled'] as const)('does not mutate remote tag registries when Redis writes are %s', async mode => {
    const redis = new MemoryRedis();
    const instance = cache(redis, mode === 'disabled' ? { disableRedis: true } : { l2WriteMode: 'read-only' });
    await instance.set('item', 'value', 10, undefined, { tags: ['catalog'] });
    expect(await instance.touch('item', 10_000)).toBe(true);
    expect(redis.state.sets.size).toBe(0);
    expect(instance.has('item')).toBe(true);
  });
});
