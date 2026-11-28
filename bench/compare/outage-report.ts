import type { ProbeResults } from './probes.ts';
import type { resourceSampler } from './resources.ts';
import type { OUTAGE_PROVIDERS, OutageScreenMetrics, stoppedOriginLoad, summarizeOutageRequests } from './outage-study.ts';
import { OUTAGE_PHASES, screenSpill } from './outage-study.ts';

export type OutageProvider = typeof OUTAGE_PROVIDERS[number];
export type Resources = ReturnType<ReturnType<typeof resourceSampler>>;
export interface FleetHealth { provider: OutageProvider; settings: Record<string, unknown>; probes: ProbeResults;
  runtime: { cgroupLimitBytes: number | null; heapLimitBytes: number; filesystemType: number; node: string } }
export interface AppQuota { Memory: number; MemorySwap: number; NanoCpus: number; OOMKilled: boolean; Running: boolean }
export interface OutageTrial {
  provider: OutageProvider;
  profile: 'pressure' | 'shift';
  repetition: number;
  traceHash: string;
  health: FleetHealth[];
  appQuotas: AppQuota[];
  redisQuota?: AppQuota & { imageId: string };
  phaseResources?: { healthy: Resources[]; outageAndRecovery: Resources[] };
  origin?: ReturnType<typeof stoppedOriginLoad>;
  originFullDowntime?: ReturnType<typeof stoppedOriginLoad>;
  phases?: ReturnType<typeof summarizeOutageRequests>;
  fault?: { stopBegunMs: number; stoppedMs: number; restartBegunMs: number; pongMs: number; downOriginStartMs: number; downOriginEndMs: number;
    originClockMark?: { beforeMs: number; afterMs: number; originMs: number } };
  recovery?: { independentRedisRead: boolean; replicaRedisReads: boolean[]; closedBreakers: boolean[]; diskHitsDuringWorkload: number };
  reasons: string[];
  error?: string;
}

export function summarizeTrialResources(trial: OutageTrial) {
  if (!trial.phaseResources) return null;
  const { healthy, outageAndRecovery } = trial.phaseResources;
  const cpuMs = (samples: Resources[]) => samples.reduce((sum, value) => sum + value.cpuSystemMs + value.cpuUserMs, 0);
  const peakMiB = (samples: Resources[]) => Math.max(...samples.map(value => value.peakCgroupBytes ?? 0)) / (1024 ** 2);
  return { healthyCpuMs: cpuMs(healthy), healthyPeakMiB: peakMiB(healthy), outageAndRecoveryPeakMiB: peakMiB(outageAndRecovery),
    peakMemoryFractionOfLimit: Math.max(...[...healthy, ...outageAndRecovery].map(value => (value.peakCgroupBytes ?? 0) / (value.cgroupLimitBytes ?? 1))) };
}

function metrics(trial: OutageTrial): OutageScreenMetrics | null {
  const resources = summarizeTrialResources(trial);
  if (trial.reasons.length || trial.error || !trial.origin || !trial.phases || !resources) return null;
  const phases = Object.values(trial.phases);
  return { peakOriginReadsPerSecond: trial.origin.peakReadsPerSecond, healthyP99Ms: trial.phases.healthy.latencyMs.p99,
    healthyCpuMs: resources.healthyCpuMs, recoveryP99Ms: trial.phases.recovery.latencyMs.p99,
    peakMemoryFractionOfLimit: resources.peakMemoryFractionOfLimit, errors: phases.reduce((total, phase) => total + phase.errors, 0),
    freshnessViolations: phases.reduce((total, phase) => total + phase.wrongValues + phase.staleVersions + phase.expiredValues, 0),
    recovered: trial.recovery?.independentRedisRead === true && trial.recovery.closedBreakers.every(Boolean) };
}

export function compareOutages(trials: OutageTrial[], quick: boolean, repetitions = 3) {
  return (['pressure', 'shift'] as const).map(profile => {
    const spills = trials.filter(trial => trial.profile === profile && trial.provider === 'tricache-3tier');
    const complete = Number.isInteger(repetitions) && repetitions > 0 &&
      (['tricache-2tier', 'tricache-2tier-expanded', 'tricache-3tier'] as const).every(provider => {
        const group = trials.filter(trial => trial.profile === profile && trial.provider === provider);
        return group.length === repetitions && Array.from({ length: repetitions }, (_, repetition) => repetition)
          .every(repetition => group.filter(trial => trial.repetition === repetition).length === 1);
      });
    const pairs = spills.flatMap(trial => (['tricache-2tier', 'tricache-2tier-expanded'] as const).map(control => {
      const reference = trials.find(other => other.profile === profile && other.provider === control && other.repetition === trial.repetition && other.traceHash === trial.traceHash);
      const spill = metrics(trial), baseline = reference && metrics(reference);
      const screen = !quick && spill && baseline ? screenSpill(spill, baseline) : null;
      return { control, repetition: trial.repetition, screen };
    }));
    return { profile, complete, pairs, passed: !quick && complete && pairs.length > 0 && pairs.every(pair => pair.screen?.passed === true) };
  });
}

