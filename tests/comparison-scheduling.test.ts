import { afterEach, describe, expect, it, vi } from 'vitest';
import { setTimeout as sleep } from 'node:timers/promises';
import { driveTrace } from '../bench/compare/client';
import { DEFAULT_CONFIG } from '../bench/compare/config';
import { fetchJson } from '../bench/compare/http';
import { makePayload, makeTrace } from '../bench/compare/workload';

vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn() }));
vi.mock('../bench/compare/http', async importOriginal => ({
  ...await importOriginal<typeof import('../bench/compare/http')>(),
  fetchJson: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(sleep).mockReset();
  vi.mocked(fetchJson).mockReset();
});

describe('comparison scheduled arrivals', () => {
  it('waits through repeated early timer wakes before dispatching a fast request', async () => {
    const start = 1000;
    let now = start;
    const dispatched: number[] = [];
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const earlyWake: typeof sleep = async (delay, value) => {
      now += delay! - 0.6;
      return value!;
    };
    vi.mocked(sleep).mockImplementation(earlyWake);
    vi.mocked(fetchJson).mockImplementation(async <T>(url: string) => {
      const key = new URL(url).searchParams.get('key')!;
      dispatched.push(now - start);
      now += 0.1;
      return { status: 200, body: { readStartedAt: 0, value: makePayload(key, 1, 64, 10_000) } as T };
    });
    const config = { ...DEFAULT_CONFIG, requests: 2, concurrency: 2, rate: 200 };
    const trace = makeTrace(config, 'pressure', 0);

    const result = await driveTrace('http://benchmark', 'test', trace, config);

    expect(sleep).toHaveBeenCalledTimes(3);
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]).toBeGreaterThanOrEqual(trace.operations[1].arrivalMs);
    expect(result.samples.every(sample => sample.dispatchMs >= sample.arrivalMs && sample.responseMs >= sample.dispatchMs)).toBe(true);
    expect(result).toMatchObject({ errors: 0, wrongValues: 0, latencyMs: { count: 2 }, serviceLatencyMs: { count: 2 } });
  });

  it('keeps late dispatch backlog against the original schedule without adding another wait', async () => {
    const start = 1000;
    let now = start;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.mocked(fetchJson).mockImplementation(async <T>(url: string) => {
      const key = new URL(url).searchParams.get('key')!;
      now += 10;
      return { status: 200, body: { readStartedAt: 0, value: makePayload(key, 1, 64, 10_000) } as T };
    });
    const config = { ...DEFAULT_CONFIG, requests: 2, concurrency: 2, rate: 200 };
    const trace = makeTrace(config, 'pressure', 0);

    const result = await driveTrace('http://benchmark', 'test', trace, config);

    expect(sleep).not.toHaveBeenCalled();
    expect(result.samples[1]).toMatchObject({ arrivalMs: 5, dispatchMs: 10, responseMs: 20 });
    expect(result.dispatchBacklogMs).toMatchObject({ count: 2, min: 0, max: 5 });
    expect(result.latencyMs).toMatchObject({ count: 2, min: 15, max: 20 });
  });
});
