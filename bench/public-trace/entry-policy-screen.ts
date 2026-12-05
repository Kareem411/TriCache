import { conservativePolicy, l1MaxEntries, replaySeeds, s3fifoPolicy } from './l1-replay.ts';
import type { ReplayEvent } from './l1-replay.ts';
import type { L1Policy } from './l1-replay.ts';

export interface EntryPolicyCell {
  policy: L1Policy;
  capacityBytes: number;
  seed: number;
  gateComparisons?: number;
  events: number;
  reads: number;
  misses: number;
  readBytes: number;
  missBytes: number;
  peakEntries: number;
  peakPackedBytes: number;
  cpuUserUs: number;
  cpuSystemUs: number;
  memoryPeak: { rss: number };
  hooksMatchPlainReplay?: boolean;
}

export const entryPolicyCapacities = [4 * 1024 ** 2, 16 * 1024 ** 2] as const;
export const entryPolicyPolicies = ['wtinylfu', s3fifoPolicy, conservativePolicy] as const;

export function markMeasuredEntryPolicyEvent(event: ReplayEvent, setPhase: (measured: boolean) => void) {
  setPhase(event.phase === 1);
}

export function screenEntryPolicy(cells: readonly EntryPolicyCell[], expected: {
  cluster: string;
  reads: number;
  readBytes: number;
  events: number;
}) {
  const errors: string[] = [];
  const lookup = (capacityBytes: number, policy: L1Policy, seed: number) => {
    const matches = cells.filter(cell => cell.capacityBytes === capacityBytes && cell.policy === policy && cell.seed === seed);
    if (matches.length !== 1) throw new Error(`Expected one cell for ${capacityBytes}/${policy}/${seed}`);
    return matches[0];
  };
  for (const capacityBytes of entryPolicyCapacities) {
    for (const policy of entryPolicyPolicies) {
      for (const seed of replaySeeds) {
        const cell = lookup(capacityBytes, policy, seed);
        if (cell.reads !== expected.reads || cell.readBytes !== expected.readBytes || cell.events !== expected.events) {
          errors.push(`${expected.cluster}/${capacityBytes}/${policy}/${seed}: denominator mismatch`);
        }
        if (cell.peakEntries > l1MaxEntries || cell.peakPackedBytes > capacityBytes) {
          errors.push(`${expected.cluster}/${capacityBytes}/${policy}/${seed}: L1 capacity exceeded`);
        }
        if (cell.hooksMatchPlainReplay === false) {
          errors.push(`${expected.cluster}/${capacityBytes}/${policy}/${seed}: instrumentation changed replay counts`);
        }
      }
    }
  }
  if (cells.length !== entryPolicyCapacities.length * entryPolicyPolicies.length * replaySeeds.length) {
    errors.push('Incomplete or duplicate evaluation matrix');
  }
  const median = (values: number[]) => {
    const ordered = [...values].sort((a, b) => a - b);
    return ordered[Math.floor(ordered.length / 2)];
  };
  const decisions = entryPolicyCapacities.flatMap(capacityBytes => (['wtinylfu', s3fifoPolicy] as const).map(control => {
    const target = capacityBytes === 16 * 1024 ** 2;
    const pairs = replaySeeds.map(seed => {
      const candidate = lookup(capacityBytes, conservativePolicy, seed);
      const baseline = lookup(capacityBytes, control, seed);
      return {
        seed,
        candidate,
        baseline,
        readPoints: 100 * (candidate.misses - baseline.misses) / baseline.reads,
        bytePoints: 100 * (candidate.missBytes - baseline.missBytes) / baseline.readBytes,
      };
    });
    const candidateCpu = median(pairs.map(({ candidate }) => (candidate.cpuUserUs + candidate.cpuSystemUs) / 1000));
    const controlCpu = median(pairs.map(({ baseline }) => (baseline.cpuUserUs + baseline.cpuSystemUs) / 1000));
    const candidateRss = median(pairs.map(({ candidate }) => candidate.memoryPeak.rss));
    const controlRss = median(pairs.map(({ baseline }) => baseline.memoryPeak.rss));
    const checks = {
      targetEntryBound: !target || control !== 'wtinylfu' || pairs.every(({ baseline }) => baseline.peakEntries === l1MaxEntries &&
        baseline.peakPackedBytes < 0.9 * capacityBytes),
      gateObserved: !target || control !== 'wtinylfu' || pairs.every(({ candidate, baseline }) =>
        (candidate.gateComparisons ?? 0) >= 1000 && (baseline.gateComparisons ?? 0) >= 1000),
      readMisses: pairs.every(pair => pair.readPoints <= 0.5),
      byteMisses: pairs.every(pair => pair.bytePoints <= (target && control === 'wtinylfu' ? -2 : 1)),
      cpu: candidateCpu - controlCpu <= Math.max(controlCpu * 0.1, 50),
      rss: candidateRss - controlRss <= Math.max(controlRss * 0.1, 8 * 1024 ** 2),
    };
    return { capacityBytes, control, target, pairs: pairs.map(({ seed, readPoints, bytePoints }) => ({ seed, readPoints, bytePoints })),
      candidateCpu, controlCpu, candidateRss, controlRss, checks,
      passed: Object.values(checks).every(Boolean) };
  }));
  return { cluster: expected.cluster, complete: errors.length === 0, errors,
    targetBound: decisions.some(result => result.target && result.control === 'wtinylfu') &&
      decisions.filter(result => result.target && result.control === 'wtinylfu').every(result => result.checks.targetEntryBound),
    decisions, passed: errors.length === 0 && decisions.every(result => result.passed),
    traceEventCount: expected.events, noWritePayloads: true };
}
