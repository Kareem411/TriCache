import { createHash, createHmac, randomBytes } from 'node:crypto';
import type {
  SpillAdmissionShadowOptions, SpillAdmissionShadowMetrics, SpillShadowReason, SpillShadowCensorReason,
  SpillShadowFreshCost, SpillShadowCalibrationCosts, SpillShadowReasonOutcome,
} from './types.js';
import { SpillShadowCalibration, SPILL_CALIBRATION_SETTINGS, SPILL_CALIBRATION_REASONS } from './spill-shadow-calibration.js';
import type { CalibrationDecision } from './spill-shadow-calibration.js';
import { SpillShadowExploration, SPILL_EXPLORATION_REASONS } from './spill-shadow-exploration.js';
import type { ExplorationDecision } from './spill-shadow-exploration.js';

export const SPILL_SHADOW_MAX_TRACKED = 4096;
const COST_SAMPLES = 64;
const MIN_COST_SAMPLES = 16;
const REASONS: SpillShadowReason[] = ['redis-unavailable', 'critical', 'memory-pressure', 'write-pressure',
  'expiring', 'low-reuse', 'insufficient-cost-samples', 'cost-exceeds-benefit', 'positive-benefit'];
const CENSORS: SpillShadowCensorReason[] = ['capacity', 'superseded', 'invalidation', 'uncommitted', 'removed',
  'version-mismatch', 'unverifiable-version', 'shutdown'];

export function resolveSpillShadowOptions(value?: boolean | SpillAdmissionShadowOptions): Required<SpillAdmissionShadowOptions> | null {
  if (value === undefined || value === false) return null;
  if (value !== true && (!value || typeof value !== 'object' || Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null))) {
    throw new Error('spillAdmissionShadow must be a boolean or a shadow options object');
  }
  const options = value === true ? {} : value;
  for (const key of Object.keys(options)) {
    if (key !== 'maxTrackedEntries' && key !== 'observationWindowMs' && key !== 'calibration' && key !== 'exploration') throw new Error(`Unknown spill shadow option: ${key}`);
  }
  const maxTrackedEntries = options.maxTrackedEntries ?? 1024;
  const observationWindowMs = options.observationWindowMs ?? 5000;
  const calibration = options.calibration === undefined ? false : options.calibration;
  const exploration = options.exploration === undefined ? false : options.exploration;
  if (typeof calibration !== 'boolean') throw new Error('Spill shadow calibration must be a boolean');
  if (typeof exploration !== 'boolean') throw new Error('Spill shadow exploration must be a boolean');
  if (exploration && !calibration) throw new Error('Spill shadow exploration requires calibration');
  if (!Number.isInteger(maxTrackedEntries) || maxTrackedEntries < 1 || maxTrackedEntries > SPILL_SHADOW_MAX_TRACKED) {
    throw new Error('Spill shadow maxTrackedEntries must be an integer from 1 to 4096');
  }
  if (!Number.isInteger(observationWindowMs) || observationWindowMs < 100 || observationWindowMs > 300000) {
    throw new Error('Spill shadow observationWindowMs must be an integer from 100 to 300000');
  }
  return { maxTrackedEntries, observationWindowMs, calibration, exploration };
}

export function shadowProposal(reason: SpillShadowReason): 'spill' | 'skip' {
  return reason === 'redis-unavailable' || reason === 'critical' || reason === 'insufficient-cost-samples' || reason === 'positive-benefit' ? 'spill' : 'skip';
}

