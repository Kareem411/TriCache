import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectTinyLfu } from './bench-sketch.ts';
import { l1MaxEntries, parseReplay, replayL1, replaySeeds } from './l1-replay.ts';
import { parseRow, projectWindow } from './trace.ts';
import { checkAdmissionCalibrationCell, selectAdmissionCalibrationCluster } from './admission-calibration.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const protocol = 'bench/public-trace/CALIBRATION.md';
const capacityBytes = 16 * 1024 ** 2;
const calibration = { start: 0, measure: 10, end: 30 };
const reserved = { start: 60, measure: 70, end: 110 };
const inputs = [
  { cluster: '012', bytes: 66_489_984, blob: 'f06b2902042029757bf1e9782ad2ae9497c8efbf' },
  { cluster: '040', bytes: 67_430_500, blob: '4915026f506f9423c2299696508d0041d50f2f77' },
];
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const sourceHashes = () => Object.fromEntries([
  protocol, 'bench/public-trace/run-admission-calibration.ts', 'bench/public-trace/l1-replay.ts',
  'bench/public-trace/trace.ts', 'bench/public-trace/bench-sketch.ts', 'bench/public-trace/l1-s3fifo.ts',
  'src/smart-memory-cache.ts', 'src/wtiny-lfu.ts', 'src/codec.ts', 'src/types.ts',
  'src/wasm/bloom-filter-wasm.ts', 'src/edge/utils/base64.ts', 'pnpm-lock.yaml',
  'bench/public-trace/admission-calibration.ts',
].map(file => [file, sha(readFileSync(path.join(root, file)))]));

function worker(file: string, seed: number) {
  const events = parseReplay(readFileSync(file, 'utf8'));
  const counts = { comparisons: 0, rejections: 0, policyRejections: 0, capacityCalls: 0, byteOverflowCalls: 0,
    writeUpdates: 0, readUpdates: 0, decays: 0 };
  let measured = false, measuredPeakEntries = 0, measuredPeakPackedBytes = 0;
  const observed = replayL1(events, 'wtinylfu', capacityBytes, seed, {
    instrument(cache) {
      const { policy, sketch, internals } = inspectTinyLfu(cache);
      let operation = '', insideGate = false, estimates = 0;
      const onSet = policy.onSet.bind(policy), estimate = sketch.estimate.bind(sketch);
      const increment = sketch.increment.bind(sketch), ensure = internals.ensureCapacity.bind(cache);
      const set = cache.set.bind(cache), remove = cache.delete.bind(cache);
      const observePeak = () => {
        measuredPeakEntries = Math.max(measuredPeakEntries, cache.size);
        measuredPeakPackedBytes = Math.max(measuredPeakPackedBytes, cache.memoryUsage);
      };
      cache.set = (...args) => {
        const result = set(...args);
        if (measured) observePeak();
        return result;
      };
      cache.delete = (...args) => {
        const result = remove(...args);
        if (measured) observePeak();
        return result;
      };
      sketch.estimate = key => {
        if (insideGate) estimates++;
        return estimate(key);
      };
      policy.onSet = (key, update) => {
        estimates = 0;
        insideGate = true;
        try {
          const decision = onSet(key, update);
          if (measured && estimates) {
            assert.equal(estimates, 2, 'Expected one candidate/victim comparison');
            counts.comparisons++;
          }
          // A rejected window candidate can still leave the current set key admitted.
          // Count a failed fill only when TinyLFU rejected the key being set.
          if (measured && !decision.admit && decision.candidateKey === key) {
            counts.policyRejections++;
            if (estimates) counts.rejections++;
          }
          return decision;
        } finally { insideGate = false; }
      };
      sketch.increment = key => {
        increment(key);
        if (measured) {
          if (operation === 'w') counts.writeUpdates++;
          else { assert.equal(operation, 'r'); counts.readUpdates++; }
          if (sketch.inserts === 0) counts.decays++;
        }
      };
      internals.ensureCapacity = (category, bytes) => {
        if (measured) {
          counts.capacityCalls++;
          if (cache.memoryUsage + bytes > capacityBytes) counts.byteOverflowCalls++;
        }
        ensure(category, bytes);
      };
      return event => {
        measured = event.phase === 1;
        operation = event.op;
        if (measured) observePeak();
      };
    },
  });
  const plain = replayL1(events, 'wtinylfu', capacityBytes, seed);
  for (const key of ['reads', 'misses', 'readBytes', 'missBytes', 'zeroReads', 'zeroReadBytes', 'readFills', 'writes',
    'oversizeReadFills', 'oversizeWrites', 'otherRejectedReadFills', 'otherRejectedWrites', 'peakEntries', 'peakPackedBytes'] as const) {
    assert.equal(observed[key], plain[key], `Observation hook changed ${key}`);
  }
  assert.deepEqual(observed.tinyLfu, plain.tinyLfu, 'Observation hook changed policy counters');
  const otherRejected = observed.otherRejectedReadFills + observed.otherRejectedWrites - counts.policyRejections;
  assert.ok(otherRejected >= 0, 'Policy rejection attribution exceeds total failed fills');
  return { seed, capacityBytes, maxEntries: l1MaxEntries, reads: observed.reads,
    positiveReads: observed.reads - observed.zeroReads, measuredPeakEntries, measuredPeakPackedBytes,
    oversize: observed.oversizeReadFills + observed.oversizeWrites, otherRejected,
    hooksMatchPlainReplay: true, counts };
}

