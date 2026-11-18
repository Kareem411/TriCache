import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DiskTier } from '../src/disk-tier';
import type { DiskSpillObserver } from '../src/disk-tier';
import { CacheCodec } from '../src/codec';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const codec = new CacheCodec(), disks: DiskTier[] = [], directories: string[] = [];
function fixture(observer: DiskSpillObserver, timeoutMs = 5000, threshold = 5) {
  const approved = process.platform === 'win32' && process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(fs.existsSync(approved) ? approved : os.tmpdir(), 'tricache-spill-observer-'));
  directories.push(dir);
  const disk = new DiskTier({ dir, maxBytes: 1024 * 1024, entryMaxBytes: 128 * 1024, logger, codec,
    diskMaxConcurrentWrites: 1, diskMaxPendingWrites: 2, diskWriteTimeoutMs: timeoutMs,
    diskCircuitBreakerThreshold: threshold, spillObserver: observer });
  disks.push(disk);
  return { disk, dir };
}
function entry() {
  const data = codec.encode('payload'), now = Date.now();
  return { data, size: data.length, isCompressed: true, expiresAt: now + 60000, setAt: now, hits: 1, lastAccess: now, priority: 2 };
}
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks();
  for (const disk of disks.splice(0)) disk.close();
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Physical spill diagnostics do not control admission', () => {
  it('emits scalar preparation and committed physical-task timings without payloads or symbol descriptions', async () => {
    const prepared = vi.fn(), settled = vi.fn(), { disk } = fixture({ prepared, settled });
    await disk.save('sensitive:key', entry());
    expect(prepared).toHaveBeenCalledOnce(); expect(settled).toHaveBeenCalledOnce();
    const first = prepared.mock.calls[0][0], last = settled.mock.calls[0][0];
    expect(first).toMatchObject({ key: 'sensitive:key', token: expect.any(Number), bytes: expect.any(Number), preparationMs: expect.any(Number) });
    expect(first).not.toHaveProperty('data'); expect(first).not.toHaveProperty('value');
    expect(last).toMatchObject({ key: 'sensitive:key', token: first.token, outcome: 'stored', physicalMs: expect.any(Number), queueMs: expect.any(Number) });
    expect(last.physicalMs).toBeGreaterThanOrEqual(0); expect(last.queueMs).toBeGreaterThanOrEqual(0);
    expect(codec.decode(disk.load('sensitive:key')!.data as Buffer)).toBe('payload');
  });

  it('does not mistake a caller timeout for physical write completion', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const started = gate(), release = gate(), completed = gate();
    const prepared = vi.fn(), settled = vi.fn((_event: Parameters<DiskSpillObserver['settled']>[0]) => completed.resolve());
    const { disk } = fixture({ prepared, settled }, 10, 99);
    const write = fs.promises.writeFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => { started.resolve(); await release.promise; return write(...args); });
    const pending = disk.save('key', entry());
    try {
      await started.promise; await vi.advanceTimersByTimeAsync(20); await pending;
      expect(prepared).toHaveBeenCalledOnce(); expect(settled).not.toHaveBeenCalled();
      expect(disk.backpressure.getStats().activeWrites).toBe(1);
    } finally { release.resolve(); await completed.promise; await new Promise<void>(done => setImmediate(done)); }
    expect(settled.mock.calls[0][0]).toMatchObject({ outcome: 'stored' });
    expect(disk.backpressure.getStats().activeWrites).toBe(0);
  });

  it('drains physical writes after the caller has timed out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const started = gate(), release = gate(), settled = gate();
    const { disk } = fixture({ prepared() {}, settled: () => settled.resolve() }, 10, 99);
    const write = fs.promises.writeFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
      started.resolve(); await release.promise; return write(...args);
    });
    const pending = disk.save('drain-after-timeout', entry());
    try {
      await started.promise;
      await vi.advanceTimersByTimeAsync(20);
      await pending;
      expect(disk.backpressure.getStats().activeWrites).toBe(1);
      const drained = disk.drain(1000);
      await vi.advanceTimersByTimeAsync(100);
      expect(await Promise.race([drained.then(() => 'drained'), Promise.resolve('waiting')])).toBe('waiting');
      release.resolve();
      expect(await drained).toBe(true);
      await settled.promise;
    } finally { release.resolve(); await settled.promise; }
    expect(disk.backpressure.getStats().activeWrites).toBe(0);
    expect(codec.decode(disk.load('drain-after-timeout')!.data as Buffer)).toBe('payload');
  });

  it('reports a bounded drain timeout without releasing a physical slot', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const started = gate(), release = gate(), settled = gate();
    const { disk } = fixture({ prepared() {}, settled: () => settled.resolve() }, 5000, 99);
    const write = fs.promises.writeFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
      started.resolve(); await release.promise; return write(...args);
    });
    const pending = disk.save('bounded-drain', entry());
    try {
      await started.promise;
      const drained = disk.drain(25);
      await vi.advanceTimersByTimeAsync(26);
      expect(await drained).toBe(false);
      expect(disk.backpressure.getStats().activeWrites).toBe(1);
    } finally { release.resolve(); await pending; await settled.promise; }
    expect(disk.backpressure.getStats().activeWrites).toBe(0);
  });

  it('reports an invalidated late write as obsolete after staging cleanup', async () => {
    const started = gate(), release = gate(), settled = vi.fn();
    const { disk, dir } = fixture({ prepared() {}, settled });
    const write = fs.promises.writeFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => { await write(...args); started.resolve(); await release.promise; });
    const pending = disk.save('key', entry());
    try { await started.promise; disk.invalidate('key'); }
    finally { release.resolve(); await pending; }
    expect(settled.mock.calls[0][0]).toMatchObject({ outcome: 'obsolete' });
    expect(disk.load('key')).toBeNull();
    expect(fs.readdirSync(dir, { recursive: true }).some(file => String(file).endsWith('.tmp'))).toBe(false);
  });

  it('separates failed physical tasks from circuit fast-drops', async () => {
    const prepared = vi.fn(), settled = vi.fn(), { disk } = fixture({ prepared, settled }, 5000, 1);
    vi.spyOn(fs.promises, 'writeFile').mockRejectedValue(Object.assign(new Error('injected failure'), { code: 'EIO' }));
    await disk.save('failed', entry()); await disk.save('circuit-drop', entry());
    expect(prepared).toHaveBeenCalledTimes(2);
    expect(settled.mock.calls.map(([event]) => event.outcome)).toEqual(['failed', 'dropped']);
    expect(settled.mock.calls[1][0].physicalMs).toBeNull();
  });

  it('ignores observer exceptions instead of dropping or corrupting a successful spill', async () => {
    const { disk } = fixture({ prepared() { throw new Error('diagnostic failure'); }, settled() { throw new Error('diagnostic failure'); } });
    await expect(disk.save('key', entry())).resolves.toBeUndefined();
    expect(codec.decode(disk.load('key')!.data as Buffer)).toBe('payload');
    expect(disk.backpressure.getStats().spillsDropped).toBe(0);
  });
});
