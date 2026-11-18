/** Adaptive TTL tests use an isolated local cache and a controlled fetch clock. */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { CacheService } from '../src/cache-service';
import type { CacheOptions } from '../src/types';

const caches: CacheService[] = [];
const logger = { debug() {}, info() {}, warn() {}, error() {} };

function makeCache(options: CacheOptions = {}): CacheService {
  const cache = new CacheService({
    disableRedis: true,
    disableDisk: true,
    compression: 'none',
    oomProtection: false,
    logger,
    ...options,
  });
  caches.push(cache);
  return cache;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
});

afterEach(async () => {
  await Promise.all(caches.splice(0).map(cache => cache.destroy()));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Returns a fetchFn that resolves after exactly `delayMs` on the fake clock. */
function delayedFetch<T>(value: T, delayMs: number): () => Promise<T> {
  return () => new Promise<T>(resolve => setTimeout(() => resolve(value), delayMs));
}

/**
 * Feed `n` fetch samples for `key` into `cache`.
 * Evicts from L1 before each fetch so fetchFn is always called.
 */
async function collectSamples(
  cache: CacheService,
  key: string,
  delayMs: number,
  n: number,
): Promise<void> {
  for (let i = 0; i < n; i++) {
    if (i > 0) await cache.delete(key); // force L1 miss → fetchFn fires again
    const pending = cache.get(key, delayedFetch(`v${i}`, delayMs), 300);
    await vi.advanceTimersByTimeAsync(delayMs);
    await pending;
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('adaptiveTtl', () => {
  it('is disabled by default — adaptiveTtl absent from metrics', async () => {
    const cache = makeCache();
    await collectSamples(cache, 'key:1', 5, 1);
    expect(cache.metrics().adaptiveTtl).toBeUndefined();
  });

  it('is absent from metrics when explicitly disabled', () => {
    const cache = makeCache({ adaptiveTtl: false });
    expect(cache.metrics().adaptiveTtl).toBeUndefined();
  });

  it('enabled: true and trackedKeys = 1 after first fetch', async () => {
    const cache = makeCache({ adaptiveTtl: true });
    await collectSamples(cache, 'user:1', 5, 1);
    const m = cache.metrics();
    expect(m.adaptiveTtl?.enabled).toBe(true);
    expect(m.adaptiveTtl?.trackedKeys).toBe(1);
  });

  it('slowestKeys is empty until ≥ 5 samples are collected', async () => {
    const cache = makeCache({ adaptiveTtl: true });
    await collectSamples(cache, 'user:slow', 5, 4); // only 4 samples
    const m = cache.metrics();
    expect(m.adaptiveTtl?.trackedKeys).toBe(1);
    expect(m.adaptiveTtl?.slowestKeys).toHaveLength(0);
    expect(cache.ttl('user:slow')).toBe(300);
  });

  it('slowestKeys appears once ≥ 5 samples are collected', async () => {
    const cache = makeCache({
      adaptiveTtl: true,
      adaptiveTtlMultiplier: 10,
      adaptiveTtlMin: 1,
      adaptiveTtlMax: 86400,
    });
    await collectSamples(cache, 'user:slow', 5, 6);
    const m = cache.metrics();
    expect(m.adaptiveTtl?.slowestKeys).toHaveLength(1);
    const entry = m.adaptiveTtl!.slowestKeys[0];
    expect(entry.key).toBe('user:slow');
    expect(entry.p95Ms).toBe(5);
    expect(entry.adaptedTtlSec).toBe(1);
    expect(cache.ttl('user:slow')).toBe(1);
  });

  it('adaptiveTtlMin clamps derived TTL upward', async () => {
    // p95 ≈ 5ms × multiplier 0.001 = 0.005ms → clamped up to min 60 s
    const cache = makeCache({
      adaptiveTtl: true,
      adaptiveTtlMultiplier: 0.001,
      adaptiveTtlMin: 60,
      adaptiveTtlMax: 86400,
    });
    await collectSamples(cache, 'cfg:global', 5, 6);
    const entry = cache.metrics().adaptiveTtl?.slowestKeys[0];
    expect(entry?.adaptedTtlSec).toBe(60);
    expect(cache.ttl('cfg:global')).toBe(60);
  });

  it('adaptiveTtlMax clamps derived TTL downward', async () => {
    // p95 ≈ 50ms × multiplier 1000 = 50 000 ms → 50 s → clamped to max 30 s
    const cache = makeCache({
      adaptiveTtl: true,
      adaptiveTtlMultiplier: 1000,
      adaptiveTtlMin: 1,
      adaptiveTtlMax: 30,
    });
    await collectSamples(cache, 'cfg:global', 50, 6);
    const entry = cache.metrics().adaptiveTtl?.slowestKeys[0];
    expect(entry?.adaptedTtlSec).toBe(30);
    expect(cache.ttl('cfg:global')).toBe(30);
  });

  it('null/undefined fetch results are not tracked (negative caching)', async () => {
    const cache = makeCache({
      adaptiveTtl: true,
      notFoundTtl: 30,
    });
    for (let i = 0; i < 6; i++) {
      await cache.get(`missing:${i}`, async () => i % 2 === 0 ? null : undefined, 300);
    }
    expect(cache.metrics().adaptiveTtl?.trackedKeys).toBe(0);
  });

  it('respects adaptiveTtlMaxKeys — oldest key evicted when cap reached', async () => {
    const cache = makeCache({
      adaptiveTtl: true,
      adaptiveTtlMaxKeys: 2,
    });
    await collectSamples(cache, 'a:1', 5, 5);
    await collectSamples(cache, 'b:2', 5, 5);
    await collectSamples(cache, 'c:3', 5, 5); // should evict a:1
    expect(cache.metrics().adaptiveTtl?.trackedKeys).toBe(2);
    expect(cache.metrics().adaptiveTtl?.slowestKeys.map(entry => entry.key)).toEqual(['b:2', 'c:3']);
  });

  it('slowestKeys sorted descending by p95Ms', async () => {
    const cache = makeCache({
      adaptiveTtl: true,
      adaptiveTtlMultiplier: 1,
      adaptiveTtlMin: 1,
      adaptiveTtlMax: 999_999,
    });
    // fast key: ~5 ms; slow key: ~60 ms
    await collectSamples(cache, 'fast:key', 5, 6);
    await collectSamples(cache, 'slow:key', 60, 6);
    const keys = cache.metrics().adaptiveTtl?.slowestKeys ?? [];
    expect(keys.length).toBe(2);
    expect(keys[0].p95Ms).toBeGreaterThanOrEqual(keys[1].p95Ms);
    expect(keys[0].key).toBe('slow:key');
  });

  it('namespace prefix is stripped from slowestKeys entries', async () => {
    const cache = makeCache({
      adaptiveTtl: true,
      adaptiveTtlMultiplier: 1,
      adaptiveTtlMin: 1,
      adaptiveTtlMax: 999_999,
      namespace: 'ns',
    });
    await collectSamples(cache, 'user:1', 5, 6);
    const keys = cache.metrics().adaptiveTtl?.slowestKeys ?? [];
    for (const k of keys) {
      expect(k.key).not.toMatch(/^ns:/);
    }
    expect(keys[0].key).toBe('user:1');
  });

  it.each([
    { latencyMs: 2000, multiplier: 20, min: 10, max: 86400, seconds: 40 },
    { latencyMs: 200, multiplier: 20, min: 10, max: 86400, seconds: 10 },
    { latencyMs: 2000, multiplier: 20, min: 10, max: 30, seconds: 30 },
    { latencyMs: 2000, multiplier: 2.5, min: 1, max: 86400, seconds: 5 },
    { latencyMs: 0, multiplier: 20, min: 1, max: 86400, seconds: 1 },
  ])('stores and reports $seconds seconds for $latencyMs ms × $multiplier', async ({ latencyMs, multiplier, min, max, seconds }) => {
    const cache = makeCache({
      adaptiveTtl: true,
      adaptiveTtlMultiplier: multiplier,
      adaptiveTtlMin: min,
      adaptiveTtlMax: max,
    });
    await collectSamples(cache, 'units', latencyMs, 5);
    expect(cache.ttl('units')).toBe(seconds);
    expect(cache.metrics().adaptiveTtl?.slowestKeys).toEqual([
      { key: 'units', p95Ms: latencyMs, adaptedTtlSec: seconds },
    ]);
  });

  it('expires at the derived TTL rather than a seconds-inflated deadline', async () => {
    const cache = makeCache({ adaptiveTtl: true });
    await collectSamples(cache, 'expiry', 2000, 5);
    await vi.advanceTimersByTimeAsync(39_999);
    expect(cache.getIfFresh('expiry')).toBe('v4');
    await vi.advanceTimersByTimeAsync(2);
    expect(cache.getIfFresh('expiry')).toBeNull();
    expect(cache.ttl('expiry')).toBeNull();
  });

  it('adds SWR grace to the derived TTL without changing its units', async () => {
    const cache = makeCache({ adaptiveTtl: true });
    await collectSamples(cache, 'swr-units', 2000, 4);
    await cache.delete('swr-units');
    const pending = cache.get('swr-units', delayedFetch('stale-value', 2000), 300, { swr: 5 });
    await vi.advanceTimersByTimeAsync(2000);
    await pending;
    expect(cache.ttl('swr-units')).toBe(45);
    expect(cache.metrics().adaptiveTtl?.slowestKeys[0].adaptedTtlSec).toBe(40);
    await vi.advanceTimersByTimeAsync(40_001);
    expect(cache.getIfFresh('swr-units')).toBeNull();
    expect(cache.has('swr-units')).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(cache.has('swr-units')).toBe(false);
  });
});
