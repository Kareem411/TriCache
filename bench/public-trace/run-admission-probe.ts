import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { probeModes, replayAdmissionProbe, pressureSwitchFixture } from './admission-probe.ts';
import { parseReplay, replayL1, replaySeeds } from './l1-replay.ts';

const MiB = 1024 ** 2;
const [file, ...extra] = process.argv.slice(2).filter(arg => arg !== '--');
if (extra.length) throw new Error('Usage: pnpm bench:public-trace:admission [path/to/prior/report.json]');
const priorRun = file ? pathToFileURL(file) : new URL('../results/public-trace/l1/08d85272-deaa-4f79-960e-1dfee70a9518/report.json', import.meta.url);
const priorDir = new URL('./', priorRun);
const publishedCells = JSON.parse(readFileSync(priorRun, 'utf8')) as {
  projections: Array<{ cluster: string; sha256: string; cells: Array<ReturnType<typeof replayL1>> }>;
};
const prior = publishedCells.projections.find(p => p.cluster === '013');
const csv = readFileSync(new URL('013-invalidate.csv', priorDir));
const sha256 = createHash('sha256').update(csv).digest('hex');
if (!prior || sha256 !== prior.sha256) throw new Error('Cluster 13 projection does not match the frozen report');

const out = new URL(`../results/public-trace/admission-probe-${randomUUID()}/`, import.meta.url);
console.log(`Admission diagnostics: ${out.href}`);
mkdirSync(out);
const cells = [], errors = [];
const events = parseReplay(csv.toString('utf8'));
const fixture = [126, 504].map(bytes => replayAdmissionProbe(pressureSwitchFixture, bytes, 42, 'original', 4));
for (const capacityBytes of [4 * MiB, 16 * MiB]) {
  const modes = capacityBytes === 4 * MiB ? ['original', 'conservative-sketch'] as const : probeModes;
  for (const mode of modes) {
    for (const seed of replaySeeds) {
      try {
        const cell = replayAdmissionProbe(events, capacityBytes, seed, mode);
        const historical = prior.cells.find(c => c.policy === 'wtinylfu' && c.capacityBytes === capacityBytes && c.seed === seed);
        if (!historical || cell.reads !== historical.reads || cell.readBytes !== historical.readBytes ||
            (mode === 'original' && (cell.misses !== historical.misses || cell.missBytes !== historical.missBytes ||
              cell.peakEntries !== historical.peakEntries || cell.peakPackedBytes !== historical.peakPackedBytes))) {
          throw new Error('Replay no longer reproduces the diagnostic baseline');
        }
        cells.push(cell);
      } catch (error) { errors.push({ capacityBytes, seed, mode, error: String(error) }); }
    }
  }
}
const sources = Object.fromEntries(['admission-probe.ts', 'run-admission-probe.ts', 'bench-sketch.ts', 'l1-replay.ts',
  '../../src/smart-memory-cache.ts', '../../src/wtiny-lfu.ts', '../../pnpm-lock.yaml'].map(file =>
  [file, createHash('sha256').update(readFileSync(new URL(file, import.meta.url))).digest('hex')]));
writeFileSync(new URL('report.json', out), `${JSON.stringify({ projectionSha256: sha256, node: process.version, sources, fixture, cells, errors }, null, 2)}\n`, { flag: 'wx' });
if (errors.length) {
  console.error(errors);
  process.exitCode = 1;
}
