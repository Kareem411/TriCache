import type { Provider, Profile } from './config.ts';
import type { ProbeResults } from './probes.ts';
import type { driveTrace } from './client.ts';
import type { resourceSampler } from './resources.ts';
import type { redisDelta } from './statistics.ts';
import { distribution } from './statistics.ts';

export interface Trial {
  provider: Provider;
  profile: Profile;
  repetition: number;
  traceHash: string;
  warmRequests: number;
  requestedRequests: number;
  warmMs?: number;
  health?: { settings: Record<string, unknown>; probes: ProbeResults; setupWithProbesMs: number; runtime: Record<string, unknown> };
  load?: ReturnType<typeof driveTrace> extends Promise<infer T> ? Omit<T, 'samples'> : never;
  resources?: ReturnType<ReturnType<typeof resourceSampler>>;
  redis?: ReturnType<typeof redisDelta>;
  originReads?: number;
  originWrites?: number;
  originAttempts?: number;
  drainMs?: number;
  diskReadDiagnostics?: Record<string, unknown>;
  quotas?: Record<string, unknown>;
  error?: string;
  cpuProfileFile?: string;
  eligible: boolean;
  eligibilityReasons: string[];
}

export function assessTrial(trial: Trial, quick: boolean, memoryBytes: number, cpuProfile = false): string[] {
  const reasons: string[] = [];
  if (quick) reasons.push('Smoke run; not performance evidence');
  if (cpuProfile) reasons.push('CPU-profile diagnostic; not performance evidence');
  if (trial.error || !trial.load || !trial.health || !trial.resources) return [...reasons, 'Incomplete trial'];
  if (!trial.health.probes.originalExpiry) reasons.push('Original-deadline TTL contract failed');
  if (!trial.health.probes.singleflight) reasons.push('Singleflight contract failed');
  if (trial.profile === 'churn' && !trial.health.probes.mutationFence) reasons.push('Mutation fence contract failed');
  if (trial.load.errors || trial.load.wrongValues || trial.load.staleVersions || trial.load.expiredValues) reasons.push('Request or freshness violations');
  if (trial.load.latencyMs.count !== trial.requestedRequests) reasons.push('Requested timings omitted');
  if (trial.resources.cgroupLimitBytes !== memoryBytes || trial.resources.peakCgroupBytes === null) reasons.push('Container memory accounting unavailable/mismatched');
  if (trial.quotas?.appMemoryBytes !== memoryBytes || trial.quotas?.appSwapBytes !== memoryBytes || trial.quotas?.appNanoCpus !== 1000000000 || trial.quotas?.redisNanoCpus !== 1000000000) reasons.push('Docker CPU/memory/swap ceilings mismatched');
  if (trial.load.elapsedMs < 2000) reasons.push('Measured window shorter than two seconds');
  return reasons;
}

export function comparisons(trials: Trial[]) {
  const pairs: Array<Record<string, unknown>> = [];
  for (const variant of trials.filter(trial => trial.provider === 'tricache-3tier')) {
    for (const provider of ['tricache-2tier', 'tricache-2tier-expanded'] as const) {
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
  const strict = trials.some(trial => trial.health?.settings.readProtection === true);
  const lines = [`# Cache comparison: ${runId}`, '', strict ? 'Synthetic HTTP origin; single application replica; opt-in Streams read protection and shared origin capacity. Separate contract from compatibility/control measurements.' : 'Synthetic HTTP origin; single application replica; SWR, compression, encryption and library backplanes disabled.',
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
  lines.push('', 'No significance, production ROI, fleet-consistency or universal throughput claims follow from this synthetic workload.',
    'Inspect per-request samples, freshness probes, all trial rows, package/image hashes and resource measurements before interpreting differences.', '');
  return lines.join('\n');
}
