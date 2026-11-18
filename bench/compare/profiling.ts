import { Session } from 'node:inspector/promises';
import type { Profiler } from 'node:inspector';

export const CPU_PROFILE_PATH = '/tmp/tricache-benchmark.cpuprofile';

/** Inspector is enabled only for explicitly diagnostic runs, never normal comparisons. */
export async function startCpuProfile() {
  const session = new Session();
  session.connect();
  try {
    await session.post('Profiler.enable');
    await session.post('Profiler.setSamplingInterval', { interval: 1000 });
    await session.post('Profiler.start');
  } catch (error) { session.disconnect(); throw error; }
  let stopped: Promise<Profiler.Profile> | undefined;
  return {
    stop: () => stopped ??= session.post('Profiler.stop').then(result => result.profile).finally(() => session.disconnect()),
    dispose: () => { if (!stopped) session.disconnect(); },
  };
}

/** Sample-weighted wall time, including idle/GC/native frames—not an exclusive CPU accounting claim. */
export function summarizeCpuProfile(profile: Profiler.Profile) {
  const nodes = new Map(profile.nodes.map(node => [node.id, node]));
  const parents = new Map<number, number>();
  for (const node of profile.nodes) for (const child of node.children ?? []) parents.set(child, node.id);
  const self = new Map<number, number>(), inclusive = new Map<number, number>();
  const samples = profile.samples ?? [], deltas = profile.timeDeltas ?? [];
  if (samples.length !== deltas.length) throw new Error('CPU profile samples/time deltas do not match');
  let totalUs = 0;
  for (let index = 0; index < samples.length; index++) {
    const id = samples[index], duration = deltas[index];
    if (!nodes.has(id) || !Number.isFinite(duration) || duration < 0) throw new Error('Invalid CPU profile sample');
    totalUs += duration;
    self.set(id, (self.get(id) ?? 0) + duration);
    const seen = new Set<number>();
    let current: number | undefined = id;
    while (current !== undefined && !seen.has(current)) {
      seen.add(current);
      inclusive.set(current, (inclusive.get(current) ?? 0) + duration);
      current = parents.get(current);
    }
  }
  const frames = profile.nodes.map(node => ({ function: node.callFrame.functionName || '(anonymous)', url: node.callFrame.url,
    line: node.callFrame.lineNumber + 1, selfMs: (self.get(node.id) ?? 0) / 1000, inclusiveMs: (inclusive.get(node.id) ?? 0) / 1000,
    selfPct: totalUs ? (self.get(node.id) ?? 0) / totalUs * 100 : 0 }))
    .filter(frame => frame.inclusiveMs > 0).sort((left, right) => right.selfMs - left.selfMs);
  return { sampleCount: samples.length, sampledWallMs: totalUs / 1000, profilerDurationMs: (profile.endTime - profile.startTime) / 1000,
    samplingIntervalUs: 1000, interpretation: 'Diagnostic sampled wall time; idle, GC and native frames included. Profiling overhead invalidates speed comparisons.',
    frames, inclusiveFrames: [...frames].sort((left, right) => right.inclusiveMs - left.inclusiveMs) };
}
