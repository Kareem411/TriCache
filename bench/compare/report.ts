import type { Provider, Profile } from './config.ts';
import type { ProbeResults } from './probes.ts';
import type { driveTrace } from './client.ts';
import type { resourceSampler } from './resources.ts';
import type { redisDelta } from './statistics.ts';
import { distribution } from './statistics.ts';
import type { SpillAdmissionShadowMetrics } from '../../src/types.ts';
import { shadowAccountingReasons } from './shadow.ts';
import type { RequestCheckpoint } from './checkpoints.ts';
import { checkpointPlanFor, validCheckpointReply } from './checkpoints.ts';
import type { VerifiedSpillGateSnapshot } from '../../src/verified-spill-gate.ts';
import type { CacheMetrics } from '../../src/types.ts';

export interface Trial {
  provider: Provider;
  profile: Profile;
  repetition: number;
  traceHash: string;
  warmRequests: number;
  requestedRequests: number;
  warmMs?: number;
  health?: { settings: Record<string, unknown>; probes: ProbeResults; setupWithProbesMs: number; runtime: Record<string, unknown> };
  load?: ReturnType<typeof driveTrace> extends Promise<infer T> ? Omit<T, 'samples' | 'checkpoints'> : never;
  resources?: ReturnType<ReturnType<typeof resourceSampler>>;
  redis?: ReturnType<typeof redisDelta>;
  originReads?: number;
  drainMs?: number;
  quotas?: Record<string, unknown>;
  error?: string;
  cpuProfileFile?: string;
  spillShadow?: SpillAdmissionShadowMetrics;
  verifiedSpill?: { before: NonNullable<CacheMetrics['disk']['verifiedSpillExperiment']>; after: NonNullable<CacheMetrics['disk']['verifiedSpillExperiment']> };
  checkpoints?: RequestCheckpoint[];
  eligible: boolean;
  eligibilityReasons: string[];
}

