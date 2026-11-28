import { afterEach, describe, expect, it, vi } from 'vitest';
import { CacheService } from '../src/cache-service.js';
import { EdgeCacheService } from '../src/edge/cache.js';
import type { IEdgeRemoteStorage } from '../src/edge/types.js';
import { namespaceDomainKey, namespaceKey, namespaceKeyPrefix, namespaceStreamKey } from '../src/utils/namespace-key.js';
import type { CacheOptions } from '../src/types.js';
import { MemoryRedis } from './helpers/memory-redis.js';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const caches: CacheService[] = [];
function cache(redis: MemoryRedis, namespace: string, options: CacheOptions = {}) {
  const instance = new CacheService({ namespace, redisClient: redis, disableRedis: false,
    disableDisk: true, oomProtection: false, compression: 'none', invalidationBackplane: false,
    logger, ...options });
  caches.push(instance);
  return instance;
}
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(caches.splice(0).map(instance => instance.destroy()));
});

describe.each(['', 'tenant:a'])('internal key domains in namespace %j', namespace => {
  it.each(['set', 'generational'] as const)('keeps control-looking user keys readable, warmable, and independent of %s tags', async tagStrategy => {
    const redis = new MemoryRedis();
    const writer = cache(redis, namespace, { tagStrategy });
    const keys = ['_tag_:catalog', 'tag_ver:catalog', 'lock:catalog', 'tag-set:catalog',
      'tag-version:catalog', 'data:catalog', namespaceDomainKey(namespace, 'tag-version', 'catalog'),
      namespaceStreamKey(namespace)];
    for (const key of keys) await writer.set(key, `user:${key}`, 60);
    await writer.set('tagged', 'catalog-data', 60, undefined, { tags: ['catalog:child'] });
    const controlKey = namespaceDomainKey(namespace, tagStrategy === 'set' ? 'tag-set' : 'tag-version', 'catalog:child');
    const control = tagStrategy === 'set' ? await redis.smembers(controlKey) : await redis.get(controlKey);
    expect(control).toEqual(tagStrategy === 'set' ? [namespaceKey(namespace, 'tagged')] : '0');

    const cold = cache(redis, namespace, { tagStrategy });
    expect(await cold.mget(keys)).toEqual(keys.map(key => `user:${key}`));
    const warmer = cache(redis, namespace, { tagStrategy });
    expect(await warmer.warmFromL2('*')).toBe(keys.length + 1);
    expect([...warmer.keys()].sort()).toEqual([...keys, 'tagged'].sort());

    await writer.clear('_tag_:');
    expect(tagStrategy === 'set' ? await redis.smembers(controlKey) : await redis.get(controlKey)).toEqual(control);
    await cache(redis, namespace, { tagStrategy }).invalidateTag('catalog:*');
    expect(await cache(redis, namespace, { tagStrategy }).peek('tagged')).toBeNull();
    const reader = cache(redis, namespace, { tagStrategy });
    for (const key of keys.slice(1)) expect(await reader.peek(key)).toBe(`user:${key}`);
  });

  it('preserves tag generations across full clears', async () => {
    const redis = new MemoryRedis();
    const instance = cache(redis, namespace, { tagStrategy: 'generational' });
    await instance.invalidateTag('catalog');
    await instance.invalidateTag('catalog');
    const versionKey = namespaceDomainKey(namespace, 'tag-version', 'catalog');
    expect(await redis.get(versionKey)).toBe('2');
    await instance.set('tag_ver:catalog', 'user', 60);
    await instance.clear();
    expect(await redis.get(versionKey)).toBe('2');
    expect(await redis.get(namespaceKey(namespace, 'tag_ver:catalog'))).toBeNull();
    await cache(redis, namespace, { tagStrategy: 'generational' }).invalidateTag('catalog');
    expect(await redis.get(versionKey)).toBe('3');
  });

  it('keeps an active distributed lock held during user writes, deletes, and full clears', async () => {
    const redis = new MemoryRedis();
    const owner = cache(redis, namespace);
    const peer = cache(redis, namespace);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const work = owner.lock('catalog', async () => { entered(); await gate; return 'done'; });
    await started;
    const lockKey = namespaceDomainKey(namespace, 'lock', 'catalog');
    const token = await redis.get(lockKey);
    expect(token).toBeTruthy();
    try {
      await peer.set('lock:catalog', 'user', 60);
      expect(await cache(redis, namespace).peek('lock:catalog')).toBe('user');
      await peer.delete('lock:*');
      await peer.clear('lock:');
      await peer.clear();
      expect(await redis.get(lockKey)).toBe(token);
      const contender = vi.fn(async () => 'entered');
      await expect(peer.lock('catalog', contender, { acquireTimeout: 25, retryInterval: 10 })).rejects.toThrow('Failed to acquire lock');
      expect(contender).not.toHaveBeenCalled();
    } finally {
      release();
      await work;
    }
    expect(await redis.get(lockKey)).toBeNull();
    expect(await peer.lock('catalog', async () => 'next')).toBe('next');
  });

  it('rejects control-domain and untyped v2 invalidations on every transport', async () => {
    const instance = cache(new MemoryRedis(), namespace, {
      crossRegion: { currentRegion: 'local', relay: { async broadcast() {} } },
    });
    await instance.set('tag-version:catalog', 'safe', 60);
    const keys = [namespaceDomainKey(namespace, 'tag-version', '*'), `${namespaceKeyPrefix(namespace)}*`,
      namespaceKey(namespace, '*').replace('tricache:v3:', 'tricache:v2:')];
    for (const [index, key] of keys.entries()) {
      instance._handleBackplaneMessage(JSON.stringify({ op: 'del-glob', key, src: 'peer' }));
      instance._processStreamEntry(['op', 'del-glob', 'key', key, 'src', 'peer']);
      expect(await instance.receiveCrossRegionInvalidation({ id: `foreign-${index}`, originRegion: 'remote',
        originInstanceId: 'peer', op: 'del-glob', key, namespace, timestamp: Date.now() })).toBe(false);
    }
    expect(instance.metrics().backplane.received).toBe(0);
    expect(instance.getIfFresh('tag-version:catalog')).toBe('safe');
  });
});

