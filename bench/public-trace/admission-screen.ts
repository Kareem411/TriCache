import { conservativePolicy, replaySeeds, s3fifoPolicy } from './l1-replay.ts';
import type { replayL1 } from './l1-replay.ts';

type Cell = ReturnType<typeof replayL1>;
const MiB = 1024 ** 2;
const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
const cpuMs = (cell: Cell) => (cell.cpuUserUs + cell.cpuSystemUs) / 1000;

export function screenAdmission(projections: Array<{ cluster: string; model: string; cells: Cell[] }>) {
  const results = projections.flatMap(({ cluster, model, cells }) => [4 * MiB, 16 * MiB].flatMap(capacityBytes =>
    (['wtinylfu', s3fifoPolicy] as const).map(control => {
      const target = cluster === '049' && capacityBytes === 16 * MiB && control === 'wtinylfu';
      const pairs = replaySeeds.map(seed => {
        const actual = cells.find(c => c.policy === conservativePolicy && c.seed === seed && c.capacityBytes === capacityBytes);
        const baseline = cells.find(c => c.policy === control && c.seed === seed && c.capacityBytes === capacityBytes);
        if (!actual || !baseline) throw new Error(`Missing admission comparison for ${cluster}/${capacityBytes}/${seed}/${control}`);
        return { actual, baseline };
      });
      const deltas = pairs.map(({ actual, baseline }) => ({ seed: actual.seed,
        entriesBound: baseline.peakEntries === 2000 && baseline.peakPackedBytes < capacityBytes,
        readPoints: 100 * (actual.misses - baseline.misses) / baseline.reads,
        bytePoints: 100 * (actual.missBytes - baseline.missBytes) / baseline.readBytes }));
      const cpu = median(pairs.map(({ actual }) => cpuMs(actual)));
      const controlCpu = median(pairs.map(({ baseline }) => cpuMs(baseline)));
      const rss = median(pairs.map(({ actual }) => actual.memoryPeak.rss));
      const controlRss = median(pairs.map(({ baseline }) => baseline.memoryPeak.rss));
      const checks = {
        readMisses: deltas.every(delta => delta.readPoints <= 0.5),
        byteMisses: deltas.every(delta => delta.bytePoints <= (target ? -2 : 1)),
        cpu: cpu - controlCpu <= Math.max(controlCpu * 0.10, 50),
        rss: rss - controlRss <= Math.max(controlRss * 0.10, 8 * MiB),
      };
      return { cluster, model, capacityBytes, control, target, deltas, cpu, controlCpu, rss, controlRss, checks };
    })));
  const target = results.find(result => result.target);
  const targetBound = Boolean(target?.deltas.every(delta => delta.entriesBound));
  return { passed: targetBound && results.every(result => Object.values(result.checks).every(Boolean)), targetBound, results };
}
