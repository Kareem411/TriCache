import { afterEach, describe, expect, it, vi } from 'vitest';
import { CacheService } from '../src/cache-service.js';
import type { CacheOptions } from '../src/types.js';
import { namespaceKey } from '../src/utils/namespace-key.js';
import { MemoryRedis } from './helpers/memory-redis.js';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const instances: CacheService[] = [];
const namespace = 'counter-expiry';
const key = (logical: string) => namespaceKey(namespace, logical);
function cache(redis: MemoryRedis, options: CacheOptions = {}) {
  const instance = new CacheService({ namespace, redisClient: redis, disableRedis: false, disableDisk: true,
    invalidationBackplane: false, oomProtection: false, compression: 'none', logger, ...options });
  instances.push(instance);
  return instance;
}
function clock() {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  return (ms: number) => { now += ms; };
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(instances.splice(0).map(instance => instance.destroy()));
});

describe('atomic Redis counter expiry', () => {
  it('cannot lose the initial expiry to a failed separate client EXPIRE call', async () => {
    clock();
    const redis = new MemoryRedis();
    const expiry = vi.spyOn(redis, 'expire').mockRejectedValue(new Error('connection lost before EXPIRE'));
    const instance = cache(redis);
    expect(await instance.increment('hits', 60)).toBe(1);
    expect(await redis.pttl(key('hits'))).toBe(60_000);
    expect(expiry).not.toHaveBeenCalled();
    expect(instance.metrics().counters.errors).toBe(0);
  });

  it('repairs an absent expiry when an explicit positive TTL requests an expiring counter', async () => {
    clock();
    const redis = new MemoryRedis();
    await redis.set(key('hits'), '7');
    expect(await cache(redis).increment('hits', 30)).toBe(8);
    expect(await redis.pttl(key('hits'))).toBe(30_000);
  });

  it('does not slide a running window, even when the incremented count becomes one', async () => {
    const advance = clock();
    const redis = new MemoryRedis();
    const instance = cache(redis);
    await redis.set(key('hits'), '0', 'PX', 10_000);
    const deadline = redis.state.expires.get(key('hits'));
    expect(await instance.increment('hits', 60)).toBe(1);
    expect(redis.state.expires.get(key('hits'))).toBe(deadline);
    advance(4000);
    expect(await instance.increment('hits', 120)).toBe(2);
    expect(await redis.pttl(key('hits'))).toBe(6000);
    advance(6000);
    expect(await instance.increment('hits', 60)).toBe(1);
    expect(await redis.pttl(key('hits'))).toBe(60_000);
  });

  it.each([undefined, 0])('retains an expiring window when a subsequent increment uses TTL %s', async ttl => {
    const advance = clock();
    const redis = new MemoryRedis();
    const instance = cache(redis);
    expect(await instance.increment('hits', 10)).toBe(1);
    advance(4000);
    expect(await instance.increment('hits', ttl)).toBe(2);
    expect(await redis.pttl(key('hits'))).toBe(6000);
  });

  it.each([0.025, 0.0001])('supports a positive fractional-second TTL of %s', async ttl => {
    const advance = clock();
    const redis = new MemoryRedis();
    const instance = cache(redis);
    expect(await instance.increment('hits', ttl)).toBe(1);
    expect(await redis.pttl(key('hits'))).toBe(Math.ceil(ttl * 1000));
    advance(Math.ceil(ttl * 1000));
    expect(await instance.increment('hits', ttl)).toBe(1);
  });

  it.each([false, true])('keeps expiry after a lost script response without retrying the increment (failClosed: %s)', async failClosed => {
    clock();
    const redis = new MemoryRedis();
    const evaluate = redis.eval.bind(redis);
    const operation = vi.spyOn(redis, 'eval').mockImplementationOnce(async (script, numkeys, ...args) => {
      await evaluate(script, numkeys, ...args);
      throw new Error('response lost after execution');
    });
    const instance = cache(redis, { failClosed });
    if (failClosed) await expect(instance.increment('hits', 60)).rejects.toThrow('response lost after execution');
    else expect(await instance.increment('hits', 60)).toBe(0);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(await redis.get(key('hits'))).toBe('1');
    expect(await redis.pttl(key('hits'))).toBe(60_000);
    expect(instance.metrics().counters.errors).toBe(1);
    expect(await instance.increment('hits', 120)).toBe(2);
    expect(await redis.pttl(key('hits'))).toBe(60_000);
  });

  it.each([false, true])('reports a rejected atomic operation without creating a local counter (failClosed: %s)', async failClosed => {
    const redis = new MemoryRedis();
    vi.spyOn(redis, 'eval').mockRejectedValue(new Error('Redis unavailable'));
    const instance = cache(redis, { failClosed });
    if (failClosed) await expect(instance.increment('hits', 60)).rejects.toThrow('Redis unavailable');
    else expect(await instance.increment('hits', 60)).toBe(0);
    expect(await redis.get(key('hits'))).toBeNull();
    expect((instance as unknown as { _l1Counters: Map<string, unknown> })._l1Counters.size).toBe(0);
    expect(instance.metrics().counters.errors).toBe(1);
  });

  it('increments one shared fixed window across concurrent service instances', async () => {
    clock();
    const redis = new MemoryRedis();
    const peers = Array.from({ length: 4 }, () => cache(redis.duplicate()));
    const values = await Promise.all(Array.from({ length: 64 }, (_, index) => peers[index % peers.length].increment('hits', 60)));
    expect(values.sort((left, right) => left - right)).toEqual(Array.from({ length: 64 }, (_, index) => index + 1));
    expect(await redis.get(key('hits'))).toBe('64');
    expect(await redis.pttl(key('hits'))).toBe(60_000);
  });

  it('accepts integer string replies from compatible custom drivers', async () => {
    const redis = new MemoryRedis();
    const evaluate = redis.eval.bind(redis);
    vi.spyOn(redis, 'eval').mockImplementation(async (script, numkeys, ...args) => String(await evaluate(script, numkeys, ...args)));
    expect(await cache(redis).increment('hits', 60)).toBe(1);
    expect(await redis.pttl(key('hits'))).toBeGreaterThan(0);
  });

  it.each([null, true, '', 'invalid', 1.5, Number.MAX_SAFE_INTEGER + 1])('rejects invalid counter replies through the configured error policy: %j', async reply => {
    const redis = new MemoryRedis();
    vi.spyOn(redis, 'eval').mockResolvedValue(reply);
    const instance = cache(redis, { failClosed: true });
    await expect(instance.increment('hits', 60)).rejects.toThrow('Invalid Redis counter result');
    expect(instance.metrics().counters.errors).toBe(1);
  });
});

