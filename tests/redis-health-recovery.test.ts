import { afterEach, describe, expect, it, vi } from 'vitest';
import { CacheService } from '../src/cache-service';
import { MemoryRedis } from './helpers/memory-redis';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const caches: CacheService[] = [];
afterEach(async () => { for (const cache of caches.splice(0)) await cache.destroy(); vi.restoreAllMocks(); });

describe('Redis health checks recover the circuit breaker', () => {
  it('a cancelled old publisher cannot release a newer half-open probe', async () => {
    const cache = new CacheService({ disableRedis: true, disableDisk: true, invalidationBackplane: false,
      oomProtection: false, logger, l2CircuitBreakerThreshold: 1, l2CircuitBreakerCooldownMs: 0 });
    caches.push(cache);
    const breaker = (cache as any).cb;
    breaker.onFailure(new Error('first outage'));
    expect(breaker.isAllowed()).toBe(true);
    const oldProbe = breaker.probeToken;
    breaker.onFailure(new Error('second outage'));
    expect(breaker.isAllowed()).toBe(true);
    const currentProbe = breaker.probeToken;
    breaker.releaseProbe(oldProbe);
    expect(breaker.isAllowed()).toBe(false);
    breaker.releaseProbe(currentProbe);
    expect(breaker.isAllowed()).toBe(true);
    breaker.onSuccess();
  });

  it('recovers under frequent rejected reads without extending the cooldown', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const redis = new MemoryRedis();
    const cache = new CacheService({ redisClient: redis, disableRedis: false, disableDisk: true,
      invalidationBackplane: false, oomProtection: false, logger,
      l2CircuitBreakerThreshold: 1, l2CircuitBreakerCooldownMs: 500 });
    caches.push(cache);
    const ping = vi.spyOn(redis, 'ping').mockRejectedValueOnce(new Error('offline'));
    await cache.ping();
    for (now = 20; now < 500; now += 20) {
      await cache.peek('absent');
      expect((await cache.ping()).l2).toBeNull();
    }
    expect(ping).toHaveBeenCalledOnce();
    expect((await cache.ping()).l2).not.toBeNull();
    expect(cache.metrics().l2CircuitBreaker.state).toBe('closed');
  });

  it('keeps a single half-open probe reserved while other requests are rejected', async () => {
    const redis = new MemoryRedis();
    const cache = new CacheService({ redisClient: redis, disableRedis: false, disableDisk: true,
      invalidationBackplane: false, oomProtection: false, logger,
      l2CircuitBreakerThreshold: 1, l2CircuitBreakerCooldownMs: 0 });
    caches.push(cache);
    const ping = vi.spyOn(redis, 'ping').mockRejectedValueOnce(new Error('offline'));
    await cache.ping();
    let release!: (value: string) => void;
    ping.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const probe = cache.ping();
    await Promise.resolve();
    try {
      await cache.peek('absent');
      expect((await cache.ping()).l2).toBeNull();
      expect(ping).toHaveBeenCalledTimes(2);
      expect(cache.metrics().l2CircuitBreaker.state).toBe('half_open');
    } finally { release('PONG'); await probe; }
    expect(cache.metrics().l2CircuitBreaker.state).toBe('closed');
  });

  it('clears degraded state after a successful ping following an outage', async () => {
    const redis = new MemoryRedis();
    const cache = new CacheService({ namespace: 'health-recovery', redisClient: redis, disableRedis: false,
      disableDisk: true, invalidationBackplane: false, oomProtection: false, logger,
      l2CircuitBreakerThreshold: 1, l2CircuitBreakerCooldownMs: 0 });
    caches.push(cache);
    await cache.ping();
    expect(cache.health().degraded).toBe(false);
    vi.spyOn(redis, 'ping').mockRejectedValueOnce(new Error('offline'));
    expect((await cache.ping()).l2).toBeNull();
    expect(cache.health().degraded).toBe(true);
    (redis.ping as unknown as { mockRestore(): void }).mockRestore();
    expect((await cache.ping()).l2).not.toBeNull();
    expect(cache.health().degraded).toBe(false);
    expect(cache.metrics().l2CircuitBreaker.state).toBe('closed');
  });
});
