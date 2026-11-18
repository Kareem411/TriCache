import type { SpillAdmissionShadowMetrics, SpillShadowReasonOutcome } from '../../src/types.ts';

// Runtime constants stay in the private harness: Docker copies dist, not src.
export const SHADOW_REASON_PROPOSALS = {
  'redis-unavailable': 'spill', critical: 'spill', 'memory-pressure': 'skip', 'write-pressure': 'skip', expiring: 'skip',
  'low-reuse': 'skip', 'insufficient-cost-samples': 'spill', 'cost-exceeds-benefit': 'skip', 'positive-benefit': 'spill',
} as const;
export const CALIBRATION_REASON_PROPOSALS = {
  'redis-unavailable': 'spill', critical: 'spill', 'memory-pressure': 'skip', 'write-pressure': 'skip', expiring: 'skip',
  'unmodelled-size': 'spill', 'insufficient-reuse-evidence': 'spill', 'cohort-has-reuse': 'spill', 'insufficient-cost-samples': 'spill',
  'stale-cost-samples': 'spill', 'cost-not-justified': 'spill', 'cohort-low-reuse': 'skip',
} as const;
export const EXPLORATION_REASON_PROPOSALS = { ...CALIBRATION_REASON_PROPOSALS, 'exploration-admit': 'spill',
  'feedback-pending': 'spill', 'exploration-budget-guard': 'spill', 'reuse-demand-guard': 'spill' } as const;
const EXPLORATION_SETTINGS = { everyEligible: 32, maxPerSecond: 8, maxPending: 4, maxUnconfirmedSkips: 32, demandCooldownMs: 1000 };
const CALIBRATION_SETTINGS = { maxEntryBytes: 4096, minReuseObservations: 128, reuseWindowSamples: 256,
  maxReuseAgeMs: 30000, maxSmoothedReuseFraction: 0.01, minCostSamples: 16, maxCostAgeMs: 2500 };
const count = (number: unknown) => Number.isSafeInteger(number) && Number(number) >= 0;

interface Matrix {
  proposals: { spill: number; skip: number; reasons: Record<string, number> };
  observations: { spill: { reused: number; noObservedReuseWithinWindow: number; censored: number };
    skip: { reused: number; noObservedReuseWithinWindow: number; censored: number } };
  trackedByProposal: { spill: number; skip: number };
  byReason: Record<string, SpillShadowReasonOutcome>;
}
function validMatrix(matrix: Matrix, expected: Record<string, 'spill' | 'skip'>): boolean {
  if (Object.keys(matrix.byReason).length !== Object.keys(expected).length || Object.keys(matrix.proposals.reasons).length !== Object.keys(expected).length) return false;
  const totals = { spill: { reused: 0, noObservedReuseWithinWindow: 0, censored: 0, open: 0, prepared: 0 },
    skip: { reused: 0, noObservedReuseWithinWindow: 0, censored: 0, open: 0, prepared: 0 } };
  for (const [reason, proposal] of Object.entries(expected)) {
    const row = matrix.byReason[reason];
    if (!row || row.proposal !== proposal || ![row.prepared, row.reused, row.noObservedReuseWithinWindow, row.censored, row.open].every(count) ||
        row.prepared !== matrix.proposals.reasons[reason] || row.reused + row.noObservedReuseWithinWindow + row.censored + row.open !== row.prepared) return false;
    for (const field of ['reused', 'noObservedReuseWithinWindow', 'censored', 'open', 'prepared'] as const) totals[proposal][field] += row[field];
  }
  for (const cohort of ['spill', 'skip'] as const) {
    const observed = matrix.observations[cohort];
    if (totals[cohort].prepared !== matrix.proposals[cohort] || totals[cohort].reused !== observed.reused ||
        totals[cohort].noObservedReuseWithinWindow !== observed.noObservedReuseWithinWindow || totals[cohort].censored !== observed.censored ||
        totals[cohort].open !== matrix.trackedByProposal[cohort]) return false;
  }
  return true;
}