describe.each(['fallback', 'native'] as const)('Edge %s tag storage domains', mode => {
  it('keeps user values independent of tag metadata and retains generations on clear', async () => {
    vi.useFakeTimers();
    const namespace = 'edge:tenant';
    const data = new Map<string, string>();
    const storage: IEdgeRemoteStorage = {
      async get(key) { return data.get(key) ?? null; },
      async set(key, value) { data.set(key, value); },
      async delete(key) { data.delete(key); },
      async clear(prefix) { for (const key of data.keys()) if (key.startsWith(prefix!)) data.delete(key); },
    };
    if (mode === 'native') {
      storage.getTagVersion = async key => Number(data.get(key) ?? 1);
      storage.incrementTagVersion = async key => {
        const next = Number(data.get(key) ?? 1) + 1;
        data.set(key, String(next));
        return next;
      };
      storage.batchGetTagVersions = async keys => Object.fromEntries(keys.map(key => [key, Number(data.get(key) ?? 1)]));
    }
    const writer = new EdgeCacheService({ namespace, remoteStorage: storage });
    const keys = ['tag_ver:catalog', 'tag-version:catalog', '_tag_:catalog', 'lock:catalog'];
    for (const key of keys) await writer.set(key, `user:${key}`, 60);
    await writer.set('tagged', 'old', 60, { tags: ['catalog'] });
    const cold = new EdgeCacheService({ namespace, remoteStorage: storage });
    expect(await cold.mget(keys)).toEqual(keys.map(key => `user:${key}`));
    await writer.invalidateTag('catalog');
    vi.advanceTimersByTime(1000);
    expect(await cold.get('tagged')).toBeNull();
    expect(await cold.mget(keys)).toEqual(keys.map(key => `user:${key}`));
    const versionKey = namespaceDomainKey(namespace, 'tag-version', 'catalog');
    const version = data.get(versionKey);
    expect(Number(version)).toBeGreaterThan(1);
    await writer.clear();
    expect(data.get(versionKey)).toBe(version);
    expect([...data.keys()].some(key => key.startsWith(namespaceKey(namespace, '')))).toBe(false);
  });
});
