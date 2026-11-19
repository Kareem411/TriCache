import { inspectTinyLfu } from './bench-sketch.ts';
import { l1MaxEntries, parseReplay, replayL1 } from './l1-replay.ts';
import type { ReplayEvent } from './l1-replay.ts';

type Sketch = ReturnType<typeof inspectTinyLfu>['sketch'];

export const probeModes = ['original', 'same-victim-admit', 'omit-write-credit', 'exact-counts', 'conservative-sketch'] as const;
export type ProbeMode = typeof probeModes[number];
type Credit = 'writes' | 'readFills' | 'sampledHits';
type History = Record<Credit, number> & { seen: number };
const history = (): History => ({ writes: 0, readFills: 0, sampledHits: 0, seen: 0 });
const exact = (value: History) => value.writes + value.readFills + value.sampledHits;

export function replayAdmissionProbe(events: readonly ReplayEvent[], capacityBytes: number, seed: number,
  mode: ProbeMode, maxEntries = l1MaxEntries) {
  const counts = {
    pressure: { bytesOnly: 0, entriesOnly: 0, both: 0 },
    credits: { writes: 0, readFills: 0, sampledHits: 0 },
    gates: { compared: 0, won: 0, rejected: 0, ties: 0, rejectedReadAgain: 0, rejectedByNeverReadVictim: 0,
      rejectedByNeverReadVictimAndReadAgain: 0, writeMajorityRetentions: 0, writeMajorityEvictions: 0,
      originalDecisionDiffersFromExact: 0, originalDecisionDiffersWithoutWrites: 0 },
    neverReadVictims: { unique: 0, withRepeatedWrites: 0, rejectionsWithRepeatedWrites: 0,
      futureReadRejectionsWithRepeatedWrites: 0, rejectionsWithInflatedEstimate: 0 },
  };
  let decayCount = 0;
  const keys = new Map<string, History>();
  const readTotals = new Map<string, number>();
  for (const event of events) if (event.op === 'r') readTotals.set(event.key, (readTotals.get(event.key) ?? 0) + 1);
  const getHistory = (key: string) => {
    let value = keys.get(key);
    if (!value) { value = history(); keys.set(key, value); }
    return value;
  };
  const blockers = new Map<string, { rejects: number; maxEstimate: number; atMax: History; estimatesAtMax: Record<Credit, number> & { withoutWrites: number } }>();
  const neverReadVictims = new Set<string>();
  const repeatedWriteVictims = new Set<string>();
  let warmupRejections = 0;
  const cell = replayL1(events, mode === 'conservative-sketch' ? 'wtinylfu-conservative' : 'wtinylfu', capacityBytes, seed, {
    maxEntries,
    instrument(cache) {
      const { internals, policy, sketch } = inspectTinyLfu(cache);
      const observers = new Map<Credit, Sketch>();
      const ReadSketch = sketch.constructor as new () => Sketch;
      const readSketch = new ReadSketch();
      for (const reason of ['writes', 'readFills', 'sampledHits'] as const) observers.set(reason, new ReadSketch());
      let current: ReplayEvent | undefined;
      let enteredMeasurement = false;
      let fromReadFill = false;
      let estimates: Array<{ key: string; original: number; withoutWrites: number }> | undefined;
      const increment = sketch.increment.bind(sketch);
      const set = cache.set.bind(cache);
      const ensureCapacity = internals.ensureCapacity.bind(cache);
      internals.ensureCapacity = (category, bytes) => {
        if (current?.phase) {
          const bytePressure = cache.memoryUsage + bytes > capacityBytes;
          const entryPressure = cache.size >= maxEntries;
          if (bytePressure && entryPressure) counts.pressure.both++;
          else if (bytePressure) counts.pressure.bytesOnly++;
          else if (entryPressure) counts.pressure.entriesOnly++;
          else throw new Error('Unexpected W-TinyLFU capacity call');
        }
        ensureCapacity(category, bytes);
      };
      cache.set = (...args) => {
        fromReadFill = current?.op === 'r';
        try { return set(...args); } finally { fromReadFill = false; }
      };
      sketch.increment = key => {
        if (current?.key !== key || (current.op !== 'r' && current.op !== 'w')) throw new Error('Unattributed sketch increment');
        const reason = current.op === 'w' ? 'writes' : fromReadFill ? 'readFills' : 'sampledHits';
        getHistory(key)[reason]++;
        if (current.phase) counts.credits[reason]++;
        observers.get(reason)!.increment(key);
        if (reason !== 'writes') readSketch.increment(key);
        increment(key);
        if (sketch.inserts === 0) decayCount++;
      };
      policy.sketch = {
        increment: key => sketch.increment(key),
        estimate(key) {
          if (!estimates) throw new Error('Unattributed W-TinyLFU estimate');
          const original = sketch.estimate(key), withoutWrites = readSketch.estimate(key);
          estimates.push({ key, original, withoutWrites });
          switch (mode) {
            case 'same-victim-admit': return estimates.length === 1 ? Infinity : original;
            case 'omit-write-credit': return withoutWrites;
            case 'exact-counts':
              if (decayCount) throw new Error('Exact count ablation is defined only for windows without sketch decay');
              return exact(getHistory(key));
            default: return original;
          }
        },
      };
      const onSet = policy.onSet.bind(policy);
      policy.onSet = (key, update) => {
        estimates = [];
        const decision = onSet(key, update);
        const compared = estimates;
        estimates = undefined;
        if (!current?.phase || !compared.length) return decision;
        if (compared.length !== 2 || compared[0].key !== decision.candidateKey) throw new Error('Unexpected admission gate estimate order');
        const [candidate, victim] = compared;
        const candidateHistory = getHistory(candidate.key), victimHistory = getHistory(victim.key);
        const candidateAgain = (readTotals.get(candidate.key) ?? 0) > candidateHistory.seen;
        const victimAgain = (readTotals.get(victim.key) ?? 0) > victimHistory.seen;
        const originalWins = candidate.original > victim.original;
        if (!decayCount && originalWins !== (exact(candidateHistory) > exact(victimHistory))) counts.gates.originalDecisionDiffersFromExact++;
        if (originalWins !== (candidate.withoutWrites > victim.withoutWrites)) counts.gates.originalDecisionDiffersWithoutWrites++;
        counts.gates.compared++;
        if (decision.admit) {
          counts.gates.won++;
          if (candidateHistory.writes > exact(candidateHistory) / 2 && !readTotals.has(candidate.key) && victimAgain) {
            counts.gates.writeMajorityEvictions++;
          }
        } else {
          counts.gates.rejected++;
          if (candidate.original === victim.original) counts.gates.ties++;
          if (candidateAgain) counts.gates.rejectedReadAgain++;
          if (!readTotals.has(victim.key)) {
            counts.gates.rejectedByNeverReadVictim++;
            neverReadVictims.add(victim.key);
            if (!decayCount && victim.original > exact(victimHistory)) counts.neverReadVictims.rejectionsWithInflatedEstimate++;
            if (candidateAgain) counts.gates.rejectedByNeverReadVictimAndReadAgain++;
            if (victimHistory.writes > 1) {
              repeatedWriteVictims.add(victim.key);
              counts.neverReadVictims.rejectionsWithRepeatedWrites++;
              if (candidateAgain) counts.neverReadVictims.futureReadRejectionsWithRepeatedWrites++;
            }
          }
          if (victimHistory.writes > exact(victimHistory) / 2 && !readTotals.has(victim.key) && candidateAgain) {
            counts.gates.writeMajorityRetentions++;
          }
          const prior = blockers.get(victim.key);
          const rejects = (prior?.rejects ?? 0) + 1;
          blockers.set(victim.key, prior && victim.original <= prior.maxEstimate ? { ...prior, rejects } :
            { rejects, maxEstimate: victim.original, atMax: { ...victimHistory }, estimatesAtMax: {
              writes: observers.get('writes')!.estimate(victim.key), readFills: observers.get('readFills')!.estimate(victim.key),
              sampledHits: observers.get('sampledHits')!.estimate(victim.key), withoutWrites: victim.withoutWrites,
            } });
        }
        return decision;
      };
      return event => {
        current = event;
        if (!enteredMeasurement && event.phase) {
          warmupRejections = policy.getStats().rejections;
          enteredMeasurement = true;
        }
        if (event.op === 'r') getHistory(event.key).seen++;
      };
    },
  });
  if (!cell.tinyLfu || cell.tinyLfu.rejections - warmupRejections !== counts.gates.rejected) {
    throw new Error('Admission probe missed rejections outside the frequency comparison');
  }
  counts.neverReadVictims.unique = neverReadVictims.size;
  counts.neverReadVictims.withRepeatedWrites = repeatedWriteVictims.size;
  const topBlockers = [...blockers].sort((a, b) => b[1].rejects - a[1].rejects).slice(0, 8)
    .map(([key, value]) => ({ key, ...value, positiveReads: readTotals.get(key) ?? 0 }));
  const { reads, misses, readBytes, missBytes, peakEntries, peakPackedBytes } = cell;
  return { mode, capacityBytes, maxEntries, seed, reads, misses, readBytes, missBytes, peakEntries, peakPackedBytes,
    ...counts, decayCount, topBlockers };
}

export const pressureSwitchFixture = parseReplay(
  '0,w,0,1,40\n0,w,0,1,40\n0,w,0,1,40\n0,w,0,1,40\n0,w,0,2,40\n0,w,0,3,40\n' +
  '1,w,1,4,40\n1,w,1,5,40\n1,r,1,4,40\n1,r,1,4,40\n1,r,1,4,40\n1,r,1,4,40\n',
);