/** Incomplete/censored observations are not silently relabelled as avoided writes. */
export function shadowAccountingReasons(value?: SpillAdmissionShadowMetrics, requireReasonOutcomes = false, requireCalibration = false,
  requireExploration = false, requireDrained = true): string[] {
  if (!value || value.mode !== 'shadow' || value.policyVersion !== 'reuse-cost-v0') return ['Spill shadow accounting unavailable'];
  const invalid = () => ['Spill shadow accounting inconsistent'];
  if (requireReasonOutcomes && value.observationVersion !== 2) return ['Spill shadow reason accounting unavailable'];
  try {
    if (!count(value.prepared) || !count(value.tracked) || !count(value.pending) || !count(value.peakTracked) ||
        !Number.isInteger(value.maxTrackedEntries) || value.maxTrackedEntries < 1 || value.maxTrackedEntries > 4096 ||
        !Number.isInteger(value.observationWindowMs) || value.observationWindowMs < 100 || value.observationWindowMs > 300000 ||
        value.tracked > value.peakTracked || value.peakTracked > value.maxTrackedEntries || value.pending > value.tracked) return invalid();
    if (!count(value.proposals.spill) || !count(value.proposals.skip) || value.proposals.spill + value.proposals.skip !== value.prepared) return invalid();
    const reasonCounts = Object.values(value.proposals.reasons);
    if (!reasonCounts.every(count) || reasonCounts.reduce((sum, current) => sum + current, 0) !== value.prepared) return invalid();
    let censored = 0;
    for (const cohort of ['spill', 'skip'] as const) {
      const observed = value.observations[cohort], tracked = value.trackedByProposal[cohort];
      if (![observed.reused, observed.noObservedReuseWithinWindow, observed.censored, tracked].every(count) ||
          observed.reused + observed.noObservedReuseWithinWindow + observed.censored + tracked !== value.proposals[cohort]) return invalid();
      censored += observed.censored;
    }
    if (value.trackedByProposal.spill + value.trackedByProposal.skip !== value.tracked) return invalid();
    const censorCounts = Object.values(value.censored);
    if (!censorCounts.every(count) || censorCounts.reduce((sum, current) => sum + current, 0) !== censored) return invalid();
    // The harness drains physical tasks before taking its final snapshot.
    const finished = Object.values(value.writes).reduce((sum, current) => sum + current, 0);
    if (!Object.values(value.writes).every(count) || (requireDrained ? finished !== value.prepared || value.pending : finished > value.prepared)) return invalid();
    if (!Object.values(value.costs.samples).every(count) || value.costs.samples.preparation !== value.prepared) return invalid();
    if (!Object.entries(value.costs).filter(([key]) => key !== 'samples').every(([_key, mean]) => mean === null || typeof mean === 'number' && Number.isFinite(mean) && mean >= 0)) return invalid();
    // Legacy artifacts without observationVersion retain their original aggregate interpretation.
    if (value.observationVersion !== undefined && (value.observationVersion !== 2 || !validMatrix(value, SHADOW_REASON_PROPOSALS))) return invalid();
    const calibration = value.calibration;
    if (requireCalibration && (!calibration || calibration.policyVersion !== 'cohort-cost-v1')) return ['Spill calibration accounting unavailable'];
    if (calibration) {
      if (calibration.mode !== 'shadow' || calibration.policyVersion !== 'cohort-cost-v1' || calibration.prepared !== value.prepared ||
          calibration.tracked !== value.tracked || !validMatrix(calibration, CALIBRATION_REASON_PROPOSALS)) return invalid();
      if (calibration.proposals.spillBytes + calibration.proposals.skipBytes !== value.proposals.spillBytes + value.proposals.skipBytes) return invalid();
      for (const [key, expected] of Object.entries(CALIBRATION_SETTINGS)) if (calibration.settings[key as keyof typeof calibration.settings] !== expected) return invalid();
      const learning = calibration.learning;
      for (const cohort of [learning.cold, learning.repeat]) {
        if (![cohort.resolvedSamples, cohort.recentSamples, cohort.recentReused].every(count) || cohort.recentSamples > 256 ||
            cohort.recentSamples > cohort.resolvedSamples || cohort.recentReused > cohort.recentSamples ||
            cohort.smoothedReuseFraction !== (cohort.recentSamples ? (cohort.recentReused + 1) / (cohort.recentSamples + 2) : null)) return invalid();
      }
      if (![learning.retiredSamples, learning.excludedCensored, learning.excludedPartialWindow, learning.excludedUnmodelledSize].every(count) ||
          learning.excludedCensored !== calibration.observations.spill.censored + calibration.observations.skip.censored ||
          learning.cold.resolvedSamples + learning.repeat.resolvedSamples + learning.retiredSamples + learning.excludedPartialWindow + learning.excludedUnmodelledSize !==
          calibration.observations.spill.reused + calibration.observations.skip.reused + calibration.observations.spill.noObservedReuseWithinWindow + calibration.observations.skip.noObservedReuseWithinWindow) return invalid();
      for (const cost of Object.values(calibration.costs)) {
        if (!count(cost.samples) || cost.samples > 64 || cost.lastSampleAgeMs !== null && (!Number.isFinite(cost.lastSampleAgeMs) || cost.lastSampleAgeMs < 0)) return invalid();
        if (cost.samples === 0 ? cost.meanMs !== null || cost.maxMs !== null
          : cost.meanMs === null || cost.maxMs === null || !Number.isFinite(cost.meanMs) || !Number.isFinite(cost.maxMs) ||
            cost.meanMs < 0 || cost.maxMs < cost.meanMs || cost.lastSampleAgeMs === null || cost.lastSampleAgeMs > 2500) return invalid();
      }
    }
    const exploration = value.exploration;
    if (requireExploration && (!exploration || exploration.policyVersion !== 'cohort-explore-v2')) return ['Spill exploration accounting unavailable'];
    if (exploration) {
      if (!calibration || exploration.mode !== 'shadow' || exploration.policyVersion !== 'cohort-explore-v2' ||
          exploration.prepared !== value.prepared || exploration.tracked !== value.tracked || !validMatrix(exploration, EXPLORATION_REASON_PROPOSALS) ||
          exploration.proposals.spillBytes + exploration.proposals.skipBytes !== value.proposals.spillBytes + value.proposals.skipBytes) return invalid();
      for (const [key, expected] of Object.entries(CALIBRATION_SETTINGS)) if (exploration.calibrationSettings[key as keyof typeof exploration.calibrationSettings] !== expected) return invalid();
      for (const [key, expected] of Object.entries(EXPLORATION_SETTINGS)) if (exploration.settings[key as keyof typeof exploration.settings] !== expected) return invalid();
      const learning = exploration.learning;
      for (const cohort of [learning.cold, learning.repeat]) {
        if (![cohort.resolvedSamples, cohort.recentSamples, cohort.recentReused].every(count) || cohort.recentSamples > 256 ||
            cohort.recentSamples > cohort.resolvedSamples || cohort.recentReused > cohort.recentSamples ||
            cohort.smoothedReuseFraction !== (cohort.recentSamples ? (cohort.recentReused + 1) / (cohort.recentSamples + 2) : null)) return invalid();
      }
      const closed = exploration.observations.spill.reused + exploration.observations.skip.reused +
        exploration.observations.spill.noObservedReuseWithinWindow + exploration.observations.skip.noObservedReuseWithinWindow +
        exploration.observations.spill.censored + exploration.observations.skip.censored;
      if (![learning.retiredSamples, learning.excludedPartialWindow, learning.excludedUnmodelledSize, learning.excludedCensored, learning.excludedNotSelected].every(count) ||
          learning.cold.resolvedSamples + learning.repeat.resolvedSamples + learning.retiredSamples + learning.excludedPartialWindow +
          learning.excludedUnmodelledSize + learning.excludedCensored + learning.excludedNotSelected !== closed) return invalid();
      const guard = exploration.guard, admitted = exploration.byReason['exploration-admit'];
      if (![guard.demandSignals, guard.explorationAdmits, guard.explorationFinished, guard.pendingExplorations, guard.peakPendingExplorations, guard.rateWindowAdmits].every(count) ||
          guard.explorationAdmits !== admitted.prepared || guard.explorationFinished !== admitted.reused + admitted.noObservedReuseWithinWindow + admitted.censored ||
          guard.pendingExplorations !== admitted.open || guard.explorationFinished + guard.pendingExplorations !== guard.explorationAdmits ||
          guard.pendingExplorations > guard.peakPendingExplorations || guard.peakPendingExplorations > 4 || guard.rateWindowAdmits > 8 ||
          ![guard.unconfirmedSkips.cold, guard.unconfirmedSkips.repeat].every(number => count(number) && number <= 32) ||
          ![guard.cooldownRemainingMs.cold, guard.cooldownRemainingMs.repeat].every(number => Number.isFinite(number) && number >= 0)) return invalid();
      for (const cost of Object.values(exploration.costs)) {
        if (!count(cost.samples) || cost.samples > 64 || cost.lastSampleAgeMs !== null && (!Number.isFinite(cost.lastSampleAgeMs) || cost.lastSampleAgeMs < 0)) return invalid();
        if (cost.samples === 0 ? cost.meanMs !== null || cost.maxMs !== null
          : cost.meanMs === null || cost.maxMs === null || !Number.isFinite(cost.meanMs) || !Number.isFinite(cost.maxMs) ||
            cost.meanMs < 0 || cost.maxMs < cost.meanMs || cost.lastSampleAgeMs === null || cost.lastSampleAgeMs > 2500) return invalid();
      }
    }
    return [];
  } catch { return invalid(); }
}
