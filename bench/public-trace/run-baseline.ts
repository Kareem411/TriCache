import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { capacities, parseRow, projectWindow } from './trace.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dataset = '1c503676d6972d4394a360e09162149a6c00f516';
const simulator = '4b66d9779f93ca9a9ead72b484fdaf754cbfd809';
const simulatorMemoryMiB = 1536;
const algorithms = ['lru', 'wtinylfu', 'sieve', 's3fifo'] as const;
const sources = [
  {
    cluster: '052', bytes: 44_110_178, sha256: 'f3f47903f0aad7a83260f5df63910c694da94ec7eee91bbde98cc34d46dabfe6',
    window: { start: 0, measure: 5, end: 15 }, holdout: { start: 40, measure: 45, end: 55 },
  },
  {
    cluster: '037', bytes: 94_140_219, sha256: 'bf4723c74e732084a0786c32855047f6a2b3ab2ba284503a993b804a4f7eb1a5',
    window: { start: 0, measure: 30, end: 90 }, holdout: { start: 240, measure: 270, end: 330 },
  },
];
const sha = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const recipeFiles = ['Dockerfile', 'Dockerfile.dockerignore', 'adapter/main.c', 'adapter/check-removals.c', 'adapter/libcachesim-removals.patch'];
const hashFiles = (files: string[]) => sha(Buffer.concat(files.map(file => readFileSync(new URL(file, import.meta.url)))));
const docker = (args: string[], timeout = 15_000) => execFileSync('docker', args, { cwd: root, encoding: 'utf8', timeout }).trim();

async function loadSource(source: typeof sources[number]) {
  const filename = path.join(root, 'bench/results/public-trace/data', `twitter-cluster${source.cluster}.csv`);
  if (!existsSync(filename)) throw new Error(`Missing ${filename}. See bench/public-trace/README.md for the pinned download.`);
  if (statSync(filename).size !== source.bytes) throw new Error(`Source length mismatch for cluster ${source.cluster}`);
  const checksum = createHash('sha256');
  const input = createReadStream(filename, { end: source.bytes });
  input.on('data', chunk => checksum.update(chunk));
  const reader = createInterface({ input, crlfDelay: Infinity });
  const rows: ReturnType<typeof parseRow>[] = [];
  let lineNumber = 0, timestampRegressions = 0, previous = 0;
  try {
    for await (const line of reader) {
      const row = parseRow(line, ++lineNumber);
      if (row.second < source.window.start || row.second >= source.window.end) continue;
      if (row.second < previous) timestampRegressions++;
      previous = row.second;
      rows.push(row);
    }
  } finally {
    input.destroy();
  }
  if (lineNumber !== 1_000_000 || input.bytesRead !== source.bytes || checksum.digest('hex') !== source.sha256) {
    throw new Error(`Source checksum or row count mismatch for cluster ${source.cluster}`);
  }
  // Equal-second records retain file order. Sort once because the source has local timestamp regressions.
  rows.sort((a, b) => a.second - b.second);
  return { rows, timestampRegressions };
}

interface Run { id: string; directory: string; imageId: string }

function runCell(run: Run, label: string, algorithm: typeof algorithms[number], bytes: number, stats: ReturnType<typeof projectWindow>['stats']) {
  const cell = `${label}-${algorithm}-${bytes}`;
  const args = ['run', '--rm', '--label', `tricache.trace.run=${run.id}`, '--network=none',
    `--memory=${simulatorMemoryMiB}m`, `--memory-swap=${simulatorMemoryMiB}m`, '--cpus=1',
    '--mount', `type=bind,source=${run.directory},target=/trace,readonly`, run.imageId, `/trace/${label}.csv`, algorithm, String(bytes)];
  const child = spawnSync('docker', args, { cwd: root, encoding: 'utf8', timeout: 60_000 });
  const raw = child.stdout ?? '';
  writeFileSync(path.join(run.directory, `${cell}.txt`), raw + (child.stderr ?? ''), { flag: 'wx' });
  if (child.error || child.status !== 0) {
    throw new Error(`${cell} failed (${child.error?.message ?? `exit ${child.status ?? child.signal}`}). See ${cell}.txt.`);
  }
  const lines = raw.split(/\r?\n/).filter(line => line.startsWith('PUBLIC_TRACE_RESULT '));
  if (lines.length !== 1) throw new Error(`Expected one result for ${label}/${algorithm}/${bytes}`);
  const result = JSON.parse(lines[0].slice('PUBLIC_TRACE_RESULT '.length)) as Record<string, number>;
  const { reads, misses, readBytes, missBytes, events, capacityBytes } = result;
  if (![reads, misses, readBytes, missBytes, events, capacityBytes].every(value => Number.isSafeInteger(value) && value >= 0) ||
      reads !== stats.reads || readBytes !== stats.readBytes || events !== stats.events || capacityBytes !== bytes ||
      misses > reads || missBytes > readBytes || misses < stats.zeroReads || missBytes < stats.zeroReadBytes) {
    throw new Error(`Invalid result counts for ${label}/${algorithm}/${bytes}`);
  }
  return { algorithm, capacityBytes, events, reads, misses, readBytes, missBytes, missRatio: misses / reads, byteMissRatio: missBytes / readBytes,
    positiveValueMissRatio: reads > stats.zeroReads ? (misses - stats.zeroReads) / (reads - stats.zeroReads) : null };
}

