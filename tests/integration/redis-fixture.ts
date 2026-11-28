import { afterAll, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { createClient } from 'redis';
import { CacheService } from '../../src/cache-service.js';
import type { CacheOptions } from '../../src/types.js';
import { namespaceKeyPrefix, namespaceStreamKey } from '../../src/utils/namespace-key.js';
import { closeRedisProbe, connectRedisProbe } from '../helpers/redis-probe.js';

export const REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
export const NS = `it-${randomUUID()}`;
export const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };
export const probe = createClient({ url: REDIS_URL, socket: { connectTimeout: 1500, reconnectStrategy: false } });
probe.on('error', () => {}); // A failed optional probe must not emit an unhandled error or retry forever.

export const redisUp = await connectRedisProbe(probe,
  process.env.TEST_REDIS_REQUIRED === '1' || Boolean(process.env.TEST_REDIS_URL));

const instances: CacheService[] = [];
const drivers: Redis[] = [];
const namespaces = new Set<string>([NS]);
const streamKeys = new Set<string>();
export function makeSvc(extra: CacheOptions = {}): CacheService {
  const namespace = extra.namespace ?? NS;
  // Default-namespace tests own their exact keys; never sweep a shared default keyspace.
  if (namespace) namespaces.add(namespace);
  streamKeys.add(namespaceStreamKey(namespace, extra.backplaneStreamKey));
  const driver = new Redis(REDIS_URL, { lazyConnect: true, commandTimeout: 2500, maxRetriesPerRequest: 1 });
  driver.on('error', () => {});
  drivers.push(driver);
  const cache = new CacheService({ namespace: NS, disableDisk: true, disableRedis: false, redisClient: driver,
    invalidationBackplane: false, oomProtection: false, compression: 'none', logger: silentLogger, ...extra });
  instances.push(cache);
  return cache;
}

afterEach(async () => {
  await Promise.all(instances.splice(0).map(cache => cache.destroy()));
  for (const driver of drivers.splice(0)) driver.disconnect();
});
afterAll(async () => {
  if (!probe.isOpen) return;
  try {
    for (const namespace of namespaces) {
      for await (const keys of probe.scanIterator({ MATCH: `${namespaceKeyPrefix(namespace)}*`, COUNT: 100 })) {
        if (keys.length) await probe.del(keys);
      }
    }
    if (streamKeys.size) await probe.del([...streamKeys]);
  } finally { closeRedisProbe(probe); }
});

/** Bounded assertion wait for asynchronous transport delivery, not a fixed sleep. */
export async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!await predicate()) {
    if (performance.now() >= deadline) throw new Error('Timed out waiting for Redis integration assertion');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
