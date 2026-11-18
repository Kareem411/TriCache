import { describe, expect, it } from 'vitest';
import { SpillShadowCalibration, SPILL_CALIBRATION_REASONS, SPILL_CALIBRATION_SETTINGS } from '../src/spill-shadow-calibration';
import type { CalibrationInput } from '../src/spill-shadow-calibration';
import type { SpillShadowCalibrationCosts } from '../src/types';

const input: CalibrationInput = { bytes: 2048, hits: 1, priority: 2, remainingTtlMs: 60000,
  redisAvailable: true, memoryPressure: false, writePressure: false };
function costs(readMs = 2): SpillShadowCalibrationCosts {
  const fresh = (meanMs: number) => ({ samples: 16, meanMs, maxMs: meanMs, lastSampleAgeMs: 0 });
  return { preparation: fresh(0.1), physicalSave: fresh(2), redisSingleRead: fresh(readMs) };
}
const ever = [16, 16, 16];
const reason = (model: SpillShadowCalibration, value = input, cost = costs(), now = 1000, samples = ever) =>
  SPILL_CALIBRATION_REASONS[model.decide(value, cost, samples, now).reason];
function train(model: SpillShadowCalibration, count: number, reused = false, hits = 1, now = 1000) {
  for (let index = 0; index < count; index++) {
    const decision = model.decide({ ...input, hits }, costs(), ever, now);
    model.prepared(decision, input.bytes); model.outcome(decision, reused, true, now, input.bytes);
  }
}
const snapshot = (model: SpillShadowCalibration, now = 1000) => model.snapshot(Array(SPILL_CALIBRATION_REASONS.length).fill(0), now, costs());

