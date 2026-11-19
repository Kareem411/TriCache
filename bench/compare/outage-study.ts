import type { RequestSample } from './client.ts';
import { parseConfig } from './config.ts';
import { distribution } from './statistics.ts';
import { makeTrace } from './workload.ts';

export const OUTAGE_PROVIDERS = ['tricache-2tier', 'tricache-2tier-expanded', 'tricache-3tier'] as const;
export const OUTAGE_PHASES = ['healthy', 'transition', 'outage', 'recovery'] as const;
export type OutagePhase = typeof OUTAGE_PHASES[number];

export function parseOutageConfig(args: string[]) {
  // Intentional fixed phase lengths and read-only traces. Multi-process mutation
  // is a separate consistency test; the benchmark backends don't use a backplane.
  const numeric = { replicas: 3, repetitions: 3, rate: 300, seed: 0xdeadbeef };
  let quick = false, skipBuild = false;
  for (const arg of args) {
    if (arg === '--quick') { quick = true; continue; }
    if (arg === '--skip-build') { skipBuild = true; continue; }
    const match = /^--(replicas|repetitions|rate|seed)=(\d+)$/.exec(arg);
    if (!match) throw new Error(`Unknown outage option: ${arg}; see --help`);
    numeric[match[1] as keyof typeof numeric] = Number(match[2]);
  }
  const { replicas, rate, seed } = numeric;
  const repetitions = quick ? 1 : numeric.repetitions;
  if (replicas < 2 || replicas > 8 || numeric.repetitions < 1 || numeric.repetitions > 10 || rate < 100 || rate > 1000 || seed > 0xffffffff) {
    throw new Error('Outage limits: 2–8 replicas, 1–10 repetitions, 100–1000 req/s, uint32 seed');
  }
  const schedule = quick
    ? { stopMs: 2000, stoppedByMs: 4000, restartMs: 6000, durationMs: 10000 }
    : { stopMs: 5000, stoppedByMs: 8000, restartMs: 14000, durationMs: 24000 };
  const config = parseConfig([`--repetitions=${repetitions}`, `--rate=${rate}`, `--requests=${schedule.durationMs * rate / 1000}`, `--seed=${seed}`,
    '--providers=tricache-2tier,tricache-2tier-expanded,tricache-3tier', '--profiles=pressure,shift',
    ...(skipBuild ? ['--skip-build'] : [])]);
  return { config, replicas, quick, schedule };
}

export type OutageConfig = ReturnType<typeof parseOutageConfig>;
type OutageProfile = 'pressure' | 'shift';

export function makeOutageTrace(study: OutageConfig, profile: OutageProfile, repetition: number) {
  const { config, schedule } = study;
  // Keep pressure constant, but introduce a new key bank in the middle of the
  // stopped period for shift, then keep it through recovery.
  const shiftIndex = Math.ceil((schedule.stoppedByMs + schedule.restartMs) / 2 * config.rate / 1000);
  return makeTrace(config, profile, repetition, shiftIndex);
}

export function routeReplica(index: number, replicas: number, seed: number): number {
  // Deterministically spread a block of arrivals across replicas. Never hash
  // by key: hot keys must reach multiple processes to expose origin fan-out.
  return (index + ((Math.imul(Math.floor(index / replicas) + 1, 0x9e3779b1) ^ seed) >>> 0)) % replicas;
}

export function phaseFor(arrivalMs: number, { stopMs, stoppedByMs, restartMs }: OutageConfig['schedule']): OutagePhase {
  if (arrivalMs < stopMs) return 'healthy';
  if (arrivalMs < stoppedByMs) return 'transition';
  if (arrivalMs < restartMs) return 'outage';
  return 'recovery';
}

// Screening limits for the synthetic workload, not customer SLOs. Thresholds
// are fixed before measurement; a failing trial is never omitted from the report.
export const OUTAGE_SCREEN = { minPeakReduction: 0.2, maxHealthyP99MsOverControl: 2, maxHealthyP99Fraction: 0.05,
  maxHealthyCpuFraction: 0.10, maxRecoveryP99MsOverControl: 5, maxRecoveryP99Fraction: 0.10,
  maxSampledMemoryFractionOfLimit: 0.90, requiredErrors: 0, requiredFreshnessViolations: 0 } as const;

export interface OutageScreenMetrics {
  peakOriginReadsPerSecond: number;
  healthyP99Ms: number;
  healthyCpuMs: number;
  recoveryP99Ms: number;
  peakMemoryFractionOfLimit: number;
  errors: number;
  freshnessViolations: number;
  recovered: boolean;
}

