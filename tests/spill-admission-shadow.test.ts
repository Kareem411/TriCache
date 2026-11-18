import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { SpillAdmissionShadow, resolveSpillShadowOptions } from '../src/spill-admission-shadow';
import type { ShadowCandidate } from '../src/spill-admission-shadow';
import type { SpillAdmissionShadowMetrics } from '../src/types';
import type { SpillShadowReasonOutcome } from '../src/types';

const context = { redisAvailable: true, writePressure: false };
function candidate(token = 1, overrides: Partial<ShadowCandidate> = {}): ShadowCandidate {
  return { token, bytes: 2048, preparationMs: 0.1, setAt: 1000, expiresAt: 61000,
    hits: 1, lastAccess: 1000, priority: 2, frequency: 1, ...overrides };
}
function balanced(snapshot: SpillAdmissionShadowMetrics): void {
  expect(snapshot.proposals.spill + snapshot.proposals.skip).toBe(snapshot.prepared);
  expect(Object.values(snapshot.proposals.reasons).reduce((sum, count) => sum + count, 0)).toBe(snapshot.prepared);
  for (const cohort of ['spill', 'skip'] as const) {
    const observed = snapshot.observations[cohort];
    expect(observed.reused + observed.noObservedReuseWithinWindow + observed.censored + snapshot.trackedByProposal[cohort])
      .toBe(snapshot.proposals[cohort]);
  }
  expect(snapshot.trackedByProposal.spill + snapshot.trackedByProposal.skip).toBe(snapshot.tracked);
  expect(Object.values(snapshot.censored).reduce((sum, count) => sum + count, 0))
    .toBe(snapshot.observations.spill.censored + snapshot.observations.skip.censored);
  const matrices = [snapshot, ...(snapshot.calibration ? [snapshot.calibration] : []), ...(snapshot.exploration ? [snapshot.exploration] : [])];
  for (const matrix of matrices) {
    const totals = { spill: { reused: 0, noObservedReuseWithinWindow: 0, censored: 0, open: 0 },
      skip: { reused: 0, noObservedReuseWithinWindow: 0, censored: 0, open: 0 } };
    for (const [reason, row] of Object.entries(matrix.byReason) as Array<[string, SpillShadowReasonOutcome]>) {
      expect(row.prepared).toBe((matrix.proposals.reasons as Record<string, number>)[reason]);
      expect(row.reused + row.noObservedReuseWithinWindow + row.censored + row.open).toBe(row.prepared);
      for (const field of ['reused', 'noObservedReuseWithinWindow', 'censored', 'open'] as const) totals[row.proposal][field] += row[field];
    }
    for (const cohort of ['spill', 'skip'] as const) {
      expect(totals[cohort]).toEqual({ ...matrix.observations[cohort], open: matrix.trackedByProposal[cohort] });
    }
  }
  if (snapshot.calibration) {
    const cal = snapshot.calibration;
    expect(cal.prepared).toBe(snapshot.prepared); expect(cal.tracked).toBe(snapshot.tracked);
    expect(cal.learning.excludedCensored).toBe(cal.observations.spill.censored + cal.observations.skip.censored);
    expect(cal.learning.cold.resolvedSamples + cal.learning.repeat.resolvedSamples + cal.learning.retiredSamples +
      cal.learning.excludedPartialWindow + cal.learning.excludedUnmodelledSize)
      .toBe(cal.observations.spill.reused + cal.observations.skip.reused + cal.observations.spill.noObservedReuseWithinWindow + cal.observations.skip.noObservedReuseWithinWindow);
  }
  if (snapshot.exploration) {
    const exp = snapshot.exploration, l = exp.learning;
    expect(exp.prepared).toBe(snapshot.prepared); expect(exp.tracked).toBe(snapshot.tracked);
    expect(l.cold.resolvedSamples + l.repeat.resolvedSamples + l.retiredSamples + l.excludedPartialWindow + l.excludedUnmodelledSize + l.excludedCensored + l.excludedNotSelected)
      .toBe(exp.observations.spill.reused + exp.observations.skip.reused + exp.observations.spill.noObservedReuseWithinWindow + exp.observations.skip.noObservedReuseWithinWindow + exp.observations.spill.censored + exp.observations.skip.censored);
    expect(exp.guard.explorationAdmits).toBe(exp.guard.explorationFinished + exp.guard.pendingExplorations);
    expect(exp.guard.pendingExplorations).toBe(exp.byReason['exploration-admit'].open);
    expect(exp.guard.peakPendingExplorations).toBeLessThanOrEqual(4);
  }
}
function calibrate(shadow: SpillAdmissionShadow, redisMs: number, diskMs: number): void {
  for (let index = 1; index <= 16; index++) {
    const entry = candidate(index);
    shadow.prepare(`warm:${index}`, entry, { ...context, redisAvailable: false }, 0, 1000);
    shadow.settled(`warm:${index}`, index, 'stored', 2, 0.5, 1, 1001);
    shadow.recordDiskHit(`warm:${index}`, entry, diskMs, 2, 1002);
    shadow.recordRedisSingleRead(redisMs);
  }
}

