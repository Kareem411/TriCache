import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { capacities, parseRow, projectWindow } from './trace.ts';
import { conservativePolicy, experimentPolicies, l1MaxEntries, l1Policies, parseReplay, replayL1, replaySeeds, s3fifoPolicy } from './l1-replay.ts';
import type { L1Policy } from './l1-replay.ts';
import { recipeFiles, runSimulatorReference, simulatorImage, simulatorPolicies } from './l1-simulator.ts';
import { screenS3Fifo } from './s3fifo-screen.ts';
import { screenAdmission } from './admission-screen.ts';
import type { MutationModel, TraceWindow } from './trace.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const results = path.join(root, 'bench/results/public-trace');
const replayProtocol = 'bench/public-trace/L1.md';
const s3fifoProtocol = 'bench/public-trace/S3-FIFO.md';
const admissionProtocol = 'bench/public-trace/ADMISSION.md';
const sources = [
  { cluster: '052', bytes: 44_110_178, sha256: 'f3f47903f0aad7a83260f5df63910c694da94ec7eee91bbde98cc34d46dabfe6',
    development: { start: 0, measure: 5, end: 15 }, holdout: { start: 40, measure: 45, end: 55 }, models: ['invalidate', 'overwrite'] as const },
  { cluster: '037', bytes: 94_140_219, sha256: 'bf4723c74e732084a0786c32855047f6a2b3ab2ba284503a993b804a4f7eb1a5',
    development: { start: 0, measure: 30, end: 90 }, holdout: { start: 240, measure: 270, end: 330 }, models: ['invalidate'] as const },
] as const;
const freshSources = [
  { cluster: '004', bytes: 82_619_294, blob: '06b97548fe75570d09ac73ffa55e8161ae0985ce',
    window: { start: 0, measure: 10, end: 40 }, models: ['invalidate'] as const },
  { cluster: '013', bytes: 67_353_591, blob: '9a4f027552d4c1d623dff117c970e3266cd73cbf',
    window: { start: 0, measure: 10, end: 40 }, models: ['invalidate'] as const },
] as const;
const admissionSources = [
  { cluster: '034', bytes: 50_639_043, sha256: 'b55f920f3c3fae0373f2b14e023b8023da3c30533c3f2395511a0e7b88fe69a8',
    window: { start: 0, measure: 10, end: 60 }, models: ['invalidate'] as const },
  { cluster: '049', bytes: 69_785_381, sha256: 'e2a717e2b99a1adf29c57485ea87af0760b10aec8d7743759e9d094147c188be',
    window: { start: 0, measure: 20, end: 90 }, models: ['invalidate'] as const },
] as const;
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const sourceHashes = (suite: Suite) => Object.fromEntries([
  replayProtocol, 'bench/public-trace/trace.ts', 'bench/public-trace/run-l1.ts', 'bench/public-trace/l1-replay.ts',
  'src/smart-memory-cache.ts', 'src/wtiny-lfu.ts', 'src/codec.ts', 'src/types.ts', 'src/wasm/bloom-filter-wasm.ts',
  'src/edge/utils/base64.ts', 'pnpm-lock.yaml', 'bench/public-trace/l1-simulator.ts', 'bench/public-trace/l1-s3fifo.ts',
  'bench/public-trace/s3fifo-screen.ts', ...recipeFiles.map(file => `bench/public-trace/${file}`),
  'bench/public-trace/admission-screen.ts', 'bench/public-trace/bench-sketch.ts',
  ...(suite === 's3fifo' ? [s3fifoProtocol] : []),
  ...(suite === 'admission' ? [admissionProtocol] : []),
].map(file => [file, hash(readFileSync(path.join(root, file)))]));

type Split = 'development' | 'holdout';
type Suite = 'baseline' | 'repeat' | 's3fifo' | 'admission';
type Cell = ReturnType<typeof replayL1>;
type Projection = { cluster: string; model: string; sha256: string; stats: ReturnType<typeof projectWindow>['stats'];
  sampleSha256: string; cells: Cell[]; simulator: ReturnType<typeof runSimulatorReference>[] };
type Report = { runId: string; split: Split; suite: Suite; withCandidate: boolean; image: string | null;
  sources: ReturnType<typeof sourceHashes>; node: string; projections: Projection[]; errors: string[] };