describe('Experimental cohort-cost calibration candidate', () => {
  it('retains unknown reuse and keeps cold/repeat cohorts separate', () => {
    const model = new SpillShadowCalibration();
    expect(reason(model)).toBe('insufficient-reuse-evidence');
    train(model, 128);
    expect(reason(model)).toBe('cohort-low-reuse');
    expect(reason(model, { ...input, hits: 2 })).toBe('insufficient-reuse-evidence');
    train(model, 128, true, 2);
    expect(reason(model, { ...input, hits: 2 })).toBe('cohort-has-reuse');
  });

  it('does not treat one recent sample plus stale history as fresh cost evidence', () => {
    const model = new SpillShadowCalibration(); train(model, 128);
    const sparse = costs(); sparse.redisSingleRead.samples = 1;
    expect(reason(model, input, sparse)).toBe('stale-cost-samples');
    const stale = costs(); stale.physicalSave.lastSampleAgeMs = 2501;
    expect(reason(model, input, stale)).toBe('stale-cost-samples');
    expect(reason(model, input, costs(), 1000, [1, 16, 16])).toBe('insufficient-cost-samples');
  });

  it('ages out old reuse evidence and retires learning on bulk invalidation', () => {
    const model = new SpillShadowCalibration(); train(model, 128, false, 1, 1000);
    expect(reason(model, input, costs(), 31001)).toBe('insufficient-reuse-evidence');
    model.resetLearning();
    expect(reason(model)).toBe('insufficient-reuse-evidence');
    expect(snapshot(model).learning).toMatchObject({ cold: { resolvedSamples: 0, recentSamples: 0 }, retiredSamples: 128 });
  });

  it('uses at most one avoided read and retains when even rare reuse could repay the write', () => {
    const model = new SpillShadowCalibration(); train(model, 128);
    expect(reason(model, input, costs(1000))).toBe('cost-not-justified');
    expect(reason(model, input, costs(1))).toBe('cohort-low-reuse');
  });

  it('reacts conservatively when a low-reuse cohort starts getting reused', () => {
    const model = new SpillShadowCalibration(); train(model, 256);
    expect(reason(model)).toBe('cohort-low-reuse');
    train(model, 1, true); expect(reason(model)).toBe('cohort-low-reuse');
    train(model, 1, true); expect(reason(model)).toBe('cohort-has-reuse');
  });

  it('makes delayed reuse feedback visible instead of claiming instant adaptation', () => {
    const model = new SpillShadowCalibration(); train(model, 256);
    const pending = [];
    for (let index = 0; index < 64; index++) {
      const decision = model.decide(input, costs(), ever, 1000 + index);
      expect(SPILL_CALIBRATION_REASONS[decision.reason]).toBe('cohort-low-reuse');
      model.prepared(decision, input.bytes); pending.push(decision);
    }
    const open = Array<number>(SPILL_CALIBRATION_REASONS.length).fill(0);
    open[SPILL_CALIBRATION_REASONS.indexOf('cohort-low-reuse')] = pending.length;
    expect(model.snapshot(open, 1064, costs()).byReason['cohort-low-reuse'].open).toBe(64);
    // The underlying shadow cache still writes, so labels can arrive later.
    // An enforcing policy would need exploration to recover this feedback.
    for (const decision of pending) model.outcome(decision, true, true, 2000, input.bytes);
    expect(snapshot(model, 2000).byReason['cohort-low-reuse'].reused).toBe(64);
    expect(reason(model, input, costs(), 2001)).toBe('cohort-has-reuse');
  });

  it('does not train on censored, partial-window, or unmodelled-size outcomes', () => {
    const model = new SpillShadowCalibration(), decision = model.decide(input, costs(), ever, 1000);
    model.prepared(decision, 2048); model.censor(decision);
    model.prepared(decision, 2048); model.outcome(decision, false, false, 1000, 2048);
    model.prepared(decision, 10000); model.outcome(decision, false, true, 1000, 10000);
    expect(snapshot(model).learning).toMatchObject({ excludedCensored: 1, excludedPartialWindow: 1, excludedUnmodelledSize: 1,
      cold: { resolvedSamples: 0 } });
    expect(reason(model)).toBe('insufficient-reuse-evidence');
  });

  it('bounds rolling history and reports exact reasons rather than per-key predictions', () => {
    const model = new SpillShadowCalibration(); train(model, 1000);
    const value = snapshot(model);
    expect(value.learning.cold).toMatchObject({ resolvedSamples: 1000, recentSamples: 256, recentReused: 0 });
    expect(value.settings).toEqual(SPILL_CALIBRATION_SETTINGS);
    expect(value.byReason['insufficient-reuse-evidence'].prepared).toBe(128);
    expect(value.byReason['cohort-low-reuse'].prepared).toBe(872);
    expect(value.tracked).toBe(0);
  });

  it('preserves no-Redis/critical safeguards and separates resource safety from reuse', () => {
    const model = new SpillShadowCalibration();
    expect(reason(model, { ...input, redisAvailable: false, memoryPressure: true })).toBe('redis-unavailable');
    expect(reason(model, { ...input, priority: 4, memoryPressure: true })).toBe('critical');
    expect(reason(model, { ...input, memoryPressure: true })).toBe('memory-pressure');
    expect(reason(model, { ...input, writePressure: true })).toBe('write-pressure');
    expect(reason(model, { ...input, remainingTtlMs: 100 })).toBe('expiring');
    expect(reason(model, { ...input, bytes: 4097 })).toBe('unmodelled-size');
  });

  it('does not manufacture evidence from malformed or future-dated costs', () => {
    const model = new SpillShadowCalibration(); train(model, 128);
    for (const field of ['meanMs', 'maxMs', 'lastSampleAgeMs', 'samples'] as const) {
      const invalid = costs(); invalid.redisSingleRead[field] = NaN;
      expect(reason(model, input, invalid)).toBe('stale-cost-samples');
    }
    const future = costs(); future.redisSingleRead.lastSampleAgeMs = -1;
    expect(reason(model, input, future)).toBe('stale-cost-samples');
  });

  it('returns detached reason/learning/cost snapshots', () => {
    const model = new SpillShadowCalibration(); train(model, 128);
    const value = snapshot(model);
    value.settings.maxEntryBytes = 1000000;
    value.byReason['cohort-low-reuse'].prepared = 999;
    value.learning.cold.recentSamples = 999;
    value.costs.physicalSave.samples = 999;
    expect(snapshot(model).settings.maxEntryBytes).toBe(4096);
    expect(snapshot(model).byReason['cohort-low-reuse'].prepared).toBe(0);
    expect(snapshot(model).learning.cold.recentSamples).toBe(128);
    expect(reason(model)).toBe('cohort-low-reuse');
  });
});
