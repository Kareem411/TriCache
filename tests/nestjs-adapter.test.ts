import { describe, it, expect, afterEach } from 'vitest';
import { CacheService } from '../src/cache-service.js';
import { TriCacheStore } from '../src/nestjs/tricache.store.js';
import { TriCacheModule } from '../src/nestjs/tricache.module.js';
import { TRICACHE_SERVICE, CACHE_MANAGER } from '../src/nestjs/types.js';

describe('NestJS Adapter (tricache/nestjs)', () => {
  let cache: CacheService | null = null;

  afterEach(async () => {
    if (cache) {
      await cache.destroy();
      cache = null;
    }
  });

  describe('TriCacheStore', () => {
    it('implements get, set, del, reset conforming to CacheStore', async () => {
      cache = CacheService.create({
        namespace: `nest-test-${Date.now()}`,
        disableRedis: true,
      });
      const store = new TriCacheStore(cache);

      // get miss returns undefined
      const miss = await store.get('nonexistent');
      expect(miss).toBeUndefined();

      // set and get
      await store.set('user:1', { name: 'Alice', role: 'admin' }, 5000);
      const hit = await store.get<{ name: string; role: string }>('user:1');
      expect(hit).toEqual({ name: 'Alice', role: 'admin' });

      // del
      await store.del('user:1');
      const afterDel = await store.get('user:1');
      expect(afterDel).toBeUndefined();

      // reset
      await store.set('a', 1);
      await store.set('b', 2);
      await store.reset();
      expect(await store.get('a')).toBeUndefined();
      expect(await store.get('b')).toBeUndefined();
    });

    it('converts millisecond TTL to seconds accurately for TriCache engine', async () => {
      cache = CacheService.create({
        namespace: `nest-ttl-${Date.now()}`,
        disableRedis: true,
      });
      const store = new TriCacheStore(cache);

      // 60,000 ms -> 60 seconds
      await store.set('session:123', { token: 'xyz' }, 60_000);
      const remainingMs = await store.ttl('session:123');
      expect(remainingMs).toBeDefined();
      expect(remainingMs!).toBeGreaterThan(50_000);
      expect(remainingMs!).toBeLessThanOrEqual(60_000);
    });

    it('preserves sub-second TTLs and keeps the documented zero/omitted contract for set and wrap', async () => {
      cache = CacheService.create({
        namespace: `nest-wrap-ttl-${Date.now()}`,
        disableRedis: true,
        disableDisk: true,
      });
      const store = new TriCacheStore(cache);

      // Omitted TTL: engine default (300 s), and the value is retained.
      let runs = 0;
      const next = async () => ({ run: ++runs });
      expect(await store.wrap('wrapped:default', next)).toEqual({ run: 1 });
      expect(await store.wrap('wrapped:default', next)).toEqual({ run: 1 });
      expect(runs).toBe(1);
      expect(await store.ttl('wrapped:default')).toBeGreaterThan(290_000);

      // Explicit 0 ms: indefinite, so the first result is retained too.
      let zeroRuns = 0;
      const zeroNext = async () => ({ run: ++zeroRuns });
      expect(await store.wrap('wrapped:zero', zeroNext, 0)).toEqual({ run: 1 });
      expect(await store.wrap('wrapped:zero', zeroNext, 0)).toEqual({ run: 1 });
      expect(zeroRuns).toBe(1);
      expect(await store.ttl('wrapped:zero')).toBeGreaterThan(290_000);

      // Explicit positive TTL converts milliseconds to seconds exactly.
      await store.set('wrapped:ms', 'v', 30_000);
      const remaining = await store.ttl('wrapped:ms');
      expect(remaining).toBeGreaterThan(29_000);
      expect(remaining).toBeLessThanOrEqual(30_000);

      // set() keeps the same zero-means-indefinite contract.
      await store.set('wrapped:set-zero', 'forever', 0);
      expect(await store.get('wrapped:set-zero')).toBe('forever');
      expect(await store.ttl('wrapped:set-zero')).toBeGreaterThan(290_000);

      // Invalid TTLs are rejected instead of silently creating a dead entry.
      await expect(store.set('wrapped:bad', 'v', Number.NaN)).rejects.toThrow(/finite non-negative/);
      await expect(store.wrap('wrapped:bad', next, -1)).rejects.toThrow(/finite non-negative/);
    });

    it('supports batch operations mget, mset, and mdel', async () => {
      cache = CacheService.create({
        namespace: `nest-batch-${Date.now()}`,
        disableRedis: true,
      });
      const store = new TriCacheStore(cache);

      await store.mset([
        { key: 'p:1', value: 'apple', ttl: 10_000 },
        { key: 'p:2', value: 'banana', ttl: 10_000 },
        { key: 'p:3', value: 'cherry' },
      ]);

      const results = await store.mget<string>('p:1', 'p:2', 'p:3', 'p:4');
      expect(results).toEqual(['apple', 'banana', 'cherry', undefined]);

      await store.mdel('p:1', 'p:3');
      const afterMdel = await store.mget<string>('p:1', 'p:2', 'p:3');
      expect(afterMdel).toEqual([undefined, 'banana', undefined]);
    });

    it('scans keys matching pattern filter', async () => {
      cache = CacheService.create({
        namespace: `nest-keys-${Date.now()}`,
        disableRedis: true,
      });
      const store = new TriCacheStore(cache);

      await store.set('user:profile:1', 'u1');
      await store.set('user:profile:2', 'u2');
      await store.set('order:item:1', 'o1');

      const allKeys = await store.keys();
      expect(allKeys).toContain('user:profile:1');
      expect(allKeys).toContain('user:profile:2');
      expect(allKeys).toContain('order:item:1');

      const userKeys = await store.keys('user:');
      expect(userKeys).toContain('user:profile:1');
      expect(userKeys).toContain('user:profile:2');
      expect(userKeys).not.toContain('order:item:1');
    });
  });

  describe('TriCacheModule', () => {
    it('creates dynamic module with synchronous register()', () => {
      const dynamicModule = TriCacheModule.register({
        namespace: 'sync-nest-app',
        disableRedis: true,
      });

      expect(dynamicModule.module).toBe(TriCacheModule);
      expect(dynamicModule.global).toBe(true);
      expect(dynamicModule.providers?.length).toBe(2);
      expect(dynamicModule.exports).toContain(TRICACHE_SERVICE);
      expect(dynamicModule.exports).toContain(CACHE_MANAGER);

      const serviceProvider = dynamicModule.providers!.find(
        (p: any) => p.provide === TRICACHE_SERVICE,
      ) as any;
      expect(serviceProvider.useValue).toBeInstanceOf(CacheService);

      const managerProvider = dynamicModule.providers!.find(
        (p: any) => p.provide === CACHE_MANAGER,
      ) as any;
      expect(managerProvider.useValue).toBeInstanceOf(TriCacheStore);
    });

    it('creates dynamic module with registerAsync() useFactory', async () => {
      const dynamicModule = TriCacheModule.registerAsync({
        useFactory: async () => ({
          namespace: 'async-nest-app',
          disableRedis: true,
        }),
      });

      expect(dynamicModule.module).toBe(TriCacheModule);
      expect(dynamicModule.global).toBe(true);
      expect(dynamicModule.exports).toContain(TRICACHE_SERVICE);
      expect(dynamicModule.exports).toContain(CACHE_MANAGER);

      const factoryProvider = dynamicModule.providers!.find(
        (p: any) => p.provide === TRICACHE_SERVICE,
      ) as any;
      expect(factoryProvider.useFactory).toBeDefined();

      const createdCache = await factoryProvider.useFactory();
      expect(createdCache).toBeInstanceOf(CacheService);

      const managerFactoryProvider = dynamicModule.providers!.find(
        (p: any) => p.provide === CACHE_MANAGER,
      ) as any;
      const store = managerFactoryProvider.useFactory(createdCache);
      expect(store).toBeInstanceOf(TriCacheStore);

      await createdCache.destroy();
    });
  });
});
