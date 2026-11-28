import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CacheService } from '../src/cache-service.js';
import { CacheCodec } from '../src/codec.js';
import { DiskTier, resolveDefaultDiskDir } from '../src/disk-tier.js';
import { createMemorySnapshotAdapter } from '../src/remote-snapshot.js';
import type { CacheOptions } from '../src/types.js';
import { namespaceDomainKey, namespaceKey, namespaceKeyPrefix, namespaceStreamKey } from '../src/utils/namespace-key.js';
import { MemoryRedis } from './helpers/memory-redis.js';
import { makeTestTempDir } from './helpers/temp-dir.js';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const caches: CacheService[] = [];
const dirs: string[] = [];
function cache(namespace: string, options: CacheOptions = {}) {
  const instance = new CacheService({ namespace, disableRedis: true, disableDisk: true,
    oomProtection: false, compression: 'none', logger, ...options });
  caches.push(instance);
  return instance;
}
function directory() {
  const dir = makeTestTempDir('tricache-namespace-');
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(caches.splice(0).map(instance => instance.destroy()));
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Node namespace isolation', () => {
  it.each(['set', 'generational'] as const)('isolates cold Redis reads and scoped clears with %s tags', async tagStrategy => {
    const redis = new MemoryRedis();
    const options = { disableRedis: false, redisClient: redis, invalidationBackplane: false, tagStrategy };
    const a = cache('a', options), ab = cache('a:b', options), root = cache('', options);
    await a.set('b:item', 'a', 60, undefined, { tags: ['items'] });
    await ab.set('item', 'a:b', 60, undefined, { tags: ['items'] });
    await root.set('a:b:item', 'default', 60, undefined, { tags: ['items'] });
    expect(await cache('a', options).peek('b:item')).toBe('a');
    expect(await cache('a:b', options).mget(['item'])).toEqual(['a:b']);
    expect(await cache('', options).peek('a:b:item')).toBe('default');
    const warmer = cache('a', options);
    expect(await warmer.warmFromL2('*')).toBe(1);
    expect([...warmer.keys()]).toEqual(['b:item']);
    await a.clear('b:');
    expect(await cache('a', options).peek('b:item')).toBeNull();
    expect(await cache('a:b', options).peek('item')).toBe('a:b');
    await root.clear();
    expect(await cache('a:b', options).peek('item')).toBe('a:b');
  });

  it.each(['', 'a', 'a:b'])('never falls back to legacy Redis keys in namespace %j', async namespace => {
    const redis = new MemoryRedis();
    const legacyKey = namespace ? `${namespace}:item` : 'item';
    const v2Key = `${namespaceKeyPrefix(namespace).replace('tricache:v3:', 'tricache:v2:')}item`;
    await redis.set(legacyKey, JSON.stringify('legacy-secret'));
    await redis.set(v2Key, JSON.stringify('v2-secret'));
    const instance = cache(namespace, { disableRedis: false, redisClient: redis, invalidationBackplane: false });
    expect(await instance.peek('item')).toBeNull();
    expect(await instance.mget(['item'])).toEqual([undefined]);
    expect(await instance.warmFromL2('*')).toBe(0);
    expect(await instance.get('item', async () => 'fresh')).toBe('fresh');
    await instance.clear();
    expect(await redis.get(legacyKey)).toBe(JSON.stringify('legacy-secret'));
    expect(await redis.get(v2Key)).toBe(JSON.stringify('v2-secret'));
  });

  it('keeps logical iteration, scan offsets, hot keys, and category quotas after encoding', async () => {
    const instance = cache('auth:*', { l1EvictionWatermark: 1,
      categoryLimits: { 'item:': { maxEntries: 2, maxSizeBytes: 1024 * 1024 } } });
    for (let index = 0; index < 4; index++) await instance.set(`item:${index}`, index, 60);
    expect(instance.stats().l1.entries).toBe(2);
    expect(instance.stats().l1.categories['item:'].entries).toBe(2);
    const keys = [...instance.keys()];
    expect(keys.every(key => key.startsWith('item:'))).toBe(true);
    expect([...instance.entries()].map(([key]) => key)).toEqual(keys);
    expect([...instance.values()]).toHaveLength(2);
    const scanned: string[] = [];
    instance.scan((key, _value, offset) => {
      expect(offset).toBe(namespaceKey('auth:*', '').length);
      scanned.push(key.slice(offset));
    });
    expect(scanned).toEqual(keys);
    expect(instance.hotKeys().map(item => item.key).sort()).toEqual([...keys].sort());
  });

  it('separates default and instance singletons and normalizes namespace whitespace', async () => {
    const options = { disableRedis: true, disableDisk: true, oomProtection: false, logger };
    const root = CacheService.create(options);
    const named = CacheService.create({ ...options, namespace: 'instance' });
    caches.push(root, named);
    expect(named).not.toBe(root);
    expect(CacheService.create({ namespace: ' instance ' })).toBe(named);
    await root.set('item', 'root');
    await named.set('item', 'named');
    expect(root.getIfFresh('item')).toBe('root');
    expect(named.getIfFresh('item')).toBe('named');
  });

  it('isolates pub/sub invalidations for legacy-colliding tuples and default versus named namespaces', async () => {
    const redis = new MemoryRedis();
    const options = { disableRedis: false, redisClient: redis, invalidationBackplane: true, awaitInvalidationBackplane: true };
    const writer = cache('a', options), peer = cache('a', options);
    const nested = cache('a:b', options), root = cache('', options), named = cache('default', options);
    await Promise.all([writer, peer, nested, root, named].map(instance => instance.ready()));
    await writer.set('b:item', 'a');
    expect(await peer.peek('b:item')).toBe('a');
    await nested.set('item', 'nested');
    await root.set('a:b:item', 'root');
    await named.set('item', 'named-default');
    await writer.delete('b:*');
    expect(peer.getIfFresh('b:item')).toBeNull();
    expect(nested.getIfFresh('item')).toBe('nested');
    await root.clear();
    expect(named.getIfFresh('item')).toBe('named-default');
  });

  it.each(['', 'a'])('rejects legacy and foreign pub/sub and stream key invalidations for %j', async namespace => {
    const instance = cache(namespace);
    await instance.set('item', 'safe');
    const foreign = namespaceKey(`${namespace}:b`, '*');
    for (const key of ['*', namespace ? `${namespace}:*` : 'item', foreign]) {
      instance._handleBackplaneMessage(JSON.stringify({ op: 'del-glob', key, src: 'foreign' }));
      instance._processStreamEntry(['op', 'del-glob', 'key', key, 'src', 'foreign']);
    }
    expect(instance.getIfFresh('item')).toBe('safe');
    expect(instance.metrics().backplane.received).toBe(0);
    instance._processStreamEntry(['op', 'del', 'key', namespaceKey(namespace, 'item'), 'src', 'peer']);
    expect(instance.getIfFresh('item')).toBeNull();
  });

  it('binds cross-region tag invalidations to the default or named namespace', async () => {
    const instance = cache('a', { tagStrategy: 'generational',
      crossRegion: { currentRegion: 'b', relay: { async broadcast() {} } } });
    await instance.set('item', 'safe', 60, undefined, { tags: ['items'] });
    const event = { id: 'tag-event', originRegion: 'a', originInstanceId: 'peer', op: 'tag_incr' as const,
      key: 'items', timestamp: Date.now(), tagVersion: 100 };
    expect(await instance.receiveCrossRegionInvalidation(event)).toBe(false);
    expect(await instance.receiveCrossRegionInvalidation({ ...event, namespace: 'a:b' })).toBe(false);
    expect(await instance.peek('item')).toBe('safe');
    expect(await instance.receiveCrossRegionInvalidation({ ...event, namespace: 'a' })).toBe(true);
    expect(await instance.peek('item')).toBeNull();
  });

  it('isolates default paths and encodes traversal, delimiters, and lone surrogates', () => {
    const namespaces = ['', 'default', 'a:b', '../outside', 'a\\b', '\ud800', '\ud801', '\ufffd'];
    const paths = namespaces.map(namespace => {
      const instance = cache(namespace);
      const snapshotPath = (instance as unknown as { opts: { snapshotPath: string } }).opts.snapshotPath;
      expect(path.dirname(snapshotPath)).toBe(os.tmpdir());
      return [resolveDefaultDiskDir(namespace).dir, snapshotPath];
    });
    expect(new Set(paths.map(([dir]) => dir)).size).toBe(namespaces.length);
    expect(new Set(paths.map(([, snapshot]) => snapshot)).size).toBe(namespaces.length);
  });

  it('uses isolated physical disk keys and never reads a legacy filename', async () => {
    const dir = directory();
    const options = { disableDisk: false, diskCacheDir: dir, snapshotPath: path.join(dir, 'snapshot') };
    const a = cache('a', options), ab = cache('a:b', options), root = cache('', options);
    const disk = (a as unknown as { disk: DiskTier }).disk;
    const now = Date.now();
    const entry = (value: string) => ({ data: JSON.stringify(value), size: value.length, isCompressed: false,
      expiresAt: now + 60_000, setAt: now, lastAccess: now, hits: 1, priority: 2 });
    await disk.save(namespaceKey('a', 'b:item'), entry('a'));
    await disk.save(namespaceKey('a:b', 'item'), entry('nested'));
    await disk.save(namespaceKey('', 'a:b:item'), entry('root'));
    await disk.save('a:legacy', entry('legacy-secret'));
    await disk.save(`${namespaceKeyPrefix('a').replace('tricache:v3:', 'tricache:v2:')}legacy`, entry('v2-secret'));
    expect(await a.peek('b:item')).toBe('a');
    expect(await ab.peek('item')).toBe('nested');
    expect(await root.peek('a:b:item')).toBe('root');
    expect(await a.peek('legacy')).toBeNull();
  });

  it('keeps a shared custom stream base isolated by namespace', () => {
    const namespaces = ['', 'default', 'a', 'a:b', '{a}*'];
    const streams = namespaces.map(namespace => namespaceStreamKey(namespace, 'shared{base}'));
    expect(new Set(streams).size).toBe(namespaces.length);
    for (let index = 0; index < namespaces.length; index++) {
      const instance = cache(namespaces[index], { backplaneStreamKey: 'shared{base}' });
      expect((instance as unknown as { backplaneStreamKey: string }).backplaneStreamKey).toBe(streams[index]);
    }
  });
});

