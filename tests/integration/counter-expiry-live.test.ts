import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClient } from 'redis';
import type { Redis } from 'ioredis';
import { NodeRedisAdapter } from '../../src/adapters/node-redis.js';
import { namespaceKey } from '../../src/utils/namespace-key.js';
import { makeSvc, NS, probe, REDIS_URL, redisUp } from './redis-fixture.js';

const d = redisUp ? describe : describe.skip;
afterEach(() => { vi.restoreAllMocks(); });

d('LIVE Redis - atomic counter expiry', () => {
  it('starts one shared, non-sliding expiry under concurrent ioredis writers', async () => {
    const namespace = `${NS}:counter:atomic`;
    const peers = Array.from({ length: 4 }, () => makeSvc({ namespace }));
    const values = await Promise.all(Array.from({ length: 32 }, (_, index) =>
      peers[index % peers.length].increment('hits', 60)));
    const storageKey = namespaceKey(namespace, 'hits');

    expect(values.sort((left, right) => left - right)).toEqual(Array.from({ length: 32 }, (_, index) => index + 1));
    expect(await probe.get(storageKey)).toBe('32');
    const firstTtl = await probe.pTTL(storageKey);
    expect(firstTtl).toBeGreaterThan(0);
    expect(firstTtl).toBeLessThanOrEqual(60_000);

    expect(await peers[0].increment('hits', 120)).toBe(33);
    const subsequentTtl = await probe.pTTL(storageKey);
    expect(subsequentTtl).toBeGreaterThan(0);
    expect(subsequentTtl).toBeLessThanOrEqual(firstTtl);
  });

  it('repairs persistent counters only when a positive TTL requests a window', async () => {
    const namespace = `${NS}:counter:repair`;
    const writer = makeSvc({ namespace });
    const storageKey = namespaceKey(namespace, 'hits');
    await probe.set(storageKey, '7');
    expect(await writer.increment('hits')).toBe(8);
    expect(await writer.increment('hits', 0)).toBe(9);
    expect(await probe.pTTL(storageKey)).toBe(-1);

    expect(await writer.increment('hits', 60)).toBe(10);
    const deadline = await probe.sendCommand(['PEXPIRETIME', storageKey]);
    expect(Number(deadline)).toBeGreaterThan(0);
    expect(await writer.increment('hits', 120)).toBe(11);
    expect(await writer.increment('hits', 0)).toBe(12);
    expect(await probe.sendCommand(['PEXPIRETIME', storageKey])).toBe(deadline);
  });

  it.each([false, true])('keeps expiry after a lost script reply without retrying (failClosed: %s)', async failClosed => {
    const namespace = `${NS}:counter:lost-reply:${failClosed}`;
    const writer = makeSvc({ namespace, failClosed });
    await writer.ping();
    const driver = (writer as unknown as { redis: Redis }).redis;
    const evaluate = driver.eval.bind(driver);
    const operation = vi.spyOn(driver, 'eval').mockImplementationOnce(async (...args) => {
      await evaluate(...args);
      throw new Error('response lost after execution');
    });
    if (failClosed) await expect(writer.increment('hits', 60)).rejects.toThrow('response lost after execution');
    else expect(await writer.increment('hits', 60)).toBe(0);

    const storageKey = namespaceKey(namespace, 'hits');
    expect(operation).toHaveBeenCalledTimes(1);
    expect(await probe.get(storageKey)).toBe('1');
    const deadline = await probe.sendCommand(['PEXPIRETIME', storageKey]);
    expect(Number(deadline)).toBeGreaterThan(0);
    expect(writer.metrics().counters.errors).toBe(1);
    expect(await writer.increment('hits', 120)).toBe(2);
    expect(await probe.sendCommand(['PEXPIRETIME', storageKey])).toBe(deadline);
  });

  it('runs the atomic expiry script through node-redis', async () => {
    const namespace = `${NS}:counter:node-redis`;
    const client = createClient({ url: REDIS_URL, socket: { connectTimeout: 1500, reconnectStrategy: false } });
    client.on('error', () => {});
    await client.connect();
    const writer = makeSvc({ namespace, redisClient: new NodeRedisAdapter(client) });
    try {
      const storageKey = namespaceKey(namespace, 'hits');
      expect(await writer.increment('hits', 30)).toBe(1);
      const firstTtl = await probe.pTTL(storageKey);
      expect(firstTtl).toBeGreaterThan(0);
      expect(firstTtl).toBeLessThanOrEqual(30_000);

      expect(await writer.increment('hits', 60)).toBe(2);
      const subsequentTtl = await probe.pTTL(storageKey);
      expect(subsequentTtl).toBeGreaterThan(0);
      expect(subsequentTtl).toBeLessThanOrEqual(firstTtl);
    } finally {
      await writer.destroy();
      client.destroy();
    }
  });
});