describe('Spill admission shadow bounds and proposal accounting', () => {
  it('is disabled by default and validates its hard metadata/time ceilings', () => {
    expect(resolveSpillShadowOptions()).toBeNull();
    expect(resolveSpillShadowOptions(false)).toBeNull();
    expect(resolveSpillShadowOptions(true)).toEqual({ maxTrackedEntries: 1024, observationWindowMs: 5000, calibration: false, exploration: false });
    for (const value of [null, 1, [], new Date(), { mode: 'adaptive' }, { maxTrackedEntries: 0 }, { maxTrackedEntries: 4097 },
      { maxTrackedEntries: 1.5 }, { observationWindowMs: 99 }, { observationWindowMs: Infinity }, { observationWindowMs: 300001 }, { calibration: 'yes' }]) {
      expect(() => resolveSpillShadowOptions(value as never)).toThrow();
    }
    expect(() => new SpillAdmissionShadow({ maxTrackedEntries: 5000 })).toThrow();
    expect(() => new SpillAdmissionShadow({ exploration: true })).toThrow('requires calibration');
  });

  it('records a false-negative reuse instead of claiming first-seen entries are worthless', () => {
    const shadow = new SpillAdmissionShadow(), entry = candidate();
    shadow.prepare('secret:key', entry, context, 0, 1000);
    expect(shadow.snapshot(0, 1000).proposals.reasons['low-reuse']).toBe(1);
    shadow.settled('secret:key', entry.token, 'stored', 1, 0.1, 1, 1001);
    shadow.recordDiskHit('secret:key', entry, 0.2, 2, 1002);
    const snapshot = shadow.snapshot(2, 1002);
    expect(snapshot.observations.skip).toEqual({ reused: 1, noObservedReuseWithinWindow: 0, censored: 0 });
    expect(snapshot.byReason['low-reuse']).toMatchObject({ proposal: 'skip', prepared: 1, reused: 1, censored: 0, open: 0 });
    expect(snapshot.tracked).toBe(0);
    balanced(snapshot);
  });

  it('retains repeat candidates conservatively until costs are measured', () => {
    const shadow = new SpillAdmissionShadow();
    shadow.prepare('repeat', candidate(1, { frequency: 5 }), context, 0, 1000);
    expect(shadow.snapshot(0, 1000).proposals.reasons['insufficient-cost-samples']).toBe(1);
    balanced(shadow.snapshot(0, 1000));
  });

  it('uses measured costs to distinguish positive and negative heuristic utility', () => {
    const cheap = new SpillAdmissionShadow(), expensive = new SpillAdmissionShadow();
    calibrate(cheap, 20, 1); calibrate(expensive, 1, 20);
    cheap.prepare('repeat', candidate(17, { frequency: 5, hits: 5 }), context, 10, 1010);
    expensive.prepare('repeat', candidate(17, { frequency: 5, hits: 5 }), context, 10, 1010);
    expect(cheap.snapshot(10, 1010).proposals.reasons['positive-benefit']).toBe(1);
    expect(expensive.snapshot(10, 1010).proposals.reasons['cost-exceeds-benefit']).toBe(1);
    balanced(cheap.snapshot(10, 1010)); balanced(expensive.snapshot(10, 1010));
  });

  it('keeps no-Redis and critical safeguards distinct from memory/write pressure', () => {
    const shadow = new SpillAdmissionShadow();
    shadow.updateResources({ source: 'cgroup', usedBytes: 9000, limitBytes: 10000 }, 0);
    shadow.prepare('offline', candidate(1), { ...context, redisAvailable: false }, 0, 1000);
    shadow.prepare('critical', candidate(2, { priority: 4 }), context, 0, 1000);
    shadow.prepare('pressure', candidate(3), context, 0, 1000);
    shadow.updateResources({ source: 'unavailable', usedBytes: null, limitBytes: null }, 1);
    shadow.prepare('queue', candidate(4), { ...context, writePressure: true }, 1, 1001);
    shadow.prepare('expiring', candidate(5, { expiresAt: 1050 }), context, 1, 1001);
    const snapshot = shadow.snapshot(1, 1001);
    expect(snapshot.proposals.reasons).toMatchObject({ 'redis-unavailable': 1, critical: 1, 'memory-pressure': 1, 'write-pressure': 1, expiring: 1 });
    expect(snapshot.resources).toMatchObject({ source: 'unavailable', usedBytes: null, limitBytes: null });
    balanced(snapshot);
  });

  it('bounds retained digests without retaining raw keys, payloads, or symbol descriptions', () => {
    const shadow = new SpillAdmissionShadow({ maxTrackedEntries: 2 });
    for (let index = 1; index <= 3; index++) {
      shadow.prepare(`sensitive:${index}:${'x'.repeat(10000)}`, candidate(index), context, index, 1000 + index);
    }
    const snapshot = shadow.snapshot(3, 1003);
    expect(snapshot).toMatchObject({ tracked: 2, peakTracked: 2, pending: 2 });
    expect(snapshot.censored.capacity).toBe(1);
    expect(snapshot.observations.skip.noObservedReuseWithinWindow).toBe(0);
    const retained = (shadow as unknown as { candidates: Map<string, Record<string, unknown>> }).candidates;
    for (const [digest, metadata] of retained) {
      expect(digest).toMatch(/^[a-f0-9]{64}$/);
      expect(Object.values(metadata).every(value => typeof value === 'number' || typeof value === 'boolean')).toBe(true);
    }
    expect(JSON.stringify(snapshot)).not.toContain('sensitive');
    balanced(snapshot);
  });

  it('salts retained digests per instance instead of exposing stable key identifiers', () => {
    const left = new SpillAdmissionShadow(), right = new SpillAdmissionShadow();
    left.prepare('same:key', candidate(), context, 0, 1000); right.prepare('same:key', candidate(), context, 0, 1000);
    const digests = (shadow: SpillAdmissionShadow) => [...(shadow as unknown as { candidates: Map<string, unknown> }).candidates.keys()];
    expect(digests(left)).not.toEqual(digests(right));
  });
});