describe.each(['local', 'remote'] as const)('%s snapshot namespace ownership', storage => {
  it.each(['same', 'foreign', 'legacy', 'v2', 'unbound', 'foreign-entry', 'control-entry'] as const)('handles %s snapshots without importing another keyspace', async variant => {
    const dir = directory();
    const snapshotPath = path.join(dir, 'snapshot');
    const adapter = createMemorySnapshotAdapter();
    const remoteSnapshot = storage === 'remote' ? { adapter } : undefined;
    const writer = cache('a', { snapshotPath, remoteSnapshot });
    await writer.ready();
    await writer.set('b:item', 'secret', 60);
    const codec = new CacheCodec();
    if (storage === 'remote') expect(await writer.writeRemoteSnapshot()).toBe(true);
    else writer.writeSnapshot();
    const bytes = storage === 'remote' ? Buffer.from((await adapter.get())!) : fs.readFileSync(snapshotPath);
    const payload = codec.decode(bytes) as { version: number; namespace?: string; entries: Array<{ key: string }> };
    expect(payload.version).toBe(3);
    expect(payload.namespace).toBe(namespaceKeyPrefix('a'));
    if (variant === 'legacy') { payload.version = 1; delete payload.namespace; }
    if (variant === 'v2') {
      payload.version = 2;
      payload.namespace = namespaceKeyPrefix('a').replace('tricache:v3:', 'tricache:v2:');
      payload.entries[0].key = `${payload.namespace}b:item`;
    }
    if (variant === 'unbound') delete payload.namespace;
    if (variant === 'foreign-entry') payload.entries[0].key = namespaceKey('a:b', 'item');
    if (variant === 'control-entry') payload.entries[0].key = namespaceDomainKey('a', 'tag-version', 'catalog');
    const changed = codec.encode(payload);
    if (storage === 'remote') await adapter.put(changed);
    else fs.writeFileSync(snapshotPath, changed);
    const reader = cache(variant === 'foreign' ? 'a:b' : 'a', { remoteSnapshot, snapshotPath,
      disableDisk: storage === 'remote', diskCacheDir: path.join(dir, 'spill') });
    await reader.ready();
    expect([...reader.entries()]).toEqual(variant === 'same' ? [['b:item', 'secret']] : []);
    expect(reader.stats().l1.entries).toBe(variant === 'same' ? 1 : 0);
    expect(reader.getIfFresh('item')).toBeNull();
  });

  it.each(['', '\ud800', '\ud801', '😀'])('round-trips the encoded snapshot identity for namespace %j', async namespace => {
    const dir = directory();
    const snapshotPath = path.join(dir, 'snapshot');
    const adapter = createMemorySnapshotAdapter();
    const remoteSnapshot = storage === 'remote' ? { adapter } : undefined;
    const writer = cache(namespace, { snapshotPath, remoteSnapshot });
    await writer.ready();
    await writer.set('item', 'owned', 60);
    if (storage === 'remote') expect(await writer.writeRemoteSnapshot()).toBe(true);
    else writer.writeSnapshot();
    const reader = cache(namespace, { snapshotPath, remoteSnapshot, disableDisk: storage === 'remote',
      diskCacheDir: path.join(dir, 'spill') });
    await reader.ready();
    expect(reader.getIfFresh('item')).toBe('owned');
  });
});
