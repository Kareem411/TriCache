import { describe, expect, it } from 'vitest';
import type { Profiler } from 'node:inspector';
import { startCpuProfile, summarizeCpuProfile } from '../bench/compare/profiling';

function profile(): Profiler.Profile {
  const frame = (functionName: string) => ({ functionName, scriptId: '1', url: 'file:///test.js', lineNumber: 0, columnNumber: 0 });
  return { startTime: 0, endTime: 8000, nodes: [
    { id: 1, callFrame: frame('(root)'), children: [2, 3] },
    { id: 2, callFrame: frame('save'), children: [4] },
    { id: 3, callFrame: frame('(idle)') },
    { id: 4, callFrame: frame('write') },
  ], samples: [4, 4, 3, 2], timeDeltas: [1000, 2000, 4000, 1000] };
}

describe('Diagnostic CPU profiling', () => {
  it('distinguishes sample-weighted self time from inclusive caller time', () => {
    const summary = summarizeCpuProfile(profile());
    expect(summary.sampledWallMs).toBe(8);
    expect(summary.frames.find(frame => frame.function === 'write')).toMatchObject({ selfMs: 3, inclusiveMs: 3, selfPct: 37.5 });
    expect(summary.frames.find(frame => frame.function === 'save')).toMatchObject({ selfMs: 1, inclusiveMs: 4 });
    expect(summary.inclusiveFrames[0]).toMatchObject({ function: '(root)', selfMs: 0, inclusiveMs: 8 });
    expect(summary.interpretation).toContain('Profiling overhead');
  });

  it('rejects malformed samples instead of manufacturing timing totals', () => {
    const mismatch = profile(); mismatch.timeDeltas = [];
    expect(() => summarizeCpuProfile(mismatch)).toThrow('do not match');
    const unknown = profile(); unknown.samples![0] = 999;
    expect(() => summarizeCpuProfile(unknown)).toThrow('Invalid CPU profile sample');
    const negative = profile(); negative.timeDeltas![0] = -1;
    expect(() => summarizeCpuProfile(negative)).toThrow('Invalid CPU profile sample');
  });

  it('tolerates empty profiles and avoids cycles in corrupt parent metadata', () => {
    expect(summarizeCpuProfile({ ...profile(), samples: [], timeDeltas: [] }).sampleCount).toBe(0);
    const cyclic = profile(); cyclic.nodes[3].children = [2];
    expect(summarizeCpuProfile(cyclic).sampledWallMs).toBe(8);
  });

  it('starts/stops a local inspector session without opening a debug listener', async () => {
    const profiler = await startCpuProfile();
    try {
      const end = performance.now() + 15;
      while (performance.now() < end) Math.sqrt(performance.now());
      const result = await profiler.stop();
      expect(result.nodes.length).toBeGreaterThan(0);
      expect(await profiler.stop()).toBe(result);
      expect(() => summarizeCpuProfile(result)).not.toThrow();
    } finally { profiler.dispose(); }
  });
});
