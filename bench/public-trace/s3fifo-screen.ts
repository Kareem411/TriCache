import { l1Policies, replaySeeds, s3fifoPolicy } from './l1-replay.ts';
import type { replayL1 } from './l1-replay.ts';
import { capacities } from './trace.ts';

type Cell = ReturnType<typeof replayL1>;
const MiB = 1024 ** 2;
const cpuMs = (cell: Cell) => (cell.cpuUserUs + cell.cpuSystemUs) / 1000;
const median = (samples: number[]) => samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)];

export function screenS3Fifo(projections: Array<{ cluster: string; model: string; cells: Cell[] }>) {
  const results = projections.flatMap(({ cluster, model, cells }) => capacities.flatMap(capacityBytes => {
    const target = cluster === '013' && capacityBytes === MiB;
    return l1Policies.map(control => {
      const paired = replaySeeds.map(seed => {
        const actual = cells.find(cell => cell.policy === s3fifoPolicy && cell.seed === seed && cell.capacityBytes === capacityBytes);
        const baseline = cells.find(cell => cell.policy === control && cell.seed === seed && cell.capacityBytes === capacityBytes);
        if (!actual || !baseline) throw new Error(`Missing S3-FIFO comparison for ${cluster}/${capacityBytes}/${seed}/${control}`);
        return { actual, baseline };
      });
      const deltas = paired.map(({ actual, baseline }) => ({ seed: actual.seed,
        readPoints: 100 * (actual.misses - baseline.misses) / baseline.reads,
        bytePoints: 100 * (actual.missBytes - baseline.missBytes) / baseline.readBytes }));
      const cpu = median(paired.map(({ actual }) => cpuMs(actual)));
      const baselineCpu = median(paired.map(({ baseline }) => cpuMs(baseline)));
      const rss = median(paired.map(({ actual }) => actual.memoryPeak.rss));
      const baselineRss = median(paired.map(({ baseline }) => baseline.memoryPeak.rss));
      const checks = {
        readMisses: deltas.every(delta => delta.readPoints <= 0.5),
        byteMisses: deltas.every(delta => delta.bytePoints <= (target ? -2 : 1)),
        cpu: cpu - baselineCpu <= Math.max(baselineCpu * 0.10, 50),
        rss: rss - baselineRss <= Math.max(baselineRss * 0.10, 8 * MiB),
      };
      return { cluster, model, capacityBytes, control, target, deltas, cpu, baselineCpu, rss, baselineRss, checks };
    });
  }));
  const passed = results.some(result => result.target) && results.every(result => Object.values(result.checks).every(Boolean));
  return { passed, results };
}