/** Fixed-capacity rolling means. A batch latency is deliberately not a single-key latency. */
class CostWindow {
  private readonly values = new Float64Array(COST_SAMPLES);
  private readonly times = new Float64Array(COST_SAMPLES);
  private index = 0;
  count = 0;
  record(ms: number, now = performance.now()): void {
    if (!Number.isFinite(ms) || ms < 0 || !Number.isFinite(now)) return;
    const slot = this.index++ & (COST_SAMPLES - 1);
    this.values[slot] = ms; this.times[slot] = now;
    this.count++;
  }
  mean(): number | null {
    const size = Math.min(this.count, COST_SAMPLES);
    if (!size) return null;
    let total = 0;
    for (let index = 0; index < size; index++) total += this.values[index];
    return total / size;
  }
  recent(now: number): SpillShadowFreshCost {
    let samples = 0, total = 0, max = 0, lastSampleAgeMs: number | null = null;
    for (let index = 0; index < Math.min(this.count, COST_SAMPLES); index++) {
      const age = now - this.times[index];
      if (age < 0 || !Number.isFinite(age)) continue;
      lastSampleAgeMs = lastSampleAgeMs === null ? age : Math.min(lastSampleAgeMs, age);
      if (age > SPILL_CALIBRATION_SETTINGS.maxCostAgeMs) continue;
      samples++; total += this.values[index]; max = Math.max(max, this.values[index]);
    }
    return { samples, meanMs: samples ? total / samples : null, maxMs: samples ? max : null, lastSampleAgeMs };
  }
}

export interface ShadowCandidate {
  token: number;
  bytes: number;
  preparationMs: number;
  expiresAt: number;
  setAt?: number;
  hits: number;
  lastAccess: number;
  priority: number;
  frequency: number;
}

export interface ShadowContext { redisAvailable: boolean; writePressure: boolean }
export type ShadowWriteOutcome = 'stored' | 'obsolete' | 'failed' | 'dropped';
type ResourceSample = Omit<SpillAdmissionShadowMetrics['resources'], 'sampleAgeMs'>;
interface TrackedCandidate {
  token: number; setAt: number; expiresAt: number; deadline: number; spill: boolean; stored: boolean; storedAt: number;
  reason: number; calibrationReason: number; calibrationSpill: boolean; cohort: 0 | 1; fullWindow: boolean;
  bytes: number;
  preparedAt: number; explorationReason: number; explorationSpill: boolean; exploratory: boolean; demandSeen: boolean;
}

/**
 * Experimental heuristic, NOT an admission controller or a calibrated reuse model.
 * Only fixed-length instance-salted digests and scalar version/timing metadata survive a call.
 * No timer, raw key, payload, unbounded history, or counterfactual latency/CPU savings.
 */
export class SpillAdmissionShadow {
  private readonly salt = randomBytes(32);
  private readonly candidates = new Map<string, TrackedCandidate>();
  private cursor?: MapIterator<[string, TrackedCandidate]>;
  private readonly preparation = new CostWindow();
  private readonly physicalWrite = new CostWindow();
  private readonly queueWait = new CostWindow();
  private readonly diskLoad = new CostWindow();
  private readonly redisSingleRead = new CostWindow();
  private readonly redisBatchRead = new CostWindow();
  private prepared = 0;
  private peakTracked = 0;
  private closed = false;
  private readonly proposals = { spill: 0, skip: 0, spillBytes: 0, skipBytes: 0,
    reasons: Object.fromEntries(REASONS.map(reason => [reason, 0])) as Record<SpillShadowReason, number> };
  private readonly observations = {
    spill: { reused: 0, noObservedReuseWithinWindow: 0, censored: 0 },
    skip: { reused: 0, noObservedReuseWithinWindow: 0, censored: 0 },
  };
  private readonly censored = Object.fromEntries(CENSORS.map(reason => [reason, 0])) as Record<SpillShadowCensorReason, number>;
  private readonly writes = { stored: 0, obsolete: 0, failed: 0, dropped: 0 };
  private readonly reasonOutcomes = Object.fromEntries(REASONS.map(reason => [reason,
    { reused: 0, noObservedReuseWithinWindow: 0, censored: 0 }])) as Record<SpillShadowReason, { reused: number; noObservedReuseWithinWindow: number; censored: number }>;
  private readonly calibration: SpillShadowCalibration | null;
  private readonly calibrationPreparation: CostWindow | null;
  private readonly calibrationPhysical: CostWindow | null;
  private readonly exploration: SpillShadowExploration | null;
  private readonly explorationPreparation: CostWindow | null;
  private readonly explorationPhysical: CostWindow | null;
  private resources: ResourceSample = { source: 'unavailable', usedBytes: null, limitBytes: null };
  private resourceSampleAt: number | null = null;

