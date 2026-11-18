import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CacheService } from '../src/cache-service';
import type { CacheCodec } from '../src/codec';
import type { DiskTier } from '../src/disk-tier';
import type { SmartMemoryCache } from '../src/smart-memory-cache';
import type { CacheOptions, DiskCacheEntry } from '../src/types';
import { VerifiedSpillGate, VERIFIED_SPILL_FALLBACK_LUA } from '../src/verified-spill-gate';
import type { VerifiedSpillRequest } from '../src/verified-spill-gate';
import { SpillShadowExploration, SPILL_EXPLORATION_REASONS } from '../src/spill-shadow-exploration';
import { MemoryRedis } from './helpers/memory-redis';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const caches: CacheService[] = [], directories: string[] = [];
interface Internals {
  disk: DiskTier; l1: SmartMemoryCache; codec: CacheCodec; _pendingSpillCount: number;
  keyTags: Map<string, unknown>; keyDependencies: Map<string, unknown>; _l1Counters: Map<string, unknown>;
  _getKeyMutationEpoch(key: string): string;
  _verifiedSpillGate: VerifiedSpillGate | null;
  _prepareVerifiedSpillSkip(key: string, entry: DiskCacheEntry, epoch: string): VerifiedSpillRequest | null;
}
function fixture(options: CacheOptions = {}) {
  const approved = process.platform === 'win32' && process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(approved, 'tricache-verified-skip-')); directories.push(dir);
  const namespace = `verified-${randomUUID()}`, redis = new MemoryRedis();
  const cache = new CacheService({ namespace, logger, redisClient: redis, disableRedis: false, disableDisk: false,
    tagStrategy: 'generational', invalidationBackplane: false, oomProtection: false, compression: 'none',
    diskCacheDir: dir, snapshotPath: path.join(dir, 'snapshot'), diskWriteTimeoutMs: 5000, ...options });
  caches.push(cache);
  const inner = cache as unknown as Internals;
  const gate = new VerifiedSpillGate({ read: key => redis.eval(VERIFIED_SPILL_FALLBACK_LUA, 1, key), decode: e => inner.codec.decode(e.data as Buffer) });
  return { cache, inner, redis, gate, namespace, dir };
}
function entry(f: ReturnType<typeof fixture>, value: unknown, overrides: Partial<DiskCacheEntry> = {}): DiskCacheEntry {
  const now = Date.now(), data = f.inner.codec.encode(value);
  return { data, size: data.length, isCompressed: true, setAt: now, expiresAt: now + 60000, lastAccess: now, hits: 1, priority: 2, ...overrides };
}
async function backing(f: ReturnType<typeof fixture>, key: string, e: DiskCacheEntry, value: unknown) {
  await f.redis.hset(key, { d: JSON.stringify(value), t: String(e.setAt), e: String(e.expiresAt), tv: '{}' });
  await f.redis.expire(key, 120);
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cache of caches.splice(0)) await cache.destroy();
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
async function waitFor(predicate: () => boolean, timeout = 5000) {
  const deadline = performance.now() + timeout;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error('Experimental spill did not settle');
    await new Promise<void>(done => setImmediate(done));
  }
}

