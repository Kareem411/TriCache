import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Redis } from 'ioredis';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CacheService } from '../../src/cache-service.js';
import type { CacheCodec } from '../../src/codec.js';
import type { DiskTier } from '../../src/disk-tier.js';
import type { SmartMemoryCache } from '../../src/smart-memory-cache.js';
import type { DiskCacheEntry } from '../../src/types.js';
import { VerifiedSpillGate, VERIFIED_SPILL_FALLBACK_LUA } from '../../src/verified-spill-gate.js';
import type { VerifiedSpillRequest } from '../../src/verified-spill-gate.js';

// Never borrow TEST_REDIS_URL: FLUSHDB, CONFIG SET and container stop are destructive.
const container = process.env.TEST_SPILL_FAILURE_CONTAINER ?? '';
const url = process.env.TEST_SPILL_FAILURE_URL ?? '';
const artifacts = process.env.TEST_SPILL_FAILURE_ARTIFACTS ?? '';
if (!/^tricache-spill-failure-[a-f0-9-]{36}$/.test(container) || !/^redis:\/\/127\.0\.0\.1:\d+$/.test(url) || !artifacts) {
  throw new Error('Use pnpm test:spill-failures; a runner-owned disposable Redis is required');
}
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const exec = promisify(execFile);
const clients: Redis[] = [];
const evidence: unknown[] = [];
interface Internals {
  disk: DiskTier; l1: SmartMemoryCache; codec: CacheCodec; _pendingSpillCount: number; _destroyed: boolean;
  _getKeyMutationEpoch(key: string): string;
  _prepareVerifiedSpillSkip(key: string, entry: DiskCacheEntry, epoch: string): VerifiedSpillRequest | null;
}
interface Hooks {
  beforeRead?(): Promise<void>;
  afterSnapshot?(): Promise<void>;
  afterPermit?(): Promise<void>;
}
type Event = { outcome: 'skipped' | 'retained' | 'obsolete'; reason: string };
interface Fixture {
  cache: CacheService; inner: Internals; redis: Redis; namespace: string; dir: string; gate: VerifiedSpillGate;
  events: Event[]; drain(): Promise<void>; spy: { mockRestore(): void }; key: string;
}
const fixtures: Fixture[] = [];
let admin: Redis;

