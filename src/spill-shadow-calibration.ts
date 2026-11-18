import type {
  SpillCalibrationReason, SpillShadowCalibrationMetrics, SpillShadowCalibrationCosts, SpillShadowReasonOutcome,
} from './types.js';

/** Frozen before held-out experiments; these are conservative heuristics, not confidence bounds. */
export const SPILL_CALIBRATION_SETTINGS = Object.freeze({
  maxEntryBytes: 4096, minReuseObservations: 128, reuseWindowSamples: 256, maxReuseAgeMs: 30000,
  maxSmoothedReuseFraction: 0.01, minCostSamples: 16, maxCostAgeMs: 2500,
});
export const SPILL_CALIBRATION_REASONS: readonly SpillCalibrationReason[] = [
  'redis-unavailable', 'critical', 'memory-pressure', 'write-pressure', 'expiring', 'unmodelled-size',
  'insufficient-reuse-evidence', 'cohort-has-reuse', 'insufficient-cost-samples', 'stale-cost-samples',
  'cost-not-justified', 'cohort-low-reuse',
];

export function calibrationProposal(reason: SpillCalibrationReason): 'spill' | 'skip' {
  return reason === 'memory-pressure' || reason === 'write-pressure' || reason === 'expiring' || reason === 'cohort-low-reuse' ? 'skip' : 'spill';
}

class ReuseWindow {
  private readonly reused = new Uint8Array(SPILL_CALIBRATION_SETTINGS.reuseWindowSamples);
  private readonly times = new Float64Array(SPILL_CALIBRATION_SETTINGS.reuseWindowSamples);
  private index = 0;
  count = 0;
  record(reused: boolean, now: number): void {
    if (!Number.isFinite(now)) return;
    const slot = this.index++ & (SPILL_CALIBRATION_SETTINGS.reuseWindowSamples - 1);
    this.reused[slot] = Number(reused); this.times[slot] = now; this.count++;
  }
  snapshot(now: number) {
    let recentSamples = 0, recentReused = 0;
    for (let index = 0; index < Math.min(this.count, this.times.length); index++) {
      const age = now - this.times[index];
      if (age >= 0 && age <= SPILL_CALIBRATION_SETTINGS.maxReuseAgeMs) { recentSamples++; recentReused += this.reused[index]; }
    }
    return { resolvedSamples: this.count, recentSamples, recentReused,
      smoothedReuseFraction: recentSamples ? (recentReused + 1) / (recentSamples + 2) : null };
  }
  reset(): number {
    const count = this.count;
    this.count = 0; this.index = 0; this.reused.fill(0); this.times.fill(0);
    return count;
  }
}

export interface CalibrationInput {
  bytes: number;
  hits: number;
  priority: number;
  remainingTtlMs: number;
  redisAvailable: boolean;
  memoryPressure: boolean;
  writePressure: boolean;
}
export interface CalibrationDecision { spill: boolean; reason: number; cohort: 0 | 1 }
type Outcome = { reused: number; noObservedReuseWithinWindow: number; censored: number };

/** Fixed two-cohort history only. It receives no keys, values, namespaces, or workload labels. */
export class SpillShadowCalibration {
  private readonly windows = [new ReuseWindow(), new ReuseWindow()];
  private readonly proposals = { spill: 0, skip: 0, spillBytes: 0, skipBytes: 0,
    reasons: Object.fromEntries(SPILL_CALIBRATION_REASONS.map(reason => [reason, 0])) as Record<SpillCalibrationReason, number> };
  private readonly observations = {
    spill: { reused: 0, noObservedReuseWithinWindow: 0, censored: 0 },
    skip: { reused: 0, noObservedReuseWithinWindow: 0, censored: 0 },
  };
  private readonly outcomes = Object.fromEntries(SPILL_CALIBRATION_REASONS.map(reason => [reason,
    { reused: 0, noObservedReuseWithinWindow: 0, censored: 0 }])) as Record<SpillCalibrationReason, Outcome>;
  private excludedCensored = 0;
  private excludedPartialWindow = 0;
  private excludedUnmodelledSize = 0;
  private retiredSamples = 0;