  private readonly options: Required<SpillAdmissionShadowOptions>;
  constructor(options: SpillAdmissionShadowOptions = {}) {
    this.options = resolveSpillShadowOptions(options)!;
    this.calibration = this.options.calibration ? new SpillShadowCalibration() : null;
    this.calibrationPreparation = this.calibration ? new CostWindow() : null;
    this.calibrationPhysical = this.calibration ? new CostWindow() : null;
    this.exploration = this.options.exploration ? new SpillShadowExploration() : null;
    this.explorationPreparation = this.exploration ? new CostWindow() : null;
    this.explorationPhysical = this.exploration ? new CostWindow() : null;
  }
  get explorationEnabled(): boolean { return this.exploration !== null; }

  private calibrationCosts(now: number): SpillShadowCalibrationCosts {
    return { preparation: this.calibrationPreparation!.recent(now), physicalSave: this.calibrationPhysical!.recent(now), redisSingleRead: this.redisSingleRead.recent(now) };
  }

  private calibrationDecision(candidate: TrackedCandidate): CalibrationDecision {
    return { spill: candidate.calibrationSpill, reason: candidate.calibrationReason, cohort: candidate.cohort };
  }
  private explorationCosts(now: number): SpillShadowCalibrationCosts {
    return { preparation: this.explorationPreparation!.recent(now), physicalSave: this.explorationPhysical!.recent(now),
      redisSingleRead: this.redisSingleRead.recent(now) };
  }
  private explorationDecision(candidate: TrackedCandidate): ExplorationDecision {
    return { spill: candidate.explorationSpill, reason: candidate.explorationReason, cohort: candidate.cohort, exploratory: candidate.exploratory };
  }

  /** Incoming demand is a risk signal, not a successful-read or reuse label. */
  observeAccess(key: string, now = performance.now(), wallNow = Date.now()): void {
    if (this.closed || !this.exploration || !this.candidates.size) return;
    const digest = this.digest(key), candidate = this.candidates.get(digest);
    if (!candidate || this.expire(digest, candidate, now, wallNow) || candidate.demandSeen || now < candidate.preparedAt ||
        SPILL_EXPLORATION_REASONS[candidate.explorationReason] !== 'cohort-low-reuse') return;
    candidate.demandSeen = true; this.exploration.observeDemand(candidate.cohort, now);
  }

  updateResources(sample: ResourceSample, now = performance.now()): void {
    if (this.closed) return;
    const limitBytes = sample.limitBytes !== null && Number.isFinite(sample.limitBytes) && sample.limitBytes > 0 ? sample.limitBytes : null;
    const usedBytes = sample.usedBytes !== null && Number.isFinite(sample.usedBytes) && sample.usedBytes >= 0 ? sample.usedBytes : null;
    this.resources = { source: usedBytes === null || limitBytes === null ? 'unavailable' : sample.source, usedBytes, limitBytes };
    this.resourceSampleAt = now;
  }

  private digestHash(hash: string): string { return createHmac('sha256', this.salt).update(hash).digest('hex'); }
  private digest(key: string): string { return this.digestHash(createHash('sha256').update(key).digest('hex')); }

