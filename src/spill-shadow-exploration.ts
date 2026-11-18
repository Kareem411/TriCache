import type { SpillExplorationReason, SpillShadowExplorationMetrics, SpillShadowCalibrationCosts, SpillShadowReasonOutcome } from './types.js';
import { SpillShadowCalibration, SPILL_CALIBRATION_REASONS, SPILL_CALIBRATION_SETTINGS } from './spill-shadow-calibration.js';
import type { CalibrationInput } from './spill-shadow-calibration.js';

/** Frozen diagnostic limits; no extra actual writes, Redis probes, timers, or key history. */
export const SPILL_EXPLORATION_SETTINGS = Object.freeze({ everyEligible: 32, maxPerSecond: 8, maxPending: 4,
  maxUnconfirmedSkips: 32, demandCooldownMs: 1000 });
export const SPILL_EXPLORATION_REASONS: readonly SpillExplorationReason[] = [...SPILL_CALIBRATION_REASONS,
  'exploration-admit', 'feedback-pending', 'exploration-budget-guard', 'reuse-demand-guard'];
export function explorationProposal(reason: SpillExplorationReason): 'spill' | 'skip' {
  return reason === 'memory-pressure' || reason === 'write-pressure' || reason === 'expiring' || reason === 'cohort-low-reuse' ? 'skip' : 'spill';
}
export interface ExplorationDecision { spill: boolean; reason: number; cohort: 0 | 1; exploratory: boolean }
type Outcome = { reused: number; noObservedReuseWithinWindow: number; censored: number };

/** Independent learner: unselected oracle outcomes are audited, never used as training labels. */
export class SpillShadowExploration {
  private readonly learner = new SpillShadowCalibration();
  private readonly unconfirmed = [0, 0];
  private readonly cooldownUntil = [0, 0];
  private ordinal = 0;
  private readonly probeTimes = new Float64Array(SPILL_EXPLORATION_SETTINGS.maxPerSecond).fill(-Infinity);
  private probeIndex = 0;
  private lastProbeAt = -Infinity;
  private explorationAdmits = 0;
  private explorationFinished = 0;
  private pending = 0;
  private peakPending = 0;
  private demandSignals = 0;
  private excludedNotSelected = 0;
  private readonly proposals = { spill: 0, skip: 0, spillBytes: 0, skipBytes: 0,
    reasons: Object.fromEntries(SPILL_EXPLORATION_REASONS.map(reason => [reason, 0])) as Record<SpillExplorationReason, number> };
  private readonly observations = { spill: { reused: 0, noObservedReuseWithinWindow: 0, censored: 0 },
    skip: { reused: 0, noObservedReuseWithinWindow: 0, censored: 0 } };
  private readonly outcomes = Object.fromEntries(SPILL_EXPLORATION_REASONS.map(reason => [reason,
    { reused: 0, noObservedReuseWithinWindow: 0, censored: 0 }])) as Record<SpillExplorationReason, Outcome>;

  decide(input: CalibrationInput, costs: SpillShadowCalibrationCosts, ever: readonly number[], now: number): ExplorationDecision {
    const base = this.learner.decide(input, costs, ever, now), baseReason = SPILL_CALIBRATION_REASONS[base.reason];
    const result = (reason: SpillExplorationReason, exploratory = false): ExplorationDecision => ({
      spill: explorationProposal(reason) === 'spill', reason: SPILL_EXPLORATION_REASONS.indexOf(reason), cohort: base.cohort, exploratory });
    if (['redis-unavailable', 'critical', 'memory-pressure', 'write-pressure', 'expiring', 'unmodelled-size'].includes(baseReason)) return result(baseReason);
    if (now < this.cooldownUntil[base.cohort]) return result('reuse-demand-guard');
    if (baseReason !== 'cohort-low-reuse') return result(baseReason);
    if (this.unconfirmed[base.cohort] >= SPILL_EXPLORATION_SETTINGS.maxUnconfirmedSkips) return result('feedback-pending');
    this.ordinal++;
    if (this.ordinal % SPILL_EXPLORATION_SETTINGS.everyEligible === 0) {
      if (!Number.isFinite(now) || now < this.lastProbeAt || this.pending >= SPILL_EXPLORATION_SETTINGS.maxPending || this.recentProbes(now) >= SPILL_EXPLORATION_SETTINGS.maxPerSecond) {
        return result('exploration-budget-guard');
      }
      // Reserve a fixed-size sliding-window slot synchronously, before registration.
      this.probeTimes[this.probeIndex++ % this.probeTimes.length] = now; this.lastProbeAt = now;
      return result('exploration-admit', true);
    }
    return result('cohort-low-reuse');
  }