  decide(input: CalibrationInput, costs: SpillShadowCalibrationCosts, everCostSamples: readonly number[], now: number): CalibrationDecision {
    const cohort: 0 | 1 = Number.isFinite(input.hits) && input.hits > 1 ? 1 : 0;
    const result = (reason: SpillCalibrationReason): CalibrationDecision => ({ spill: calibrationProposal(reason) === 'spill',
      reason: SPILL_CALIBRATION_REASONS.indexOf(reason), cohort });
    if (!input.redisAvailable) return result('redis-unavailable');
    if (input.priority === 4) return result('critical');
    if (input.memoryPressure) return result('memory-pressure');
    if (input.writePressure) return result('write-pressure');
    if (input.remainingTtlMs <= 100) return result('expiring');
    if (!Number.isFinite(input.bytes) || input.bytes <= 0 || input.bytes > SPILL_CALIBRATION_SETTINGS.maxEntryBytes) return result('unmodelled-size');
    const evidence = this.windows[cohort].snapshot(now);
    if (evidence.recentSamples < SPILL_CALIBRATION_SETTINGS.minReuseObservations) return result('insufficient-reuse-evidence');
    if (evidence.smoothedReuseFraction! > SPILL_CALIBRATION_SETTINGS.maxSmoothedReuseFraction) return result('cohort-has-reuse');
    if (everCostSamples.length !== 3 || everCostSamples.some(count => !Number.isFinite(count) || count < SPILL_CALIBRATION_SETTINGS.minCostSamples)) return result('insufficient-cost-samples');
    if (Object.values(costs).some(cost => !Number.isInteger(cost.samples) || cost.samples < SPILL_CALIBRATION_SETTINGS.minCostSamples || cost.meanMs === null ||
        cost.maxMs === null || !Number.isFinite(cost.meanMs) || !Number.isFinite(cost.maxMs) || cost.meanMs < 0 || cost.maxMs < cost.meanMs ||
        cost.lastSampleAgeMs === null || !Number.isFinite(cost.lastSampleAgeMs) || cost.lastSampleAgeMs < 0 ||
        cost.lastSampleAgeMs > SPILL_CALIBRATION_SETTINGS.maxCostAgeMs)) return result('stale-cost-samples');
    // A spill file is consumed at first promotion: at most ONE avoided remote read per episode.
    // Maximum recent passive Redis-attempt time is a heuristic ceiling, not a future-latency bound.
    const benefit = evidence.smoothedReuseFraction! * costs.redisSingleRead.maxMs!;
    const cost = costs.preparation.meanMs! + costs.physicalSave.meanMs!;
    return cost > 0 && benefit < cost ? result('cohort-low-reuse') : result('cost-not-justified');
  }

  prepared(decision: CalibrationDecision, bytes: number): void {
    const cohort = decision.spill ? 'spill' : 'skip', reason = SPILL_CALIBRATION_REASONS[decision.reason];
    this.proposals[cohort]++; this.proposals[decision.spill ? 'spillBytes' : 'skipBytes'] += bytes;
    this.proposals.reasons[reason]++;
  }

  outcome(decision: CalibrationDecision, reused: boolean, fullWindow: boolean, now: number, bytes: number): void {
    const field = reused ? 'reused' : 'noObservedReuseWithinWindow';
    this.observations[decision.spill ? 'spill' : 'skip'][field]++;
    this.outcomes[SPILL_CALIBRATION_REASONS[decision.reason]][field]++;
    this.learn(decision.cohort, reused, fullWindow, now, bytes);
  }

  censor(decision: CalibrationDecision): void {
    this.observations[decision.spill ? 'spill' : 'skip'].censored++;
    this.outcomes[SPILL_CALIBRATION_REASONS[decision.reason]].censored++;
    this.censorLearning();
  }

  /** Internal reuse by diagnostic variants; v1's outcome/censor path remains unchanged. */
  learn(cohort: 0 | 1, reused: boolean, fullWindow: boolean, now: number, bytes: number): void {
    if (!Number.isFinite(bytes) || bytes <= 0 || bytes > SPILL_CALIBRATION_SETTINGS.maxEntryBytes) this.excludedUnmodelledSize++;
    else if (fullWindow) this.windows[cohort].record(reused, now);
    else this.excludedPartialWindow++;
  }
  censorLearning(): void { this.excludedCensored++; }
  resetLearning(cohort?: 0 | 1): void {
    for (const [index, window] of this.windows.entries()) if (cohort === undefined || cohort === index) this.retiredSamples += window.reset();
  }
  learningSnapshot(now: number): SpillShadowCalibrationMetrics['learning'] {
    return { cold: this.windows[0].snapshot(now), repeat: this.windows[1].snapshot(now), excludedCensored: this.excludedCensored,
      excludedPartialWindow: this.excludedPartialWindow, excludedUnmodelledSize: this.excludedUnmodelledSize, retiredSamples: this.retiredSamples };
  }

  snapshot(open: readonly number[], now: number, costs: SpillShadowCalibrationCosts): SpillShadowCalibrationMetrics {
    const trackedByProposal = { spill: 0, skip: 0 };
    const byReason = Object.fromEntries(SPILL_CALIBRATION_REASONS.map((reason, index) => {
      const proposal = calibrationProposal(reason);
      trackedByProposal[proposal] += open[index];
      return [reason, { proposal, prepared: this.proposals.reasons[reason], ...this.outcomes[reason], open: open[index] }];
    })) as Record<SpillCalibrationReason, SpillShadowReasonOutcome>;
    return { mode: 'shadow', policyVersion: 'cohort-cost-v1', settings: { ...SPILL_CALIBRATION_SETTINGS },
      prepared: this.proposals.spill + this.proposals.skip, tracked: trackedByProposal.spill + trackedByProposal.skip, trackedByProposal,
      proposals: { ...this.proposals, reasons: { ...this.proposals.reasons } },
      observations: { spill: { ...this.observations.spill }, skip: { ...this.observations.skip } }, byReason,
      learning: this.learningSnapshot(now),
      costs: { preparation: { ...costs.preparation }, physicalSave: { ...costs.physicalSave }, redisSingleRead: { ...costs.redisSingleRead } } };
  }
}