  private propose(entry: ShadowCandidate, context: ShadowContext, wallNow: number): { spill: boolean; reason: SpillShadowReason } {
    if (!context.redisAvailable) return { spill: true, reason: 'redis-unavailable' };
    if (entry.priority === 4) return { spill: true, reason: 'critical' };
    const { usedBytes, limitBytes } = this.resources;
    if (usedBytes !== null && limitBytes !== null && (usedBytes / limitBytes >= 0.85 || limitBytes - usedBytes < entry.bytes)) {
      return { spill: false, reason: 'memory-pressure' };
    }
    if (context.writePressure) return { spill: false, reason: 'write-pressure' };
    const remaining = entry.expiresAt - wallNow;
    if (remaining <= 100) return { spill: false, reason: 'expiring' };
    // Frequency is approximate (Count-Min collisions/ageing); this is deliberately
    // falsifiable in shadow mode, not a claim that a first-seen entry has no future value.
    const hits = Number.isFinite(entry.hits) ? entry.hits : 0;
    const frequency = Number.isFinite(entry.frequency) ? entry.frequency : 0;
    const priorReuses = Math.max(0, Math.min(64, Math.max(hits, frequency)) - 1);
    if (priorReuses === 0) return { spill: false, reason: 'low-reuse' };
    if ([this.preparation, this.physicalWrite, this.diskLoad, this.redisSingleRead].some(cost => cost.count < MIN_COST_SAMPLES)) {
      return { spill: true, reason: 'insufficient-cost-samples' };
    }
    const age = Math.max(1000, wallNow - (entry.setAt ?? entry.lastAccess));
    const idle = Number.isFinite(entry.lastAccess) ? Math.max(0, wallNow - entry.lastAccess) : age;
    const reuses = Math.min(32, priorReuses * Math.min(remaining, this.options.observationWindowMs) / (age + idle));
    const benefit = reuses * (this.redisSingleRead.mean()! - this.diskLoad.mean()!);
    const cost = this.preparation.mean()! + this.physicalWrite.mean()!;
    return benefit > cost ? { spill: true, reason: 'positive-benefit' } : { spill: false, reason: 'cost-exceeds-benefit' };
  }

  prepare(key: string, entry: ShadowCandidate, context: ShadowContext, now = performance.now(), wallNow = Date.now()): void {
    if (this.closed) return;
    this.sweep(now, wallNow, 16);
    this.preparation.record(entry.preparationMs, now);
    if (entry.bytes > 0 && entry.bytes <= SPILL_CALIBRATION_SETTINGS.maxEntryBytes) this.calibrationPreparation?.record(entry.preparationMs, now);
    if (entry.bytes > 0 && entry.bytes <= SPILL_CALIBRATION_SETTINGS.maxEntryBytes) this.explorationPreparation?.record(entry.preparationMs, now);
    const proposal = this.propose(entry, context, wallNow);
    const reason = REASONS.indexOf(proposal.reason);
    const { usedBytes, limitBytes } = this.resources;
    const calibrated = this.calibration?.decide({ bytes: entry.bytes, hits: entry.hits, priority: entry.priority,
      remainingTtlMs: entry.expiresAt - wallNow, ...context,
      memoryPressure: usedBytes !== null && limitBytes !== null && (usedBytes / limitBytes >= 0.85 || limitBytes - usedBytes < entry.bytes) },
    this.calibrationCosts(now), [this.calibrationPreparation!.count, this.calibrationPhysical!.count, this.redisSingleRead.count], now);
    const explored = this.exploration?.decide({ bytes: entry.bytes, hits: entry.hits, priority: entry.priority,
      remainingTtlMs: entry.expiresAt - wallNow, ...context,
      memoryPressure: usedBytes !== null && limitBytes !== null && (usedBytes / limitBytes >= 0.85 || limitBytes - usedBytes < entry.bytes) },
    this.explorationCosts(now), [this.explorationPreparation!.count, this.explorationPhysical!.count, this.redisSingleRead.count], now);
    const cohort = proposal.spill ? 'spill' : 'skip';
    this.prepared++;
    this.proposals[cohort]++;
    this.proposals[proposal.spill ? 'spillBytes' : 'skipBytes'] += entry.bytes;
    this.proposals.reasons[proposal.reason]++;
    if (calibrated) this.calibration!.prepared(calibrated, entry.bytes);
    if (explored) this.exploration!.prepared(explored, entry.bytes);
    // Missing version stamps cannot safely attribute a later disk read to this preparation.
    if (entry.setAt === undefined || !Number.isFinite(entry.setAt)) {
      this.observations[cohort].censored++;
      this.censored['unverifiable-version']++;
      this.reasonOutcomes[proposal.reason].censored++;
      if (calibrated) this.calibration!.censor(calibrated);
      if (explored) this.exploration!.censor(explored);
      return;
    }
    const digest = this.digest(key);
    const previous = this.candidates.get(digest);
    if (previous && !this.expire(digest, previous, now, wallNow)) this.finish(digest, previous, 'superseded');
    if (this.candidates.size >= this.options.maxTrackedEntries) {
      const oldest = this.candidates.entries().next().value!;
      if (!this.expire(oldest[0], oldest[1], now, wallNow)) this.finish(oldest[0], oldest[1], 'capacity');
    }
    this.candidates.set(digest, { token: entry.token, setAt: entry.setAt, expiresAt: entry.expiresAt,
      deadline: now + Math.min(this.options.observationWindowMs, Math.max(0, entry.expiresAt - wallNow)), spill: proposal.spill, stored: false, storedAt: 0,
      reason, calibrationReason: calibrated?.reason ?? -1, calibrationSpill: calibrated?.spill ?? true, cohort: calibrated?.cohort ?? 0, fullWindow: false, bytes: entry.bytes,
      preparedAt: now, explorationReason: explored?.reason ?? -1, explorationSpill: explored?.spill ?? true, exploratory: explored?.exploratory ?? false, demandSeen: false });
    this.peakTracked = Math.max(this.peakTracked, this.candidates.size);
  }

