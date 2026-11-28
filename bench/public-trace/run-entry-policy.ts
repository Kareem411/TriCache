import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectTinyLfu } from './bench-sketch.ts';
import { l1MaxEntries, parseReplay, replayL1, replaySeeds } from './l1-replay.ts';
import type { L1Policy, ReplayEvent } from './l1-replay.ts';
import { parseRow, projectWindow } from './trace.ts';
import { entryPolicyCapacities, entryPolicyPolicies, markMeasuredEntryPolicyEvent, screenEntryPolicy } from './entry-policy-screen.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const results = path.join(root, 'bench/results/public-trace');
const calibrationId = 'calibration-bcd5a1ca-8e58-43f7-8bd0-b6ed10223a67';
const calibrationDir = path.join(results, calibrationId);
const calibrationReportPath = path.join(calibrationDir, 'report.json');
const protocolFiles = ['bench/public-trace/ADMISSION.md', 'bench/public-trace/CALIBRATION.md', 'bench/public-trace/ENTRY-POLICY.md'];
const sourceFiles = [
  'bench/public-trace/run-entry-policy.ts', 'bench/public-trace/entry-policy-screen.ts',
  'bench/public-trace/admission-calibration.ts', 'bench/public-trace/run-admission-calibration.ts',
  'bench/public-trace/admission-probe.ts', 'bench/public-trace/admission-screen.ts', 'bench/public-trace/bench-sketch.ts',
  'bench/public-trace/run-l1.ts', 'bench/public-trace/l1-replay.ts', 'bench/public-trace/l1-s3fifo.ts',
  'bench/public-trace/s3fifo-screen.ts',
  'bench/public-trace/trace.ts', 'bench/public-trace/l1-simulator.ts', 'pnpm-lock.yaml',
  'src/smart-memory-cache.ts', 'src/wtiny-lfu.ts', 'src/codec.ts', 'src/types.ts',
  'src/wasm/bloom-filter-wasm.ts', 'src/edge/utils/base64.ts', 'package.json',
];
const sourceHashes = () => Object.fromEntries([...protocolFiles, ...sourceFiles].map(file =>
  [file, hash(readFileSync(path.join(root, file)))]));
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const source = { cluster: '012', bytes: 66_489_984, blob: 'f06b2902042029757bf1e9782ad2ae9497c8efbf' };
const window = { start: 60, measure: 70, end: 110 };

type Cell = ReturnType<typeof replayL1> & { gateComparisons?: number };
type Freeze = { createdAt: string; suite: 'entry-policy'; calibrationReportPath: string; calibrationReportSha256: string;
  calibrationPlanSha256: string; selectedCluster: string; protocolSources: ReturnType<typeof sourceHashes>; node: string };

function makeProjection(sample: Buffer) {
  assert.equal(sample.byteLength, source.bytes);
  assert.equal(createHash('sha1').update(`blob ${sample.length}\0`).update(sample).digest('hex'), source.blob);
  const rows: ReturnType<typeof parseRow>[] = [];
  let offset = 0, lineNumber = 0;
  while (offset < sample.length) {
    const newline = sample.indexOf(10, offset), end = newline < 0 ? sample.length : newline;
    const comma = sample.indexOf(44, offset);
    assert.ok(comma >= offset && comma < end, 'Missing timestamp column');
    const timestamp = sample.toString('ascii', offset, comma);
    assert.match(timestamp, /^\d+$/);
    const second = Number(timestamp);
    assert.ok(Number.isSafeInteger(second) && second <= 0xffff_ffff);
    lineNumber++;
    if (second >= window.start && second < window.end) rows.push(parseRow(sample.toString('ascii', offset, end), lineNumber));
    offset = end + 1;
  }
  assert.equal(lineNumber, 1_000_000);
  rows.sort((a, b) => a.second - b.second);
  return projectWindow(rows, window, 'invalidate');
}

