import type { CompareConfig } from './config.ts';
import type { Trace } from './workload.ts';
import type { SpillAdmissionShadowMetrics } from '../../src/types.ts';

export interface CheckpointReply {
  appElapsedMs: number;
  activeRequests: number;
  backend: { metrics?: { disk?: { admissionShadow?: SpillAdmissionShadowMetrics } } };
}
export interface RequestCheckpoint {
  index: number;
  label: string;
  requestedAtMs: number;
  completedAtMs: number;
  completedBefore: number;
  pendingBefore: number;
  completedAfter: number;
  pendingAfter: number;
  snapshot?: CheckpointReply;
  error?: string;
}

/** Labels and boundaries stay in benchmark artifacts, never in policy inputs. */
export function checkpointPlan(config: CompareConfig, trace: Trace): Array<{ index: number; label: string }> {
  if (!config.spillShadowPhaseSnapshots) return [];
  return checkpointPlanFor(config.requests, trace.phases?.[1]?.startIndex);
}
export function checkpointPlanFor(requests: number, boundary?: number): Array<{ index: number; label: string }> {
  const result = [{ index: Math.floor(requests / 2), label: 'mid-workload' }];
  if (boundary !== undefined) {
    const remaining = requests - boundary;
    result.push({ index: boundary, label: 'before-new-phase-dispatch' },
      { index: boundary + Math.floor(remaining / 3), label: 'early-new-phase' },
      { index: boundary + Math.floor(remaining * 2 / 3), label: 'late-new-phase' });
  }
  return result.filter((point, index) => point.index > 0 && point.index < requests &&
    result.findIndex(other => other.index === point.index) === index).sort((left, right) => left.index - right.index);
}

export function validCheckpointReply(value: CheckpointReply): boolean {
  return Boolean(value && Number.isFinite(value.appElapsedMs) && value.appElapsedMs >= 0 &&
    Number.isSafeInteger(value.activeRequests) && value.activeRequests >= 0 && value.backend && typeof value.backend === 'object');
}
