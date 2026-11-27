import { describe, expect, it } from 'vitest';
import { createClient } from 'redis';
import { NodeRedisAdapter } from '../../src/adapters/node-redis.js';
import { withCache } from '../../src/drizzle/index.js';
import { makeSvc, NS, REDIS_URL, redisUp } from './redis-fixture.js';

const d = redisUp ? describe : describe.skip;

d('LIVE Redis - rich Node values', () => {
  it.each([
    { tagStrategy: 'set', driver: 'ioredis' }, { tagStrategy: 'generational', driver: 'ioredis' },
    { tagStrategy: 'set', driver: 'node-redis' }, { tagStrategy: 'generational', driver: 'node-redis' },
  ] as const)('preserves typed values through workers and cold reads: $tagStrategy / $driver', async ({ tagStrategy, driver }) => {
    const namespace = `${NS}:rich:${tagStrategy}:${driver}`;
    const client = driver === 'node-redis' ? createClient({ url: REDIS_URL,
      socket: { connectTimeout: 1500, reconnectStrategy: false } }) : undefined;
    client?.on('error', () => {});
    await client?.connect();
    const options = { namespace, tagStrategy, compression: 'brotli' as const, compressionThresholdBytes: 1,
      workerThreads: true, workerPoolSize: 1, workerThresholdBytes: 1, encryptionKey: Buffer.alloc(32, 19).toString('base64'),
      ...(client && { redisClient: new NodeRedisAdapter(client) }) };
    const writer = makeSvc(options), reader = makeSvc(options);
    const value = { created: new Date('2026-11-27T00:00:00.000Z'), id: 1n << 100n,
      map: new Map([[7n, 'value']]), set: new Set([1, 2]), bytes: Buffer.from([0, 255]), padding: 'x'.repeat(150_000) };
    try {
      await writer.set('tagged', value, 60, undefined, { tags: ['items'] });
      expect(await writer.setIfAbsent('conditional', value, 60)).toBe(true);
      expect(await reader.mget(['tagged', 'conditional'])).toEqual([value, value]);
      let executions = 0;
      const query = { toSQL: () => ({ sql: 'select $1', params: [7n] }), execute: async () => { executions++; return value; } };
      expect(await withCache(query, { cache: writer })).toEqual(value);
      expect(await withCache(query, { cache: reader })).toEqual(value);
      expect(executions).toBe(1);
    } finally {
      await Promise.all([writer.destroy(), reader.destroy()]);
      client?.destroy();
    }
  });
});