  settled(key: string, token: number, outcome: ShadowWriteOutcome, physicalMs: number | null, queueMs: number,
    now = performance.now(), wallNow = Date.now(), bytes?: number): void {
    if (this.closed) return;
    this.writes[outcome]++;
    // Caller timeout is not physical completion. Only committed physical tasks calibrate write cost.
    if (outcome === 'stored' && physicalMs !== null) {
      this.physicalWrite.record(physicalMs, now);
      this.queueWait.record(queueMs, now);
      if (bytes !== undefined && bytes > 0 && bytes <= SPILL_CALIBRATION_SETTINGS.maxEntryBytes) this.calibrationPhysical?.record(physicalMs, now);
    }
    if (!this.candidates.size) return;
    const digest = this.digest(key), candidate = this.candidates.get(digest);
    if (!candidate || candidate.token !== token) return;
    if (outcome === 'stored' && physicalMs !== null && candidate.explorationSpill && candidate.bytes > 0 && candidate.bytes <= SPILL_CALIBRATION_SETTINGS.maxEntryBytes) {
      this.explorationPhysical?.record(physicalMs, now);
    }
    if (outcome === 'stored' && physicalMs !== null && bytes === undefined && candidate.bytes > 0 && candidate.bytes <= SPILL_CALIBRATION_SETTINGS.maxEntryBytes) {
      this.calibrationPhysical?.record(physicalMs, now);
    }
    if (outcome !== 'stored') { this.finish(digest, candidate, 'uncommitted'); return; }
    candidate.stored = true;
    candidate.storedAt = now;
    candidate.fullWindow = candidate.expiresAt - wallNow >= this.options.observationWindowMs;
    candidate.deadline = now + Math.min(this.options.observationWindowMs, Math.max(0, candidate.expiresAt - wallNow));
    this.expire(digest, candidate, now, wallNow);
  }

