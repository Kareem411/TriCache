import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CacheService } from '../../dist/index.js';
import { OriginGate } from './gate.mjs';
import { PLimitControl } from './p-limit-control.mjs';

const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
for (const [name, Gate] of [['prototype', OriginGate], ['p-limit', PLimitControl]]) {
  test(`${name}: caps running work, rejects overflow, and drains in FIFO order`, async () => {
    const gate = new Gate({ concurrency: 1, maxPending: 2, queueWaitMs: 1000 }), first = deferred(), order = [];
    const a = gate.run(() => { order.push('a'); return first.promise; });
    const b = gate.run(async () => { order.push('b'); return 2; });
    const c = gate.run(async () => { order.push('c'); return 3; });
    await assert.rejects(gate.run(() => assert.fail('overflow executed')), { code: 'full' });
    await tick(); assert.deepEqual(order, ['a']); first.resolve(1);
    assert.deepEqual(await Promise.all([a, b, c]), [1, 2, 3]); await tick();
    assert.deepEqual(order, ['a', 'b', 'c']); assert.equal(gate.snapshot().peakActive, 1);
    assert.equal(gate.snapshot().peakPending, 2); assert.equal(gate.snapshot().active, 0); gate.close();
  });
  test(`${name}: expired and cancelled queued operations never execute`, async () => {
    const gate = new Gate({ concurrency: 1, maxPending: 2, queueWaitMs: 25 }), first = deferred(), controller = new AbortController();
    const a = gate.run(() => first.promise);
    const expired = assert.rejects(gate.run(() => assert.fail('expired work executed')), { code: 'expired' });
    const cancelled = assert.rejects(gate.run(() => assert.fail('cancelled work executed'), { signal: controller.signal }), { code: 'aborted' });
    controller.abort(); await Promise.all([expired, cancelled]);
    first.resolve(1); await a; await tick(); assert.equal(gate.snapshot().started, 1); gate.close();
  });
  test(`${name}: caller cancellation cannot release an unsettled origin permit`, async () => {
    const gate = new Gate({ concurrency: 1, maxPending: 1, queueWaitMs: 1000 }), work = deferred(), controller = new AbortController();
    const a = gate.run(() => work.promise, { signal: controller.signal }); await tick(); controller.abort();
    let nextStarted = false; const b = gate.run(async () => { nextStarted = true; });
    await tick(); assert.equal(nextStarted, false); assert.equal(gate.snapshot().active, 1);
    work.resolve(1); await Promise.all([a, b]); await tick(); assert.equal(nextStarted, true); gate.close();
  });
  test(`${name}: task failure releases the permit and close settles queued callers`, async () => {
    const gate = new Gate({ concurrency: 1, maxPending: 1, queueWaitMs: 1000 }), work = deferred();
    await assert.rejects(gate.run(async () => { throw new Error('origin failed'); }), /origin failed/); await tick();
    const running = gate.run(() => work.promise);
    await tick();
    const queued = assert.rejects(gate.run(() => assert.fail('closed work executed')), { code: 'closed' });
    gate.close(); await queued; work.resolve(1); assert.equal(await running, 1); await tick();
    await assert.rejects(gate.run(async () => 2), { code: 'closed' }); assert.equal(gate.snapshot().active, 0);
  });
  test(`${name}: admission follows same-key cache coalescing and preserves mutation fences`, async () => {
    const gate = new Gate({ concurrency: 1, maxPending: 1, queueWaitMs: 1000 });
    const cache = new CacheService({ disableRedis: true, disableDisk: true, oomProtection: false, enableIpc: false,
      logger: { debug() {}, info() {}, warn() {}, error() {} } });
    const work = deferred(); let calls = 0;
    try {
      const reads = Array.from({ length: 32 }, () => cache.get('same', () => gate.run(async () => { calls++; return work.promise; }), 60));
      await tick(); assert.equal(calls, 1); assert.equal(gate.snapshot().started, 1);
      await cache.delete('same'); work.resolve('old'); assert.deepEqual(await Promise.all(reads), Array(32).fill('old'));
      assert.equal(await cache.peek('same'), null);
      await tick(); assert.equal(await cache.get('same', () => gate.run(async () => 'new'), 60), 'new');
    } finally { gate.close(); await cache.destroy(); }
  });
}
test('prototype removes a cancelled queued request immediately', async () => {
  const gate = new OriginGate({ concurrency: 1, maxPending: 1, queueWaitMs: 1000 }), work = deferred(), controller = new AbortController();
  const a = gate.run(() => work.promise);
  const cancelled = assert.rejects(gate.run(async () => 2, { signal: controller.signal }), { code: 'aborted' });
  controller.abort(); await cancelled;
  const next = gate.run(async () => 3); work.resolve(1); assert.deepEqual(await Promise.all([a, next]), [1, 3]); gate.close();
});
test('prototype rejects invalid policy inputs', () => {
  for (const options of [{ concurrency: 0, maxPending: 1, queueWaitMs: 10 }, { concurrency: 1, maxPending: -1, queueWaitMs: 10 },
    { concurrency: 1, maxPending: 1, queueWaitMs: Infinity }]) assert.throws(() => new OriginGate(options), /Invalid/);
});