async function client(): Promise<Redis> {
  const redis = new Redis(url, { lazyConnect: true, commandTimeout: 500, connectTimeout: 1000,
    enableOfflineQueue: false, maxRetriesPerRequest: 0, retryStrategy: () => null });
  redis.on('error', () => {});
  clients.push(redis);
  await redis.connect();
  return redis;
}
async function fixture(enforce = true, hooks: Hooks = {}, production = false): Promise<Fixture> {
  const root = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(root, 'tricache-spill-fault-'));
  const namespace = `fault-${randomUUID()}`, redis = await client();
  const cache = new CacheService({ namespace, redisClient: redis, disableRedis: false, disableDisk: false,
    tagStrategy: 'generational', invalidationBackplane: false, oomProtection: false, compression: 'none', logger,
    diskCacheDir: dir, snapshotPath: path.join(dir, 'snapshot'), l1MaxEntries: 1, l1MaxBytes: 1024 * 1024,
    l1EvictionWatermark: 1, diskLatencyWatchdog: false, diskWriteTimeoutMs: 5000,
    verifiedSpillExperiment: production });
  const inner = cache as unknown as Internals;
  const events: Event[] = [], tasks: Promise<void>[] = [];
  const gate = new VerifiedSpillGate({
    read: async key => {
      await hooks.beforeRead?.();
      const reply = await redis.eval(VERIFIED_SPILL_FALLBACK_LUA, 1, key);
      await hooks.afterSnapshot?.();
      return reply;
    },
    decode: e => e.isCompressed ? inner.codec.decode(e.data as Buffer) : JSON.parse(e.data as string),
  });
  const save = inner.disk.save.bind(inner.disk);
  const spy = vi.spyOn(inner.disk, 'save').mockImplementation((key, entry) => {
    if (production) {
      const task = save(key, entry); tasks.push(task); return task;
    }
    const epoch = inner._getKeyMutationEpoch(key), revision = inner.disk.verifiedSkipRevision;
    const task = (async () => {
      let reason = enforce ? 'no-context' : 'control';
      if (enforce) {
        const request = inner._prepareVerifiedSpillSkip(key, entry, epoch);
        if (request) {
          const result = await gate.verify(request);
          reason = result.reason;
          if (result.kind === 'permit') {
            await hooks.afterPermit?.();
            if (result.commit()) { events.push({ outcome: 'skipped', reason }); return; }
            reason = 'commit-denied';
          }
        }
      }
      // Retain is not permission to resurrect an invalidated spill after async work.
      if (inner._destroyed || inner._getKeyMutationEpoch(key) !== epoch || inner.l1.getEntry(key) ||
          inner.disk.verifiedSkipRevision !== revision) {
        events.push({ outcome: 'obsolete', reason }); return;
      }
      await save(key, entry);
      events.push({ outcome: 'retained', reason });
    })();
    tasks.push(task);
    // Attach a handler immediately: disk.save is normally fire-and-forget.
    void task.catch(() => {});
    return task;
  });
  const drain = async () => {
    const deadline = performance.now() + 5000;
    do {
      await new Promise<void>(done => setImmediate(done));
      await Promise.all(tasks);
      if (performance.now() > deadline) throw new Error('Physical spill work failed to drain');
    } while (inner._pendingSpillCount || inner.disk.backpressure.getStats().activeWrites || inner.disk.backpressure.getStats().pendingWrites);
  };
  const f = { cache, inner, redis, namespace, dir, gate, events, drain, spy, key: `${namespace}:item` };
  fixtures.push(f);
  return f;
}
async function evict(f: Awaited<ReturnType<typeof fixture>>, ttlSeconds = 60) {
  const expiry = await eligibleItem(f, ttlSeconds);
  await f.cache.set('resident', { version: 99 }, 60, 2);
  await f.drain();
  expect(f.inner.l1.getEntry(f.key)).toBeUndefined();
  return expiry;
}
async function eligibleItem(f: Fixture, ttlSeconds = 60) {
  await f.cache.set('item', { version: 1 }, ttlSeconds, 2);
  const expiry = Number(await admin.hget(f.key, 'e'));
  const local = f.inner.l1.getEntry(f.key)!;
  // Controlled eligible fixture: cap, never extend, the L1 deadline to its
  // original remote deadline. Production's conservative mismatch rule is intact.
  const adjustmentMs = local.expiresAt - expiry;
  expect(adjustmentMs).toBeGreaterThanOrEqual(0);
  local.expiresAt = Math.min(local.expiresAt, expiry);
  // Keep physical TTL padding explicit; the encoded hard deadline is unchanged.
  // It also avoids a transport millisecond consuming the gate's TTL proof.
  await admin.pexpire(f.key, Math.max(1, expiry - Date.now() + 1000));
  evidence.push({ fixture: 'original-expiry-cap', adjustmentMs });
  return expiry;
}
function assertSkipped(f: Awaited<ReturnType<typeof fixture>>) {
  expect(f.events).toEqual([{ outcome: 'skipped', reason: 'confirmed' }]);
  expect(f.inner.disk.stats.files).toBe(0);
  expect(f.inner.disk.load(f.key)).toBeNull();
}
function infoNumber(info: string, name: string): number {
  const value = new RegExp(`^${name}:(\\d+)`, 'm').exec(info);
  if (!value) throw new Error(`Missing Redis INFO field: ${name}`);
  return Number(value[1]);
}
async function waitFor(predicate: () => boolean | Promise<boolean>, timeout = 3000) {
  const deadline = performance.now() + timeout;
  while (!await predicate()) {
    if (performance.now() > deadline) throw new Error('Fault was not observed before deadline');
    await new Promise(done => setTimeout(done, 10));
  }
}

beforeAll(async () => { admin = await client(); });
beforeEach(async () => {
  await admin.config('SET', 'maxmemory', '48mb');
  await admin.config('SET', 'maxmemory-policy', 'allkeys-lru');
  await admin.flushdb();
});
afterEach(async () => {
  const current = fixtures.splice(0);
  try {
    for (const f of current) await f.drain();
    evidence.push({ scenario: expect.getState().currentTestName,
      fixtures: current.map(f => ({ events: f.events, gate: f.gate.snapshot(), disk: f.inner.disk.stats, cache: f.cache.metrics() })) });
  } finally {
    for (const f of current) {
      f.gate.close(); f.spy.mockRestore();
      await f.cache.destroy();
      fs.rmSync(f.dir, { recursive: true, force: true });
    }
    fs.writeFileSync(path.join(artifacts, 'evidence.json'), JSON.stringify({ contract: 'verified-spill-failure-v1', scenarios: evidence }, null, 2));
  }
});
afterAll(() => { for (const redis of clients) redis.disconnect(); });

