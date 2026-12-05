import { describe, expect, it } from 'vitest';
import { NS, makeSvc, probe, redisUp } from './redis-fixture.js';
import { namespaceKey } from '../../src/utils/namespace-key.js';

const d = redisUp ? describe : describe.skip;
d('LIVE Redis - authenticated cache context', () => {
  it.each([false, true])('rejects moved ciphertext and altered hash metadata (workers: %s)', async workers => {
    const options = { encryptionKey: Buffer.alloc(32, 7).toString('base64'), tagStrategy: 'generational' as const,
      compression: 'gzip' as const, compressionThresholdBytes: 1,
      workerThreads: workers, workerPoolSize: 1, workerThresholdBytes: 1 };
    const writer = makeSvc(options);
    const key = `authenticated-${workers}`;
    await writer.set(key, { secret: 'value'.repeat(100) }, 60, undefined, { tags: ['context'] });
    const original = await probe.hGetAll(namespaceKey(NS, key));
    await probe.hSet(namespaceKey(NS, `${key}-moved`), original);
    await probe.expire(namespaceKey(NS, `${key}-moved`), 60);
    expect(await makeSvc(options).peek(`${key}-moved`)).toBeNull();
    expect(await makeSvc(options).peek(key)).toEqual({ secret: 'value'.repeat(100) });
    expect(await writer.touch(key, 120)).toBe(true);
    expect(await makeSvc(options).peek(key)).toEqual({ secret: 'value'.repeat(100) });
    await probe.hSet(namespaceKey(NS, key), 'e', String(Date.now() + 999_000));
    expect(await makeSvc(options).mget([key])).toEqual([undefined]);
    expect(await probe.exists(namespaceKey(NS, key))).toBe(1);
  });
});