type Freeze = { createdAt: string; developmentRun: string; developmentReportSha256: string;
  suite: Suite; withCandidate: boolean; image: string | null; node: string; sources: ReturnType<typeof sourceHashes>;
  qualifyingCells: ReturnType<typeof sizeScreen> };

type Input = { cluster: string; bytes: number; sha256?: string; blob?: string; window: TraceWindow; models: readonly MutationModel[] };

function inputs(split: Split, suite: Suite): readonly Input[] {
  if (suite === 'admission') return split === 'holdout' ? admissionSources : freshSources.filter(source => source.cluster === '013');
  if (suite === 's3fifo' && split === 'holdout') return freshSources;
  return sources.map(source => ({ ...source, window: source[split] }));
}

function policiesFor(suite: Suite): readonly L1Policy[] {
  if (suite === 'admission') return ['wtinylfu', s3fifoPolicy, conservativePolicy];
  if (suite === 's3fifo') return [...l1Policies, s3fifoPolicy];
  return suite === 'repeat' ? experimentPolicies : l1Policies;
}

function capacitiesFor(suite: Suite): readonly number[] {
  return suite === 'admission' ? [4 * 1024 ** 2, 16 * 1024 ** 2] : capacities;
}

function loadWindow(source: Input) {
  const file = path.join(results, 'data', `twitter-cluster${source.cluster}.csv`);
  if (statSync(file).size !== source.bytes) throw new Error(`Unexpected sample size for ${file}`);
  const sample = readFileSync(file);
  const sampleSha256 = hash(sample);
  const blob = source.blob && createHash('sha1').update(`blob ${sample.length}\0`).update(sample).digest('hex');
  if (sample.byteLength !== source.bytes || (source.sha256 && sampleSha256 !== source.sha256) || (source.blob && blob !== source.blob)) {
    throw new Error(`Sample failed its checksum for ${file}`);
  }
  const { start, end } = source.window;
  const rows: ReturnType<typeof parseRow>[] = [];
  let lineStart = 0, lineNumber = 0;
  while (lineStart < sample.length) {
    const newline = sample.indexOf(10, lineStart);
    const lineEnd = newline === -1 ? sample.length : newline;
    const comma = sample.indexOf(44, lineStart);
    if (comma < lineStart || comma >= lineEnd) throw new Error(`Missing time field in ${file}`);
    const second = Number(sample.toString('ascii', lineStart, comma));
    lineNumber++;
    if (second >= start && second < end) rows.push(parseRow(sample.toString('ascii', lineStart, lineEnd), lineNumber));
    lineStart = lineEnd + 1;
  }
  if (lineNumber !== 1_000_000) throw new Error(`Unexpected row count for ${file}`);
  rows.sort((a, b) => a.second - b.second);
  return { rows, sampleSha256 };
}

function sizeScreen(projections: Projection[]) {
  const qualifyingCells: Array<{ cluster: string; model: string; capacityBytes: number }> = [];
  for (const { cluster, model, cells } of projections) {
    for (const capacityBytes of capacities) {
      const qualifies = replaySeeds.every(seed => {
        const w = cells.find(cell => cell.policy === 'wtinylfu' && cell.capacityBytes === capacityBytes && cell.seed === seed);
        const a = cells.find(cell => cell.policy === 'adaptive' && cell.capacityBytes === capacityBytes && cell.seed === seed);
        return w && a && w.largeReads >= 100 && w.largeReadBytes >= 0.10 * w.readBytes &&
          (w.missBytes - a.missBytes) >= 0.02 * w.readBytes &&
          (w.largeMissBytes - a.largeMissBytes) >= 0.05 * w.largeReadBytes;
      });
      if (qualifies) qualifyingCells.push({ cluster, model, capacityBytes });
    }
  }
  return qualifyingCells;
}

