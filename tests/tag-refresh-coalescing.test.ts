import { afterEach, expect, it, vi } from 'vitest';
import { CacheService } from '../src/cache-service';
import type { CacheOptions } from '../src/types';
import { namespaceDomainKey } from '../src/utils/namespace-key.js';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const instances: CacheService[] = [];
const makeDriver = () => ({ get: vi.fn(async (_key: string): Promise<string | null> => '1'),
  set: vi.fn(async (..._args: unknown[]) => 'OK'), eval: vi.fn(async (..._args: unknown[]) => 1) });

function create(driver: ReturnType<typeof makeDriver>, options: CacheOptions = {}) {
  const cache = new CacheService({ namespace: 'refresh-test', redisClient: driver, disableRedis: false, disableDisk: true,
    invalidationBackplane: false, oomProtection: false, enableIpc: false, compression: 'none', tagStrategy: 'generational',
    tagVersionTtlMs: 60_000, l2WriteMode: 'read-only', logger: { debug() {}, info() {}, warn() {}, error() {} }, ...options });
  instances.push(cache);
  return cache;
}

const inspect = (cache: CacheService) => cache as unknown as {
  _tagVersionRefreshes: Map<string, unknown>;
  tagVersions: Map<string, { version: number; refreshEpoch: number }>;
  _setLocalTagVersion(tag: string, version: number, now?: number): void;
};

afterEach(async () => { await Promise.all(instances.splice(0).map(cache => cache.destroy())); });

it('shares overlapping tag reads and refreshes the group on explicit reconciliation', async () => {
  const gate = deferred<string>();
  const driver = makeDriver(); driver.get.mockImplementation(() => gate.promise);
  const cache = create(driver);
  const calls = Array.from({ length: 64 }, () => cache.getTagVersion('users'));
  await tick();
  expect(driver.get).toHaveBeenCalledTimes(1);
  gate.resolve('7');
  expect(await Promise.all(calls)).toEqual(Array(64).fill(7));
  expect(inspect(cache)._tagVersionRefreshes.size).toBe(0);
  cache.refreshTagVersions();
  driver.get.mockResolvedValue('8');
  expect(await cache.getTagVersion('users')).toBe(8);
  expect(driver.get).toHaveBeenCalledTimes(2);
});

it('coalesces metadata while returning the right payloads for distinct L1 keys', async () => {
  const driver = makeDriver(), cache = create(driver, { tagVersionTtlMs: 60_000 });
  for (let i = 0; i < 32; i++) await cache.set(`key:${i}`, { id: i }, 60, undefined, { tags: ['users'] });
  const gate = deferred<string>();
  driver.get.mockClear().mockImplementation(() => gate.promise);
  cache.refreshTagVersions();
  const origin = vi.fn(async () => { throw new Error('Unexpected origin fetch'); });
  const reads = Array.from({ length: 32 }, (_, i) => cache.get(`key:${i}`, origin));
  await tick();
  expect(driver.get).toHaveBeenCalledTimes(1);
  gate.resolve('1');
  expect(await Promise.all(reads)).toEqual(Array.from({ length: 32 }, (_, id) => ({ id })));
  expect(origin).not.toHaveBeenCalled();
});

it('keeps different tags and cache instances independent', async () => {
  const gate = deferred<string>();
  const driver = makeDriver(); driver.get.mockImplementation(() => gate.promise);
  const a = create(driver), b = create(driver, { namespace: 'other-instance' });
  const calls = [a.getTagVersion('users'), a.getTagVersion('users'), a.getTagVersion('products'), b.getTagVersion('users')];
  await tick();
  expect(driver.get).toHaveBeenCalledTimes(3);
  gate.resolve('2');
  expect(await Promise.all(calls)).toEqual([2, 2, 2, 2]);
});

it('releases failed refresh work and retries while preserving the local generation floor', async () => {
  const driver = makeDriver(), cache = create(driver);
  inspect(cache)._setLocalTagVersion('users', 3, performance.now() - 60_001);
  const gate = deferred<string>(); driver.get.mockImplementation(() => gate.promise);
  const calls = Array.from({ length: 16 }, () => cache.getTagVersion('users'));
  await tick();
  expect(driver.get).toHaveBeenCalledTimes(1);
  gate.reject(new Error('Redis unavailable'));
  expect(await Promise.all(calls)).toEqual(Array(16).fill(3));
  expect(inspect(cache)._tagVersionRefreshes.size).toBe(0);
  cache.refreshTagVersions();
  driver.get.mockResolvedValue('4');
  expect(await cache.getTagVersion('users')).toBe(4);
  expect(driver.get).toHaveBeenCalledTimes(2);
});