function checkReplay(run: Run) {
  const rows = [
    '0,a,2,8,1,set,0', '0,b,3,12,1,set,2', '1,a,2,8,1,get,0', '1,a,2,0,1,get,0', '1,a,2,8,1,get,0',
    '1,a,2,8,1,gets,0', '2,b,3,12,1,get,0', '3,b,3,42,1,set,0', '3,b,3,42,1,get,0',
  ].map((line, index) => parseRow(line, index + 1));
  const { csv, stats } = projectWindow(rows, { start: 0, measure: 1, end: 4 }, 'invalidate');
  writeFileSync(path.join(run.directory, 'fixture.csv'), csv, { flag: 'wx' });
  return algorithms.map(algorithm => {
    const result = runCell(run, 'fixture', algorithm, capacities[0], stats);
    if (result.events !== 10 || result.reads !== 6 || result.readBytes !== 92 || result.misses !== 3 || result.missBytes !== 27) {
      throw new Error(`Unexpected fixture counts for ${algorithm}`);
    }
    return result;
  });
}

async function main() {
  const args = process.argv.slice(2).filter(arg => arg !== '--');
  if (args.includes('--help')) {
    console.log('pnpm bench:public-trace [--skip-build]');
    return;
  }
  if (args.some(arg => arg !== '--skip-build')) throw new Error('See --help for supported options. The matrix is fixed by the protocol.');
  const recipe = hashFiles(recipeFiles);
  const tag = `tricache-public-trace:${recipe.slice(0, 16)}`;
  if (!args.includes('--skip-build')) {
    execFileSync('docker', ['build', '--file', 'bench/public-trace/Dockerfile', '--label', `tricache.trace.recipe=${recipe}`, '--tag', tag, '.'],
      { cwd: root, stdio: 'inherit', timeout: 600_000 });
  }
  const image = JSON.parse(docker(['image', 'inspect', '--format', '{{json .}}', tag])) as {
    Id: string; Os: string; Architecture: string; Config: { Labels: Record<string, string> };
  };
  if (image.Config.Labels?.['tricache.trace.recipe'] !== recipe) throw new Error('Simulator image recipe mismatch');
  const runId = randomUUID();
  const directory = path.join(root, 'bench/results/public-trace', runId);
  const protocol = readFileSync(new URL('README.md', import.meta.url), 'utf8');
  const adapterSha256 = hashFiles(['trace.ts', 'run-baseline.ts']);
  const run = { id: runId, directory, imageId: image.Id };
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, 'protocol.md'), protocol, { flag: 'wx' });
  console.log(`Baseline artifacts at ${directory}`);
  const trials = [];
  const errors: string[] = [];
  let fixtures: ReturnType<typeof checkReplay> = [];
  try {
    fixtures = checkReplay(run);
    for (const source of sources) {
      const { rows, timestampRegressions } = await loadSource(source);
      const models = source.cluster === '052' ? ['invalidate', 'overwrite'] as const : ['invalidate'] as const;
      for (const model of models) {
        const { csv, stats } = projectWindow(rows, source.window, model);
        const label = `${source.cluster}-${model}`;
        writeFileSync(path.join(directory, `${label}.csv`), csv, { flag: 'wx' });
        const results: ReturnType<typeof runCell>[] = [];
        trials.push({ source, timestampRegressions, model, projectionSha256: sha(csv), stats, results });
        for (const algorithm of algorithms) {
          for (const bytes of capacities) {
            try { results.push(runCell(run, label, algorithm, bytes, stats)); }
            catch (error) { errors.push(String(error)); }
          }
        }
        console.log(`${label} completed ${results.length}/${algorithms.length * capacities.length} cells`);
      }
    }
  } catch (error) { errors.push(String(error)); }
  let leftoverContainers: string[] = [];
  try {
    const ids = docker(['container', 'ls', '-aq', '--filter', `label=tricache.trace.run=${runId}`]);
    if (ids) {
      leftoverContainers = ids.split(/\s+/);
      docker(['container', 'rm', '--force', ...leftoverContainers]);
      errors.push('Simulator containers required forced cleanup');
    }
  } catch (error) { errors.push(`Container cleanup failed (${String(error)})`); }
  const report = { runId, dataset, simulator, simulatorMemoryMiB, imageId: image.Id, imagePlatform: `${image.Os}/${image.Architecture}`,
    controllerNode: process.version, recipe, adapterSha256, protocolSha256: sha(protocol), fixtures, trials, errors, leftoverContainers };
  writeFileSync(path.join(directory, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
  if (errors.length) throw new Error(errors.join('\n'));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