export function assessTrial(trial: Trial, quick: boolean, memoryBytes: number, cpuProfile = false, spillShadow = false,
  spillShadowCalibration = false, spillShadowExploration = false, phaseSnapshots = false): string[] {
  const reasons: string[] = [];
  if (quick) reasons.push('Smoke run; not performance evidence');
  if (cpuProfile) reasons.push('CPU-profile diagnostic; not performance evidence');
  if (spillShadow) reasons.push('Spill-shadow diagnostic; not policy performance evidence');
  if (trial.error || !trial.load || !trial.health || !trial.resources) return [...reasons, 'Incomplete trial'];
  if (!trial.health.probes.originalExpiry) reasons.push('Original-deadline TTL contract failed');
  if (!trial.health.probes.singleflight) reasons.push('Singleflight contract failed');
  if (trial.profile === 'churn' && !trial.health.probes.mutationFence) reasons.push('Mutation fence contract failed');
  if (trial.load.errors || trial.load.wrongValues || trial.load.staleVersions || trial.load.expiredValues) reasons.push('Request or freshness violations');
  if (trial.load.latencyMs.count !== trial.requestedRequests) reasons.push('Requested timings omitted');
  if (trial.resources.cgroupLimitBytes !== memoryBytes || trial.resources.peakCgroupBytes === null) reasons.push('Container memory accounting unavailable/mismatched');
  if (trial.quotas?.appMemoryBytes !== memoryBytes || trial.quotas?.appSwapBytes !== memoryBytes || trial.quotas?.appNanoCpus !== 1000000000 || trial.quotas?.redisNanoCpus !== 1000000000) reasons.push('Docker CPU/memory/swap ceilings mismatched');
  if (trial.load.elapsedMs < 2000) reasons.push('Measured window shorter than two seconds');
  if (trial.provider === 'tricache-3tier-verified' || trial.provider === 'tricache-3tier-repeat') {
    const gate = trial.verifiedSpill;
    if (trial.health.settings.verifiedSpillExperiment !== true || trial.health.settings.tagStrategy !== 'generational' ||
        (trial.health.settings.verifiedSpillCandidate !== (trial.provider === 'tricache-3tier-repeat' ? 'repeat-only' : 'all')) ||
        !gate || !validVerifiedGate(gate.before) || !validVerifiedGate(gate.after) || gate.after.active !== 0 ||
        gate.after.commitAccepted < gate.before.commitAccepted || gate.after.probes < gate.before.probes) {
      reasons.push('Verified-spill settings/ledger unavailable or inconsistent');
    }
  }
  if (spillShadow && trial.provider === 'tricache-3tier') reasons.push(...shadowAccountingReasons(trial.spillShadow, true, spillShadowCalibration, spillShadowExploration));
  if (phaseSnapshots) {
    const expected = checkpointPlanFor(trial.requestedRequests, trial.profile === 'shift' ? Math.floor(trial.requestedRequests * 0.7) : undefined);
    if (trial.checkpoints?.length !== expected.length || trial.checkpoints.some((point, index) => point.error || !point.snapshot ||
        !validCheckpointReply(point.snapshot) || point.index !== expected[index].index || point.label !== expected[index].label ||
        !Number.isFinite(point.requestedAtMs) || !Number.isFinite(point.completedAtMs) || point.requestedAtMs < 0 || point.completedAtMs < point.requestedAtMs ||
        ![point.completedBefore, point.completedAfter, point.pendingBefore, point.pendingAfter].every(number => Number.isSafeInteger(number) && number >= 0) ||
        point.completedBefore > point.index || point.completedAfter > point.index || point.completedAfter < point.completedBefore)) reasons.push('Phase snapshots unavailable/inconsistent');
    else if (trial.provider === 'tricache-3tier' && trial.checkpoints.some(point =>
      shadowAccountingReasons(point.snapshot?.backend.metrics?.disk?.admissionShadow, true, spillShadowCalibration, spillShadowExploration, false).length)) {
      reasons.push('Phase snapshot shadow accounting inconsistent');
    }
  }
  return reasons;
}

export function validVerifiedGate(gate: VerifiedSpillGateSnapshot): boolean {
  const numbers = [gate.checks, gate.probes, gate.active, gate.peakActive, gate.recentProbes,
    gate.commitAccepted, gate.commitDenied, ...Object.values(gate.reasons)];
  return numbers.every(value => Number.isSafeInteger(value) && value >= 0) &&
    gate.settings.maxConcurrent === 2 && gate.settings.maxPerSecond === 8 && gate.settings.timeoutMs === 100 &&
    gate.settings.permitAgeMs === 100 && gate.settings.minRemainingMs === 100 && gate.settings.maxEntryBytes === 4096 &&
    gate.peakActive <= 2 && gate.active <= gate.peakActive && gate.recentProbes <= 8 &&
    gate.probes <= gate.checks && gate.commitAccepted + gate.commitDenied <= gate.reasons.confirmed &&
    Object.values(gate.reasons).reduce((sum, value) => sum + value, 0) <= gate.checks;
}