describe('Controlled verified-skip cache safety contract (not default admission)', () => {
  it('keeps the enforcing prototype absent by default and validates explicit prerequisites', () => {
    expect(fixture().inner._verifiedSpillGate).toBeNull();
    expect(() => fixture({ verifiedSpillExperiment: true, disableDisk: true })).toThrow(/requires enabled disk/);
    expect(() => fixture({ verifiedSpillExperiment: true, disableRedis: true })).toThrow(/requires enabled disk/);
    expect(() => fixture({ verifiedSpillExperiment: true, l2WriteMode: 'read-only' })).toThrow(/requires enabled disk/);
  });

  it('enforces only with an explicit flag and records an actual skipped eviction', async () => {
    const f = fixture({ verifiedSpillExperiment: true, l1MaxEntries: 1, l1EvictionWatermark: 1 });
    await f.cache.set('item', 'value', 60, 2);
    const key = `${f.namespace}:item`, local = f.inner.l1.getEntry(key)!;
    // Match the exact original remote deadline, without extending logical lifetime.
    local.expiresAt = Number(f.redis.state.hashes.get(key)!.e);
    await f.redis.expire(key, 120);
    const save = vi.spyOn(f.inner.disk, 'save');
    await f.cache.set('resident', 'resident', 60, 2);
    await waitFor(() => f.inner._verifiedSpillGate!.snapshot().commitAccepted === 1);
    expect(save).not.toHaveBeenCalled();
    expect(f.inner.disk.stats.files).toBe(0);
    expect(f.cache.metrics().disk.verifiedSpillExperiment?.commitAccepted).toBe(1);
    expect(await f.cache.peek('item')).toBe('value');
  });

  it('retains normal disk behavior when an enforcing probe cannot find the fallback', async () => {
    const f = fixture({ verifiedSpillExperiment: true, l1MaxEntries: 1, l1EvictionWatermark: 1 });
    await f.cache.set('item', 'value', 60, 2);
    await f.redis.del(`${f.namespace}:item`);
    await f.cache.set('resident', 'resident', 60, 2);
    await waitFor(() => f.inner.disk.stats.files === 1);
    expect(f.inner._verifiedSpillGate!.snapshot().reasons['missing-envelope']).toBe(1);
    expect(await f.cache.peek('item')).toBe('value');
  });

  it('repeat-only candidate filter avoids decoding and Redis probes for single-hit spills', async () => {
    const f = fixture({ verifiedSpillExperiment: true, verifiedSpillCandidate: 'repeat-only', l1MaxEntries: 1, l1EvictionWatermark: 1 });
    await f.cache.set('item', 'value', 60, 2);
    const key = `${f.namespace}:item`, local = f.inner.l1.getEntry(key)!;
    local.expiresAt = Number(f.redis.state.hashes.get(key)!.e);
    await f.redis.expire(key, 120);
    const evalRedis = vi.spyOn(f.redis, 'eval'), save = vi.spyOn(f.inner.disk, 'save');
    await f.cache.set('resident', 'resident', 60, 2);
    await waitFor(() => f.inner.disk.stats.files === 1);
    expect(evalRedis).not.toHaveBeenCalled();
    expect(f.inner._verifiedSpillGate!.snapshot().checks).toBe(0);
    expect(f.cache.metrics().disk.verifiedSpillExperiment).toMatchObject({ candidate: 'repeat-only', candidateFiltered: 1 });
    expect(save).toHaveBeenCalledOnce();
    expect(f.inner.codec.decode(f.inner.disk.load(key)!.data as Buffer)).toBe('value');
  });

  it('skips an actual disk save through the test hook and reads the matching Redis value', async () => {
    const f = fixture(), key = `${f.namespace}:item`, value = { version: 2 }, e = entry(f, value);
    await backing(f, key, e, value);
    const save = f.inner.disk.save.bind(f.inner.disk);
    const controlledSave = async () => {
      const request = f.inner._prepareVerifiedSpillSkip(key, e, f.inner._getKeyMutationEpoch(key));
      if (request) { const result = await f.gate.verify(request); if (result.kind === 'permit' && result.commit()) return 'skipped'; }
      await save(key, e); return 'stored';
    };
    expect(await controlledSave()).toBe('skipped');
    expect(f.inner.disk.stats.files).toBe(0);
    expect(await f.cache.peek('item')).toEqual(value);
  });

  it('keeps the normal spill path when the remote value/version is not verified', async () => {
    const f = fixture(), key = `${f.namespace}:item`, value = { version: 2 }, e = entry(f, value);
    await backing(f, key, e, { version: 1 });
    const request = f.inner._prepareVerifiedSpillSkip(key, e, f.inner._getKeyMutationEpoch(key))!;
    expect(await f.gate.verify(request)).toEqual({ kind: 'retain', reason: 'value-mismatch' });
    await f.inner.disk.save(key, e);
    expect(f.inner.codec.decode(f.inner.disk.load(key)!.data as Buffer)).toEqual(value);
  });

  it('removes only owned old disk versions before committing a verified skip', async () => {
    const f = fixture(), key = `${f.namespace}:item`, other = `${f.namespace}:other`;
    await f.inner.disk.save(key, entry(f, { version: 1 }, { setAt: Date.now() - 1000 }));
    await f.inner.disk.save(other, entry(f, 'unrelated'));
    const e = entry(f, { version: 2 }); await backing(f, key, e, { version: 2 });
    const request = f.inner._prepareVerifiedSpillSkip(key, e, f.inner._getKeyMutationEpoch(key))!;
    const result = await f.gate.verify(request);
    expect(result.kind === 'permit' && result.commit()).toBe(true);
    expect(f.inner.disk.load(key)).toBeNull();
    expect(f.inner.codec.decode(f.inner.disk.load(other)!.data as Buffer)).toBe('unrelated');
  });

  it('masks locked old files and retains spill when owner cleanup cannot finish', async () => {
    const f = fixture(), key = `${f.namespace}:item`;
    await f.inner.disk.save(key, entry(f, { version: 1 }, { setAt: Date.now() - 1000 }));
    const e = entry(f, { version: 2 }); await backing(f, key, e, { version: 2 });
    const request = f.inner._prepareVerifiedSpillSkip(key, e, f.inner._getKeyMutationEpoch(key))!;
    const result = await f.gate.verify(request);
    const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation(() => { throw Object.assign(new Error('locked'), { code: 'EPERM' }); });
    expect(result.kind === 'permit' && result.commit()).toBe(false);
    expect(f.inner.disk.load(key)).toBeNull();
    unlink.mockRestore();
    await f.inner.disk.save(key, e);
    expect(f.inner.codec.decode(f.inner.disk.load(key)!.data as Buffer)).toEqual({ version: 2 });
  });

  it.each([0, 1])('preserves a replacement disk version with timestamp offset %s while an older proof is pending', async offset => {
    const f = fixture(), key = `${f.namespace}:item`, e = entry(f, 'old');
    await backing(f, key, e, 'old');
    const request = f.inner._prepareVerifiedSpillSkip(key, e, f.inner._getKeyMutationEpoch(key))!;
    const result = await f.gate.verify(request);
    await f.inner.disk.save(key, entry(f, 'new', { setAt: e.setAt! + offset }));
    expect(result.kind === 'permit' && result.commit()).toBe(false);
    expect(f.inner.codec.decode(f.inner.disk.load(key)!.data as Buffer)).toBe('new');
  });

  it('uses the controlled hook on a real L1 eviction, without enabling a default policy', async () => {
    const f = fixture({ l1MaxEntries: 1, l1MaxBytes: 1024 * 1024, l1EvictionWatermark: 1 });
    const save = f.inner.disk.save.bind(f.inner.disk), tasks: Promise<void>[] = [];
    const skips: string[] = [];
    vi.spyOn(f.inner.disk, 'save').mockImplementation((key, e) => {
      const task = (async () => {
        const request = f.inner._prepareVerifiedSpillSkip(key, e, f.inner._getKeyMutationEpoch(key));
        if (request) {
          const result = await f.gate.verify(request);
          if (result.kind === 'permit' && result.commit()) { skips.push(key); return; }
        }
        await save(key, e);
      })();
      tasks.push(task); return task;
    });
    await f.cache.set('first', { value: 'first' }, 60, 2);
    const firstKey = `${f.namespace}:first`;
    f.inner.l1.getEntry(firstKey)!.expiresAt = Number(f.redis.state.hashes.get(firstKey)!.e);
    await f.redis.expire(firstKey, 120);
    await f.cache.set('second', { value: 'second' }, 60, 2);
    await new Promise<void>(done => setImmediate(done));
    await Promise.all(tasks);
    expect(skips).toEqual([`${f.namespace}:first`]);
    expect(f.inner.disk.stats.files).toBe(0);
    expect(await f.cache.peek('first')).toEqual({ value: 'first' });
    await new Promise<void>(done => setImmediate(done));
    await Promise.all(tasks);
  });

  it.each(['exact', 'pattern', 'prefix', 'full'] as const)('cannot commit an old proof across %s invalidation', async mode => {
    const f = fixture(), key = `${f.namespace}:item`, e = entry(f, 'old'); await backing(f, key, e, 'old');
    const request = f.inner._prepareVerifiedSpillSkip(key, e, f.inner._getKeyMutationEpoch(key))!;
    const result = await f.gate.verify(request);
    if (mode === 'exact') await f.cache.delete('item');
    if (mode === 'pattern') await f.cache.delete('item*');
    if (mode === 'prefix') await f.cache.clear('item');
    if (mode === 'full') await f.cache.clear();
    expect(result.kind === 'permit' && result.commit()).toBe(false);
    expect(await f.cache.get('item', async () => 'fresh')).toBe('fresh');
  });

  it('preserves a newer explicit L1 write and its metadata while an old permit exists', async () => {
    const f = fixture(), key = `${f.namespace}:item`, e = entry(f, 'old'); await backing(f, key, e, 'old');
    const request = f.inner._prepareVerifiedSpillSkip(key, e, f.inner._getKeyMutationEpoch(key))!;
    const result = await f.gate.verify(request);
    await f.cache.set('item', 'new', 60, undefined, { tags: ['current'], dependsOn: ['source:*'] });
    expect(result.kind === 'permit' && result.commit()).toBe(false);
    expect(f.inner.keyTags.has(key)).toBe(true); expect(f.inner.keyDependencies.has(key)).toBe(true);
    expect(await f.cache.peek('item')).toBe('new');
  });

  it('refuses read-only/offline/foreign/local-metadata contexts instead of assuming fallback ownership', () => {
    const readonly = fixture({ l2WriteMode: 'read-only' }), offline = fixture({ disableRedis: true });
    for (const f of [readonly, offline]) {
      const key = `${f.namespace}:item`;
      expect(f.inner._prepareVerifiedSpillSkip(key, entry(f, 'v'), f.inner._getKeyMutationEpoch(key))).toBeNull();
    }
    const f = fixture(), key = `${f.namespace}:item`, e = entry(f, 'v'), epoch = f.inner._getKeyMutationEpoch(key);
    expect(f.inner._prepareVerifiedSpillSkip('foreign:item', e, epoch)).toBeNull();
    for (const map of [f.inner.keyTags, f.inner.keyDependencies, f.inner._l1Counters]) {
      map.set(key, {}); expect(f.inner._prepareVerifiedSpillSkip(key, e, epoch)).toBeNull(); map.delete(key);
    }
    f.inner._pendingSpillCount = 1; expect(f.inner._prepareVerifiedSpillSkip(key, e, epoch)).toBeNull(); f.inner._pendingSpillCount = 0;
  });

  it('does not cancel in-flight disk I/O to authorize a skip', async () => {
    const f = fixture(), key = `${f.namespace}:item`;
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(done => { entered = done; }), held = new Promise<void>(done => { release = done; });
    const write = fs.promises.writeFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => { entered(); await held; return write(...args); });
    const e = entry(f, 'v'), pending = f.inner.disk.save(key, e);
    try {
      await started;
      expect(f.inner._prepareVerifiedSpillSkip(key, e, f.inner._getKeyMutationEpoch(key))).toBeNull();
      expect(f.inner.disk.clearForVerifiedSkip(key, e.setAt!)).toBe(false);
    } finally { release(); await pending; }
    expect(f.inner.codec.decode(f.inner.disk.load(key)!.data as Buffer)).toBe('v');
  });

  it('tests demand recovery and a real retained exploration copy after a controlled actual skip', async () => {
    const f = fixture(), model = new SpillShadowExploration();
    const costs = { preparation: { samples: 16, meanMs: 0.1, maxMs: 0.1, lastSampleAgeMs: 0 },
      physicalSave: { samples: 16, meanMs: 2, maxMs: 2, lastSampleAgeMs: 0 }, redisSingleRead: { samples: 16, meanMs: 2, maxMs: 2, lastSampleAgeMs: 0 } };
    const input = { bytes: 100, hits: 1, priority: 2, remainingTtlMs: 60000, redisAvailable: true, memoryPressure: false, writePressure: false };
    for (let index = 0; index < 128; index++) {
      const decision = model.decide(input, costs, [16,16,16], 1000); model.prepared(decision, 100);
      model.outcome(decision, false, true, 1000, 100);
    }
    const decision = model.decide(input, costs, [16,16,16], 1000); model.prepared(decision, 100);
    expect(decision.spill).toBe(false);
    const key = `${f.namespace}:skipped`, e = entry(f, 'fallback'); await backing(f, key, e, 'fallback');
    const request = f.inner._prepareVerifiedSpillSkip(key, e, f.inner._getKeyMutationEpoch(key))!;
    const permit = await f.gate.verify(request);
    expect(permit.kind === 'permit' && permit.commit()).toBe(true); // Actual disk save is omitted in this controlled hook.
    expect(f.inner.disk.load(key)).toBeNull();
    expect(await f.cache.peek('skipped')).toBe('fallback');
    // Advance the bounded proposal ledger to its next exploratory admission.
    for (let index = 2; index <= 31; index++) {
      const skipped = model.decide(input, costs, [16,16,16], 1000); model.prepared(skipped, 100); model.censor(skipped);
    }
    const explored = model.decide(input, costs, [16,16,16], 1000); model.prepared(explored, 100);
    expect(explored.exploratory).toBe(true);
    await f.inner.disk.save(`${f.namespace}:retained`, entry(f, 'exploration-copy'));
    expect(await f.cache.peek('retained')).toBe('exploration-copy');
    model.outcome(explored, true, true, 1001, 100); // This label corresponds to an actual selected disk copy.
    model.observeDemand(decision.cohort, 1002); // Missing-copy intent retires evidence; it is not a disk reuse label.
    model.censor(decision);
    const restored = model.decide(input, costs, [16,16,16], 1003);
    expect(SPILL_EXPLORATION_REASONS[restored.reason]).toBe('reuse-demand-guard');
    const snapshot = model.snapshot(Array(SPILL_EXPLORATION_REASONS.length).fill(0), 1003, costs);
    expect(snapshot.learning.excludedNotSelected).toBe(31); expect(snapshot.observations.skip.reused).toBe(0);
    expect(snapshot.guard).toMatchObject({ explorationAdmits: 1, explorationFinished: 1, pendingExplorations: 0 });
  });
});
