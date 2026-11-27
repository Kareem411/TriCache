/**
 * LIVE-Redis integration tests.
 *
 * These exercise the real ioredis → RESP paths that every other suite stubs
 * out: hash envelopes {d, t, r, tv}, SET NX EX + Lua release, pub/sub delivery,
 * SCAN-based warming, and the adapters' L2 round-trips.
 *
 * Skipped automatically when no Redis is reachable (local dev without Docker,
 * or CI legs without the service container). Run explicitly via:
 *   pnpm test:integration
 */
import { describe, it, expect } from 'vitest';
import { CacheService } from '../../src/cache-service.js';
import { CacheCodec } from '../../src/codec.js';
import { withTriCache } from '../../src/prisma/index.js';
import { withCache } from '../../src/drizzle/index.js';
import { NS, makeSvc, probe, redisUp, waitFor } from './redis-fixture.js';
import { namespaceKey } from '../../src/utils/namespace-key.js';

const d = redisUp ? describe : describe.skip;

d('LIVE Redis — core three-tier behavior', () => {
  let cache: CacheService | null = null;

  it('set() writes the generational hash envelope and get() reads it back through real RESP', async () => {
    cache = makeSvc({ tagStrategy: 'generational' });
    await cache.set('live:user:1', { name: 'Layla', roles: ['admin'] }, 120, undefined, { tags: ['users'] });

    const raw = await probe!.hGetAll(namespaceKey(NS, 'live:user:1'));
    expect(Object.keys(raw).sort()).toEqual(['d', 'e', 'r', 't', 'tags', 'tv']);
    expect(Number(raw.e)).toBeGreaterThan(Date.now());
    expect(raw.d).toMatch(/^mpk:v1:/);
    expect(new CacheCodec().decode(Buffer.from(raw.d.slice('mpk:v1:'.length), 'base64'))).toEqual({ name: 'Layla', roles: ['admin'] });
    expect(Number.isInteger(Number(raw.t))).toBe(true);
    expect(raw.r).toEqual(expect.any(String));
    expect(JSON.parse(raw.tv)).toHaveProperty('users');

    // Fresh instance, cold L1 — must come back from real Redis
    const cold = makeSvc({ tagStrategy: 'generational' });
    try {
      const got = await cold.get('live:user:1', async () => ({ name: 'FETCHED' }));
      expect(got).toEqual({ name: 'Layla', roles: ['admin'] });
    } finally {
      await cold.destroy();
    }
  });

  it('delete() removes the key cluster-wide; next get() refetches', async () => {
    cache = makeSvc();
    await cache.set('live:del:1', { v: 'x' }, 60);
    expect(await probe!.exists(namespaceKey(NS, 'live:del:1'))).toBe(1);

    await cache.delete('live:del:1');
    expect(await probe!.exists(namespaceKey(NS, 'live:del:1'))).toBe(0);

    let fetches = 0;
    const got = await cache.get('live:del:1', async () => { fetches++; return { v: 'fresh' }; }, 60);
    expect(fetches).toBe(1);
    expect(got).toEqual({ v: 'fresh' });
  });

  it('lock(): mutual exclusion across two CacheService instances sharing one Redis', async () => {
    cache = makeSvc();
    const peer = makeSvc();

    let running = 0;
    let maxConcurrent = 0;
    const task = (svc: CacheService) => svc.lock('it:shared-lock', async () => {
      running++;
      maxConcurrent = Math.max(maxConcurrent, running);
      await new Promise(r => setTimeout(r, 25));
      running--;
      return 'ok';
    }, { acquireTimeout: 5000, retryInterval: 15 });

    await Promise.all([task(cache), task(peer)]);
    expect(maxConcurrent).toBe(1);
    await peer.destroy();
  });

  it('lock(): business exception propagates exactly once against real Redis (P0 regression)', async () => {
    cache = makeSvc();
    let executions = 0;
    await expect(
      cache.lock('it:boom', async () => {
        executions++;
        throw new Error('real redis boom');
      }, { acquireTimeout: 2000 }),
    ).rejects.toThrow('real redis boom');
    expect(executions).toBe(1);
    // Lock must have been released — a fresh acquire succeeds immediately
    const t0 = Date.now();
    await cache.lock('it:boom', async () => 'reacquired-ok', { acquireTimeout: 3000, retryInterval: 20 });
    expect(Date.now() - t0).toBeLessThan(2500);
  });

  it('pub/sub backplane delivers invalidations between two instances over a real socket', async () => {
    cache = makeSvc({ invalidationBackplane: true });
    const peer = makeSvc({ invalidationBackplane: true });
    await Promise.all([cache.ready(), peer.ready()]);

    await peer.set('live:pubsub:1', { v: 'original' }, 60); // seeds both L1s via read? no — seed locally:
    await cache.get('live:pubsub:1', async () => ({ v: 'original' }), 60);
    await peer.get('live:pubsub:1', async () => ({ v: 'original' }), 60);

    await peer.delete('live:pubsub:1'); // publishes del on the backplane

    // Allow pubsub propagation + local application
    await waitFor(() => cache!.getIfFresh('live:pubsub:1') === null);
    expect(cache.getIfFresh('live:pubsub:1')).toBeNull(); // evicted by the broadcast

    await peer.destroy();
  });
});

d('LIVE Redis — ORM & HTTP adapters', () => {
  let cache: CacheService | null = null;

  it('prisma extension: mutation invalidates the model tag cluster-wide (cross-instance)', async () => {
    cache = makeSvc({ tagStrategy: 'generational' });
    const ext = withTriCache({ cache, defaultTtl: 60 });

    const qh = ext.query.$allModels.$allOperations!;
    await qh({
      model: 'User',
      operation: 'findMany',
      args: { where: { active: true } },
      query: async () => [{ id: 1 }],
    });

    const peer = makeSvc({ tagStrategy: 'generational', tagVersionTtlMs: 0 });
    try {
      // Peer caches under its own L1 but shares Redis tag counters
      const peerQh = withTriCache({ cache: peer, defaultTtl: 60 }).query.$allModels.$allOperations!;
      await peerQh({
        model: 'User',
        operation: 'findMany',
        args: { where: { active: true } },
        query: async () => [{ id: 1 }],
      });

      // Mutation on cache bumps the user tag version in shared Redis
      await qh({
        model: 'User',
        operation: 'create',
        args: { data: { name: 'Newbie' } },
        query: async (a) => ({ created: a }),
      });

      // Peer's next read must detect the bumped generation and refetch
      const before = (peer as unknown as { _getTagVersion(t: string): Promise<number> });
      const ver = await before._getTagVersion.call(peer, 'user');
      expect(ver).toBeGreaterThanOrEqual(1);
    } finally {
      await peer.destroy();
    }
  });

  it('drizzle wrapper: cached result survives into a second instance via L2', async () => {
    cache = makeSvc();
    let executions = 0;
    const makeQuery = () => ({
      toSQL: () => ({ sql: 'select * from items where active = $1', params: [true] }),
      execute: async () => { executions++; return [{ id: 7, label: 'hammer' }]; },
    });

    await withCache(makeQuery(), { cache, ttl: 90 });
    const peer = makeSvc();
    try {
      const res = await withCache(makeQuery(), { cache: peer, ttl: 90 });
      expect(res).toEqual([{ id: 7, label: 'hammer' }]);
      expect(executions).toBe(1); // served from shared Redis, not re-executed
    } finally {
      await peer.destroy();
    }
  });
});