function instrumentComparisons(events: readonly ReplayEvent[], policy: L1Policy, capacity: number, seed: number) {
  let comparisons = 0, insideGate = false, estimates = 0, measured = false;
  const result = replayL1(events, policy, capacity, seed, { instrument(cache) {
    const { policy: cachePolicy, sketch } = inspectTinyLfu(cache);
    const originalSet = cachePolicy.onSet.bind(cachePolicy), originalEstimate = sketch.estimate.bind(sketch);
    sketch.estimate = key => {
      if (insideGate) estimates++;
      return originalEstimate(key);
    };
    cachePolicy.onSet = (key, update) => {
      estimates = 0;
      insideGate = true;
      try {
        const decision = originalSet(key, update);
        if (measured && estimates) {
          assert.equal(estimates, 2, 'Expected exactly one candidate/victim comparison');
          comparisons++;
        }
        return decision;
      } finally { insideGate = false; }
    };
    return event => { markMeasuredEntryPolicyEvent(event, value => { measured = value; }); };
  } });
  return { ...result, gateComparisons: comparisons };
}

function worker(file: string, policy: L1Policy, capacity: number, seed: number) {
  const events = parseReplay(readFileSync(file, 'utf8'));
  const plain = replayL1(events, policy, capacity, seed);
  if (policy !== 'wtinylfu' && policy !== 'wtinylfu-conservative') return plain;
  const diagnostic = instrumentComparisons(events, policy, capacity, seed);
  for (const field of ['reads', 'misses', 'readBytes', 'missBytes', 'peakEntries', 'peakPackedBytes'] as const) {
    assert.equal(diagnostic[field], plain[field], `Diagnostic hook changed ${field}`);
  }
  return { ...plain, gateComparisons: diagnostic.gateComparisons };
}

function writeFreeze(calibrationReportFile: string) {
  const calibrationBytes = readFileSync(calibrationReportFile);
  const calibrationReport = JSON.parse(calibrationBytes.toString('utf8')) as {
    complete: boolean; selectedCluster: string | null; planSha256: string; plan: { node: string; sources: Record<string, string> };
    trials: Array<{ cluster: string; eligible: boolean; cells: Array<{ hooksMatchPlainReplay: boolean; checks: Record<string, boolean> }> }>;
  };
  assert.equal(calibrationReport.complete, true);
  assert.equal(calibrationReport.plan.node, process.version);
  assert.equal(calibrationReport.selectedCluster, '012');
  assert.equal(path.resolve(calibrationReportFile), calibrationReportPath);
  assert.equal(calibrationReport.planSha256, hash(readFileSync(path.join(path.dirname(calibrationReportFile), 'plan.json'))));
  assert.ok(calibrationReport.trials.every(trial => trial.eligible && trial.cells.length === replaySeeds.length &&
    trial.cells.every(cell => cell.hooksMatchPlainReplay && Object.values(cell.checks).every(Boolean))));
  const freeze: Freeze = { createdAt: new Date().toISOString(), suite: 'entry-policy', calibrationReportPath: path.relative(root, calibrationReportFile),
    calibrationReportSha256: hash(calibrationBytes), calibrationPlanSha256: calibrationReport.planSha256,
    selectedCluster: calibrationReport.selectedCluster, protocolSources: sourceHashes(), node: process.version };
  const file = path.join(path.dirname(calibrationReportFile), 'entry-policy-freeze.json');
  writeFileSync(file, `${JSON.stringify(freeze, null, 2)}\n`, { flag: 'wx' });
  console.log(`Entry-bound policy freeze: ${file}`);
}