function runTrial(directory: string, file: string, policy: L1Policy, capacity: number, seed: number) {
  const child = spawnSync(process.execPath, ['--max-old-space-size=256', '--import', 'tsx/esm', fileURLToPath(import.meta.url),
    '--worker', file, policy, String(capacity), String(seed)], { cwd: root, encoding: 'utf8', timeout: 120_000 });
  const label = `${path.basename(file, '.csv')}-${policy}-${capacity}-${seed}`;
  writeFileSync(path.join(directory, `${label}.log`), (child.stdout ?? '') + (child.stderr ?? ''), { flag: 'wx' });
  if (child.error || child.status !== 0) throw new Error(`${label} failed (${child.error?.message ?? child.status})`);
  const cell = JSON.parse(child.stdout) as Cell;
  if (cell.policy !== policy || cell.capacityBytes !== capacity || cell.seed !== seed) throw new Error(`Mismatched result for ${label}`);
  return cell;
}

function run(split: Split, suite: Suite, frozen?: Freeze) {
  const withCandidate = suite === 'repeat';
  let image: string | null = null;
  if (withCandidate) {
    if (frozen && !frozen.image) throw new Error('Missing simulator image in freeze');
    image = frozen?.image ?? simulatorImage(root);
  }
  const runId = randomUUID();
  const directory = path.join(results, 'l1', runId);
  mkdirSync(directory, { recursive: true });
  const protocol = suite === 's3fifo' ? s3fifoProtocol : suite === 'admission' ? admissionProtocol : replayProtocol;
  writeFileSync(path.join(directory, 'protocol.md'), readFileSync(path.join(root, protocol)), { flag: 'wx' });
  if (frozen) writeFileSync(path.join(directory, 'freeze.json'), `${JSON.stringify(frozen, null, 2)}\n`, { flag: 'wx' });
  const report: Report = { runId, split, suite, withCandidate, image, sources: sourceHashes(suite), node: process.version, projections: [], errors: [] };
  const modes = policiesFor(suite);
  console.log(`L1 ${split} artifacts at ${directory}`);
  try {
    for (const source of inputs(split, suite)) {
      const { rows, sampleSha256 } = loadWindow(source);
      for (const model of source.models) {
        const { csv, stats } = projectWindow(rows, source.window, model);
        const file = path.join(directory, `${source.cluster}-${model}.csv`);
        writeFileSync(file, csv, { flag: 'wx' });
        const projection: Projection = { cluster: source.cluster, model, sha256: hash(csv), sampleSha256, stats, cells: [], simulator: [] };
        report.projections.push(projection);
        for (const capacity of capacitiesFor(suite)) {
          for (const [i, seed] of replaySeeds.entries()) {
            const policies = i % 2 === 0 ? modes : [...modes].reverse();
            for (const policy of policies) {
              try {
                const cell = runTrial(directory, file, policy, capacity, seed);
                if (cell.events !== stats.events || cell.reads !== stats.reads || cell.readBytes !== stats.readBytes ||
                    cell.zeroReads !== stats.zeroReads || cell.zeroReadBytes !== stats.zeroReadBytes || cell.misses < stats.zeroReads ||
                    cell.missBytes < stats.zeroReadBytes || cell.misses > cell.reads || cell.missBytes > cell.readBytes) {
                  throw new Error('Recorded read denominators or miss counts disagree with the projection');
                }
                projection.cells.push(cell);
              } catch (error) { report.errors.push(`${source.cluster}-${model}/${capacity}/${seed}/${policy} ${String(error)}`); }
            }
          }
          if (image) for (const algorithm of simulatorPolicies) {
            try {
              const ref = runSimulatorReference(root, directory, `${source.cluster}-${model}`, image, algorithm, capacity);
              if (ref.events !== stats.events || ref.reads !== stats.reads || ref.readBytes !== stats.readBytes ||
                  ref.misses < stats.zeroReads || ref.misses > stats.reads || ref.missBytes < stats.zeroReadBytes || ref.missBytes > stats.readBytes) {
                throw new Error('Simulator denominators or miss counts disagree with the projection');
              }
              projection.simulator.push(ref);
            } catch (error) { report.errors.push(`${source.cluster}-${model}/${capacity}/${algorithm} ${String(error)}`); }
          }
          console.log(`${source.cluster}-${model} ${capacity} bytes complete`);
        }
      }
    }
  } catch (error) { report.errors.push(String(error)); }
  try { sameSetup(report); } catch (error) { report.errors.push(String(error)); }
  const s3fifoScreen = suite === 's3fifo' && split === 'holdout' && !report.errors.length ? screenS3Fifo(report.projections) : null;
  const admissionScreen = suite === 'admission' && split === 'holdout' && !report.errors.length ? screenAdmission(report.projections) : null;
  const complete = { ...report, l1MaxEntries, cpu: os.cpus()[0]?.model, platform: `${process.platform}/${process.arch}`,
    qualifyingCells: sizeScreen(report.projections), s3fifoScreen, admissionScreen,
    freezeSha256: frozen ? hash(JSON.stringify(frozen)) : null };
  writeFileSync(path.join(directory, 'report.json'), `${JSON.stringify(complete, null, 2)}\n`, { flag: 'wx' });
  if (report.errors.length) throw new Error(report.errors.join('\n'));
  if (s3fifoScreen) console.log(`S3-FIFO evaluation ${s3fifoScreen.passed ? 'passed' : 'no-go'}`);
  if (admissionScreen) console.log(`Admission correction evaluation ${admissionScreen.passed ? 'passed' : 'no-go'}`);
}