  recordDiskHit(key: string, entry: { setAt?: number; expiresAt: number }, loadMs: number,
    now = performance.now(), wallNow = Date.now(), readStartedAt = now): void {
    if (this.closed) return;
    this.diskLoad.record(loadMs, now);
    if (!this.candidates.size) return;
    const digest = this.digest(key), candidate = this.candidates.get(digest);
    if (!candidate || this.expire(digest, candidate, now, wallNow) || !candidate.stored ||
        !Number.isFinite(readStartedAt) || readStartedAt < candidate.storedAt) return;
    if (entry.setAt !== candidate.setAt || entry.expiresAt !== candidate.expiresAt) {
      this.finish(digest, candidate, 'version-mismatch'); return;
    }
    this.observations[candidate.spill ? 'spill' : 'skip'].reused++;
    this.reasonOutcomes[REASONS[candidate.reason]].reused++;
    this.calibration?.outcome(this.calibrationDecision(candidate), true, candidate.fullWindow, now, candidate.bytes);
    this.exploration?.outcome(this.explorationDecision(candidate), true, candidate.fullWindow, now, candidate.bytes);
    this.candidates.delete(digest);
  }

  recordRedisSingleRead(ms: number, now = performance.now()): void { if (!this.closed) this.redisSingleRead.record(ms, now); }
  recordRedisBatchRead(ms: number, now = performance.now()): void { if (!this.closed) this.redisBatchRead.record(ms, now); }

  /** Known pruning/deletion and missing/corrupt files are incomplete observations, not wasted-write evidence. */
  recordRemoval(hash: string, token: number, setAt: number, now = performance.now(), wallNow = Date.now()): void {
    if (this.closed || !this.candidates.size) return;
    const digest = this.digestHash(hash), candidate = this.candidates.get(digest);
    if (candidate?.stored && candidate.token === token && Math.floor(candidate.setAt) === setAt && !this.expire(digest, candidate, now, wallNow)) {
      this.finish(digest, candidate, 'removed');
    }
  }

  recordDiskMiss(key: string, now = performance.now(), wallNow = Date.now()): void {
    if (this.closed || !this.candidates.size) return;
    const digest = this.digest(key), candidate = this.candidates.get(digest);
    if (candidate?.stored && !this.expire(digest, candidate, now, wallNow)) this.finish(digest, candidate, 'removed');
  }

  rejectDiskHit(key: string, entry: { setAt?: number; expiresAt: number }, now = performance.now(), wallNow = Date.now(), readStartedAt = now): void {
    if (this.closed || !this.candidates.size) return;
    const digest = this.digest(key), candidate = this.candidates.get(digest);
    if (candidate?.stored && Number.isFinite(readStartedAt) && readStartedAt >= candidate.storedAt &&
        candidate.setAt === entry.setAt && candidate.expiresAt === entry.expiresAt && !this.expire(digest, candidate, now, wallNow)) {
      this.finish(digest, candidate, 'removed');
    }
  }

  invalidate(key: string): void {
    if (this.closed || !this.candidates.size) return;
    const digest = this.digest(key), candidate = this.candidates.get(digest);
    if (candidate) this.finish(digest, candidate, 'invalidation');
  }

  censorAll(reason: 'invalidation' | 'shutdown'): void {
    for (const [digest, candidate] of this.candidates) this.finish(digest, candidate, reason);
    this.cursor = undefined;
    if (reason === 'invalidation') this.calibration?.resetLearning();
    if (reason === 'invalidation') this.exploration?.resetLearning();
  }

  private finish(digest: string, candidate: TrackedCandidate, reason: SpillShadowCensorReason): void {
    this.observations[candidate.spill ? 'spill' : 'skip'].censored++;
    this.censored[reason]++;
    this.reasonOutcomes[REASONS[candidate.reason]].censored++;
    this.calibration?.censor(this.calibrationDecision(candidate));
    this.exploration?.censor(this.explorationDecision(candidate));
    this.candidates.delete(digest);
  }

