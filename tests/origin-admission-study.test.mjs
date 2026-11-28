import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CacheService } from '../dist/index.js';
import { OriginGate } from '../bench/origin-admission/gate.mjs';
import { PLimitControl } from '../bench/origin-admission/p-limit-control.mjs';
import { decide, summarize } from '../bench/origin-admission/report.mjs';
import { profiles, variants } from '../bench/origin-admission/config.mjs';

test('origin screen keeps rejections, incorrect and late responses in the useful-work denominator', () => {
  const sample = { status: 200, elapsedMs: 100, dispatchMs: 1, wrong: false };
  const result = summarize([sample, { ...sample, elapsedMs: 351 }, { ...sample, status: 503, code: 'full', elapsedMs: 1 },
    { ...sample, wrong: true }, { elapsedMs: 6001, dispatchMs: 1, error: 'hard-timeout' }]);
  assert.equal(result.requests, 5); assert.equal(result.useful, 1); assert.equal(result.usefulFraction, 0.2);
  assert.equal(result.lateCorrect, 1); assert.equal(result.wrong, 1); assert.equal(result.allLatencyMs.count, 5);
  assert.equal(result.allLatencyMs.p99, 6001); assert.equal(result.correctLatencyMs.count, 2);
});

function fixture() {
  return profiles.flatMap(profile => variants.flatMap(variant => Array.from({ length: 3 }, (_, repetition) => {
    const healthy = profile.startsWith('healthy');
    return { profile, variant, repetition, reasons: [],
      phases: { stress: { usefulFraction: healthy ? 1 : variant === 'none' ? 0.1 : 0.6 }, recovery: { usefulFraction: 1 } },
      samplesSummary: { usefulFraction: healthy ? 1 : 0.8, allLatencyMs: { p99: 100 } },
      apps: [{ cpu: { user: 100000, system: 0 }, memoryPeak: 60 * 1024 ** 2 }] };
  })));
}

test('overload benefit shared by an established limiter supports a recipe but not custom native code', () => {
  const result = decide(fixture(), false);
  assert.equal(result.decision, 'go-recipe-no-go-native-feature'); assert.equal(result.nativeGo, false);
  assert.equal(result.customerAdoption, 'unmeasured');
});

test('an incomplete or invalid trial prevents a performance go', () => {
  const trials = fixture(); trials[0].reasons.push('Missing samples');
  assert.equal(decide(trials, false).valid, false); assert.equal(decide(trials.slice(1), false).valid, false);
});

test('healthy CPU regression blocks feasibility despite large overload gains', () => {
  const trials = fixture();
  for (const trial of trials) if (trial.variant === 'prototype' && trial.profile === 'healthy-mixed') trial.apps[0].cpu.user *= 2;
  const result = decide(trials, false);
  assert.equal(result.decision, 'no-go-frozen-feasibility-screen');
  assert.equal(result.comparisons.find(row => row.variant === 'prototype').feasible, false);
});

test('smoke observations cannot produce a measured performance decision', () => {
  assert.equal(decide(fixture().filter(trial => trial.repetition === 0), true).decision, 'smoke-only');
});

const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
for (const [name, Gate] of [['prototype', OriginGate], ['p-limit', PLimitControl]]) {
  test(`${name}: a saturated origin gate does not reject a warm cache hit`, async () => {
    const gate = new Gate({ concurrency: 1, maxPending: 0, queueWaitMs: 1000 }), work = deferred();
    const cache = new CacheService({ disableRedis: true, disableDisk: true, oomProtection: false, enableIpc: false,
      logger: { debug() {}, info() {}, warn() {}, error() {} } });
    const busy = gate.run(() => work.promise);
    try {
      await tick(); await cache.set('hot', 'cached', 60);
      assert.equal(await cache.get('hot', () => gate.run(() => assert.fail('hot key reached origin')), 60), 'cached');
      await assert.rejects(cache.get('cold', () => gate.run(() => assert.fail('overflow executed')), 60), { code: 'full' });
    } finally { work.resolve('done'); await busy; gate.close(); await cache.destroy(); }
  });
  test(`${name}: invalidation while an origin call is queued prevents a stale cache commit`, async () => {
    const gate = new Gate({ concurrency: 1, maxPending: 1, queueWaitMs: 1000 }), work = deferred();
    const cache = new CacheService({ disableRedis: true, disableDisk: true, oomProtection: false, enableIpc: false,
      logger: { debug() {}, info() {}, warn() {}, error() {} } });
    const busy = gate.run(() => work.promise);
    try {
      await tick(); const queued = cache.get('item', () => gate.run(async () => 'before-invalidation'), 60);
      await tick(); assert.equal(gate.snapshot().pending, 1); await cache.delete('item');
      work.resolve('done'); await busy; assert.equal(await queued, 'before-invalidation');
      assert.equal(await cache.peek('item'), null);
    } finally { work.resolve('done'); await busy; gate.close(); await cache.destroy(); }
  });
}
