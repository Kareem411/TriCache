import { expect, it } from 'vitest';
import { pressureSwitchFixture, replayAdmissionProbe } from '../bench/public-trace/admission-probe';
import { inspectTinyLfu, installConservativeUpdates } from '../bench/public-trace/bench-sketch';
import { checkAdmissionCalibrationCell, selectAdmissionCalibrationCluster } from '../bench/public-trace/admission-calibration';
import { entryPolicyCapacities, entryPolicyPolicies, screenEntryPolicy } from '../bench/public-trace/entry-policy-screen';
import { SmartMemoryCache } from '../src/smart-memory-cache';

it('switches from byte eviction to a full-main frequency contest as the byte budget increases', () => {
  const small = replayAdmissionProbe(pressureSwitchFixture, 126, 42, 'original', 4);
  const large = replayAdmissionProbe(pressureSwitchFixture, 504, 42, 'original', 4);
  const bypass = replayAdmissionProbe(pressureSwitchFixture, 504, 42, 'same-victim-admit', 4);
  expect(small).toMatchObject({ misses: 0, peakEntries: 3, pressure: { bytesOnly: 1 }, gates: { compared: 0 } });
  expect(large).toMatchObject({ misses: 1, peakEntries: 4, pressure: { bytesOnly: 0 },
    gates: { rejected: 2, writeMajorityRetentions: 1 }, credits: { writes: 2, readFills: 1, sampledHits: 1 } });
  expect(bypass).toMatchObject({ misses: 0, peakEntries: 4, gates: { rejected: 0 } });
});

it('selects calibration workloads only when every control eligibility gate is met', () => {
  const eligible = { reads: 1000, positiveReads: 500, measuredPeakEntries: 2000, measuredPeakPackedBytes: 14 * 1024 ** 2,
    capacityBytes: 16 * 1024 ** 2, maxEntries: 2000, oversize: 0, otherRejected: 0,
    counts: { comparisons: 1000, byteOverflowCalls: 0 } };
  expect(Object.values(checkAdmissionCalibrationCell(eligible, 1000, 300)).every(Boolean)).toBe(true);
  for (const change of [
    { reads: 999 }, { positiveReads: 499 }, { measuredPeakEntries: 1999 }, { measuredPeakPackedBytes: 15 * 1024 ** 2 },
    { oversize: 1 }, { otherRejected: 1 }, { counts: { comparisons: 999, byteOverflowCalls: 0 } },
    { counts: { comparisons: 1000, byteOverflowCalls: 1 } },
  ]) {
    expect(Object.values(checkAdmissionCalibrationCell({ ...eligible, ...change } as typeof eligible, 1000, 300)).every(Boolean)).toBe(false);
  }
  expect(checkAdmissionCalibrationCell(eligible, 1000, 299).writeShare).toBe(false);
  expect(selectAdmissionCalibrationCluster([{ cluster: '12', eligible: false }, { cluster: '40', eligible: true }])).toBe('40');
  expect(selectAdmissionCalibrationCluster([{ cluster: '12', eligible: false }, { cluster: '40', eligible: false }])).toBeNull();
});

it('requires the candidate to pass the fresh entry-bound screen against both controls', () => {
  const cells = entryPolicyCapacities.flatMap(capacityBytes => [0xdeadbeef, 0xc0ffee, 0x12345678].flatMap(seed =>
    entryPolicyPolicies.map(policy => {
      const target = capacityBytes === 16 * 1024 ** 2;
      const isCandidate = policy === 'wtinylfu-conservative';
      const isFifo = policy === 's3fifo';
      const byteMissPercent = target ? (isCandidate ? 45 : isFifo ? 44 : 50) : (isCandidate ? 50 : isFifo ? 49 : 49);
      const readMissPercent = target ? (isCandidate ? 60 : 60) : (isCandidate ? 60 : 60);
      const byteDenominator = 1_000_000;
      const readDenominator = 10_000;
      return { policy, capacityBytes, seed, events: 1, reads: readDenominator,
        misses: readDenominator * readMissPercent / 100, readBytes: byteDenominator,
        missBytes: byteDenominator * byteMissPercent / 100,
        gateComparisons: 1000,
        peakEntries: target && !isCandidate ? 2000 : 1000,
        peakPackedBytes: target && !isCandidate ? 8 * 1024 ** 2 : capacityBytes / 2,
        cpuUserUs: 100_000, cpuSystemUs: 0, memoryPeak: { rss: 100 * 1024 ** 2 },
        ...(isCandidate ? { gateComparisons: 1000 } : {}) };
    })));
  const passed = screenEntryPolicy(cells, { cluster: '12', reads: 10_000, readBytes: 1_000_000, events: 1 });
  expect(passed.passed).toBe(true);
  expect(passed.targetBound).toBe(true);
  const failed = cells.map(cell => cell.policy === 'wtinylfu-conservative' && cell.capacityBytes === 16 * 1024 ** 2
    ? { ...cell, misses: cell.reads * 0.61 } : cell);
  expect(screenEntryPolicy(failed, { cluster: '12', reads: 10_000, readBytes: 1_000_000, events: 1 }).passed).toBe(false);
});

it('increments only the minimum sketch rows and keeps the existing decay rule', () => {
  const makeCache = () => new SmartMemoryCache({ maxEntries: 4, maxBytes: 504, categories: {}, admissionPolicy: 'wtinylfu',
    logger: { debug() {}, info() {}, warn() {}, error() {} } });
  const original = inspectTinyLfu(makeCache()).sketch;
  const cache = makeCache();
  installConservativeUpdates(cache);
  const { sketch } = inspectTinyLfu(cache);
  original.increment('1');
  const rows = [...original.table.keys()].filter(index => original.table[index] > 0);
  expect(rows).toHaveLength(4);
  rows.forEach((index, i) => { sketch.table[index] = i < 2 ? 2 : 5; });
  sketch.increment('1');
  expect(rows.map(index => sketch.table[index])).toEqual([3, 3, 5, 5]);
  expect(sketch.estimate('1')).toBe(3);
  sketch.inserts = 99_999;
  sketch.increment('1');
  expect(rows.map(index => sketch.table[index])).toEqual([2, 2, 2, 2]);
  expect(sketch.inserts).toBe(0);
});