export function comparisons(trials: Trial[]) {
  const pairs: Array<Record<string, unknown>> = [];
  for (const variant of trials.filter(trial => ['tricache-3tier', 'tricache-3tier-verified', 'tricache-3tier-repeat'].includes(trial.provider))) {
    const enforcing = variant.provider === 'tricache-3tier-verified' || variant.provider === 'tricache-3tier-repeat';
    for (const provider of ['tricache-2tier', 'tricache-2tier-expanded', ...(enforcing ? ['tricache-3tier'] as const : [])] as const) {
      const reference = trials.find(trial => trial.provider === provider && trial.profile === variant.profile && trial.repetition === variant.repetition);
      if (!reference || reference.traceHash !== variant.traceHash) continue;
      const eligible = reference.eligible && variant.eligible;
      const first = reference.redis?.commandsExcludingInfo;
      pairs.push({ profile: variant.profile, repetition: variant.repetition, reference: provider, variant: variant.provider, eligible,
        reasons: [...reference.eligibilityReasons, ...variant.eligibilityReasons],
        redisCommandReductionPct: eligible && first ? (first - variant.redis!.commandsExcludingInfo) / first * 100 : null,
        p99ChangeMs: eligible ? variant.load!.latencyMs.p99 - reference.load!.latencyMs.p99 : null,
        cpuChangeMs: eligible ? variant.resources!.cpuUserMs + variant.resources!.cpuSystemMs - reference.resources!.cpuUserMs - reference.resources!.cpuSystemMs : null,
        cgroupPeakChangeBytes: eligible ? variant.resources!.peakCgroupBytes! - reference.resources!.peakCgroupBytes! : null });
    }
  }
  return pairs;
}

