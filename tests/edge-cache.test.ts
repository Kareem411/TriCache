import { describe, it, expect } from 'vitest';
import { EdgeCacheService } from '../src/edge/cache';
import type { IEdgeRemoteStorage } from '../src/edge/types';
import type { ICacheTracer, ICacheSpan } from '../src/types';
import { namespaceKey, namespaceKeyPrefix } from '../src/utils/namespace-key';
import crypto from 'node:crypto';

describe('Universal Edge Portability: EdgeCacheService', () => {
  it('enforces dual-bounded LRU eviction based on maxKeys without background intervals', async () => {
    const cache = new EdgeCacheService({
      maxKeys: 3,
      defaultTtlSeconds: 60,
    });

    await cache.set('k1', 'val1');
    await cache.set('k2', 'val2');
    await cache.set('k3', 'val3');

    // Access k1 to make it recently used: order in LRU is now k2, k3, k1
    await cache.get('k1');

    // Inserting k4 exceeds maxKeys (3), should evict oldest (k2)
    await cache.set('k4', 'val4');

    expect(await cache.get('k2')).toBeNull(); // evicted
    expect(await cache.get('k1')).toBe('val1');
    expect(await cache.get('k3')).toBe('val3');
    expect(await cache.get('k4')).toBe('val4');
  });

  it('enforces byte ceiling eviction based on maxBytes', async () => {
    // The budget admits the large entry, including its encoded storage key.
    const cache = new EdgeCacheService({
      maxBytes: 950,
      defaultTtlSeconds: 60,
    });

    await cache.set('small1', 'data1');
    await cache.set('small2', 'data2');

    // The large entry fits alone and forces eviction of both smaller entries.
    const largeStr = 'x'.repeat(400);
    await cache.set('big', largeStr);

    const stats = cache.stats();
    expect(stats.bytes).toBeLessThanOrEqual(950);
    expect(await cache.get('small1')).toBeNull(); // evicted
    expect(await cache.get('small2')).toBeNull(); // evicted
    expect(await cache.get('big')).toBe(largeStr);
  });

  it('coalesces 50 concurrent callers into a single fetchFn call (stampede protection)', async () => {
    const cache = new EdgeCacheService();
    let fetchCount = 0;

    const slowFetcher = async () => {
      fetchCount++;
      await new Promise(r => setTimeout(r, 20));
      return { id: 42, title: 'Edge Coalesced Post' };
    };

    const results = await Promise.all(
      Array.from({ length: 50 }, () => cache.get('post:42', slowFetcher, 60)),
    );

    expect(fetchCount).toBe(1);
    for (const r of results) {
      expect(r).toEqual({ id: 42, title: 'Edge Coalesced Post' });
    }
  });

  it('handles Stale-While-Revalidate and protects background tasks via ctx.waitUntil', async () => {
    const cache = new EdgeCacheService();
    let fetchedCounter = 0;

    const fetcher = async () => {
      fetchedCounter++;
      return `version-${fetchedCounter}`;
    };

    // Initial populate: TTL = 1s, SWR window = 5s
    await cache.set('swr-item', 'version-0', 1, { swr: 5 });

    // Fast-forward time simulation by altering entry expiration
    const s = cache.stats();
    expect(s.keys).toBe(1);

    // Wait 1.1 seconds so entry is past TTL (stale) but within SWR window
    await new Promise(r => setTimeout(r, 1100));

    let waitUntilCalled = false;
    let registeredPromise: Promise<unknown> | null = null;

    const ctx = {
      waitUntil: (p: Promise<unknown>) => {
        waitUntilCalled = true;
        registeredPromise = p;
      },
    };

    // Stale read: returns stale 'version-0' immediately, triggers revalidate in background
    const value = await cache.get('swr-item', fetcher, 60, { ctx, swr: 5 });
    expect(value).toBe('version-0');
    expect(waitUntilCalled).toBe(true);

    // Wait for the background task passed to ctx.waitUntil to complete
    if (registeredPromise) {
      await registeredPromise;
    }

    // Now cache has fresh 'version-1'
    const freshValue = await cache.get('swr-item');
    expect(freshValue).toBe('version-1');
  });

  it('integrates with remote L2 storage and Web Crypto at-rest encryption', async () => {
    const mockStorageMap = new Map<string, string>();
    const mockStorage: IEdgeRemoteStorage = {
      async get(k: string) { return mockStorageMap.get(k) ?? null; },
      async set(k: string, v: string) { mockStorageMap.set(k, v); },
      async delete(k: string) { mockStorageMap.delete(k); },
    };

    const key256 = crypto.randomBytes(32).toString('base64');

    const cache1 = new EdgeCacheService({
      remoteStorage: mockStorage,
      encryption: { keyBase64: key256 },
      defaultTtlSeconds: 120,
    });

    // Write through cache1
    await cache1.set('secret-token', { token: 'xyz-secret-999' });

    // Verify remote storage received encrypted payload
    const rawInStorage = mockStorageMap.get(namespaceKey('', 'secret-token'));
    expect(rawInStorage).toBeDefined();
    expect(rawInStorage!.startsWith('enc:v1:')).toBe(true);
    expect(rawInStorage).not.toContain('xyz-secret-999');

    // Create fresh edge cache instance sharing the remote storage
    const cache2 = new EdgeCacheService({
      remoteStorage: mockStorage,
      encryption: { keyBase64: key256 },
    });

    // Cache2 cold read hits remote storage and decrypts transparently
    const decrypted = await cache2.get<{ token: string }>('secret-token');
    expect(decrypted).toEqual({ token: 'xyz-secret-999' });
  });

  it('supports tag invalidation across memory and remote tiers', async () => {
    const remoteMap = new Map<string, string>();
    const mockStorage: IEdgeRemoteStorage = {
      async get(k: string) { return remoteMap.get(k) ?? null; },
      async set(k: string, v: string) { remoteMap.set(k, v); },
      async delete(k: string) { remoteMap.delete(k); },
    };

    const cache = new EdgeCacheService({ remoteStorage: mockStorage });

    await cache.set('prod:1', { name: 'Phone' }, 60, { tags: ['products'] });
    await cache.set('prod:2', { name: 'Laptop' }, 60, { tags: ['products'] });
    await cache.set('user:1', { name: 'Bob' }, 60, { tags: ['users'] });

    expect(await cache.get('prod:1')).toEqual({ name: 'Phone' });

    // Invalidate products tag
    await cache.invalidateTag('products');

    expect(await cache.get('prod:1')).toBeNull();
    expect(await cache.get('prod:2')).toBeNull();
    expect(await cache.get('user:1')).toEqual({ name: 'Bob' });
  });

  it('instruments OpenTelemetry spans matching OTEL semantic conventions', async () => {
    const spans: Array<{ name: string; attrs: Record<string, unknown> }> = [];
    const mockTracer: ICacheTracer = {
      startSpan(name: string) {
        const attrs: Record<string, unknown> = {};
        const s: ICacheSpan = {
          setAttribute(k, v) { attrs[k] = v; return s; },
          setStatus() { return s; },
          recordException() { return s; },
          end() {},
        };
        spans.push({ name, attrs });
        return s;
      },
    };

    const cache = new EdgeCacheService({
      tracer: mockTracer,
      namespace: 'edge-tenant',
    });

    // Cold miss
    await cache.get('cold-item', async () => 'hello', 60);
    const getSpan = spans.find(s => s.name === 'tricache.get');
    expect(getSpan).toBeDefined();
    expect(getSpan!.attrs['cache.namespace']).toBe('edge-tenant');
    expect(getSpan!.attrs['cache.key']).toBe('cold-item');

    // Warm hit
    spans.length = 0;
    await cache.get('cold-item');
    expect(spans[0].attrs['cache.hit']).toBe(true);
    expect(spans[0].attrs['cache.item.tier']).toBe('memory');
  });

  it('isolates keys across distinct multi-tenant namespaces', async () => {
    const remoteStore = new Map<string, string>();
    const mockStorage: IEdgeRemoteStorage = {
      async get(k: string) { return remoteStore.get(k) ?? null; },
      async set(k: string, v: string) { remoteStore.set(k, v); },
      async delete(k: string) { remoteStore.delete(k); },
    };

    const tenantA = new EdgeCacheService({ namespace: 'tenant_a', remoteStorage: mockStorage });
    const tenantB = new EdgeCacheService({ namespace: 'tenant_b', remoteStorage: mockStorage });

    await tenantA.set('shared-key', 'Data A');
    await tenantB.set('shared-key', 'Data B');

    expect(await tenantA.get('shared-key')).toBe('Data A');
    expect(await tenantB.get('shared-key')).toBe('Data B');

    expect(JSON.parse(remoteStore.get(namespaceKey('tenant_a', 'shared-key'))!).__t_val).toBe('Data A');
    expect(JSON.parse(remoteStore.get(namespaceKey('tenant_b', 'shared-key'))!).__t_val).toBe('Data B');
  });

  it('isolates colliding namespace/key tuples and scopes remote clear to the encoded namespace', async () => {
    const remoteStore = new Map<string, string>();
    const mockStorage: IEdgeRemoteStorage = {
      async get(key: string) { return remoteStore.get(key) ?? null; },
      async set(key: string, value: string) { remoteStore.set(key, value); },
      async delete(key: string) { remoteStore.delete(key); },
      async clear(prefix?: string) {
        for (const key of remoteStore.keys()) if (!prefix || key.startsWith(prefix)) remoteStore.delete(key);
      },
    };
    const root = `edge-${Date.now()}`;
    const namespaceA = `${root}:a`;
    const namespaceB = `${root}:a:b`;
    const cacheA = new EdgeCacheService({ namespace: namespaceA, remoteStorage: mockStorage });
    const cacheB = new EdgeCacheService({ namespace: namespaceB, remoteStorage: mockStorage });
    const defaultCache = new EdgeCacheService({ remoteStorage: mockStorage });
    const readerA = new EdgeCacheService({ namespace: namespaceA, remoteStorage: mockStorage });
    const readerB = new EdgeCacheService({ namespace: namespaceB, remoteStorage: mockStorage });
    const defaultReader = new EdgeCacheService({ remoteStorage: mockStorage });

    await cacheA.set('b:item', 'tenant-a');
    await cacheB.set('item', 'tenant-a-b');
    await defaultCache.set(`${namespaceA}:b:item`, 'default');

    expect(namespaceKey(namespaceA, 'b:item')).not.toBe(namespaceKey(namespaceB, 'item'));
    expect(namespaceKey('', `${namespaceA}:b:item`)).not.toBe(namespaceKey(namespaceA, 'b:item'));
    expect(await readerA.get('b:item')).toBe('tenant-a');
    expect(await readerB.get('item')).toBe('tenant-a-b');
    expect(await defaultReader.get(`${namespaceA}:b:item`)).toBe('default');

    await cacheA.clear();
    expect(await new EdgeCacheService({ namespace: namespaceA, remoteStorage: mockStorage }).get('b:item')).toBeNull();
    expect(await new EdgeCacheService({ namespace: namespaceB, remoteStorage: mockStorage }).get('item')).toBe('tenant-a-b');
    expect(await new EdgeCacheService({ remoteStorage: mockStorage }).get(`${namespaceA}:b:item`)).toBe('default');
    expect(namespaceKeyPrefix(namespaceA)).not.toContain('*');
  });

  it('rejects an Edge snapshot exported by a different namespace', async () => {
    const store = new Map<string, string>();
    const remoteStorage: IEdgeRemoteStorage = {
      async get(key: string) { return store.get(key) ?? null; },
      async set(key: string, value: string) { store.set(key, value); },
      async delete(key: string) { store.delete(key); },
    };
    const writer = new EdgeCacheService({ namespace: 'tenant-a', remoteStorage });
    await writer.set('b:item', 'tenant-a-secret');
    const snapshot = await writer.exportSnapshot();

    const reader = new EdgeCacheService({ namespace: 'tenant-a:b', remoteStorage });
    expect(await reader.hydrate(snapshot)).toBe(0);
    expect(await reader.get('item')).toBeNull();
  });

  it('performs batch mget with miss fetching for absent keys', async () => {
    const cache = new EdgeCacheService();
    await cache.set('k1', 'existing-1');

    let fetcherCalled = false;
    const fetchFn = async (missKeys: string[]) => {
      fetcherCalled = true;
      expect(missKeys).toEqual(['k2']);
      return { k2: 'fetched-2' };
    };

    const results = await cache.mget(['k1', 'k2'], fetchFn, 60);
    expect(results).toEqual(['existing-1', 'fetched-2']);
    expect(fetcherCalled).toBe(true);

    // Subsequent read hits cache directly
    expect(await cache.get('k2')).toBe('fetched-2');
  });

  it('mget() supports fetchFn returning Map<string, T>', async () => {
    const cache = new EdgeCacheService();
    await cache.set('warm', 'ram');
    const results = await cache.mget(['warm', 'miss'], async (keys) => {
      const map = new Map<string, string>();
      for (const k of keys) map.set(k, `from-map-${k}`);
      return map;
    }, 60);
    expect(results).toEqual(['ram', 'from-map-miss']);
    expect(await cache.get('miss')).toBe('from-map-miss');
  });

  it('promotes accessed keys to MRU position so frequently read keys survive maxKeys eviction', async () => {
    const cache = new EdgeCacheService({ maxKeys: 3 });

    await cache.set('a', 1);
    await cache.set('b', 2);
    await cache.set('c', 3);

    // Access 'a' — order becomes: b, c, a
    await cache.get('a');

    // Add 'd' — should evict oldest 'b'
    await cache.set('d', 4);

    expect(await cache.get('b')).toBeNull(); // evicted
    expect(await cache.get('a')).toBe(1);    // survived
    expect(await cache.get('c')).toBe(3);
    expect(await cache.get('d')).toBe(4);
  });

  it('clears all entries and resets byte counters', async () => {
    const cache = new EdgeCacheService();
    await cache.set('item1', 'v1');
    await cache.set('item2', 'v2');

    expect(cache.stats().keys).toBe(2);
    expect(cache.stats().bytes).toBeGreaterThan(0);

    await cache.clear();

    expect(cache.stats().keys).toBe(0);
    expect(cache.stats().bytes).toBe(0);
    expect(await cache.get('item1')).toBeNull();
  });
});
