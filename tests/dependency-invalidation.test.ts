import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { CacheService } from '../src/cache-service.js';
import type { DiskTier } from '../src/disk-tier.js';
import type { SmartMemoryCache } from '../src/smart-memory-cache.js';
import type { CacheOptions } from '../src/types.js';
import { namespaceDomainKey, namespaceKey } from '../src/utils/namespace-key.js';
import { MemoryRedis } from './helpers/memory-redis.js';
import { makeTestTempDir } from './helpers/temp-dir.js';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const caches: CacheService[] = [];
const directories: string[] = [];
function cache(redis: MemoryRedis, options: CacheOptions = {}) {
  const instance = new CacheService({ namespace: 'dependencies', redisClient: redis,
    disableRedis: false, disableDisk: true, oomProtection: false, compression: 'none',
    invalidationBackplane: false, tagStrategy: 'generational', logger, ...options });
  caches.push(instance);
  return instance;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
const key = (logical: string) => namespaceKey('dependencies', logical);
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(caches.splice(0).map(instance => instance.destroy()));
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('dependency invalidation across tiers and pending work', () => {
  it.each(['set', 'generational'] as const)('deletes a complete transitive %s closure without touching unrelated entries', async tagStrategy => {
    const redis = new MemoryRedis();
    const instance = cache(redis, { tagStrategy });
    await instance.set('source:1', 'source', 60);
    await instance.set('derived:a', 'a', 60, undefined, { dependsOn: ['source:*'] });
    await instance.set('derived:b', 'b', 60, undefined, { dependsOn: ['derived:a'] });
    await instance.set('derived:c', 'c', 60, undefined, { dependsOn: ['derived:*'] });
    await instance.set('unrelated', 'safe', 60, undefined, { dependsOn: ['other:*'] });
    await instance.delete('source:1');
    expect([...instance.keys()]).toEqual(['unrelated']);
    expect(await cache(redis, { tagStrategy }).mget(['source:1', 'derived:a', 'derived:b', 'derived:c', 'unrelated']))
      .toEqual([undefined, undefined, undefined, undefined, 'safe']);
  });

  it('handles cycles using the graph that existed before eviction callbacks ran', async () => {
    const redis = new MemoryRedis();
    const instance = cache(redis);
    await instance.set('a', 'a', 60, undefined, { dependsOn: ['c'] });
    await instance.set('b', 'b', 60, undefined, { dependsOn: ['a'] });
    await instance.set('c', 'c', 60, undefined, { dependsOn: ['b'] });
    await instance.set('leaf', 'leaf', 60, undefined, { dependsOn: ['b', 'c'] });
    await instance.delete('a');
    expect([...instance.keys()]).toEqual([]);
    expect(await cache(redis).mget(['a', 'b', 'c', 'leaf'])).toEqual([undefined, undefined, undefined, undefined]);
  });

  it.each(['delete', 'clear'] as const)('cascades wildcard source removal through transitive dependents via %s()', async operation => {
    const redis = new MemoryRedis();
    const instance = cache(redis);
    await instance.set('source:a', 'a', 60);
    await instance.set('source:b', 'b', 60);
    await instance.set('derived', 'derived', 60, undefined, { dependsOn: ['source:a*'] });
    await instance.set('leaf', 'leaf', 60, undefined, { dependsOn: ['derived'] });
    await instance.set('unrelated', 'safe', 60, undefined, { dependsOn: ['other:*'] });

    if (operation === 'delete') await instance.delete('source:*');
    else await instance.clear('source:');

    expect([...instance.keys()].sort()).toEqual(['unrelated']);
    expect(await cache(redis).mget(['source:a', 'source:b', 'derived', 'leaf', 'unrelated']))
      .toEqual([undefined, undefined, undefined, undefined, 'safe']);
  });

  it('does not cascade when deleted and dependency globs are disjoint', async () => {
    const redis = new MemoryRedis();
    const instance = cache(redis);
    await instance.set('derived', 'safe', 60, undefined, { dependsOn: ['source:b*'] });
    await instance.delete('source:a*');
    expect(await instance.peek('derived')).toBe('safe');
  });

  it('keeps wildcard-intersection semantics aligned with glob matching for line breaks', async () => {
    const redis = new MemoryRedis();
    const instance = cache(redis);
    await instance.set('derived', 'safe', 60, undefined, { dependsOn: ['source:\n'] });
    await instance.delete('source:*');
    expect(await instance.peek('derived')).toBe('safe');
  });

  it('cascades dependencies when a wildcard invalidation is received from a peer', async () => {
    const redis = new MemoryRedis();
    const instance = cache(redis);
    await instance.set('derived', 'old', 60, undefined, { dependsOn: ['source:*'] });
    await instance.set('leaf', 'old-leaf', 60, undefined, { dependsOn: ['derived'] });
    instance._handleBackplaneMessage(JSON.stringify({ op: 'del-glob', key: key('source:*'), src: 'peer' }));
    await vi.waitFor(async () => {
      expect(redis.state.hashes.has(key('derived'))).toBe(false);
      expect(redis.state.hashes.has(key('leaf'))).toBe(false);
    });
    expect(instance.has('derived')).toBe(false);
    expect(instance.has('leaf')).toBe(false);
  });

  it('fences a foreground fetch whose declared dependencies have not yet been cached', async () => {
    const redis = new MemoryRedis();
    const instance = cache(redis);
    const origin = deferred<string>();
    const started = deferred<void>();
    const fill = instance.get('derived', () => { started.resolve(); return origin.promise; }, 60, { dependsOn: ['source'] });
    await started.promise;
    await instance.delete('source');
    expect(instance.has('derived')).toBe(false);
    expect(await cache(redis).peek('derived')).toBeNull();
    expect(await instance.get('derived', async () => 'fresh', 60, { dependsOn: ['source'] })).toBe('fresh');
    origin.resolve('computed-before-delete');
    await fill;
    expect(await cache(redis).peek('derived')).toBe('fresh');
  });

  it('fences a pending set before asynchronous tag registration completes', async () => {
    const redis = new MemoryRedis();
    const instance = cache(redis);
    const registration = deferred<void>();
    const started = deferred<void>();
    const get = redis.get.bind(redis);
    vi.spyOn(redis, 'get').mockImplementation(async name => {
      if (name === namespaceDomainKey('dependencies', 'tag-version', 'items')) {
        started.resolve();
        await registration.promise;
      }
      return get(name);
    });
    const writing = instance.set('derived', 'old', 60, undefined, { tags: ['items'], dependsOn: ['source'] });
    try {
      await started.promise;
      await instance.delete('source');
    } finally { registration.resolve(); await writing; }
    expect(instance.has('derived')).toBe(false);
    expect(await cache(redis).peek('derived')).toBeNull();
  });

  it('does not cascade through an obsolete pending writer after a replacement drops its dependencies', async () => {
    const redis = new MemoryRedis();
    const instance = cache(redis);
    const origin = deferred<string>();
    const started = deferred<void>();
    const fill = instance.get('derived', () => { started.resolve(); return origin.promise; }, 60, { dependsOn: ['source'] });
    await started.promise;
    await instance.set('derived', 'replacement', 60, undefined, { dependsOn: [] });
    await instance.delete('source');
    origin.resolve('obsolete');
    await fill;
    expect(await cache(redis).peek('derived')).toBe('replacement');
  });

  it('includes pending writers in a transitive dependency closure', async () => {
    const redis = new MemoryRedis();
    const instance = cache(redis);
    const origin = deferred<string>();
    const started = [deferred<void>(), deferred<void>()];
    const fills = [
      instance.get('middle', () => { started[0].resolve(); return origin.promise; }, 60, { dependsOn: ['source'] }),
      instance.get('leaf', () => { started[1].resolve(); return origin.promise; }, 60, { dependsOn: ['middle'] }),
    ];
    await Promise.all(started.map(gate => gate.promise));
    await instance.delete('source');
    origin.resolve('obsolete');
    await Promise.all(fills);
    expect([...instance.keys()]).toEqual([]);
    expect(await cache(redis).mget(['middle', 'leaf'])).toEqual([undefined, undefined]);
  });

  it.each([false, true])('fences an SWR refresh even if its L1 entry was evicted: %s', async evict => {
    const redis = new MemoryRedis();
    const instance = cache(redis);
    const options = { swr: 60, dependsOn: ['source'] };
    await instance.get('derived', async () => 'old', 1, options);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);
    const origin = deferred<string>();
    const started = deferred<void>();
    expect(await instance.get('derived', () => { started.resolve(); return origin.promise; }, 1, options)).toBe('old');
    await started.promise;
    if (evict) (instance as unknown as { l1: { evictPercentage(n: number): void } }).l1.evictPercentage(1);
    await instance.delete('source');
    origin.resolve('stale-refresh');
    await vi.waitFor(() => expect((instance as unknown as { revalidating: Set<string> }).revalidating.size).toBe(0));
    expect(instance.has('derived')).toBe(false);
    expect(await cache(redis).peek('derived')).toBeNull();
  });

  it('fences dependent Redis reads until remote deletion has settled', async () => {
    const redis = new MemoryRedis();
    const instance = cache(redis);
    await instance.set('derived', 'old', 60, undefined, { dependsOn: ['source'] });
    const deletion = deferred<void>();
    const started = deferred<void>();
    const original = redis.del.bind(redis);
    vi.spyOn(redis, 'del').mockImplementation(async (...keys) => {
      started.resolve();
      await deletion.promise;
      return original(...keys);
    });
    const invalidating = instance.delete('source');
    await started.promise;
    try {
      expect(await instance.peek('derived')).toBeNull();
      expect(await instance.mget(['derived'])).toEqual([undefined]);
      expect(await instance.warmFromL2('*')).toBe(0);
    } finally {
      deletion.resolve();
      await invalidating;
    }
    expect(await cache(redis).peek('derived')).toBeNull();
  });

  it.each([false, true])('deletes the whole closure before publishing and attempts all keys after a publication failure (await: %s)', async awaitInvalidationBackplane => {
    const redis = new MemoryRedis();
    const instance = cache(redis, { invalidationBackplane: true, awaitInvalidationBackplane });
    await instance.ready();
    await instance.set('source', 'source', 60);
    await instance.set('derived:a', 'a', 60, undefined, { dependsOn: ['source'] });
    await instance.set('derived:b', 'b', 60, undefined, { dependsOn: ['derived:a'] });
    const names = ['source', 'derived:a', 'derived:b'].map(key);
    const published: string[] = [];
    const publish = redis.publish.bind(redis);
    vi.spyOn(redis, 'publish').mockImplementation(async (channel, message) => {
      const event = JSON.parse(message) as { key: string };
      for (const name of names) {
        expect(redis.state.strings.has(name) || redis.state.hashes.has(name)).toBe(false);
      }
      published.push(event.key);
      if (event.key === key('derived:a')) throw new Error('injected publication failure');
      return publish(channel, message);
    });
    const invalidating = instance.delete('source');
    if (awaitInvalidationBackplane) await expect(invalidating).rejects.toThrow('injected publication failure');
    else await expect(invalidating).resolves.toBeUndefined();
    await vi.waitFor(() => expect(published.sort()).toEqual([...names].sort()));
    expect(await cache(redis).mget(['source', 'derived:a', 'derived:b'])).toEqual([undefined, undefined, undefined]);
    expect((instance as unknown as { _pendingRedisInvalidations: Set<unknown> })._pendingRedisInvalidations.size).toBe(0);
  });

  it.each(['pubsub', 'stream'] as const)('completes cascades received over %s without deleting a newly written source', async transport => {
    const redis = new MemoryRedis();
    const instance = cache(redis);
    await instance.set('source', 'new-source', 60);
    await instance.set('derived:a', 'a', 60, undefined, { dependsOn: ['source'] });
    await instance.set('derived:b', 'b', 60, undefined, { dependsOn: ['derived:a'] });
    const deletion = deferred<void>();
    const started = deferred<void>();
    const del = redis.del.bind(redis);
    vi.spyOn(redis, 'del').mockImplementation(async (...names) => {
      started.resolve();
      await deletion.promise;
      return del(...names);
    });
    if (transport === 'pubsub') instance._handleBackplaneMessage(JSON.stringify({ op: 'del', key: key('source'), src: 'peer' }));
    else instance._processStreamEntry(['op', 'del', 'key', key('source'), 'src', 'peer']);
    try {
      await started.promise;
      expect(instance.has('derived:a')).toBe(false);
      expect(instance.has('derived:b')).toBe(false);
      expect(await instance.peek('derived:a')).toBeNull();
      expect(await instance.mget(['derived:b'])).toEqual([undefined]);
    } finally { deletion.resolve(); }
    await vi.waitFor(() => expect(redis.state.hashes.has(key('derived:b'))).toBe(false));
    expect(await cache(redis).mget(['source', 'derived:a', 'derived:b'])).toEqual(['new-source', undefined, undefined]);
  });

  it('handles awaited publication failure in an asynchronous backplane cascade', async () => {
    const redis = new MemoryRedis();
    const warn = vi.fn();
    const instance = cache(redis, { invalidationBackplane: true, awaitInvalidationBackplane: true, logger: { ...logger, warn } });
    await instance.ready();
    await instance.set('derived', 'old', 60, undefined, { dependsOn: ['source'] });
    vi.spyOn(redis, 'publish').mockRejectedValue(new Error('injected publication failure'));
    instance._handleBackplaneMessage(JSON.stringify({ op: 'del', key: key('source'), src: 'peer' }));
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('Dependency cascade: publication failed',
      expect.objectContaining({ error: 'injected publication failure' })));
    expect(redis.state.hashes.has(key('derived'))).toBe(false);
    expect((instance as unknown as { _pendingRedisInvalidations: Set<unknown> })._pendingRedisInvalidations.size).toBe(0);
  });

  it('deletes the regional source and dependents from Redis on a relayed invalidation', async () => {
    const redis = new MemoryRedis();
    const instance = cache(redis, { crossRegion: { currentRegion: 'local', relay: { async broadcast() {} } } });
    await instance.set('source', 'source', 60);
    await instance.set('derived', 'old', 60, undefined, { dependsOn: ['source'] });
    expect(await instance.receiveCrossRegionInvalidation({ id: 'dependency-relay', originRegion: 'remote',
      originInstanceId: 'peer', op: 'del', key: key('source'), namespace: 'dependencies', timestamp: Date.now() })).toBe(true);
    expect(await cache(redis).mget(['source', 'derived'])).toEqual([undefined, undefined]);
  });

  it.each(['queued', 'writing', 'stored'] as const)('invalidates a dependent disk spill while it is %s', async stage => {
    const dir = makeTestTempDir('tricache-dependency-spill-');
    directories.push(dir);
    const instance = cache(new MemoryRedis(), { disableRedis: true, disableDisk: false, diskCacheDir: dir,
      snapshotPath: path.join(dir, 'snapshot.msgpack') });
    const internals = instance as unknown as { l1: SmartMemoryCache; disk: DiskTier };
    await instance.set('derived', 'old', 60, undefined, { dependsOn: ['source'] });
    // Finish the set's deferred disk cleanup before starting the spill under test.
    await new Promise<void>(resolve => setImmediate(resolve));
    const staged = deferred<void>();
    const release = deferred<void>();
    if (stage === 'writing') {
      const write = fs.promises.writeFile.bind(fs.promises);
      vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
        await write(...args);
        staged.resolve();
        await release.promise;
      });
    }
    internals.l1.evictPercentage(1);
    try {
      if (stage === 'writing') await staged.promise;
      if (stage === 'stored') await vi.waitFor(() => expect(internals.disk.stats.files).toBe(1));
      await instance.delete('source');
      expect(await instance.peek('derived')).toBeNull();
    } finally { release.resolve(); }
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await internals.disk.drain(5000)).toBe(true);
    expect(internals.disk.load(key('derived'))).toBeNull();
    expect(await instance.get('derived', async () => 'fresh', 60, { dependsOn: ['source'] })).toBe('fresh');
  });
});