export function markdownOutageReport(runId: string, trials: OutageTrial[], quick: boolean, repetitions = 3) {
  const lines = [`# Multi-replica Redis outage comparison: ${runId}`, '',
    'Synthetic, read-only traffic with a shared origin. Redis is stopped and restarted empty. No customer stack, fleet mutation consistency, or production SLO is evaluated.',
    'Origin peaks use rolling one-second windows within confirmed downtime: the common scheduled window is the primary screen; full downtime also includes the transition after stop confirmation. p99 includes client backlog and errors; errors are counted separately. Each memory peak is the maximum sampled single-replica cgroup, not summed per-replica peaks.',
    ...(quick ? ['**Smoke only. Do not use these measurements as performance evidence.**'] : []), '',
    '| Profile | Provider | Run | Origin peak reads/s (common) | Origin peak reads/s (full down) | Origin reads (common) | Healthy p99 ms | Healthy CPU ms (sum) | Healthy peak MiB | Outage/recovery peak MiB | Outage p99 ms | Recovery p99 ms | Errors H/T/O/R | Freshness flags | Redis recovery reads | Status |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|---|---|'];
  const n = (value?: number) => value === undefined ? '—' : value.toFixed(2);
  for (const trial of trials) {
    const { phases } = trial;
    const resources = summarizeTrialResources(trial);
    const freshness = phases ? Object.values(phases).reduce((total, phase) => total + phase.wrongValues + phase.staleVersions + phase.expiredValues, 0) : '—';
    const recovered = trial.recovery && `${trial.recovery.replicaRedisReads.filter(Boolean).length}/${trial.recovery.replicaRedisReads.length}`;
    lines.push(`| ${trial.profile} | ${trial.provider} | ${trial.repetition + 1} | ${trial.origin?.peakReadsPerSecond ?? '—'} | ${trial.originFullDowntime?.peakReadsPerSecond ?? '—'} | ${trial.origin?.totalReads ?? '—'} | ${n(phases?.healthy.latencyMs.p99)} | ${n(resources?.healthyCpuMs)} | ${n(resources?.healthyPeakMiB)} | ${n(resources?.outageAndRecoveryPeakMiB)} | ${n(phases?.outage.latencyMs.p99)} | ${n(phases?.recovery.latencyMs.p99)} | ${phases ? OUTAGE_PHASES.map(phase => phases[phase].errors).join('/') : '—'} | ${freshness} | ${recovered ?? '—'} | ${trial.reasons.length || trial.error ? 'invalid' : quick ? 'smoke' : 'measured'} |`);
  }
  for (const trial of trials.filter(value => value.error || value.reasons.length)) {
    lines.push(`- ${trial.profile}/${trial.provider}/${trial.repetition + 1}: ${[trial.error, ...trial.reasons].filter(Boolean).join('; ')}`);
  }
  if (!quick) {
    lines.push('', '## Paired screen', '', 'Every matched repetition must meet all predeclared checks against both controls. A zero control peak has no measurable relative improvement.');
    for (const result of compareOutages(trials, quick, repetitions)) {
      lines.push('', `- **${result.profile}: ${result.passed ? 'pass' : 'no-go'}**`);
      if (!result.complete) lines.push(`  - Incomplete or duplicated ${repetitions}-repetition control matrix.`);
      for (const { control, repetition, screen } of result.pairs) {
        const failed = screen ? Object.entries(screen.checks).filter(([, value]) => !value).map(([key]) => key).join(', ') : 'invalid or unpaired';
        lines.push(`  - ${control}, run ${repetition + 1}: ${screen?.passed ? 'pass' : failed}`);
      }
    }
    lines.push('', '## Descriptive medians of measured trials', '', '| Profile | Provider | Trials | Origin peak reads/s | Healthy p99 ms | Healthy CPU ms | Healthy peak MiB | Recovery p99 ms |',
      '|---|---|---:|---:|---:|---:|---:|---:|');
    const measured = trials.filter(trial => metrics(trial));
    const groups = new Map<string, OutageTrial[]>();
    for (const trial of measured) {
      const key = `${trial.profile} | ${trial.provider}`;
      const group = groups.get(key) ?? [];
      group.push(trial); groups.set(key, group);
    }
    for (const group of groups.values()) {
      const median = (extract: (trial: OutageTrial) => number) => {
        const sorted = group.map(extract).sort((a, b) => a - b);
        return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
      };
      lines.push(`| ${group[0].profile} | ${group[0].provider} | ${group.length} | ${median(trial => trial.origin!.peakReadsPerSecond)} | ${n(median(trial => trial.phases!.healthy.latencyMs.p99))} | ${n(median(trial => summarizeTrialResources(trial)!.healthyCpuMs))} | ${n(median(trial => summarizeTrialResources(trial)!.healthyPeakMiB))} | ${n(median(trial => trial.phases!.recovery.latencyMs.p99))} |`);
    }
  }
  return lines.join('\n') + '\n';
}
