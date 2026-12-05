import { afterEach, describe, expect, it, vi } from 'vitest';
import { CacheService } from '../src/cache-service';
import { CacheCapacityError } from '../src/utils/work-limits';
import { CacheInvalidationUnavailableError } from '../src/errors';
import { OriginCapacityLimiter } from '../src/origin-capacity';
import type { CacheOptions } from '../src/types';
import { MemoryRedis } from './helpers/memory-redis';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const caches: CacheService[] = [];
function cache(options: CacheOptions = {}) {
  const instance = new CacheService({ disableRedis: true, disableDisk: true, compression: 'none', oomProtection: false, logger, ...options });
  caches.push(instance); return instance;
}
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function drain() { for (let i = 0; i < 30; i++) await Promise.resolve(); }
afterEach(async () => {
  await Promise.all(caches.splice(0).map(instance => instance.destroy()));
  vi.useRealTimers();
});

describe('shared physical origin capacity', () => {
  it('shares one budget across cache instances and bypass, coalescing hot keys without double acquisition', async () => {
    const limiter = new OriginCapacityLimiter({ maxConcurrent: 2 });
    const one = cache({ namespace: 'one', originCapacityLimiter: limiter });
    const two = cache({ namespace: 'two', originCapacityLimiter: limiter });
    const gate = deferred<string>();
    const origin = vi.fn(() => gate.promise);
    const first = one.get('hot', origin), second = two.get('other', origin);
    const followers = Array.from({ length: 20 }, () => one.get('hot', origin));
    await drain();
    expect(origin).toHaveBeenCalledTimes(2);
    expect(limiter.metrics().active).toBe(2);
    const bypass = vi.fn(async () => 'excess');
    await expect(limiter.run(bypass)).rejects.toBeInstanceOf(CacheCapacityError);
    expect(bypass).not.toHaveBeenCalled();
    gate.resolve('value');
    expect(await Promise.all([first, second, ...followers])).toEqual(Array(22).fill('value'));
    expect(limiter.metrics()).toMatchObject({ active: 0, capacity: 2, rejected: 1, started: 2, completed: 2 });
    expect(await limiter.run(async () => 'bypass')).toBe('bypass');
  });

  it('rejects a distinct-key burst in bounded time without queuing extra physical attempts', async () => {
    const limiter = new OriginCapacityLimiter({ maxConcurrent: 3 });
    const instance = cache({ originCapacityLimiter: limiter });
    const gate = deferred<string>();
    let active = 0, peak = 0, attempts = 0;
    const origin = async () => { attempts++; peak = Math.max(peak, ++active); try { return await gate.promise; } finally { active--; } };
    const requests = Array.from({ length: 64 }, (_, index) => index % 2 ? instance.get(`key-${index}`, origin) : limiter.run(origin));
    const settled = requests.map(request => request.then(() => 'ok', error => error));
    await drain();
    expect(attempts).toBe(3); expect(peak).toBe(3);
    expect(limiter.metrics().rejected).toBe(61);
    gate.resolve('origin');
    const outcomes = await Promise.all(settled);
    expect(outcomes.filter(result => result instanceof CacheCapacityError)).toHaveLength(61);
    expect(attempts).toBe(3);
    expect(limiter.metrics().active).toBe(0);
  });

  it('survives repeated saturated waves without queued callers and recovers after each drain', async () => {
    const capacity = 4, waveSize = 32, waves = 24;
    const limiter = new OriginCapacityLimiter({ maxConcurrent: capacity });
    let physicalActive = 0, physicalPeak = 0, attempts = 0;
    for (let wave = 0; wave < waves; wave++) {
      const gate = deferred<void>();
      let callerSettled = 0;
      const requests = Array.from({ length: waveSize }, () => limiter.run(async () => {
        attempts++;
        physicalActive++;
        physicalPeak = Math.max(physicalPeak, physicalActive);
        try { await gate.promise; return 'ok'; }
        finally { physicalActive--; }
      }).then(value => { callerSettled++; return value; }, error => { callerSettled++; throw error; }));

      await drain();
      const active = limiter.metrics().active;
      expect(active).toBe(capacity);
      expect(physicalPeak).toBe(capacity);
      expect(attempts).toBe((wave + 1) * capacity);
      expect(callerSettled).toBe(waveSize - capacity);
      // Any non-settled caller must own a physical slot; the limiter has no queue.
      expect(waveSize - callerSettled - active).toBe(0);

      gate.resolve();
      const outcomes = await Promise.allSettled(requests);
      expect(outcomes.filter(result => result.status === 'rejected')).toHaveLength(waveSize - capacity);
      expect(limiter.metrics().active).toBe(0);
      expect(physicalActive).toBe(0);
    }
    expect(limiter.metrics()).toMatchObject({
      active: 0, capacity, started: waves * capacity, completed: waves * capacity,
      rejected: waves * (waveSize - capacity),
    });
  });

  it('shares capacity between background refresh, foreground misses, and direct fallback', async () => {
    vi.useFakeTimers();
    const limiter = new OriginCapacityLimiter({ maxConcurrent: 1 });
    const instance = cache({ originCapacityLimiter: limiter, staleIfError: 30 });
    await instance.set('warm', 'old', 60);
    vi.advanceTimersByTime(55_000);
    const gate = deferred<string>();
    expect(await instance.get('warm', () => gate.promise, 60, { refreshAhead: 0.9 })).toBe('old');
    await drain();
    const excess = vi.fn(async () => 'excess');
    await expect(instance.get('cold', excess)).rejects.toBeInstanceOf(CacheCapacityError);
    await expect(limiter.run(excess)).rejects.toBeInstanceOf(CacheCapacityError);
    expect(excess).not.toHaveBeenCalled();
    gate.resolve('fresh'); await vi.advanceTimersByTimeAsync(0);
    expect(instance.getIfFresh('warm')).toBe('fresh');
    expect(limiter.metrics().active).toBe(0);
    expect(instance.metrics().work?.background.active).toBe(0);
  });

  it.each(['throw', 'reject'] as const)('releases physical capacity after a synchronous/asynchronous %s', async failure => {
    const limiter = new OriginCapacityLimiter({ maxConcurrent: 1 });
    const fail = () => { if (failure === 'throw') throw new Error('origin failure'); return Promise.reject(new Error('origin failure')); };
    await expect(limiter.run(fail)).rejects.toThrow('origin failure');
    expect(limiter.metrics().active).toBe(0);
    expect(await limiter.run(async () => 'next')).toBe('next');
  });

  it('passes caller cancellation to the origin and retains the slot until ignored cancellation physically drains', async () => {
    const limiter = new OriginCapacityLimiter({ maxConcurrent: 1 });
    const caller = new AbortController(), physical = deferred<string>();
    let originSignal!: AbortSignal;
    const pending = limiter.run(signal => { originSignal = signal; return physical.promise; }, { signal: caller.signal });
    const result = Promise.allSettled([pending]);
    caller.abort();
    const [outcome] = await result;
    expect(outcome.status).toBe('rejected'); expect(originSignal.aborted).toBe(true);
    expect(limiter.metrics().active).toBe(1);
    const excess = vi.fn(async () => 'wrong');
    await expect(limiter.run(excess)).rejects.toBeInstanceOf(CacheCapacityError);
    expect(excess).not.toHaveBeenCalled();
    physical.resolve('late'); await drain();
    expect(limiter.metrics()).toMatchObject({ active: 0, cancelled: 1, completed: 1 });
    expect(await limiter.run(async () => 'recovered')).toBe('recovered');
  });

  it('bounds a caller deadline without releasing a slow origin or retrying after a late physical failure', async () => {
    vi.useFakeTimers();
    const limiter = new OriginCapacityLimiter({ maxConcurrent: 1 });
    const physical = deferred<string>();
    const origin = vi.fn(() => physical.promise);
    const result = Promise.allSettled([limiter.run(origin, { timeoutMs: 20 })]);
    await vi.advanceTimersByTimeAsync(20);
    const [outcome] = await result;
    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') expect(outcome.reason.name).toBe('TimeoutError');
    expect(limiter.metrics()).toMatchObject({ active: 1, timedOut: 1 });
    await expect(limiter.run(async () => 'excess')).rejects.toBeInstanceOf(CacheCapacityError);
    physical.reject(new Error('late physical failure')); await drain();
    expect(origin).toHaveBeenCalledTimes(1);
    expect(limiter.metrics().active).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts a cooperative origin on shutdown and holds ignored work until settlement', async () => {
    const limiter = new OriginCapacityLimiter({ maxConcurrent: 2 });
    const physical = deferred<string>();
    const ignored = limiter.run(() => physical.promise);
    const cooperative = limiter.run(signal => new Promise<string>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
    const result = Promise.allSettled([ignored, cooperative]);
    limiter.close(); await result; await drain();
    expect(limiter.metrics()).toMatchObject({ active: 1, closed: true });
    const excess = vi.fn(async () => 'wrong');
    await expect(limiter.run(excess)).rejects.toThrow(/closed/);
    expect(excess).not.toHaveBeenCalled();
    physical.resolve('late'); await drain();
    expect(limiter.metrics().active).toBe(0);
  });

  it('does not close a shared budget when one cache is destroyed or release its physical work early', async () => {
    const limiter = new OriginCapacityLimiter({ maxConcurrent: 1 });
    const one = cache({ originCapacityLimiter: limiter }), two = cache({ originCapacityLimiter: limiter });
    const physical = deferred<string>();
    let originSignal!: AbortSignal;
    const first = one.get('pending', signal => { originSignal = signal!; return physical.promise; });
    const result = Promise.allSettled([first]); await drain();
    await one.destroy(); await result;
    expect(originSignal.aborted).toBe(true);
    expect(limiter.metrics()).toMatchObject({ active: 1, closed: false });
    await expect(two.get('other', async () => 'excess')).rejects.toBeInstanceOf(CacheCapacityError);
    physical.resolve('late'); await drain();
    expect(limiter.metrics().active).toBe(0);
    expect(await two.get('other', async () => 'allowed')).toBe('allowed');
  });

  it('reserves batch capacity per unique owned key, coalesces followers, and rejects oversize batches', async () => {
    const limiter = new OriginCapacityLimiter({ maxConcurrent: 2 });
    const instance = cache({ originCapacityLimiter: limiter });
    const gate = deferred<Record<string, string>>();
    const origin = vi.fn(() => gate.promise);
    const first = instance.mget(['a', 'a', 'b'], origin); await drain();
    const follower = instance.get('a', async () => 'wrong'); await drain();
    expect(limiter.metrics().active).toBe(2);
    await expect(limiter.run(async () => 'excess')).rejects.toBeInstanceOf(CacheCapacityError);
    gate.resolve({ a: 'A', b: 'B' });
    expect(await first).toEqual(['A', 'A', 'B']); expect(await follower).toBe('A');
    expect(origin).toHaveBeenCalledTimes(1);
    const excess = vi.fn(async () => ({}));
    await expect(instance.mget(['c', 'd', 'e'], excess)).rejects.toBeInstanceOf(CacheCapacityError);
    expect(excess).not.toHaveBeenCalled();
    expect(limiter.metrics().active).toBe(0);
  });

  it('routes the M1 invalidation error through the same bounded direct-origin budget', async () => {
    const limiter = new OriginCapacityLimiter({ maxConcurrent: 1 });
    const data = new MemoryRedis(), sub = new MemoryRedis(data.state);
    const instance = cache({ disableRedis: false, redisClient: data, redisSubClient: sub,
      rejectCachedReadsOnInvalidationLoss: true, originCapacityLimiter: limiter });
    await instance.ready(); await instance.set('hot', 'stale');
    sub.emit('close');
    const physical = deferred<string>();
    const loader = vi.fn(async () => 'cache-origin');
    const bypass = vi.fn(() => physical.promise);
    const read = async (key: string) => {
      try { return await instance.get(key, loader); }
      catch (error) { if (!(error instanceof CacheInvalidationUnavailableError)) throw error; return limiter.run(bypass); }
    };
    const first = read('hot'); await drain();
    expect(await data.ping()).toBe('PONG');
    await expect(read('other')).rejects.toBeInstanceOf(CacheCapacityError);
    expect(loader).not.toHaveBeenCalled(); expect(bypass).toHaveBeenCalledTimes(1);
    physical.resolve('authoritative'); expect(await first).toBe('authoritative');
    expect(limiter.metrics().active).toBe(0);
  });

  it('exports physical diagnostics once per shared limiter and local admission per cache', async () => {
    const limiter = new OriginCapacityLimiter({ maxConcurrent: 1 });
    const instance = cache({ originCapacityLimiter: limiter });
    const physical = deferred<string>();
    const pending = instance.get('secret-key', () => physical.promise); await drain();
    await expect(limiter.run(async () => 'excess')).rejects.toBeInstanceOf(CacheCapacityError);
    expect(instance.metrics().originCapacity).toMatchObject({ active: 1, capacity: 1, rejected: 1 });
    expect(instance.metrics().work?.origin.active).toBe(1);
    expect(instance.options.originCapacityLimiter).toBe(limiter);
    const cacheText = CacheService.toPrometheusText(instance.metrics());
    expect(cacheText).toContain('tricache_origin_work_active 1');
    expect(cacheText).toContain('tricache_origin_work_capacity 1024');
    expect(cacheText).toContain('tricache_origin_work_rejected_total 0');
    const text = limiter.toPrometheusText();
    expect(text).toContain('tricache_origin_active 1');
    expect(text).toContain('tricache_origin_capacity 1');
    expect(text).toContain('tricache_origin_rejections_total 1');
    expect(text).not.toContain('secret-key');
    physical.resolve('private-value'); await pending;
    expect(instance.metrics().work?.origin.active).toBe(0);
  });

  it.each([0, -1, NaN, Infinity])('rejects invalid capacity %s before work', maxConcurrent => {
    expect(() => new OriginCapacityLimiter({ maxConcurrent })).toThrow(/positive safe integer/);
  });
  it('does not start work for an already cancelled caller or an expired deadline', async () => {
    const limiter = new OriginCapacityLimiter({ maxConcurrent: 1 });
    const caller = new AbortController(); caller.abort();
    const origin = vi.fn(async () => 'wrong');
    await expect(limiter.run(origin, { signal: caller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    await expect(limiter.run(origin, { timeoutMs: 0 })).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(origin).not.toHaveBeenCalled(); expect(limiter.metrics().active).toBe(0);
    await expect(limiter.run(origin, { timeoutMs: Infinity })).rejects.toThrow(/timeoutMs/);
    expect(await limiter.run(async () => 'next')).toBe('next');
  });
});
