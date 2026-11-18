import { describe, expect, it } from 'vitest';
import { SpillShadowExploration, SPILL_EXPLORATION_REASONS, SPILL_EXPLORATION_SETTINGS } from '../src/spill-shadow-exploration';
import type { ExplorationDecision } from '../src/spill-shadow-exploration';
import type { CalibrationInput } from '../src/spill-shadow-calibration';
import type { SpillShadowCalibrationCosts } from '../src/types';

const input: CalibrationInput = { bytes: 2048, hits: 1, priority: 2, remainingTtlMs: 60000,
  redisAvailable: true, memoryPressure: false, writePressure: false };
function costs(): SpillShadowCalibrationCosts {
  const fresh = (meanMs: number) => ({ samples: 16, meanMs, maxMs: meanMs, lastSampleAgeMs: 0 });
  return { preparation: fresh(0.1), physicalSave: fresh(2), redisSingleRead: fresh(2) };
}
const ever = [16, 16, 16];
const reason = (decision: ExplorationDecision) => SPILL_EXPLORATION_REASONS[decision.reason];
function choose(model: SpillShadowExploration, now = 1000, overrides: Partial<CalibrationInput> = {}): ExplorationDecision {
  const decision = model.decide({ ...input, ...overrides }, costs(), ever, now);
  model.prepared(decision, input.bytes); return decision;
}
function train(model: SpillShadowExploration) {
  for (let index = 0; index < 128; index++) {
    const decision = choose(model);
    expect(decision.spill).toBe(true);
    model.outcome(decision, false, true, 1000, input.bytes);
  }
}
function snapshot(model: SpillShadowExploration, pending: ExplorationDecision[] = [], now = 1000) {
  const open = Array<number>(SPILL_EXPLORATION_REASONS.length).fill(0);
  for (const decision of pending) open[decision.reason]++;
  return model.snapshot(open, now, costs());
}

describe('Diagnostic selected-feedback exploration', () => {
  it('audits oracle reuse for would-skip episodes without training on those hidden labels', () => {
    const model = new SpillShadowExploration(); train(model);
    const decision = choose(model);
    expect(reason(decision)).toBe('cohort-low-reuse');
    model.outcome(decision, true, true, 1001, input.bytes);
    const value = snapshot(model, [], 1001);
    expect(value.observations.skip.reused).toBe(1);
    expect(value.learning).toMatchObject({ excludedNotSelected: 1, cold: { resolvedSamples: 128, recentReused: 0 } });
  });

  it('caps unconfirmed skips and selects a bounded exploration episode before waiting for feedback', () => {
    const model = new SpillShadowExploration(); train(model);
    const pending: ExplorationDecision[] = [];
    for (let index = 0; index < 33; index++) pending.push(choose(model));
    expect(pending.filter(decision => !decision.spill)).toHaveLength(32);
    expect(pending.filter(decision => decision.exploratory)).toHaveLength(1);
    const guarded = choose(model); pending.push(guarded);
    expect(reason(guarded)).toBe('feedback-pending');
    const value = snapshot(model, pending);
    expect(value.guard).toMatchObject({ pendingExplorations: 1, peakPendingExplorations: 1, unconfirmedSkips: { cold: 32 } });
    model.outcome(guarded, false, true, 1001, input.bytes);
    expect(reason(choose(model, 1002))).toBe('cohort-low-reuse');
  });

  it('never selects more than four unresolved exploration episodes', () => {
    const model = new SpillShadowExploration(); train(model);
    const probes: ExplorationDecision[] = [];
    let blocked = false;
    for (let index = 0; index < 400; index++) {
      const decision = choose(model);
      if (reason(decision) === 'exploration-budget-guard') {
        blocked = true; model.outcome(decision, false, true, 1000, input.bytes); break;
      }
      if (decision.exploratory) probes.push(decision);
      else model.outcome(decision, false, true, 1000, input.bytes);
    }
    expect(blocked).toBe(true); expect(probes).toHaveLength(4);
    expect(snapshot(model, probes).guard.peakPendingExplorations).toBe(4);
    for (const probe of probes) model.censor(probe);
    expect(snapshot(model).guard).toMatchObject({ pendingExplorations: 0, explorationFinished: 4 });
  });

  it('limits exploration admissions to eight per second without a timer', () => {
    const model = new SpillShadowExploration(); train(model);
    let blocked = false;
    for (let index = 0; index < 400; index++) {
      const decision = choose(model);
      blocked ||= reason(decision) === 'exploration-budget-guard';
      model.outcome(decision, false, true, 1000, input.bytes);
      if (blocked) break;
    }
    expect(blocked).toBe(true);
    expect(snapshot(model).guard).toMatchObject({ explorationAdmits: 8, rateWindowAdmits: 8, pendingExplorations: 0 });
    for (let index = 0; index < 40; index++) {
      const decision = choose(model, 2000); model.outcome(decision, false, true, 2000, input.bytes);
      if (decision.exploratory) break;
    }
    expect(snapshot(model, [], 2000).guard.rateWindowAdmits).toBe(1);
  });

  it('treats incoming demand as uncertainty, not proven reuse or a learning label', () => {
    const model = new SpillShadowExploration(); train(model);
    model.observeDemand(0, 1001);
    const decision = choose(model, 1002);
    expect(reason(decision)).toBe('reuse-demand-guard');
    const value = snapshot(model, [decision], 1002);
    expect(value.guard.demandSignals).toBe(1);
    expect(value.observations.spill.reused + value.observations.skip.reused).toBe(0);
    expect(value.learning).toMatchObject({ retiredSamples: 128, cold: { resolvedSamples: 0, recentSamples: 0 } });
  });

  it('preserves resource/no-Redis/critical safeguards ahead of demand or exploration guards', () => {
    const model = new SpillShadowExploration(); train(model); model.observeDemand(0, 1000);
    expect(reason(choose(model, 1001, { redisAvailable: false }))).toBe('redis-unavailable');
    expect(reason(choose(model, 1001, { priority: 4, memoryPressure: true }))).toBe('critical');
    expect(reason(choose(model, 1001, { memoryPressure: true }))).toBe('memory-pressure');
    expect(reason(choose(model, 1001, { writePressure: true }))).toBe('write-pressure');
    expect(reason(choose(model, 1001, { remainingTtlMs: 100 }))).toBe('expiring');
  });

  it('does not recycle censored would-skip feedback as a negative outcome', () => {
    const model = new SpillShadowExploration(); train(model);
    const skipped = choose(model); model.censor(skipped);
    const value = snapshot(model);
    expect(value.learning.excludedNotSelected).toBe(1);
    expect(value.learning.excludedCensored).toBe(0);
    expect(value.learning.cold.resolvedSamples).toBe(128);
    expect(value.observations.skip.censored).toBe(1);
  });

  it('returns detached budgets, settings, and reason matrices', () => {
    const model = new SpillShadowExploration(); train(model);
    const value = snapshot(model);
    expect(value.settings).toEqual(SPILL_EXPLORATION_SETTINGS);
    value.settings.maxPending = 1000; value.guard.unconfirmedSkips.cold = 999; value.byReason['cohort-low-reuse'].reused = 999;
    const actual = snapshot(model);
    expect(actual.settings.maxPending).toBe(4); expect(actual.guard.unconfirmedSkips.cold).toBe(0);
    expect(actual.byReason['cohort-low-reuse'].reused).toBe(0);
  });
});
