import { afterEach, describe, expect, it, vi } from 'vitest';
import { EdgeCacheService } from '../src/edge/cache.js';
import type { IEdgeRemoteStorage } from '../src/edge/types.js';
import { namespaceDomainKey, namespaceKey, namespaceKeyPrefix } from '../src/utils/namespace-key.js';

function remote() {
  const data = new Map<string, string>();
  const versions = new Map<string, number>();
  const clearPrefixes: Array<string | undefined> = [];
  const storage: IEdgeRemoteStorage = {
    async get(key) { return data.get(key) ?? null; },
    async set(key, value) { data.set(key, value); },
    async delete(key) { data.delete(key); },
    async clear(prefix) {
      clearPrefixes.push(prefix);
      for (const key of data.keys()) if (!prefix || key.startsWith(prefix)) data.delete(key);
    },
    async getTagVersion(tag) { return versions.get(tag) ?? 1; },
    async incrementTagVersion(tag) {
      const next = (versions.get(tag) ?? 1) + 1;
      versions.set(tag, next);
      return next;
    },
  };
  return { storage, data, versions, clearPrefixes };
}
afterEach(() => vi.useRealTimers());

describe('Edge namespace isolation', () => {
  it.each(['', 'a', 'a:b', 'a*?[b]', '\ud800', '\ud801', '\ufffd'])('does not read or clear legacy storage in namespace %j', async namespace => {
    const { storage, data, clearPrefixes } = remote();
    const legacyKey = namespace ? `${namespace}:item` : 'item';
    const v2Key = `${namespaceKeyPrefix(namespace).replace('tricache:v3:', 'tricache:v2:')}item`;
    data.set(legacyKey, JSON.stringify('legacy-secret'));
    data.set(v2Key, JSON.stringify('v2-secret'));
    const cache = new EdgeCacheService({ namespace, remoteStorage: storage });
    expect(await cache.get('item')).toBeNull();
    expect(await cache.mget(['item'])).toEqual([null]);
    await cache.set('item', 'fresh');
    expect(data.has(namespaceKey(namespace, 'item'))).toBe(true);
    await cache.clear();
    expect(clearPrefixes).toEqual([namespaceKey(namespace, '')]);
    expect(data.get(legacyKey)).toBe(JSON.stringify('legacy-secret'));
    expect(data.get(v2Key)).toBe(JSON.stringify('v2-secret'));
  });

  it('isolates tag versions and remote clear across default and nested namespaces', async () => {
    vi.useFakeTimers();
    const { storage, versions, clearPrefixes } = remote();
    const namespaces = ['', 'default', 'a', 'a:b'];
    const caches = namespaces.map(namespace => new EdgeCacheService({ namespace, remoteStorage: storage }));
    for (let index = 0; index < caches.length; index++) {
      await caches[index].set('item', index, 60, { tags: ['shared'] });
    }
    await caches[2].invalidateTag('shared');
    vi.advanceTimersByTime(1000);
    expect(versions.get(namespaceDomainKey('a', 'tag-version', 'shared'))).toBe(2);
    expect(await caches[2].get('item')).toBeNull();
    for (const index of [0, 1, 3]) expect(await caches[index].get('item')).toBe(index);
    await caches[0].clear();
    expect(clearPrefixes).toEqual([namespaceKey('', '')]);
    vi.advanceTimersByTime(1000);
    for (const index of [1, 3]) {
      expect(await caches[index].get('item')).toBe(index);
      expect(await new EdgeCacheService({ namespace: namespaces[index], remoteStorage: storage }).get('item')).toBe(index);
    }
  });

  it.each([['a', 'a:b'], ['', 'default'], ['default', ''], ['\ud800', '\ud801']])('rejects snapshots from %j in namespace %j', async (owner, namespace) => {
    const writer = new EdgeCacheService({ namespace: owner });
    await writer.set('item', 'secret');
    const snapshot = await writer.exportSnapshot();
    const sameNamespace = new EdgeCacheService({ namespace: owner });
    expect(await sameNamespace.hydrate(snapshot)).toBe(1);
    expect(await sameNamespace.get('item')).toBe('secret');
    const other = new EdgeCacheService({ namespace });
    expect(await other.hydrate(snapshot)).toBe(0);
    expect(other.stats().keys).toBe(0);
  });

  it.each([1, 2, 3])('rejects unbound version %i snapshots even in the default namespace', async version => {
    const cache = new EdgeCacheService();
    const now = Date.now();
    const snapshot = JSON.stringify({ version, writtenAt: now,
      entries: [{ key: 'item', value: 'legacy-secret', expiresAt: now + 60_000, staleUntil: now + 60_000 }] });
    expect(await cache.hydrate(snapshot)).toBe(0);
    expect(await cache.get('item')).toBeNull();
  });

  it('rejects snapshots bound to the preceding untyped namespace format', async () => {
    const writer = new EdgeCacheService({ namespace: 'a' });
    await writer.set('item', 'v2-secret', 60);
    const payload = JSON.parse(await writer.exportSnapshot());
    payload.version = 2;
    payload.namespace = namespaceKeyPrefix('a').replace('tricache:v3:', 'tricache:v2:');
    const reader = new EdgeCacheService({ namespace: 'a' });
    expect(await reader.hydrate(JSON.stringify(payload))).toBe(0);
    expect(reader.stats().keys).toBe(0);
  });
});