function evaluate(freezeFile: string) {
  const freeze = JSON.parse(readFileSync(freezeFile, 'utf8')) as Freeze;
  assert.equal(freeze.suite, 'entry-policy');
  assert.equal(freeze.node, process.version);
  assert.deepEqual(freeze.protocolSources, sourceHashes(), 'Frozen protocol or source files changed');
  assert.equal(freeze.selectedCluster, '012');
  const calibrationBytes = readFileSync(path.join(root, freeze.calibrationReportPath));
  assert.equal(hash(calibrationBytes), freeze.calibrationReportSha256);
  const calibrationReport = JSON.parse(calibrationBytes.toString('utf8')) as { complete: boolean; selectedCluster: string };
  assert.equal(calibrationReport.complete, true);
  assert.equal(calibrationReport.selectedCluster, '012');
  const sample = readFileSync(path.join(results, 'data', 'twitter-cluster012.csv'));
  const calibrationDetails = JSON.parse(calibrationBytes.toString('utf8')) as {
    trials: Array<{ cluster: string; sampleSha256: string }>;
  };
  assert.equal(hash(sample), calibrationDetails.trials.find(trial => trial.cluster === '012')?.sampleSha256,
    'Entry-policy sample differs from the calibration input');
  const projected = makeProjection(sample);
  const runId = randomUUID(), directory = path.join(results, 'entry-policy', runId);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, 'protocol.md'), readFileSync(path.join(root, 'bench/public-trace/ENTRY-POLICY.md')), { flag: 'wx' });
  const projectionFile = path.join(directory, '012-entry-bound.csv');
  writeFileSync(projectionFile, projected.csv, { flag: 'wx' });
  const cells: Cell[] = [], errors: string[] = [];
  for (const capacity of entryPolicyCapacities) {
    for (const seed of replaySeeds) {
      for (const policy of entryPolicyPolicies) {
        const label = `012-${capacity}-${seed}-${policy}`;
        const child = spawnSync(process.execPath, ['--max-old-space-size=256', '--import', 'tsx/esm', fileURLToPath(import.meta.url),
          '--worker', projectionFile, policy, String(capacity), String(seed)], { cwd: root, encoding: 'utf8', timeout: 120_000 });
        writeFileSync(path.join(directory, `${label}.log`), (child.stdout ?? '') + (child.stderr ?? ''), { flag: 'wx' });
        if (child.error || child.status !== 0) { errors.push(`${label}: ${child.error?.message ?? `exit ${child.status ?? child.signal}`}`); continue; }
        const cell = JSON.parse(child.stdout) as Cell;
        if (cell.reads !== projected.stats.reads || cell.readBytes !== projected.stats.readBytes || cell.events !== projected.stats.events ||
            cell.capacityBytes !== capacity || cell.seed !== seed || cell.policy !== policy || cell.peakEntries > l1MaxEntries || cell.peakPackedBytes > capacity) {
          errors.push(`${label}: denominator, identity or capacity mismatch`);
        }
        cells.push(cell);
      }
    }
  }
  const screen = errors.length === 0 ? screenEntryPolicy(cells, { cluster: '012', reads: projected.stats.reads,
    readBytes: projected.stats.readBytes, events: projected.stats.events }) : null;
  const report = { runId, split: 'held-out', suite: 'entry-policy', freezeSha256: hash(readFileSync(freezeFile)),
    freezeFile: path.relative(root, freezeFile), sourceHashes: freeze.protocolSources, node: process.version,
    cluster: source.cluster, sampleSha256: hash(sample), projectionSha256: hash(projected.csv), window, stats: projected.stats,
    calibrationReportPath: freeze.calibrationReportPath, calibrationReportSha256: freeze.calibrationReportSha256,
    cells, errors, screen, reservedWindowReplayedOnce: true, candidateReplayed: false };
  writeFileSync(path.join(directory, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
  console.log(`Entry-bound policy report: ${path.join(directory, 'report.json')}`);
  if (errors.length) throw new Error(errors.join('\n'));
  console.log(`Frozen screen: ${screen?.passed ? 'pass' : 'no-go'}`);
}

try {
  const [command, argument, policyText, capacityText, seedText, ...extra] = process.argv.slice(2);
  if (command === '--freeze' && argument && !policyText) writeFreeze(argument);
  else if (command === '--evaluate' && argument && !policyText) evaluate(argument);
  else if (command === '--worker' && argument && policyText && capacityText && seedText && !extra.length &&
      [...entryPolicyPolicies].includes(policyText as typeof entryPolicyPolicies[number]) && replaySeeds.includes(Number(seedText) as typeof replaySeeds[number])) {
    console.log(JSON.stringify(worker(argument, policyText as L1Policy, Number(capacityText), Number(seedText))));
  } else throw new Error('Usage: pnpm bench:public-trace:entry-policy --freeze <calibration/report.json> | --evaluate <freeze.json>');
} catch (error) { console.error(error); process.exitCode = 1; }
