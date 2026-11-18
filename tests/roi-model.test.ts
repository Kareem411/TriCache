import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCloudRoiSimulation } from '../bench/cloud-roi-simulation';

afterEach(() => vi.restoreAllMocks());

function captureModelOutput(): string {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  try {
    runCloudRoiSimulation();
    return lines.join('\n');
  } finally {
    log.mockRestore();
  }
}

describe('Illustrative cloud ROI model', () => {
  it('labels assumed costs and latencies rather than claiming measured performance', () => {
    const output = captureModelOutput();
    expect(output).toContain('Not measured TriCache performance');
    expect(output).toContain('Redis downsizing/pricing are assumptions');
    expect(output).toContain('extra pod CPU/RAM is excluded');
    expect(output).toContain('MODELED TIER DISTRIBUTION');
    expect(output).toContain('ASSUMED LATENCY DISTRIBUTIONS');
    expect(output).toContain('DB miss counts are unchanged');
    expect(output).toContain('This does not prove production savings, feasible downsizing, or superiority to a two-tier cache.');
  });

  it('reproduces the same seeded example output', () => {
    expect(captureModelOutput()).toBe(captureModelOutput());
  });
});
