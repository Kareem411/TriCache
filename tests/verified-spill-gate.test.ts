import { afterEach, describe, expect, it, vi } from 'vitest';
import { CacheCodec } from '../src/codec';
import { VerifiedSpillGate, stableSpillJson, VERIFIED_SPILL_LIMITS } from '../src/verified-spill-gate';
import type { VerifiedSpillRequest } from '../src/verified-spill-gate';
import type { DiskCacheEntry } from '../src/types';

const codec = new CacheCodec();
const value = { version: 1, data: 'value' };
function entry(overrides: Partial<DiskCacheEntry> = {}): DiskCacheEntry {
  const data = codec.encode(value);
  return { data, size: data.length, isCompressed: true, setAt: 1000, expiresAt: 61000, hits: 1, lastAccess: 1000, priority: 2, ...overrides };
}
function reply(fields: unknown[] = [JSON.stringify(value), '1000', '61000', '{}', false, false, false], ttl: unknown = 120000): unknown {
  return ['hash', fields, ttl];
}
function fixture(read = vi.fn(async () => reply())) {
  let now = 1000, wall = 1000, current = true;
  const commit = vi.fn(() => true);
  const gate = new VerifiedSpillGate({ read, decode: e => codec.decode(e.data as Buffer), now: () => now, wallNow: () => wall });
  const request: VerifiedSpillRequest = { key: 'private:key', entry: entry(), redisAvailable: true, canCommit: () => current, commit };
  return { gate, request, read, commit, clock: (n: number, w = wall) => { now = n; wall = w; }, fence: () => { current = false; } };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('Verified spill safety: conservative value equivalence', () => {
  it('accepts only stable, bounded JSON data without executing getters', () => {
    expect(stableSpillJson(value)).toBe(JSON.stringify(value));
    expect(stableSpillJson([null, true, 's', 1, { nested: [2] }])).toBe('[null,true,"s",1,{"nested":[2]}]');
    const getter = vi.fn(() => 'secret'), object = Object.defineProperty({}, 'get', { enumerable: true, get: getter });
    expect(stableSpillJson(object)).toBeNull(); expect(getter).not.toHaveBeenCalled();
    const alias = {}; const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    for (const item of [undefined, NaN, Infinity, -0, 1n, () => 1, new Date(), new Map(), new Set(), Buffer.from('x'),
      Object.create(null), [alias, alias], cycle, Array(1), { x: undefined }, { [Symbol('key')]: 1 }, 'x'.repeat(5000)]) {
      expect(stableSpillJson(item)).toBeNull();
    }
    let deep: unknown = 1; for (let index = 0; index < 20; index++) deep = { nested: deep };
    expect(stableSpillJson(deep)).toBeNull();
  });

  it('uses decoded packed data, not a mutated entry.value', async () => {
    const f = fixture(); (f.request.entry as DiskCacheEntry & { value?: unknown }).value = { version: 2 };
    const result = await f.gate.verify(f.request);
    expect(result.kind).toBe('permit');
  });
});

describe('Verified spill safety: proof and one-use commit', () => {
  it('requires a current version/expiry/value proof and checks ownership again at commit', async () => {
    const f = fixture(), result = await f.gate.verify(f.request);
    expect(result.kind).toBe('permit');
    if (result.kind !== 'permit') throw new Error('No permit');
    expect(result.commit()).toBe(true); expect(result.commit()).toBe(false); expect(f.commit).toHaveBeenCalledOnce();
    expect(f.gate.snapshot()).toMatchObject({ probes: 1, active: 0, peakActive: 1, commitAccepted: 1, reasons: { confirmed: 1 } });
    expect(JSON.stringify(f.gate.snapshot())).not.toContain('private:key');
    expect(JSON.stringify(f.gate.snapshot())).not.toContain('"data":"value"');
  });

  it('rejects legacy/missing envelopes and malformed replies', async () => {
    for (const response of [['string'], ['none'], {}, ['hash', [], 100000], ['oversized']]) {
      const f = fixture(vi.fn(async () => response));
      const result = await f.gate.verify(f.request);
      expect(result.kind).toBe('retain'); expect(f.commit).not.toHaveBeenCalled();
    }
  });

  it('does not extend lifetime or assume missing/short Redis TTL is equivalent', async () => {
    for (const ttl of [-1, -2, 0, 1000, NaN]) {
      const f = fixture(vi.fn(async () => reply(undefined, ttl)));
      expect(await f.gate.verify(f.request)).toEqual({ kind: 'retain', reason: 'missing-expiry' });
      expect(f.request.entry.expiresAt).toBe(61000);
    }
  });

  it('rejects mismatched values, write versions, hard expiry, and remote metadata', async () => {
    for (const [field, replacement, reason] of [[0, '{"version":2}', 'value-mismatch'], [1, '1001', 'version-mismatch'],
      [2, '62000', 'version-mismatch'], [3, '{"tag":1}', 'metadata-mismatch'], [4, '60000', 'metadata-mismatch'],
      [5, '["tag"]', 'metadata-mismatch'], [6, '["source:*"]', 'metadata-mismatch']] as const) {
      const fields = [JSON.stringify(value), '1000', '61000', '{}', false, false, false] as unknown[]; fields[field] = replacement;
      const f = fixture(vi.fn(async () => reply(fields)));
      expect(await f.gate.verify(f.request)).toEqual({ kind: 'retain', reason });
    }
  });

  it('refuses rich/metadata/critical/oversized local entries before any read', async () => {
    for (const overrides of [{ setAt: undefined }, { priority: 3 }, { staleAt: 50000 }, { tags: ['tag'] },
      { dependsOn: ['source:*'] }, { tagVersions: { tag: 1 } }, { data: Buffer.alloc(5000) }]) {
      const f = fixture(); f.request.entry = entry(overrides);
      expect(await f.gate.verify(f.request)).toEqual({ kind: 'retain', reason: 'unsupported-entry' });
      expect(f.read).not.toHaveBeenCalled();
    }
  });

  it('retains when unavailable, already fenced, or the read fails', async () => {
    const unavailable = fixture(); unavailable.request.redisAvailable = false;
    expect(await unavailable.gate.verify(unavailable.request)).toEqual({ kind: 'retain', reason: 'redis-unavailable' });
    expect(unavailable.read).not.toHaveBeenCalled();
    const fenced = fixture(); fenced.fence();
    expect(await fenced.gate.verify(fenced.request)).toEqual({ kind: 'retain', reason: 'fenced' });
    const failed = fixture(vi.fn(async () => { throw new Error('offline'); }));
    expect(await failed.gate.verify(failed.request)).toEqual({ kind: 'retain', reason: 'read-error' });
  });

  it('rechecks invalidation after a delayed proof and after permit issuance', async () => {
    let resolve!: (value: unknown) => void;
    const f = fixture(vi.fn(() => new Promise<unknown>(done => { resolve = done; })));
    const pending = f.gate.verify(f.request); await Promise.resolve(); f.fence(); resolve(reply());
    expect(await pending).toEqual({ kind: 'retain', reason: 'fenced' });
    const after = fixture(), result = await after.gate.verify(after.request); after.fence();
    expect(result.kind === 'permit' && result.commit()).toBe(false); expect(after.commit).not.toHaveBeenCalled();
  });

  it('denies expired/closed permits and failed owner cleanup without authorizing a skip', async () => {
    for (const change of ['age', 'expiry', 'close', 'cleanup'] as const) {
      const f = fixture(), result = await f.gate.verify(f.request);
      if (change === 'age') f.clock(1101);
      if (change === 'expiry') f.clock(1001, 61000);
      if (change === 'close') f.gate.close();
      if (change === 'cleanup') f.commit.mockImplementation(() => { throw new Error('cleanup failed'); });
      expect(result.kind === 'permit' && result.commit()).toBe(false);
    }
  });
});

describe('Verified spill safety: physical probe reservations', () => {
  it('rejects a late proof even when the event loop has not run the timeout callback', async () => {
    const f = fixture();
    f.read.mockImplementation(async () => { f.clock(1101); return reply(); });
    expect(await f.gate.verify(f.request)).toEqual({ kind: 'retain', reason: 'timeout' });
    expect(f.gate.snapshot()).toMatchObject({ active: 0, reasons: { confirmed: 0 } });
  });

  it('keeps network slots after caller timeout until physical reads settle', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const releases: Array<(reply: unknown) => void> = [];
    const f = fixture(vi.fn(() => new Promise<unknown>(resolve => { releases.push(resolve); })));
    const pending = [f.gate.verify(f.request), f.gate.verify({ ...f.request, key: 'private:other' })];
    try {
      await Promise.resolve(); await vi.advanceTimersByTimeAsync(VERIFIED_SPILL_LIMITS.timeoutMs + 1);
      expect(await Promise.all(pending)).toEqual([{ kind: 'retain', reason: 'timeout' }, { kind: 'retain', reason: 'timeout' }]);
      expect(f.gate.snapshot().active).toBe(2);
      expect(await f.gate.verify({ ...f.request, key: 'third' })).toEqual({ kind: 'retain', reason: 'probe-busy' });
    } finally {
      for (const release of releases) release(reply());
      await new Promise<void>(done => setImmediate(done));
    }
    expect(f.gate.snapshot().active).toBe(0); expect(f.gate.snapshot().reasons.confirmed).toBe(0);
  });

  it('bounds sliding-window read traffic and never replenishes on clock rollback', async () => {
    const f = fixture();
    for (let index = 0; index < 8; index++) expect((await f.gate.verify(f.request)).kind).toBe('permit');
    expect(await f.gate.verify(f.request)).toEqual({ kind: 'retain', reason: 'rate-limit' });
    f.clock(999); expect(await f.gate.verify(f.request)).toEqual({ kind: 'retain', reason: 'rate-limit' });
    f.clock(2000); expect((await f.gate.verify(f.request)).kind).toBe('permit');
    expect(f.gate.snapshot().recentProbes).toBe(1);
  });
});