describe.sequential('Docker actual skipping — failure contract v1', () => {
  it('runs the real CacheService eviction path with the explicit experiment flag', async () => {
    const f = await fixture(false, {}, true);
    await eligibleItem(f);
    await f.cache.set('resident', { version: 99 }, 60, 2);
    await f.drain();
    await waitFor(() => {
      const gate = f.cache.metrics().disk.verifiedSpillExperiment;
      return gate?.checks === 1 && gate.active === 0;
    });
    expect(f.inner.disk.stats.files).toBe(0);
    expect(f.cache.metrics().disk.verifiedSpillExperiment).toMatchObject({ checks: 1, probes: 1, commitAccepted: 1 });
    expect(await f.cache.peek('item')).toEqual({ version: 1 });
  });

  it('omits a real eviction save and serves the confirmed Redis copy without calling the origin', async () => {
    const f = await fixture();
    await evict(f); assertSkipped(f);
    const origin = vi.fn(async () => ({ version: 2 }));
    expect(await f.cache.get('item', origin)).toEqual({ version: 1 });
    expect(origin).not.toHaveBeenCalled();
  });

  it('retains a physical disk copy when Redis disappears before the proof', async () => {
    const f = await fixture();
    await eligibleItem(f);
    expect(await admin.del(f.key)).toBe(1);
    await f.cache.set('resident', 'resident', 60, 2); await f.drain();
    expect(f.events).toEqual([{ outcome: 'retained', reason: 'missing-envelope' }]);
    expect(f.inner.disk.stats.files).toBe(1);
    const origin = vi.fn(async () => ({ version: 2 }));
    expect(await f.cache.get('item', origin)).toEqual({ version: 1 });
    expect(origin).not.toHaveBeenCalled();
  });

  it('retains rather than weakening the proof when local and remote hard deadlines differ by 1ms', async () => {
    const f = await fixture();
    const expiry = await eligibleItem(f);
    f.inner.l1.getEntry(f.key)!.expiresAt = expiry + 1;
    await f.cache.set('resident', 'resident', 60, 2); await f.drain();
    expect(f.events).toEqual([{ outcome: 'retained', reason: 'version-mismatch' }]);
    expect(f.inner.disk.stats.files).toBe(1);
  });

  it('retains on a real Redis command pause and reserves the physical probe until its late response', async () => {
    const f = await fixture(true, { beforeRead: async () => {
      expect(await admin.call('CLIENT', 'PAUSE', '300', 'ALL')).toBe('OK');
    } });
    await evict(f);
    expect(f.events).toEqual([{ outcome: 'retained', reason: 'timeout' }]);
    expect(f.inner.disk.stats.files).toBe(1);
    expect(f.gate.snapshot().active).toBe(1);
    await waitFor(() => f.gate.snapshot().active === 0);
    expect(f.gate.snapshot().commitAccepted).toBe(0);
    evidence.push({ fault: 'client-pause', durationMs: 300, retained: true, lateProbeReleased: true });
  });

  it('discloses Redis loss between snapshot and commit as a cache miss, not a residency guarantee', async () => {
    let f!: Awaited<ReturnType<typeof fixture>>;
    f = await fixture(true, { afterPermit: async () => { expect(await admin.del(f.key)).toBe(1); } });
    await evict(f); assertSkipped(f);
    expect(await admin.exists(f.key)).toBe(0);
    expect(await f.cache.peek('item')).toBeNull();
    const origin = vi.fn(async () => ({ version: 2 }));
    expect(await f.cache.get('item', origin)).toEqual({ version: 2 });
    expect(origin).toHaveBeenCalledOnce();
  });

  it('recovers after actual allkeys-lru eviction and coalesces the resulting origin demand', async () => {
    const f = await fixture(); await evict(f); assertSkipped(f);
    const before = infoNumber(await admin.info('stats'), 'evicted_keys');
    // Lower only this disposable server's quota; use real Redis eviction, not DEL.
    const used = infoNumber(await admin.info('memory'), 'used_memory');
    await admin.config('SET', 'maxmemory', String(used + 256 * 1024));
    for (let index = 0; index < 512 && await admin.exists(f.key); index++) {
      await admin.set(`pressure:${index}`, 'x'.repeat(32768));
    }
    expect(await admin.exists(f.key)).toBe(0);
    const evicted = infoNumber(await admin.info('stats'), 'evicted_keys') - before;
    expect(evicted).toBeGreaterThan(0);
    evidence.push({ fault: 'allkeys-lru', evictedKeys: evicted, targetMissing: true });
    await admin.config('SET', 'maxmemory', '48mb');
    const origin = vi.fn(async () => {
      await new Promise(done => setTimeout(done, 20));
      return { version: 2 };
    });
    expect(await Promise.all(Array.from({ length: 8 }, () => f.cache.get('item', origin)))).toEqual(Array(8).fill({ version: 2 }));
    expect(origin).toHaveBeenCalledOnce();
  });

  it('honors encoded hard expiry even while the physical Redis key still exists after skipping', async () => {
    const f = await fixture();
    const expiresAt = await eligibleItem(f, 1);
    await admin.pexpire(f.key, 60000);
    await f.cache.set('resident', 'resident', 60, 2); await f.drain(); assertSkipped(f);
    await waitFor(() => Date.now() >= expiresAt);
    expect(await admin.exists(f.key)).toBe(1);
    expect(await f.cache.peek('item')).toBeNull();
    const origin = vi.fn(async () => ({ version: 2 }));
    expect(await f.cache.get('item', origin)).toEqual({ version: 2 });
    expect(origin).toHaveBeenCalledOnce();
  });

  it.each(['exact', 'pattern', 'full'] as const)('discards obsolete spill work when %s invalidation races with a real proof', async mode => {
    let f!: Awaited<ReturnType<typeof fixture>>;
    f = await fixture(true, { afterSnapshot: async () => {
      if (mode === 'exact') await f.cache.delete('item');
      if (mode === 'pattern') await f.cache.delete('item*');
      if (mode === 'full') await f.cache.clear();
    } });
    await evict(f);
    expect(f.events).toEqual([{ outcome: 'obsolete', reason: 'fenced' }]);
    expect(f.gate.snapshot().commitAccepted).toBe(0);
    expect(f.inner.disk.load(f.key)).toBeNull();
    expect(await admin.exists(f.key)).toBe(0);
    expect(await f.cache.get('item', async () => ({ version: 2 }))).toEqual({ version: 2 });
  });

  it('propagates origin failure after a skipped copy is lost instead of resurrecting its value', async () => {
    const f = await fixture(); await evict(f); assertSkipped(f);
    expect(await admin.del(f.key)).toBe(1);
    const error = new Error('controlled origin unavailable'), origin = vi.fn(async () => { throw error; });
    await expect(f.cache.get('item', origin)).rejects.toBe(error);
    expect(origin).toHaveBeenCalledOnce();
    expect(await f.cache.peek('item')).toBeNull();
    expect(f.inner.disk.load(f.key)).toBeNull();
  });

  // Last: stopping Redis is an observed outage for all three independent fixtures.
  it('shows retained-disk resilience versus actual skipping, and retains new spills when Redis is down', async () => {
    const skipped = await fixture(), retained = await fixture(false), beforeProof = await fixture();
    await evict(skipped); assertSkipped(skipped);
    await evict(retained);
    expect(retained.events).toEqual([{ outcome: 'retained', reason: 'control' }]);
    expect(retained.inner.disk.stats.files).toBe(1);
    await eligibleItem(beforeProof);
    await exec('docker', ['stop', '--time', '1', container], { timeout: 10000 });
    await expect(admin.ping()).rejects.toThrow();
    evidence.push({ fault: 'container-stopped', pingRejected: true });
    await beforeProof.cache.set('resident', 'resident', 60, 2); await beforeProof.drain();
    expect(beforeProof.events).toEqual([{ outcome: 'retained', reason: 'read-error' }]);
    expect(beforeProof.inner.disk.stats.files).toBe(1);
    const skippedOrigin = vi.fn(async () => ({ version: 2 })), retainedOrigin = vi.fn(async () => ({ version: 2 }));
    expect(await skipped.cache.peek('item')).toBeNull();
    expect(await skipped.cache.get('item', skippedOrigin)).toEqual({ version: 2 });
    expect(await retained.cache.get('item', retainedOrigin)).toEqual({ version: 1 });
    expect(await beforeProof.cache.get('item', retainedOrigin)).toEqual({ version: 1 });
    expect(skippedOrigin).toHaveBeenCalledOnce(); expect(retainedOrigin).not.toHaveBeenCalled();
  });
});
