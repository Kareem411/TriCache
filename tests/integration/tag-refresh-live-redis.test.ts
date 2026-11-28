import { expect, it, vi } from 'vitest';
import { makeSvc, NS, probe, redisUp } from './redis-fixture';

const getCalls = async () => {
  const stats = await probe.info('commandstats');
  const match = stats.match(/^cmdstat_get:calls=(\d+),/m);
  return match ? Number(match[1]) : 0;
};

it.skipIf(!redisUp)('shares one real Redis generation read across distinct tagged L1 hits', async () => {
  const cache = makeSvc({ tagStrategy: 'generational', tagVersionTtlMs: 60_000 });
  const keys = Array.from({ length: 64 }, (_, i) => `coalesced-${i}`);
  for (const [id, key] of keys.entries()) await cache.set(key, { id }, 60, undefined, { tags: ['shared-live'] });
  cache.refreshTagVersions();
  const before = await getCalls();
  const origin = vi.fn(async () => { throw new Error('Unexpected origin fetch'); });
  const found = await Promise.all(keys.map(key => cache.get(key, origin)));
  expect(found).toEqual(keys.map((_, id) => ({ id })));
  expect(origin).not.toHaveBeenCalled();
  expect(await getCalls() - before).toBe(1);
});

it.skipIf(!redisUp)('detects a missed tag invalidation and coalesces the resulting origin refill', async () => {
  const cache = makeSvc({ tagStrategy: 'generational', tagVersionTtlMs: 0 });
  await cache.set('changed-live', 'old', 60, undefined, { tags: ['changed-live-tag'] });
  await probe.incr(`${NS}:tag_ver:changed-live-tag`);
  const origin = vi.fn(async () => 'new');
  const found = await Promise.all(Array.from({ length: 32 }, () => cache.get('changed-live', origin, 60, { tags: ['changed-live-tag'] })));
  expect(found).toEqual(Array(32).fill('new'));
  expect(origin).toHaveBeenCalledTimes(1);
});
