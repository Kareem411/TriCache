import { afterEach, describe, expect, it, vi } from 'vitest';
import { CacheService } from '../src/cache-service';

const caches: CacheService[] = [];

function fixture(backplaneMode: 'pubsub' | 'stream') {
  let reject!: (error: Error) => void;
  const connection = new Promise<void>((_resolve, fail) => { reject = fail; });
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const subscriber = {
    status: 'wait',
    connect: vi.fn(() => connection),
    on: vi.fn(),
    removeListener: vi.fn(),
    subscribe: vi.fn(async () => {}),
    unsubscribe: vi.fn(async () => {}),
    xread: vi.fn(async () => null),
    disconnect: vi.fn(),
  };
  const cache = new CacheService({
    disableRedis: false,
    disableDisk: true,
    oomProtection: false,
    redisClient: { status: 'ready', disconnect: vi.fn() },
    redisSubClient: subscriber,
    backplaneMode,
    logger,
  });
  caches.push(cache);
  return { cache, logger, subscriber, reject };
}

afterEach(async () => {
  for (const cache of caches.splice(0)) await cache.destroy();
});

describe.each(['pubsub', 'stream'] as const)('%s startup lifecycle', backplaneMode => {
  it('does not log a pending connection failure after destruction', async () => {
    const { cache, logger, subscriber, reject } = fixture(backplaneMode);
    expect(subscriber.connect).toHaveBeenCalledOnce();
    await cache.destroy();
    logger.warn.mockClear();

    reject(new Error('connection closed during shutdown'));
    await cache.ready();

    expect(logger.warn).not.toHaveBeenCalled();
    expect(subscriber.subscribe).not.toHaveBeenCalled();
    expect(subscriber.xread).not.toHaveBeenCalled();
    expect(cache.health().details?.backplaneReady).toBe(false);
  });

  it('still reports connection failures while the cache is active', async () => {
    const { cache, logger, reject } = fixture(backplaneMode);
    reject(new Error('active connection failure'));
    await cache.ready();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('initialization failed'),
      { error: 'active connection failure' },
    );
    expect(cache.health().details?.backplaneReady).toBe(false);
  });
});
