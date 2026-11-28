import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { CacheService } from '../src/cache-service.js';
import type { DiskTier } from '../src/disk-tier.js';
import type { SmartMemoryCache } from '../src/smart-memory-cache.js';
import type { CacheOptions } from '../src/types.js';
import { namespaceKey } from '../src/utils/namespace-key.js';
import { MemoryRedis } from './helpers/memory-redis.js';
import { makeTestTempDir } from './helpers/temp-dir.js';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const instances: CacheService[] = [];
const directories: string[] = [];
const storedKey = namespaceKey('revisions', 'item');
interface Internals {
  l1: SmartMemoryCache;
  disk: DiskTier;
  _deleteIfStale(key: string, revision: string | undefined): void;
  _isGenerationalEntryStale(versions?: Record<string, number>): Promise<boolean>;
}
function cache(redis: MemoryRedis, options: CacheOptions = {}) {
  const instance = new CacheService({ namespace: 'revisions', redisClient: redis, disableRedis: false,
    disableDisk: true, invalidationBackplane: false, oomProtection: false, compression: 'none',
    tagStrategy: 'generational', logger, ...options });
  instances.push(instance);
  return instance;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}
const internals = (instance: CacheService) => instance as unknown as Internals;
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(instances.splice(0).map(instance => instance.destroy()));
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('stale cleanup uses write identity across tiers', () => {
  it.each(['get', 'peek', 'mget', 'warm'] as const)('preserves a same-millisecond replacement while %s validates an old entry', async operation => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const redis = new MemoryRedis();
    const instance = cache(redis);
    const metadata = { tags: ['items'], dependsOn: ['source'] };
    await instance.set('item', 'old', 60, undefined, metadata);
    const oldTimestamp = redis.state.hashes.get(storedKey)!.t;
    await instance.invalidateTag('items');
    if (operation === 'warm') internals(instance).l1.clear();
    const validating = deferred(), release = deferred();
    vi.spyOn(internals(instance), '_isGenerationalEntryStale').mockImplementationOnce(async () => {
      validating.resolve();
      await release.promise;
      return true;
    });
    const read = operation === 'get' ? instance.get('item', async () => 'unexpected')
      : operation === 'peek' ? instance.peek('item')
        : operation === 'mget' ? instance.mget(['item']) : instance.warmFromL2('item');
    try {
      await validating.promise;
      await instance.set('item', 'new', 60, undefined, metadata);
      expect(redis.state.hashes.get(storedKey)!.t).toBe(oldTimestamp);
    } finally { release.resolve(); await read; }
    expect(instance.getIfFresh('item')).toBe('new');
    expect(await cache(redis).peek('item')).toBe('new');
    expect(redis.state.hashes.get(storedKey)?.tags).toBe(JSON.stringify(metadata.tags));
    expect(redis.state.hashes.get(storedKey)?.deps).toBe(JSON.stringify(metadata.dependsOn));
  });

  it.each([false, true])('preserves a replacement when old Redis cleanup is delayed (delete/recreate: %s)', async recreate => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const redis = new MemoryRedis();
    const writer = cache(redis);
    await writer.set('item', 'old', 60, undefined, { tags: ['items'] });
    const oldTimestamp = redis.state.hashes.get(storedKey)!.t;
    await writer.invalidateTag('items');
    const started = deferred(), release = deferred(), finished = deferred();
    const evaluate = redis.eval.bind(redis);
    vi.spyOn(redis, 'eval').mockImplementation(async (script, numkeys, ...args) => {
      if (script.includes('HGET') && script.includes("redis.call('DEL'")) {
        started.resolve();
        await release.promise;
        try { return await evaluate(script, numkeys, ...args); }
        finally { finished.resolve(); }
      }
      return evaluate(script, numkeys, ...args);
    });
    expect(await cache(redis).peek('item')).toBeNull();
    try {
      await started.promise;
      if (recreate) await writer.delete('item');
      await writer.set('item', 'new', 60, undefined, { tags: ['items'] });
      expect(redis.state.hashes.get(storedKey)!.t).toBe(oldTimestamp);
    } finally { release.resolve(); await finished.promise; }
    expect(await cache(redis).peek('item')).toBe('new');
  });

  it('removes a stale value when its exact revision is still current', async () => {
    const redis = new MemoryRedis();
    const instance = cache(redis);
    await instance.set('item', 'old', 60, undefined, { tags: ['items'] });
    await instance.invalidateTag('items');
    expect(await instance.peek('item')).toBeNull();
    await vi.waitFor(() => expect(redis.state.hashes.has(storedKey)).toBe(false));
    expect(instance.has('item')).toBe(false);
  });

  it.each([undefined, '', 'x'.repeat(129)])('never falls back to timestamp cleanup for an unusable hash revision: %j', async revision => {
    const redis = new MemoryRedis();
    const writer = cache(redis);
    await writer.set('item', 'old', 60, undefined, { tags: ['items'] });
    if (revision === undefined) delete redis.state.hashes.get(storedKey)!.r;
    else redis.state.hashes.get(storedKey)!.r = revision;
    await writer.invalidateTag('items');
    expect(await cache(redis).peek('item')).toBeNull();
    expect(redis.state.hashes.has(storedKey)).toBe(true);
  });

  it('assigns distinct revisions to writes in one millisecond', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const redis = new MemoryRedis();
    const instance = cache(redis);
    await instance.set('item', 'first', 60);
    const first = internals(instance).l1.getEntry(storedKey)!.revision;
    await instance.set('item', 'second', 60);
    const second = internals(instance).l1.getEntry(storedKey)!.revision;
    expect(first).toEqual(expect.any(String));
    expect(second).toEqual(expect.any(String));
    expect(second).not.toBe(first);
    expect(redis.state.hashes.get(storedKey)?.r).toBe(second);
  });

  it.each(['get', 'peek', 'mget', 'warm'] as const)('preserves the stored revision through a cold %s promotion and drain', async operation => {
    const redis = new MemoryRedis();
    const writer = cache(redis);
    await writer.set('item', 'value', 60, undefined, { tags: ['items'], dependsOn: ['source'] });
    const revision = redis.state.hashes.get(storedKey)!.r;
    const reader = cache(redis);
    if (operation === 'get') await reader.get('item', async () => 'unexpected');
    else if (operation === 'peek') await reader.peek('item');
    else if (operation === 'mget') await reader.mget(['item']);
    else await reader.warmFromL2('item');
    expect(internals(reader).l1.getEntry(storedKey)?.revision).toBe(revision);
    await redis.del(storedKey);
    expect(await reader.drainToL2()).toBe(1);
    expect(redis.state.hashes.get(storedKey)?.r).toBe(revision);
  });

  it('preserves a write revision through a snapshot export and import', async () => {
    const redis = new MemoryRedis();
    const writer = cache(redis), reader = cache(redis);
    await writer.set('item', 'value', 60);
    const revision = internals(writer).l1.getEntry(storedKey)!.revision;
    const entries = internals(writer).l1.exportEntries([]);
    expect(internals(reader).l1.importEntries(entries, [])).toBe(1);
    expect(internals(reader).l1.getEntry(storedKey)?.revision).toBe(revision);
  });

  it('skips invalid snapshot revision metadata before admission', async () => {
    const redis = new MemoryRedis();
    const writer = cache(redis), reader = cache(redis);
    await writer.set('item', 'value', 60);
    const [entry] = internals(writer).l1.exportEntries([]);
    const malformed = ['', 'x'.repeat(129), 42, {}].map((revision, index) => ({
      key: namespaceKey('revisions', `invalid:${index}`), entry: { ...entry.entry, revision },
    }));
    expect(internals(reader).l1.importEntries(malformed as unknown as typeof entry[], [])).toBe(0);
    expect(internals(reader).l1.size).toBe(0);
    expect(internals(reader).l1.importEntries([entry], [])).toBe(1);
  });

  it('does not touch a replacement hash through an older same-millisecond L1 copy', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const redis = new MemoryRedis();
    const writer = cache(redis), peer = cache(redis);
    await writer.set('item', 'old', 60);
    expect(await peer.peek('item')).toBe('old');
    await writer.set('item', 'new', 5);
    const expiry = redis.state.hashes.get(storedKey)!.e;
    await peer.touch('item', 600);
    expect(redis.state.hashes.get(storedKey)?.e).toBe(expiry);
    expect(await redis.pttl(storedKey)).toBe(5000);
  });

  it.each(['queued', 'writing', 'stored'] as const)('preserves a newer disk spill that is %s when an older revision is cleaned', async stage => {
    await checkSpill(stage, false);
  });

  it.each(['queued', 'writing', 'stored'] as const)('cancels only the stale revision of a disk spill that is %s', async stage => {
    await checkSpill(stage, true);
  });
});

