import { afterEach, describe, expect, it, vi } from 'vitest';
import { CacheService } from '../src/cache-service.js';
import { CacheCapacityError, DependencyBudget, WorkLimit } from '../src/utils/work-limits.js';
import { namespaceKey } from '../src/utils/namespace-key.js';
import { WorkerPool } from '../src/worker-pool.js';
import type { CacheOptions } from '../src/types.js';
import type { SmartMemoryCache } from '../src/smart-memory-cache.js';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const instances: CacheService[] = [];
function cache(options: CacheOptions = {}) {
  const instance = new CacheService({ disableRedis: true, disableDisk: true, oomProtection: false, logger, ...options });
  instances.push(instance);
  return instance;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(instances.splice(0).map(instance => instance.destroy()));
});

describe('bounded runtime work', () => {
  it('rejects excess distinct origin calls while coalescing identical keys and releasing failed work', async () => {
    const instance = cache({ maxConcurrentFetches: 1 });
    const gate = deferred<string>();
    const entered = deferred<void>();
    const first = instance.get('one', () => { entered.resolve(); return gate.promise; });
    await entered.promise;
    const sameOrigin = vi.fn(async () => 'wrong');
    const same = instance.get('one', sameOrigin);
    const excess = vi.fn(async () => 'excess');
    await expect(instance.get('two', excess)).rejects.toBeInstanceOf(CacheCapacityError);
    expect(excess).not.toHaveBeenCalled();
    gate.reject(new Error('origin failed'));
    await expect(first).rejects.toThrow('origin failed');
    await expect(same).rejects.toThrow('origin failed');
    expect(sameOrigin).not.toHaveBeenCalled();
    expect(await instance.get('two', async () => 'recovered')).toBe('recovered');
  });

  it('reserves batch capacity per unique missing key and cleans up a rejected batch', async () => {
    const instance = cache({ maxConcurrentFetches: 2 });
    const origin = vi.fn(async (keys: string[]) => Object.fromEntries(keys.map(key => [key, key])));
    await expect(instance.mget(['a', 'b', 'c'], origin)).rejects.toBeInstanceOf(CacheCapacityError);
    expect(origin).not.toHaveBeenCalled();
    expect(await instance.mget(['a', 'a', 'b'], origin)).toEqual(['a', 'a', 'b']);
    expect(origin).toHaveBeenCalledWith(['a', 'b']);
  });

  it('bounds background refreshes without extending stale retention when saturated', async () => {
    vi.useFakeTimers();
    const instance = cache({ maxBackgroundRefreshes: 1, staleIfError: 30 });
    await instance.set('a', 'old-a', 60);
    await instance.set('b', 'old-b', 60);
    vi.advanceTimersByTime(55_000);
    const gate = deferred<string>();
    expect(await instance.get('a', () => gate.promise, 60, { refreshAhead: 0.9 })).toBe('old-a');
    const origin = vi.fn(async () => 'new-b');
    expect(await instance.get('b', origin, 60, { refreshAhead: 0.9 })).toBe('old-b');
    expect(origin).not.toHaveBeenCalled();
    expect(instance.ttl('b')).toBe(5);
    gate.resolve('new-a');
    await vi.advanceTimersByTimeAsync(0);
    expect(instance.getIfFresh('a')).toBe('new-a');
    await instance.get('b', origin, 60, { refreshAhead: 0.9 });
    await vi.advanceTimersByTimeAsync(0);
    expect(origin).toHaveBeenCalledTimes(1);
  });

  it('counts shared pending and stored dependency edges once and releases them on deletion', async () => {
    const instance = cache({ maxDependencyEdges: 1 });
    const gate = deferred<string>();
    const entered = deferred<void>();
    const first = instance.get('derived', () => { entered.resolve(); return gate.promise; }, 60,
      { dependsOn: ['source:*', 'source:*'] });
    await entered.promise;
    await expect(instance.set('other', 'blocked', 60, undefined, { dependsOn: ['other:*'] }))
      .rejects.toBeInstanceOf(CacheCapacityError);
    gate.resolve('value');
    await first;
    await instance.set('derived', 'replacement', 60, undefined, { dependsOn: ['source:*'] });
    await instance.delete('source:1');
    expect(instance.has('derived')).toBe(false);
    await expect(instance.set('other', 'admitted', 60, undefined, { dependsOn: ['other:*'] })).resolves.toBeUndefined();
  });

  it('does not mutate an existing value when dependency admission fails', async () => {
    const instance = cache({ maxDependencyEdges: 1 });
    await instance.set('one', 'retained', 60, undefined, { dependsOn: ['source'] });
    await expect(instance.set('one', 'rejected', 60, undefined, { dependsOn: ['different'] }))
      .rejects.toBeInstanceOf(CacheCapacityError);
    expect(instance.getIfFresh('one')).toBe('retained');
    await instance.delete('source');
    expect(instance.has('one')).toBe(false);
  });

  it('recovers dependency capacity after expiry and honors explicit touches', async () => {
    vi.useFakeTimers();
    const instance = cache({ maxDependencyEdges: 1 });
    await instance.set('one', 'value', 1, undefined, { dependsOn: ['source'] });
    await instance.touch('one', 3);
    vi.advanceTimersByTime(1_100);
    await expect(instance.set('two', 'blocked', 60, undefined, { dependsOn: ['other'] }))
      .rejects.toBeInstanceOf(CacheCapacityError);
    vi.advanceTimersByTime(2_000);
    await expect(instance.set('two', 'value', 60, undefined, { dependsOn: ['other'] })).resolves.toBeUndefined();
  });

  it.each(['maxConcurrentFetches', 'maxBackgroundRefreshes', 'maxDependencyEdges', 'workerMaxPendingTasks'] as const)(
    'rejects invalid %s configuration', option => {
      expect(() => cache({ [option]: 0 })).toThrow(/positive safe integer/);
    });

  it('keeps dependency and work reservation release idempotent', () => {
    const budget = new DependencyBudget(1);
    const first = budget.reserve('key', ['source', 'source']);
    const second = budget.reserve('key', ['source']);
    first(); first();
    expect(() => budget.reserve('other', ['source'])).toThrow(CacheCapacityError);
    second();
    expect(() => budget.reserve('other', ['source'])).not.toThrow();
    const limit = new WorkLimit(1, 'test');
    const release = limit.acquire();
    release(); release();
    limit.acquire();
    expect(() => limit.acquire()).toThrow(CacheCapacityError);
  });

  it('caps outstanding worker tasks across a key rotation and permits recovery', async () => {
    const pool = new WorkerPool({ keyBase64: Buffer.alloc(32, 1).toString('base64'), mode: 'aes-256-gcm',
      size: 1, maxPendingTasks: 1 });
    try {
      expect(pool.isAvailable).toBe(true);
      const first = pool.encrypt('first', 'key-a');
      await expect(pool.encrypt('overflow')).rejects.toBeInstanceOf(CacheCapacityError);
      const rotation = pool.drainAndReinit({ keyBase64: Buffer.alloc(32, 2).toString('base64'),
        prevKeyBase64: Buffer.alloc(32, 1).toString('base64'), mode: 'aes-256-gcm', size: 1 });
      await expect(pool.encrypt('overflow during rotation')).rejects.toBeInstanceOf(CacheCapacityError);
      const stored = await first;
      await rotation;
      expect(await pool.decrypt(stored, 'key-a')).toBe('first');
      await expect(pool.decrypt(stored, 'key-b')).rejects.toThrow();
      expect(await pool.decrypt(await pool.encrypt('after'))).toBe('after');
    } finally { await pool.destroy(); }
  });
});