function sameSetup(setup: { suite: Suite; node: string; sources: ReturnType<typeof sourceHashes> }) {
  if (setup.node !== process.version || JSON.stringify(setup.sources) !== JSON.stringify(sourceHashes(setup.suite))) {
    throw new Error('Node version, replay code, dependencies or protocol differ from the recorded setup');
  }
}

function freeze(file: string) {
  const raw = readFileSync(file);
  const development = JSON.parse(raw.toString('utf8')) as Report;
  sameSetup(development);
  const targetCells = inputs('development', development.suite).flatMap(({ cluster, models }) => models.map(model => `${cluster}-${model}`));
  const cellsPerProjection = policiesFor(development.suite).length * replaySeeds.length * capacitiesFor(development.suite).length;
  const refsPerProjection = development.withCandidate ? simulatorPolicies.length * capacities.length : 0;
  if (development.split !== 'development' || development.errors.length || development.projections.length !== targetCells.length ||
      !targetCells.every(label => development.projections.some(p => `${p.cluster}-${p.model}` === label &&
          p.cells.length === cellsPerProjection && p.simulator.length === refsPerProjection))) {
    throw new Error('Freeze requires a complete successful development matrix');
  }
  const record: Freeze = { createdAt: new Date().toISOString(), developmentRun: development.runId, developmentReportSha256: hash(raw),
    suite: development.suite, withCandidate: development.withCandidate, image: development.image, node: development.node,
    sources: development.sources, qualifyingCells: sizeScreen(development.projections) };
  const filename = path.join(path.dirname(path.resolve(file)), 'freeze.json');
  writeFileSync(filename, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
  console.log(`Frozen L1 protocol at ${filename}`);
}

function main() {
  const [command, file, policy, capacity, seed, ...rest] = process.argv.slice(2).filter(arg => arg !== '--');
  if (command === '--worker' && file && [...experimentPolicies, s3fifoPolicy, conservativePolicy].some(p => p === policy) && capacity && seed && !rest.length) {
    const events = parseReplay(readFileSync(file, 'utf8'));
    console.log(JSON.stringify(replayL1(events, policy as L1Policy, Number(capacity), Number(seed))));
  } else if ((!command || command === '--development') && (!file || ['--candidate', '--s3fifo', '--admission'].includes(file)) && !policy) {
    run('development', file === '--s3fifo' ? 's3fifo' : file === '--candidate' ? 'repeat' : file === '--admission' ? 'admission' : 'baseline');
  } else if (command === '--freeze' && file && !policy) {
    freeze(file);
  } else if (command === '--holdout' && file && !policy) {
    const frozen = JSON.parse(readFileSync(file, 'utf8')) as Freeze;
    sameSetup(frozen);
    const development = readFileSync(path.join(path.dirname(path.resolve(file)), 'report.json'));
    if (hash(development) !== frozen.developmentReportSha256) throw new Error('Development report hash differs from the freeze record');
    run('holdout', frozen.suite, frozen);
  } else {
    console.log('pnpm bench:public-trace:l1 [--development [--admission | --s3fifo | --candidate] | --freeze <development report.json> | --holdout <freeze.json>]');
    if (command !== '--help') process.exitCode = 1;
  }
}

try { main(); } catch (error) { console.error(error); process.exitCode = 1; }