async function checkSpill(stage: 'queued' | 'writing' | 'stored', matching: boolean) {
  vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  const dir = makeTestTempDir('tricache-revision-spill-');
  directories.push(dir);
  const instance = cache(new MemoryRedis(), { disableRedis: true, disableDisk: false,
    diskCacheDir: dir, snapshotPath: path.join(dir, 'snapshot') });
  const local = internals(instance);
  await instance.set('item', 'old', 60);
  const oldRevision = local.l1.getEntry(storedKey)!.revision;
  if (!matching) await instance.set('item', 'new', 60);
  const spilledRevision = local.l1.getEntry(storedKey)!.revision;
  await new Promise<void>(resolve => setImmediate(resolve));
  const staged = deferred(), release = deferred();
  if (stage === 'writing') {
    const write = fs.promises.writeFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
      await write(...args); staged.resolve(); await release.promise;
    });
  }
  local.l1.evictPercentage(1);
  try {
    if (stage === 'writing') await staged.promise;
    if (stage === 'stored') await vi.waitFor(() => expect(local.disk.stats.files).toBe(1));
    local._deleteIfStale(storedKey, oldRevision);
  } finally { release.resolve(); }
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(await local.disk.drain(5000)).toBe(true);
  expect(await instance.peek('item')).toBe(matching ? null : 'new');
  if (!matching) expect(local.l1.getEntry(storedKey)?.revision).toBe(spilledRevision);
}