type Cell = ReturnType<typeof worker>;
type Plan = { createdAt: string; node: string; sources: ReturnType<typeof sourceHashes>;
  inputs: typeof inputs; calibration: typeof calibration; reserved: typeof reserved; capacityBytes: number; maxEntries: number };

function recordPlan() {
  const directory = path.join(root, 'bench/results/public-trace', `calibration-${randomUUID()}`);
  mkdirSync(directory, { recursive: true });
  const plan: Plan = { createdAt: new Date().toISOString(), node: process.version, sources: sourceHashes(),
    inputs, calibration, reserved, capacityBytes, maxEntries: l1MaxEntries };
  writeFileSync(path.join(directory, 'protocol.md'), readFileSync(path.join(root, protocol)), { flag: 'wx' });
  writeFileSync(path.join(directory, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`, { flag: 'wx' });
  console.log(`Calibration plan: ${path.join(directory, 'plan.json')}`);
}

function run(planFile: string) {
  const planBytes = readFileSync(planFile);
  const plan = JSON.parse(planBytes.toString('utf8')) as Plan;
  const checkSources = () => {
    assert.equal(plan.node, process.version);
    assert.deepEqual(plan.sources, sourceHashes(), 'Sources differ from recorded calibration plan');
  };
  checkSources();
  assert.deepEqual(plan.inputs, inputs);
  assert.deepEqual(plan.calibration, calibration);
  assert.deepEqual(plan.reserved, reserved);
  assert.equal(plan.capacityBytes, capacityBytes);
  assert.equal(plan.maxEntries, l1MaxEntries);
  const directory = path.dirname(path.resolve(planFile));
  const trials: Array<{ cluster: string; sampleSha256: string; projectionSha256: string;
    stats: ReturnType<typeof projectWindow>['stats']; cells: Array<Cell & { checks: Record<string, boolean> }>;
    eligible: boolean }> = [];
  const errors: string[] = [];
  try {
    for (const source of inputs) {
      const sample = readFileSync(path.join(root, 'bench/results/public-trace/data', `twitter-cluster${source.cluster}.csv`));
      assert.equal(sample.length, source.bytes);
      assert.equal(createHash('sha1').update(`blob ${sample.length}\0`).update(sample).digest('hex'), source.blob);
      const rows: ReturnType<typeof parseRow>[] = [];
      let start = 0, lineNumber = 0;
      while (start < sample.length) {
        const newline = sample.indexOf(10, start), end = newline < 0 ? sample.length : newline;
        const comma = sample.indexOf(44, start);
        assert.ok(comma >= start && comma < end, 'Missing timestamp field');
        const timestamp = sample.toString('ascii', start, comma);
        assert.match(timestamp, /^\d+$/);
        const second = Number(timestamp);
        assert.ok(Number.isSafeInteger(second) && second <= 0xffff_ffff);
        lineNumber++;
        if (second >= calibration.start && second < calibration.end) {
          rows.push(parseRow(sample.toString('ascii', start, end), lineNumber));
        }
        start = end + 1;
      }
      assert.equal(lineNumber, 1_000_000);
      rows.sort((a, b) => a.second - b.second);
      const { csv, stats } = projectWindow(rows, calibration, 'invalidate');
      const file = path.join(directory, `${source.cluster}-calibration.csv`);
      writeFileSync(file, csv, { flag: 'wx' });
      const trial = { cluster: source.cluster, sampleSha256: sha(sample), projectionSha256: sha(csv), stats,
        cells: [] as Array<Cell & { checks: Record<string, boolean> }>, eligible: false };
      trials.push(trial);
      for (const seed of replaySeeds) {
        const child = spawnSync(process.execPath, ['--max-old-space-size=256', '--import', 'tsx/esm', fileURLToPath(import.meta.url),
          '--worker', file, String(seed)], { cwd: root, encoding: 'utf8', timeout: 120_000 });
        writeFileSync(path.join(directory, `${source.cluster}-${seed}.log`), (child.stdout ?? '') + (child.stderr ?? ''), { flag: 'wx' });
        if (child.error || child.status !== 0) throw new Error(`Calibration worker failed: ${source.cluster}/${seed} (${child.error?.message ?? child.status})`);
        const cell = JSON.parse(child.stdout) as Cell;
        assert.equal(cell.seed, seed);
        assert.equal(cell.reads, stats.reads);
        assert.equal(cell.capacityBytes, capacityBytes);
        assert.equal(cell.maxEntries, l1MaxEntries);
        assert.equal(cell.hooksMatchPlainReplay, true);
        const checks = checkAdmissionCalibrationCell(cell, stats.measuredRows, stats.operationsMeasured.set);
        trial.cells.push({ ...cell, checks });
      }
      trial.eligible = trial.cells.length === replaySeeds.length && trial.cells.every(cell => Object.values(cell.checks).every(Boolean));
      console.log(`Cluster ${source.cluster}: ${trial.eligible ? 'eligible' : 'ineligible'}`);
    }
    checkSources();
  } catch (error) { errors.push(String(error)); }
  const complete = errors.length === 0 && trials.length === inputs.length && trials.every(trial => trial.cells.length === replaySeeds.length);
  const report = { planSha256: sha(planBytes), plan, trials, errors, complete,
    selectedCluster: complete ? selectAdmissionCalibrationCluster(trials) : null,
    reservedWindowsReplayed: false, candidateReplayed: false };
  writeFileSync(path.join(directory, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
  console.log(`Calibration report: ${path.join(directory, 'report.json')}`);
  if (!complete) throw new Error(errors.join('\n') || 'Incomplete calibration');
}

try {
  const [command, file, seed, ...extra] = process.argv.slice(2);
  if (command === '--plan' && !file) recordPlan();
  else if (command === '--run' && file && !seed) run(file);
  else if (command === '--worker' && file && seed && !extra.length && replaySeeds.some(value => value === Number(seed))) {
    console.log(JSON.stringify(worker(file, Number(seed))));
  } else throw new Error('Usage: node --import tsx/esm bench/public-trace/run-admission-calibration.ts --plan | --run <plan.json>');
} catch (error) { console.error(error); process.exitCode = 1; }