it('starts a new refresh era and keeps the earlier completion from claiming it', async () => {
  const first = deferred<string>(), second = deferred<string>();
  const driver = makeDriver(); driver.get.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const cache = create(driver, { tagVersionTtlMs: 60_000 });
  const early = cache.getTagVersion('users');
  await tick();
  cache.refreshTagVersions();
  const current = cache.getTagVersion('users');
  await tick();
  expect(driver.get).toHaveBeenCalledTimes(2);
  first.resolve('1');
  expect(await early).toBe(1);
  expect(inspect(cache).tagVersions.has('users')).toBe(false);
  const joined = cache.getTagVersion('users');
  await tick();
  expect(driver.get).toHaveBeenCalledTimes(2);
  second.resolve('2');
  expect(await Promise.all([current, joined])).toEqual([2, 2]);
});

it('returns a newer local invalidation observed during a Redis generation repair', async () => {
  const repair = deferred<number>();
  const driver = makeDriver(); driver.eval.mockImplementation(() => repair.promise);
  const cache = create(driver, { l2WriteMode: 'read-write' });
  inspect(cache)._setLocalTagVersion('users', 3, performance.now() - 60_001);
  const read = cache.getTagVersion('users');
  await tick();
  expect(driver.eval).toHaveBeenCalledTimes(1);
  inspect(cache)._setLocalTagVersion('users', 4);
  repair.resolve(3);
  expect(await read).toBe(4);
});

it('does not repopulate cleared tag metadata from an older read', async () => {
  const gate = deferred<string>();
  const driver = makeDriver(); driver.get.mockReturnValueOnce(gate.promise);
  const cache = create(driver, { tagVersionTtlMs: 60_000 });
  const read = cache.getTagVersion('users');
  await tick();
  await cache.clear();
  gate.resolve('1');
  await read;
  expect(inspect(cache).tagVersions.size).toBe(0);
  driver.get.mockResolvedValue('2');
  expect(await cache.getTagVersion('users')).toBe(2);
  expect(driver.get).toHaveBeenCalledTimes(2);
});

it('drops pending tracking on destruction and ignores late metadata', async () => {
  const gate = deferred<string>();
  const driver = makeDriver(); driver.get.mockImplementation(() => gate.promise);
  const cache = create(driver);
  const read = cache.getTagVersion('users');
  await tick();
  await cache.destroy();
  expect(inspect(cache)._tagVersionRefreshes.size).toBe(0);
  gate.resolve('1');
  await read;
  expect(inspect(cache).tagVersions.size).toBe(0);
});

it('initializes an absent Redis generation once for a concurrent group', async () => {
  const gate = deferred<string | null>();
  const driver = makeDriver(); driver.get.mockImplementation(() => gate.promise);
  const cache = create(driver, { l2WriteMode: 'read-write' });
  const calls = Array.from({ length: 32 }, () => cache.getTagVersion('users'));
  await tick();
  expect(driver.get).toHaveBeenCalledTimes(1);
  gate.resolve(null);
  expect(await Promise.all(calls)).toEqual(Array(32).fill(0));
  expect(driver.set).toHaveBeenCalledExactlyOnceWith(namespaceDomainKey('refresh-test', 'tag-version', 'users'), '0', 'NX');
});

it('bounds active bookkeeping and still serves tags beyond the tracking cap', async () => {
  const gate = deferred<string>();
  const driver = makeDriver(); driver.get.mockImplementation(() => gate.promise);
  const cache = create(driver);
  const calls = Array.from({ length: 10_001 }, (_, i) => cache.getTagVersion(`tag-${i}`));
  await tick();
  expect(inspect(cache)._tagVersionRefreshes.size).toBe(10_000);
  expect(driver.get).toHaveBeenCalledTimes(10_001);
  gate.resolve('1');
  expect((await Promise.all(calls)).every(value => value === 1)).toBe(true);
  expect(inspect(cache)._tagVersionRefreshes.size).toBe(0);
});

it('gives a zero-TTL caller an independent observation instead of an earlier pending snapshot', async () => {
  const first = deferred<string>(), second = deferred<string>();
  const driver = makeDriver(); driver.get.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const cache = create(driver, { tagVersionTtlMs: 0 });
  const earlier = cache.getTagVersion('users');
  await tick();
  const later = cache.getTagVersion('users');
  await tick();
  expect(driver.get).toHaveBeenCalledTimes(2);
  second.resolve('2');
  expect(await later).toBe(2);
  first.resolve('1');
  expect(await earlier).toBe(2);
  expect(inspect(cache)._tagVersionRefreshes.size).toBe(0);
});

it('does not share a still-pending observation after the positive metadata TTL expires', async () => {
  const first = deferred<string>(), second = deferred<string>();
  const driver = makeDriver(); driver.get.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const cache = create(driver, { tagVersionTtlMs: 1 });
  const earlier = cache.getTagVersion('users');
  await tick();
  await new Promise(resolve => setTimeout(resolve, 5));
  const later = cache.getTagVersion('users');
  await tick();
  expect(driver.get).toHaveBeenCalledTimes(2);
  second.resolve('2');
  expect(await later).toBe(2);
  first.resolve('1');
  expect(await earlier).toBe(2);
});