export function markdownReport(trials: Trial[], runId: string): string {
  const lines = [`# Cache comparison: ${runId}`, '', 'Synthetic HTTP origin; single application replica; SWR, compression, encryption and library backplanes disabled.',
    'All trials use identical Docker CPU/memory/heap ceilings. Entry/byte targets are disclosed per backend and are not exact heap usage.',
    'Client latency includes scheduled-arrival backlog. All Redis commands except measurement INFO are counted; wire bytes include instrumentation.', '',
    '| Profile | Backend | Run | p99 total ms | p99 service ms | Redis commands | Origin reads | CPU ms | Peak cgroup MiB | Status |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---|'];
  const number = (value?: number | null) => value === undefined || value === null ? '—' : value.toFixed(2);
  for (const trial of trials) {
    lines.push(`| ${trial.profile} | ${trial.provider} | ${trial.repetition + 1} | ${number(trial.load?.latencyMs.p99)} | ${number(trial.load?.serviceLatencyMs.p99)} | ${trial.redis?.commandsExcludingInfo ?? '—'} | ${trial.originReads ?? '—'} | ${number(trial.resources ? trial.resources.cpuUserMs + trial.resources.cpuSystemMs : null)} | ${number(trial.resources?.peakCgroupBytes == null ? null : trial.resources.peakCgroupBytes / 1048576)} | ${trial.eligible ? 'eligible' : 'not comparable'} |`);
  }
  lines.push('', '## Eligibility and regressions', '');
  for (const trial of trials.filter(value => !value.eligible)) lines.push(`- ${trial.provider}/${trial.profile}/${trial.repetition + 1}: ${[...trial.eligibilityReasons, trial.error].filter(Boolean).join('; ')}`);
  lines.push('', '## Trial-level medians (eligible trials only)', '', '| Profile | Backend | Trials | Median p99 ms | p99 trial range ms |', '|---|---|---:|---:|---|');
  const groups = new Map<string, Trial[]>();
  for (const trial of trials.filter(value => value.eligible)) { const key = `${trial.profile}|${trial.provider}`; groups.set(key, [...groups.get(key) ?? [], trial]); }
  for (const [key, group] of groups) {
    const sample = distribution(group.map(value => value.load!.latencyMs.p99));
    lines.push(`| ${key.replace('|', ' | ')} | ${group.length} | ${number(sample.p50)} | ${number(sample.min)}–${number(sample.max)} |`);
  }
  if (trials.some(trial => trial.spillShadow)) {
    lines.push('', '## Spill shadow diagnostics (writes unchanged)', '',
      'Cumulative observations include priming. Proposed skips are not actual avoided writes. Open/censored observations are not unreused entries; no counterfactual CPU/latency savings are reported.', '',
      '| Profile | Run | Prepared | Proposed skip | Skip later reused | Skip no observed reuse in window | Skip censored | Open observations |',
      '|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const trial of trials) if (trial.spillShadow) {
      const shadow = trial.spillShadow;
      lines.push(`| ${trial.profile} | ${trial.repetition + 1} | ${shadow.prepared} | ${shadow.proposals.skip} | ${shadow.observations.skip.reused} | ${shadow.observations.skip.noObservedReuseWithinWindow} | ${shadow.observations.skip.censored} | ${shadow.tracked} |`);
    }
    if (trials.some(trial => trial.spillShadow?.byReason)) {
      lines.push('', '### Reason-by-outcome evidence', '', 'Both proposal policies observe the same actual episodes. Reuse is not proof of net benefit; open/censored records are not successful skips.', '',
        '| Profile | Run | Policy | Reason | Proposal | Prepared | Reused | No observed reuse in window | Censored | Open |',
        '|---|---:|---|---|---|---:|---:|---:|---:|---:|');
      for (const trial of trials) if (trial.spillShadow) {
        for (const policy of [trial.spillShadow, ...(trial.spillShadow.calibration ? [trial.spillShadow.calibration] : []),
          ...(trial.spillShadow.exploration ? [trial.spillShadow.exploration] : [])]) {
          for (const [reason, row] of Object.entries(policy.byReason ?? {})) if (row.prepared) {
            lines.push(`| ${trial.profile} | ${trial.repetition + 1} | ${policy.policyVersion} | ${reason} | ${row.proposal} | ${row.prepared} | ${row.reused} | ${row.noObservedReuseWithinWindow} | ${row.censored} | ${row.open} |`);
          }
        }
      }
    }
    if (trials.some(trial => trial.checkpoints?.length)) {
      lines.push('', '### Dispatch-boundary checkpoints (no drain/reset)', '',
        'Earlier requests and observations can span a boundary. Snapshot sweeps/reporting add diagnostic overhead; deltas are not pure phase cohorts.', '',
        '| Profile | Run | Next index | Label | Client ms | App ms | Earlier pending | v1 skip reused | v2 skip reused | Demand signals | Exploration pending |',
        '|---|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|');
      for (const trial of trials) for (const point of trial.checkpoints ?? []) {
        const shadow = point.snapshot?.backend.metrics?.disk?.admissionShadow;
        lines.push(`| ${trial.profile} | ${trial.repetition + 1} | ${point.index} | ${point.label} | ${number(point.completedAtMs)} | ${number(point.snapshot?.appElapsedMs)} | ${point.pendingBefore} | ${shadow?.calibration?.observations.skip.reused ?? '—'} | ${shadow?.exploration?.observations.skip.reused ?? '—'} | ${shadow?.exploration?.guard.demandSignals ?? '—'} | ${shadow?.exploration?.guard.pendingExplorations ?? '—'} |`);
      }
    }
  }
  if (trials.some(trial => trial.verifiedSpill)) {
    lines.push('', '## Actual verified-spill enforcement', '',
      'Measured gate deltas exclude priming. Zero committed skips is inadequate exposure, not successful avoided work. Net files are not physical write counts. See VERIFIED-SPILL.md for frozen screening limits.', '',
      '| Profile | Backend | Run | Checks | Probes | Actual skips | Commit denied | Outstanding probes |',
      '|---|---|---:|---:|---:|---:|---:|---:|');
    for (const trial of trials) if (trial.verifiedSpill) {
      const { before, after } = trial.verifiedSpill;
      lines.push(`| ${trial.profile} | ${trial.provider} | ${trial.repetition + 1} | ${after.checks - before.checks} | ${after.probes - before.probes} | ${after.commitAccepted - before.commitAccepted} | ${after.commitDenied - before.commitDenied} | ${after.active} |`);
    }
  }
  lines.push('', 'No significance, production ROI, fleet-consistency or universal throughput claims follow from this synthetic workload.',
    'Inspect per-request samples, freshness probes, all trial rows, package/image hashes and resource measurements before interpreting differences.', '');
  return lines.join('\n');
}