describe.each(['redis', 'local', 'read-only'] as const)('counter window contract: %s', mode => {
  function fixture() {
    const redis = new MemoryRedis();
    const instance = cache(redis, mode === 'local' ? { disableRedis: true }
      : mode === 'read-only' ? { l2WriteMode: 'read-only' } : {});
    return { redis, instance };
  }

  it.each([undefined, 0])('keeps an intentionally permanent counter when TTL is %s', async ttl => {
    const advance = clock();
    const { redis, instance } = fixture();
    expect(await instance.increment('permanent', ttl)).toBe(1);
    advance(86_400_000);
    expect(await instance.increment('permanent', ttl)).toBe(2);
    if (mode === 'redis') expect(await redis.pttl(key('permanent'))).toBe(-1);
    else expect(redis.state.strings.size).toBe(0);
  });

  it('preserves a fixed window across different requested TTLs and resets at expiry', async () => {
    const advance = clock();
    const { instance } = fixture();
    expect(await instance.increment('hits', 10)).toBe(1);
    advance(4000);
    expect(await instance.increment('hits', 60)).toBe(2);
    advance(6000);
    expect(await instance.increment('hits', 10)).toBe(1);
  });

  it('preserves existing expiry on a zero-TTL increment and creates a permanent counter after expiry', async () => {
    const advance = clock();
    const { instance } = fixture();
    expect(await instance.increment('hits', 10)).toBe(1);
    advance(4000);
    expect(await instance.increment('hits', 0)).toBe(2);
    advance(6000);
    expect(await instance.increment('hits', 0)).toBe(1);
    advance(86_400_000);
    expect(await instance.increment('hits')).toBe(2);
  });

  it('rounds fractional-second windows up to whole milliseconds', async () => {
    const advance = clock();
    const { instance } = fixture();
    expect(await instance.increment('hits', 0.0255)).toBe(1);
    advance(25);
    expect(await instance.increment('hits', 0.0255)).toBe(2);
    advance(1);
    expect(await instance.increment('hits', 0.0255)).toBe(1);
  });

  it('starts a window on a persistent counter only when an expiring operation requests one', async () => {
    const advance = clock();
    const { instance } = fixture();
    expect(await instance.increment('hits')).toBe(1);
    expect(await instance.increment('hits', 0)).toBe(2);
    expect(await instance.increment('hits', 10)).toBe(3);
    advance(10_000);
    expect(await instance.increment('hits', 10)).toBe(1);
  });

  it('resets a permanent counter on exact deletion', async () => {
    const { instance } = fixture();
    expect(await instance.increment('hits')).toBe(1);
    expect(await instance.increment('hits')).toBe(2);
    await instance.delete('hits');
    expect(await instance.increment('hits')).toBe(1);
  });

  it.each([NaN, Infinity, -Infinity, -1, Number.MAX_VALUE, Number.MAX_SAFE_INTEGER])('rejects an invalid TTL of %s before any mutation', async ttl => {
    const { redis, instance } = fixture();
    expect(await instance.increment('hits', 60)).toBe(1);
    const commands = redis.commands.length;
    await expect(instance.increment('hits', ttl)).rejects.toThrow(/counter TTL/i);
    expect(redis.commands.length).toBe(commands);
    expect(instance.metrics().counters.errors).toBe(0);
    expect(await instance.increment('hits', 60)).toBe(2);
  });
});