  prepared(decision: ExplorationDecision, bytes: number): void {
    const reason = SPILL_EXPLORATION_REASONS[decision.reason], cohort = decision.spill ? 'spill' : 'skip';
    this.proposals[cohort]++; this.proposals[decision.spill ? 'spillBytes' : 'skipBytes'] += bytes; this.proposals.reasons[reason]++;
    if (reason === 'cohort-low-reuse') this.unconfirmed[decision.cohort]++;
    if (decision.exploratory) { this.pending++; this.explorationAdmits++; this.peakPending = Math.max(this.peakPending, this.pending); }
  }
  private recentProbes(now: number): number {
    let count = 0;
    for (const time of this.probeTimes) if (now - time >= 0 && now - time < 1000) count++;
    return count;
  }

  outcome(decision: ExplorationDecision, reused: boolean, fullWindow: boolean, now: number, bytes: number): void {
    const field = reused ? 'reused' : 'noObservedReuseWithinWindow';
    this.observations[decision.spill ? 'spill' : 'skip'][field]++;
    this.outcomes[SPILL_EXPLORATION_REASONS[decision.reason]][field]++;
    if (decision.spill) {
      this.learner.learn(decision.cohort, reused, fullWindow, now, bytes);
      if (fullWindow && bytes > 0 && bytes <= SPILL_CALIBRATION_SETTINGS.maxEntryBytes) this.unconfirmed[decision.cohort] = 0;
    } else this.excludedNotSelected++;
    this.finished(decision);
  }
  censor(decision: ExplorationDecision): void {
    this.observations[decision.spill ? 'spill' : 'skip'].censored++;
    this.outcomes[SPILL_EXPLORATION_REASONS[decision.reason]].censored++;
    if (decision.spill) this.learner.censorLearning(); else this.excludedNotSelected++;
    this.finished(decision);
  }
  private finished(decision: ExplorationDecision): void {
    if (decision.exploratory) { this.pending = Math.max(0, this.pending - 1); this.explorationFinished++; }
  }
  observeDemand(cohort: 0 | 1, now: number): void {
    if (!Number.isFinite(now)) return;
    this.demandSignals++; this.learner.resetLearning(cohort); this.unconfirmed[cohort] = 0;
    this.cooldownUntil[cohort] = Math.max(this.cooldownUntil[cohort], now + SPILL_EXPLORATION_SETTINGS.demandCooldownMs);
  }
  resetLearning(): void { this.learner.resetLearning(); this.unconfirmed.fill(0); this.cooldownUntil.fill(0); }

  snapshot(open: readonly number[], now: number, costs: SpillShadowCalibrationCosts): SpillShadowExplorationMetrics {
    const trackedByProposal = { spill: 0, skip: 0 };
    const byReason = Object.fromEntries(SPILL_EXPLORATION_REASONS.map((reason, index) => {
      const proposal = explorationProposal(reason); trackedByProposal[proposal] += open[index];
      return [reason, { proposal, prepared: this.proposals.reasons[reason], ...this.outcomes[reason], open: open[index] }];
    })) as Record<SpillExplorationReason, SpillShadowReasonOutcome>;
    return { mode: 'shadow', policyVersion: 'cohort-explore-v2', calibrationSettings: { ...SPILL_CALIBRATION_SETTINGS }, settings: { ...SPILL_EXPLORATION_SETTINGS },
      prepared: this.proposals.spill + this.proposals.skip, tracked: trackedByProposal.spill + trackedByProposal.skip, trackedByProposal,
      proposals: { ...this.proposals, reasons: { ...this.proposals.reasons } }, observations: { spill: { ...this.observations.spill }, skip: { ...this.observations.skip } }, byReason,
      learning: { ...this.learner.learningSnapshot(now), excludedNotSelected: this.excludedNotSelected },
      guard: { demandSignals: this.demandSignals, unconfirmedSkips: { cold: this.unconfirmed[0], repeat: this.unconfirmed[1] },
        cooldownRemainingMs: { cold: Math.max(0, this.cooldownUntil[0] - now), repeat: Math.max(0, this.cooldownUntil[1] - now) },
        explorationAdmits: this.explorationAdmits, explorationFinished: this.explorationFinished, pendingExplorations: this.pending,
        peakPendingExplorations: this.peakPending, rateWindowAdmits: this.recentProbes(now) },
      costs: { preparation: { ...costs.preparation }, physicalSave: { ...costs.physicalSave }, redisSingleRead: { ...costs.redisSingleRead } } };
  }
}
