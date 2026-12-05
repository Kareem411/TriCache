import { readFileSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';

export function readCgroup(field: 'usage' | 'limit'): number | null {
  const files = field === 'usage' ? ['/sys/fs/cgroup/memory.current', '/sys/fs/cgroup/memory/memory.usage_in_bytes'] :
    ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes'];
  for (const file of files) {
    try { const value = Number(readFileSync(file, 'utf8').trim()); if (Number.isFinite(value) && value > 0) return value; }
    catch { /* Missing cgroups are reported, never inferred from process RSS. */ }
  }
  return null;
}

export function resourceSampler(intervalMs: number) {
  const samples: Array<{ elapsedMs: number; rss: number; heapUsed: number; external: number; arrayBuffers: number; cgroupUsage: number | null }> = [];
  const start = performance.now();
  const initialCpu = process.cpuUsage();
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  const sample = () => {
    const memory = process.memoryUsage();
    samples.push({ elapsedMs: performance.now() - start, rss: memory.rss, heapUsed: memory.heapUsed,
      external: memory.external, arrayBuffers: memory.arrayBuffers, cgroupUsage: readCgroup('usage') });
  };
  sample();
  const timer = setInterval(sample, intervalMs);
  timer.unref();
  return () => {
    clearInterval(timer); sample(); lag.disable();
    const cpu = process.cpuUsage(initialCpu);
    const peak = (key: 'rss' | 'heapUsed' | 'external' | 'arrayBuffers') => Math.max(...samples.map(value => value[key]));
    const cgroup = samples.map(value => value.cgroupUsage).filter((value): value is number => value !== null);
    return { elapsedMs: performance.now() - start, cpuUserMs: cpu.user / 1000, cpuSystemMs: cpu.system / 1000,
      peakRssBytes: peak('rss'), peakHeapBytes: peak('heapUsed'), peakExternalBytes: peak('external'), peakArrayBufferBytes: peak('arrayBuffers'),
      peakCgroupBytes: cgroup.length ? Math.max(...cgroup) : null, cgroupLimitBytes: readCgroup('limit'),
      eventLoopP95Ms: Number.isFinite(lag.mean) ? lag.percentile(95) / 1e6 : 0,
      eventLoopMaxMs: Number.isFinite(lag.mean) ? lag.max / 1e6 : 0, sampleIntervalMs: intervalMs, samples };
  };
}