describe('freshness and ownership hardening', () => {
  it('caps repeated stale-if-error extensions at one horizon after the last successful write', async () => {
    vi.useFakeTimers();
    const instance = cache({ staleIfError: 10 });
    await instance.get('item', async () => 'old', 1, { swr: 2 });
    vi.advanceTimersByTime(1_100);
    const failing = vi.fn(async () => { throw new Error('offline'); });
    for (let attempt = 0; attempt < 5; attempt++) {
      expect(await instance.get('item', failing, 1, { swr: 2 })).toBe('old');
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(instance.ttl('item')).toBe(12);
    vi.advanceTimersByTime(12_000);
    await expect(instance.get('item', failing, 1, { swr: 2 })).rejects.toThrow('offline');
  });

  it('retains dependency discovery throughout stale-if-error grace', async () => {
    vi.useFakeTimers();
    const instance = cache({ staleIfError: 10, maxDependencyEdges: 1 });
    await instance.get('derived', async () => 'old', 1, { swr: 2, dependsOn: ['source'] });
    vi.advanceTimersByTime(1_100);
    await instance.get('derived', async () => { throw new Error('offline'); }, 1, { swr: 2 });
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(instance.set('other', 'blocked', 60, undefined, { dependsOn: ['other-source'] }))
      .rejects.toBeInstanceOf(CacheCapacityError);
    await instance.delete('source');
    expect(instance.has('derived')).toBe(false);
  });

  it('isolates producer and iterator mutations when structured cloning is enabled', async () => {
    const instance = cache({ cloneStrategy: 'structuredClone' });
    const producer = { nested: { value: 1 } };
    await instance.set('one', producer, 60);
    producer.nested.value = 2;
    [...instance.values<typeof producer>()][0].nested.value = 3;
    [...instance.entries<typeof producer>()][0][1].nested.value = 4;
    const batch = await instance.mget<typeof producer>(['one']);
    batch[0]!.nested.value = 5;
    expect(instance.getIfFresh('one')).toEqual({ nested: { value: 1 } });
    expect(await instance.setIfAbsent('conditional', producer, 60)).toBe(true);
    producer.nested.value = 6;
    expect(instance.getIfFresh('conditional')).toEqual({ nested: { value: 2 } });
  });

  it('caps an adaptive TTL at the requested freshness deadline', async () => {
    vi.useFakeTimers();
    const instance = cache({ adaptiveTtl: true, adaptiveTtlMin: 60 });
    for (let sample = 0; sample < 6; sample++) {
      await instance.delete('one');
      await instance.get('one', async () => { vi.advanceTimersByTime(10); return 'value'; }, 1);
    }
    expect(instance.ttl('one')).toBe(1);
  });

  it('credits batch L1 hits to the same access policy as scalar reads', async () => {
    const instance = cache({ l1AdmissionPolicy: 'wtinylfu' });
    await instance.set('one', 'value', 60);
    const entry = (instance as unknown as { l1: SmartMemoryCache }).l1.getEntry(namespaceKey('', 'one'))!;
    const hits = entry.hits;
    await instance.mget(['one', 'one']);
    expect(entry.hits).toBe(hits + 2);
  });

  it('isolates synchronous and asynchronous observer failures from reads and evictions', async () => {
    const instance = cache({ onHit: async () => { throw new Error('hit'); },
      onMiss: () => { throw new Error('miss'); }, onEviction: async () => { throw new Error('eviction'); } });
    expect(await instance.get('one', async () => 'value')).toBe('value');
    expect(await instance.get('one', async () => 'wrong')).toBe('value');
    await expect(instance.delete('one')).resolves.toBeUndefined();
    await new Promise<void>(resolve => setImmediate(resolve));
  });
});