describe('Spill shadow observations and timing boundaries', () => {
  it('starts the observation window at physical commit, not preparation or caller completion', () => {
    const shadow = new SpillAdmissionShadow({ observationWindowMs: 1000 }), entry = candidate();
    shadow.prepare('key', entry, context, 0, 1000);
    shadow.settled('key', entry.token, 'stored', 500, 0, 500, 1500);
    expect(shadow.snapshot(1100, 2100).tracked).toBe(1);
    const snapshot = shadow.snapshot(1500, 2500);
    expect(snapshot.observations.skip.noObservedReuseWithinWindow).toBe(1);
    shadow.recordDiskHit('key', entry, 1, 1501, 2501);
    expect(shadow.snapshot(1501, 2501).observations.skip.reused).toBe(0);
    balanced(snapshot);
  });

  it('also respects original expiry when monotonic time has not reached the window deadline', () => {
    const shadow = new SpillAdmissionShadow({ observationWindowMs: 5000 }), entry = candidate(1, { expiresAt: 1200 });
    shadow.prepare('key', entry, context, 0, 1000);
    shadow.settled('key', 1, 'stored', 1, 0, 1, 1001);
    expect(shadow.snapshot(2, 1200).observations.skip.noObservedReuseWithinWindow).toBe(1);
  });

  it('censors unfinished or failed writes instead of inventing unreused stored entries', () => {
    const shadow = new SpillAdmissionShadow({ observationWindowMs: 1000 });
    shadow.prepare('pending', candidate(1), context, 0, 1000);
    shadow.prepare('failed', candidate(2), context, 0, 1000);
    shadow.settled('failed', 2, 'failed', 10, 0, 10, 1010);
    shadow.prepare('dropped', candidate(3), context, 0, 1000);
    shadow.settled('dropped', 3, 'dropped', null, 0, 0, 1000);
    shadow.prepare('obsolete', candidate(4), context, 0, 1000);
    shadow.settled('obsolete', 4, 'obsolete', 10, 0, 10, 1010);
    const snapshot = shadow.snapshot(1000, 2000);
    expect(snapshot.censored.uncommitted).toBe(4);
    expect(snapshot.costs.samples.physicalSave).toBe(0);
    expect(snapshot.observations.skip.noObservedReuseWithinWindow).toBe(0);
    balanced(snapshot);
  });

  it('does not let an older completion mark a replacement preparation as stored', () => {
    const shadow = new SpillAdmissionShadow(), old = candidate(1), newer = candidate(2, { setAt: 1001 });
    shadow.prepare('key', old, context, 0, 1000);
    shadow.prepare('key', newer, context, 1, 1001);
    shadow.settled('key', old.token, 'stored', 1, 0, 2, 1002);
    shadow.recordDiskHit('key', old, 1, 3, 1003);
    expect(shadow.snapshot(3, 1003)).toMatchObject({ tracked: 1, pending: 1 });
    shadow.settled('key', newer.token, 'stored', 1, 0, 4, 1004);
    shadow.recordDiskHit('key', newer, 1, 5, 1005);
    const snapshot = shadow.snapshot(5, 1005);
    expect(snapshot.censored.superseded).toBe(1);
    expect(snapshot.observations.skip.reused).toBe(1);
    balanced(snapshot);
  });

  it('does not attribute an older read to a same-version re-spill committed during validation', () => {
    const shadow = new SpillAdmissionShadow(), old = candidate(1), replacement = candidate(2);
    shadow.prepare('key', old, context, 0, 1000);
    shadow.settled('key', 1, 'stored', 1, 0, 1, 1001);
    shadow.prepare('key', replacement, context, 2, 1002);
    shadow.settled('key', 2, 'stored', 1, 0, 3, 1003);
    // Read started at 1.5, but async validation completed after replacement commit.
    shadow.recordDiskHit('key', old, 1, 4, 1004, 1.5);
    shadow.rejectDiskHit('key', old, 4, 1004, 1.5);
    const before = shadow.snapshot(4, 1004);
    expect(before.observations.skip.reused).toBe(0);
    expect(before.tracked).toBe(1);
    shadow.recordDiskHit('key', replacement, 1, 5, 1005, 4.5);
    const snapshot = shadow.snapshot(5, 1005);
    expect(snapshot.observations.skip.reused).toBe(1);
    balanced(snapshot);
  });

  it('censors mismatched and missing version stamps rather than crediting stale data', () => {
    const shadow = new SpillAdmissionShadow(), entry = candidate();
    shadow.prepare('key', entry, context, 0, 1000);
    shadow.settled('key', 1, 'stored', 1, 0, 1, 1001);
    shadow.recordDiskHit('key', { ...entry, setAt: 999 }, 1, 2, 1002);
    shadow.prepare('legacy', candidate(2, { setAt: undefined }), context, 3, 1003);
    const snapshot = shadow.snapshot(3, 1003);
    expect(snapshot.censored).toMatchObject({ 'version-mismatch': 1, 'unverifiable-version': 1 });
    expect(snapshot.observations.skip.reused).toBe(0);
    balanced(snapshot);
  });

  it('censors exact/global invalidation and ignores late reads after shutdown', () => {
    const shadow = new SpillAdmissionShadow();
    for (let index = 1; index <= 3; index++) shadow.prepare(`key:${index}`, candidate(index), context, 0, 1000);
    shadow.invalidate('key:1'); shadow.censorAll('invalidation');
    shadow.prepare('shutdown', candidate(4), context, 0, 1000);
    shadow.close();
    shadow.settled('shutdown', 4, 'stored', 1, 0, 1, 1001);
    shadow.recordDiskHit('shutdown', candidate(4), 1, 2, 1002);
    shadow.prepare('late', candidate(5), context, 3, 1003);
    const snapshot = shadow.snapshot(3, 1003);
    expect(snapshot).toMatchObject({ prepared: 4, tracked: 0 });
    expect(snapshot.censored).toMatchObject({ invalidation: 3, shutdown: 1 });
    expect(snapshot.costs.samples.physicalSave).toBe(0);
    balanced(snapshot);
  });

  it('censors known removals and premature disk misses without confusing file versions', () => {
    const shadow = new SpillAdmissionShadow(), entry = candidate();
    shadow.prepare('key', entry, context, 0, 1000);
    shadow.settled('key', 1, 'stored', 1, 0, 1, 1001);
    const hash = createHash('sha256').update('key').digest('hex');
    shadow.recordRemoval(hash, 2, 1000, 2, 1002);
    expect(shadow.snapshot(2, 1002).tracked).toBe(1);
    shadow.recordRemoval(hash, 1, 1000, 3, 1003);
    shadow.prepare('missing', candidate(2), context, 4, 1004);
    shadow.settled('missing', 2, 'stored', 1, 0, 5, 1005);
    shadow.recordDiskMiss('missing', 6, 1006);
    const snapshot = shadow.snapshot(6, 1006);
    expect(snapshot.censored.removed).toBe(2);
    expect(snapshot.observations.skip.noObservedReuseWithinWindow).toBe(0);
    balanced(snapshot);
  });

  it('keeps rolling windows bounded, rejects malformed costs, and separates Redis batches', () => {
    const shadow = new SpillAdmissionShadow();
    for (let index = 0; index < 100; index++) shadow.recordRedisSingleRead(index);
    for (const invalid of [NaN, Infinity, -1]) shadow.recordRedisSingleRead(invalid);
    shadow.recordRedisBatchRead(1000);
    const snapshot = shadow.snapshot(0, 1000);
    expect(snapshot.costs).toMatchObject({ redisSingleReadMeanMs: 67.5, redisBatchReadMeanMs: 1000,
      samples: { redisSingleRead: 100, redisBatchRead: 1 } });
  });

  it('returns detached aggregate snapshots', () => {
    const shadow = new SpillAdmissionShadow();
    shadow.prepare('key', candidate(), context, 0, 1000);
    const snapshot = shadow.snapshot(0, 1000);
    snapshot.proposals.reasons['low-reuse'] = 999;
    snapshot.observations.skip.reused = 999;
    snapshot.censored.capacity = 999;
    snapshot.trackedByProposal.skip = 999;
    snapshot.byReason['low-reuse'].reused = 999;
    balanced(shadow.snapshot(0, 1000));
  });

  it('keeps reason matrices balanced through mixed episode lifecycles with optional calibration', () => {
    const shadow = new SpillAdmissionShadow({ maxTrackedEntries: 8, observationWindowMs: 1000, calibration: true, exploration: true });
    for (let index = 1; index <= 120; index++) {
      const now = index * 100, key = `key:${index % 13}`, entry = candidate(index, { expiresAt: 1000 + now + 10000,
        setAt: 1000 + now, frequency: index % 4, hits: index % 3, bytes: index % 11 === 0 ? 10000 : 2048 });
      shadow.prepare(key, entry, { ...context, writePressure: index % 9 === 0 }, now, 1000 + now);
      shadow.settled(key, index, index % 7 === 0 ? 'failed' : 'stored', 2, 0, now + 1, 1001 + now, entry.bytes);
      shadow.recordRedisSingleRead(1, now + 2);
      shadow.observeAccess(key, now + 2, 1002 + now);
      if (index % 3 === 0) shadow.recordDiskHit(key, entry, 0.2, now + 3, 1003 + now);
      if (index % 5 === 0) shadow.invalidate(key);
      if (index % 31 === 0) shadow.censorAll('invalidation');
      balanced(shadow.snapshot(now + 4, 1004 + now));
    }
    balanced(shadow.snapshot(100000, 101000));
    shadow.close(); balanced(shadow.snapshot(100001, 101001));
  });

  it('does not learn non-reuse from a short expiry or a forward wall-clock jump', () => {
    const shadow = new SpillAdmissionShadow({ observationWindowMs: 1000, calibration: true });
    const short = candidate(1, { expiresAt: 1200 });
    shadow.prepare('short', short, context, 0, 1000); shadow.settled('short', 1, 'stored', 1, 0, 1, 1001);
    const jump = candidate(2, { expiresAt: 61000 });
    shadow.prepare('jump', jump, context, 2, 1002); shadow.settled('jump', 2, 'stored', 1, 0, 3, 1003);
    const snapshot = shadow.snapshot(4, 62000);
    expect(snapshot.calibration!.learning).toMatchObject({ excludedPartialWindow: 2, cold: { resolvedSamples: 0 } });
    balanced(snapshot);
  });

  it('keeps large writes out of the small-entry learning and physical-cost cohort', () => {
    const shadow = new SpillAdmissionShadow({ calibration: true }), entry = candidate(1, { bytes: 10000 });
    shadow.prepare('large', entry, context, 0, 1000); shadow.settled('large', 1, 'stored', 100, 0, 1, 1001, entry.bytes);
    shadow.recordDiskHit('large', entry, 0.2, 2, 1002);
    const snapshot = shadow.snapshot(2, 1002);
    expect(snapshot.calibration!.costs.physicalSave.samples).toBe(0);
    expect(snapshot.calibration!.learning.excludedUnmodelledSize).toBe(1);
    balanced(snapshot);
  });

  it('retains completed costs even when bounded tracking censored an in-flight episode', () => {
    const shadow = new SpillAdmissionShadow({ maxTrackedEntries: 1, calibration: true });
    shadow.prepare('old', candidate(1), context, 0, 1000);
    shadow.prepare('new', candidate(2), context, 1, 1001);
    shadow.settled('old', 1, 'stored', 2, 0, 2, 1002, 2048);
    const snapshot = shadow.snapshot(3, 1003);
    expect(snapshot.calibration!.costs.physicalSave.samples).toBe(1);
    expect(snapshot.calibration!.learning.excludedCensored).toBe(1);
    balanced(snapshot);
  });

  it('caps incoming demand signals per tracked episode without crediting a successful disk reuse', () => {
    const shadow = new SpillAdmissionShadow({ maxTrackedEntries: 4096, observationWindowMs: 1000, calibration: true, exploration: true });
    for (let index = 1; index <= 128; index++) {
      shadow.prepare(`warm:${index}`, candidate(index), context, 0, 1000);
      shadow.settled(`warm:${index}`, index, 'stored', 2, 0, 1, 1001, 2048);
      shadow.recordRedisSingleRead(2, 1);
    }
    shadow.snapshot(1001, 2001);
    shadow.prepare('new:key', candidate(129), context, 1002, 2002);
    expect(shadow.snapshot(1002, 2002).exploration!.byReason['cohort-low-reuse'].prepared).toBe(1);
    shadow.observeAccess('new:key', 1003, 2003); shadow.observeAccess('new:key', 1004, 2004); shadow.observeAccess('not:tracked', 1004, 2004);
    const value = shadow.snapshot(1004, 2004);
    expect(value.exploration!.guard.demandSignals).toBe(1);
    expect(value.exploration!.observations.skip.reused).toBe(0);
    expect(value.calibration!.learning.cold.resolvedSamples).toBe(128); // v1 reference was not reset by v2's guard.
    balanced(value);
  });

  it('does not feed unselected oracle write costs into the exploration learner', () => {
    const shadow = new SpillAdmissionShadow({ observationWindowMs: 1000, calibration: true, exploration: true });
    for (let index = 1; index <= 128; index++) {
      shadow.prepare(`warm:${index}`, candidate(index), context, 0, 1000);
      shadow.settled(`warm:${index}`, index, 'stored', 2, 0, 1, 1001, 2048);
      shadow.recordRedisSingleRead(2, 1);
    }
    shadow.snapshot(1001, 2001);
    shadow.prepare('unselected', candidate(129), context, 1002, 2002);
    shadow.settled('unselected', 129, 'stored', 1000, 0, 1003, 2003, 2048);
    const value = shadow.snapshot(1004, 2004);
    expect(value.exploration!.costs.physicalSave.meanMs).toBe(2);
    expect(value.calibration!.costs.physicalSave.meanMs).toBeGreaterThan(2);
    balanced(value);
  });
});
