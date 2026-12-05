import { describe, expect, it } from 'vitest';
import { createClient } from 'redis';
import { CacheInvalidationUnavailableError } from '../../src/errors';
import { NodeRedisAdapter } from '../../src/adapters/node-redis';
import { NS, REDIS_URL, makeSvc, probe, redisUp, waitFor } from './redis-fixture';
import { namespaceKey, namespaceStreamKey } from '../../src/utils/namespace-key';

const d = redisUp ? describe : describe.skip;
d.each(['pubsub', 'stream'] as const)('LIVE Redis — %s invalidation read protection', backplaneMode => {
  it.each(['ioredis', 'node-redis'] as const)('recovers the consumer and half-open %s circuit through heartbeat traffic alone', async driver => {
    const node = driver === 'node-redis' ? createClient({ url: REDIS_URL }) : null;
    node?.on('error', () => {});
    if (node) await node.connect();
    const peer = makeSvc({ ...(node ? { redisClient: new NodeRedisAdapter(node) } : {}), invalidationBackplane: true,
      backplaneMode, rejectCachedReadsOnInvalidationLoss: true, backplaneMaxStalenessMs: 1500,
      backplaneStreamBlockMs: 50, l2CircuitBreakerThreshold: 1, l2CircuitBreakerCooldownMs: 50 });
    try {
      await peer.ready(); await waitFor(() => peer.health().details!.backplaneReady === true);
      const consumer = (peer as any)[backplaneMode === 'stream' ? 'streamClient' : 'subClient'];
      await consumer.disconnect();
      await waitFor(() => peer.metrics().backplane.readProtectionActive === true);
      (peer as any).cb.onFailure(new Error('simulated data outage'));
      await consumer.connect();
      await waitFor(() => peer.metrics().l2CircuitBreaker.state === 'closed' && peer.health().details!.backplaneReady === true);
      expect(peer.health().details!.redisConnected).toBe(true);
    } finally { await peer.destroy(); if (node?.isOpen) node.destroy(); }
  });

  it.each(['ioredis', 'node-redis'] as const)('rejects stale-peer reads with a healthy %s data connection and recovers cold', async driver => {
    const node = driver === 'node-redis' ? createClient({ url: REDIS_URL }) : null;
    node?.on('error', () => {});
    if (node) await node.connect();
    const writer = makeSvc({ invalidationBackplane: true, awaitInvalidationBackplane: true, backplaneMode });
    const peer = makeSvc({ ...(node ? { redisClient: new NodeRedisAdapter(node) } : {}), invalidationBackplane: true,
      backplaneMode, rejectCachedReadsOnInvalidationLoss: true, backplaneMaxStalenessMs: 1500, backplaneStreamBlockMs: 50 });
    try {
      await Promise.all([writer.ready(), peer.ready()]);
      await waitFor(() => peer.health().details!.backplaneReady === true);
      await writer.set('protected-peer', { version: 1 });
      await waitFor(async () => (await peer.peek<{ version: number }>('protected-peer'))?.version === 1);
      expect(await peer.peek('protected-peer')).toEqual({ version: 1 });
      const sub = (peer as any)[backplaneMode === 'stream' ? 'streamClient' : 'subClient'];
      await sub.disconnect();
      await waitFor(() => peer.metrics().backplane.readProtectionActive === true);
      await writer.set('protected-peer', { version: 2 });
      expect(await probe.ping()).toBe('PONG');
      expect((await peer.ping()).l2).not.toBeNull();
      expect(peer.health().details!.redisConnected).toBe(true);
      const attempts = Array.from({ length: 50 }, (_, i) => i % 2
        ? peer.get('protected-peer', async () => ({ version: -1 })) : peer.mget(['protected-peer']));
      const outcomes = await Promise.allSettled(attempts);
      expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toEqual([]);
      for (const outcome of outcomes) if (outcome.status === 'rejected') expect(outcome.reason).toBeInstanceOf(CacheInvalidationUnavailableError);
      await sub.connect();
      await waitFor(() => peer.health().details!.backplaneReady === true);
      expect(peer.getIfFresh('protected-peer')).toBeNull();
      expect(await peer.peek('protected-peer')).toEqual({ version: 2 });
    } finally { await peer.destroy(); if (node?.isOpen) node.destroy(); }
  });

  it('recovers from invalidation history loss without exposing the warm local version', async () => {
    const peer = makeSvc({ invalidationBackplane: true, backplaneMode, rejectCachedReadsOnInvalidationLoss: true,
      backplaneMaxStalenessMs: 1000, backplaneStreamBlockMs: 50 });
    await peer.ready(); await waitFor(() => peer.health().details!.backplaneReady === true);
    await peer.set('protected-history', 'old');
    const sub = (peer as any)[backplaneMode === 'stream' ? 'streamClient' : 'subClient'];
    await sub.disconnect();
    await waitFor(() => peer.metrics().backplane.readProtectionActive === true);
    await probe.set(namespaceKey(NS, 'protected-history'), '"new"');
    if (backplaneMode === 'stream') await probe.del(namespaceStreamKey(NS));
    await expect(peer.peek('protected-history')).rejects.toBeInstanceOf(CacheInvalidationUnavailableError);
    await sub.connect();
    await waitFor(() => peer.health().details!.backplaneReady === true);
    expect(await peer.peek('protected-history')).toBe('new');
    if (backplaneMode === 'stream') expect(peer.metrics().backplane.streamGaps).toBeGreaterThan(0);
  });
});