  private expire(digest: string, candidate: TrackedCandidate, now: number, wallNow: number): boolean {
    if (candidate.deadline > now && candidate.expiresAt > wallNow) return false;
    if (!candidate.stored) this.finish(digest, candidate, 'uncommitted');
    else {
      this.observations[candidate.spill ? 'spill' : 'skip'].noObservedReuseWithinWindow++;
      this.reasonOutcomes[REASONS[candidate.reason]].noObservedReuseWithinWindow++;
      this.calibration?.outcome(this.calibrationDecision(candidate), false, candidate.fullWindow && now >= candidate.deadline, now, candidate.bytes);
      this.exploration?.outcome(this.explorationDecision(candidate), false, candidate.fullWindow && now >= candidate.deadline, now, candidate.bytes);
      this.candidates.delete(digest);
    }
    return true;
  }

  private sweep(now: number, wallNow: number, budget: number): void {
    if (!this.candidates.size) { this.cursor = undefined; return; }
    this.cursor ??= this.candidates.entries();
    for (let index = 0; index < budget; index++) {
      const next = this.cursor.next();
      if (next.done) { this.cursor = undefined; break; }
      this.expire(next.value[0], next.value[1], now, wallNow);
    }
  }

  snapshot(now = performance.now(), wallNow = Date.now()): SpillAdmissionShadowMetrics {
    let pending = 0;
    const trackedByProposal = { spill: 0, skip: 0 };
    const openByReason = Array<number>(REASONS.length).fill(0);
    const calibrationOpen = this.calibration ? Array<number>(SPILL_CALIBRATION_REASONS.length).fill(0) : null;
    const explorationOpen = this.exploration ? Array<number>(SPILL_EXPLORATION_REASONS.length).fill(0) : null;
    for (const [digest, candidate] of this.candidates) {
      if (!this.expire(digest, candidate, now, wallNow)) {
        if (!candidate.stored) pending++;
        trackedByProposal[candidate.spill ? 'spill' : 'skip']++;
        openByReason[candidate.reason]++;
        if (calibrationOpen) calibrationOpen[candidate.calibrationReason]++;
        if (explorationOpen) explorationOpen[candidate.explorationReason]++;
      }
    }
    const byReason = Object.fromEntries(REASONS.map((reason, index) => [reason,
      { proposal: shadowProposal(reason), prepared: this.proposals.reasons[reason], ...this.reasonOutcomes[reason], open: openByReason[index] }])) as Record<SpillShadowReason, SpillShadowReasonOutcome>;
    return { mode: 'shadow', policyVersion: 'reuse-cost-v0', observationVersion: 2,
      maxTrackedEntries: this.options.maxTrackedEntries, observationWindowMs: this.options.observationWindowMs, prepared: this.prepared,
      tracked: this.candidates.size, trackedByProposal, peakTracked: this.peakTracked, pending,
      proposals: { ...this.proposals, reasons: { ...this.proposals.reasons } },
      observations: { spill: { ...this.observations.spill }, skip: { ...this.observations.skip } },
      censored: { ...this.censored }, writes: { ...this.writes },
      byReason,
      ...(this.calibration && { calibration: this.calibration.snapshot(calibrationOpen!, now, this.calibrationCosts(now)) }),
      ...(this.exploration && { exploration: this.exploration.snapshot(explorationOpen!, now, this.explorationCosts(now)) }),
      costs: { preparationMeanMs: this.preparation.mean(), physicalSaveMeanMs: this.physicalWrite.mean(), queueWaitMeanMs: this.queueWait.mean(),
        diskLoadMeanMs: this.diskLoad.mean(), redisSingleReadMeanMs: this.redisSingleRead.mean(), redisBatchReadMeanMs: this.redisBatchRead.mean(),
        samples: { preparation: this.preparation.count, physicalSave: this.physicalWrite.count, diskLoad: this.diskLoad.count,
          redisSingleRead: this.redisSingleRead.count, redisBatchRead: this.redisBatchRead.count } },
      resources: { ...this.resources, sampleAgeMs: this.resourceSampleAt === null ? null : Math.max(0, now - this.resourceSampleAt) } };
  }

  close(): void { this.censorAll('shutdown'); this.closed = true; }
}
