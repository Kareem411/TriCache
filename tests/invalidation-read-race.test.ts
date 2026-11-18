import { afterEach, describe, expect, it, vi } from 'vitest';
import { CacheService } from '../src/cache-service';
import { MemoryRedis } from './helpers/memory-redis';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const caches: CacheService[] = [];
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(caches.splice(0).map(cache => cache.destroy()));
});

const readers = {
  get: (cache: CacheService) => cache.get('item:1', async () => 'fresh'),
  peek: (cache: CacheService) => cache.peek('item:1'),
  mget: (cache: CacheService) => cache.mget(['item:1']),
};
const invalidations = {
  delete: (cache: CacheService) => cache.delete('item:1'),
  pattern: (cache: CacheService) => cache.delete('item:*'),
  prefix: (cache: CacheService) => cache.clear('item:'),
  clear: (cache: CacheService) => cache.clear(),
};

describe('Reads during asynchronous Redis invalidation', () => {
  for (const [operation, invalidate] of Object.entries(invalidations)) {
    for (const [reader, read] of Object.entries(readers)) {
      it(`${reader} cannot leave old Redis data in L1 after ${operation} completes`, async () => {
        const redis = new MemoryRedis();
        const cache = new CacheService({ namespace: `read-race-${operation}-${reader}`, disableDisk: true,
          disableRedis: false, redisClient: redis, invalidationBackplane: false, compression: 'none', oomProtection: false, logger });
        caches.push(cache);
        await cache.set('item:1', 'old', 60);
        const entered = deferred(), release = deferred();
        const del = redis.del.bind(redis);
        vi.spyOn(redis, 'del').mockImplementation(async (...keys) => {
          entered.resolve();
          await release.promise;
          return del(...keys);
        });
        const pending = invalidate(cache);
        try {
          await entered.promise;
          // A custom/queued driver still exposes the old L2 value during its deletion.
          await read(cache);
        } finally { release.resolve(); await pending; }
        expect(await cache.get('item:1', async () => 'fresh')).not.toBe('old');
      });
    }
  }

  it('releases its fence on a failed Redis delete rather than leaking active work', async () => {
    const redis = new MemoryRedis();
    const cache = new CacheService({ namespace: 'read-race-failure', disableDisk: true, disableRedis: false,
      redisClient: redis, invalidationBackplane: false, compression: 'none', oomProtection: false, logger });
    caches.push(cache);
    await cache.set('item:1', 'old', 60);
    vi.spyOn(redis, 'del').mockRejectedValue(new Error('connection failed'));
    await cache.delete('item:1');
    // The existing cache API is fail-open on remote deletion failure; the temporary fence must end.
    expect(await cache.peek('item:1')).toBe('old');
  });

  it('does not hide a newer explicit L1 write while an older deletion is pending', async () => {
    const redis = new MemoryRedis();
    const cache = new CacheService({ namespace: 'read-race-new-write', disableDisk: true, disableRedis: false,
      redisClient: redis, invalidationBackplane: false, compression: 'none', oomProtection: false, logger });
    caches.push(cache);
    await cache.set('item:1', 'old', 60);
    const entered = deferred(), release = deferred();
    const del = redis.del.bind(redis);
    vi.spyOn(redis, 'del').mockImplementation(async (...keys) => { entered.resolve(); await release.promise; return del(...keys); });
    const pending = cache.delete('item:1');
    try {
      await entered.promise;
      await cache.set('item:1', 'new', 60);
      expect(await cache.get('item:1', async () => 'unexpected')).toBe('new');
    } finally { release.resolve(); await pending; }
    expect(await cache.get('item:1', async () => 'unexpected')).toBe('new');
  });
});