export function screenSpill(spill: OutageScreenMetrics, control: OutageScreenMetrics) {
  const peakReduction = control.peakOriginReadsPerSecond > 0
    ? 1 - spill.peakOriginReadsPerSecond / control.peakOriginReadsPerSecond : null;
  const { minPeakReduction, maxHealthyP99MsOverControl, maxHealthyP99Fraction, maxHealthyCpuFraction,
    maxRecoveryP99MsOverControl, maxRecoveryP99Fraction, maxSampledMemoryFractionOfLimit, requiredErrors, requiredFreshnessViolations } = OUTAGE_SCREEN;
  const checks = { peakOrigin: peakReduction !== null && peakReduction >= minPeakReduction,
    healthyP99: spill.healthyP99Ms <= control.healthyP99Ms + Math.max(maxHealthyP99MsOverControl, control.healthyP99Ms * maxHealthyP99Fraction),
    healthyCpu: spill.healthyCpuMs <= control.healthyCpuMs * (1 + maxHealthyCpuFraction),
    recoveryP99: spill.recoveryP99Ms <= control.recoveryP99Ms + Math.max(maxRecoveryP99MsOverControl, control.recoveryP99Ms * maxRecoveryP99Fraction),
    memory: spill.peakMemoryFractionOfLimit <= maxSampledMemoryFractionOfLimit,
    errors: spill.errors === requiredErrors && control.errors === requiredErrors,
    freshness: spill.freshnessViolations === requiredFreshnessViolations && control.freshnessViolations === requiredFreshnessViolations,
    recovered: spill.recovered && control.recovered };
  return { peakReduction, checks, passed: Object.values(checks).every(Boolean) };
}

/** Phase assignment is by offered arrival, retaining client backlog in latency. */
export function summarizeOutageRequests(samples: RequestSample[], schedule: OutageConfig['schedule'], replicas: number) {
  const byPhase: Record<OutagePhase, RequestSample[]> = { healthy: [], transition: [], outage: [], recovery: [] };
  for (const sample of samples) byPhase[phaseFor(sample.arrivalMs, schedule)].push(sample);
  const summarize = (phase: OutagePhase) => {
    const batch = byPhase[phase];
    const deadline = phase === 'healthy' ? schedule.stopMs : phase === 'transition' ? schedule.stoppedByMs : phase === 'outage' ? schedule.restartMs : Infinity;
    const errors = batch.filter(sample => sample.error).length;
    const replicasSeen = Array<number>(replicas).fill(0);
    for (const { replica } of batch) if (replica !== undefined) replicasSeen[replica]++;
    return { requests: batch.length, errors, errorRate: batch.length ? errors / batch.length : 0, replicasSeen,
      wrongValues: batch.filter(sample => sample.wrongValue).length, staleVersions: batch.filter(sample => sample.staleVersion).length,
      expiredValues: batch.filter(sample => sample.expiredValue).length,
      dispatchPastPhase: batch.filter(sample => sample.dispatchMs >= deadline).length,
      completePastPhase: batch.filter(sample => sample.responseMs >= deadline).length,
      latencyMs: distribution(batch.map(sample => sample.responseMs - sample.arrivalMs)),
      serviceLatencyMs: distribution(batch.map(sample => sample.responseMs - sample.dispatchMs)),
      dispatchBacklogMs: distribution(batch.map(sample => Math.max(0, sample.dispatchMs - sample.arrivalMs))) };
  };
  return { healthy: summarize('healthy'), transition: summarize('transition'), outage: summarize('outage'), recovery: summarize('recovery') };
}

/** Peak over half-open rolling one-second windows entirely within confirmed downtime. */
export function stoppedOriginLoad(readStarts: readonly number[], start: number, end: number) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end - start < 1000) throw new Error('No complete second during the confirmed outage');
  if (readStarts.some((value, i) => !Number.isFinite(value) || value < 0 || (i > 0 && value < readStarts[i - 1]))) throw new Error('Invalid origin timeline');
  const reads = readStarts.filter(value => value >= start && value < end);
  let left = 0, right = 0, peak = 0, peakStart = start;
  // A maximum window can start on an arrival, or at the last eligible start.
  const lastStart = end - 1000;
  for (const at of reads) {
    const windowStart = Math.min(at, lastStart);
    while (left < reads.length && reads[left] < windowStart) left++;
    while (right < reads.length && reads[right] < windowStart + 1000) right++;
    if (right - left > peak) { peak = right - left; peakStart = windowStart; }
    if (windowStart === lastStart) break;
  }
  return { peakReadsPerSecond: peak, peakStart, totalReads: reads.length, elapsedMs: end - start };
}
