import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { describe, expect, it } from 'vitest';
import { driveTrace } from '../bench/compare/client';
import { parseConfig } from '../bench/compare/config';
import { makePayload, makeTrace } from '../bench/compare/workload';
import { startOrigin } from '../bench/compare/origin';
import { checkedJson } from '../bench/compare/http';
import { compareOutages } from '../bench/compare/outage-report';
import type { OutageTrial, Resources } from '../bench/compare/outage-report';
import type { OutageScreenMetrics } from '../bench/compare/outage-study';
import { makeOutageTrace, parseOutageConfig, phaseFor, routeReplica, screenSpill, stoppedOriginLoad, summarizeOutageRequests } from '../bench/compare/outage-study';
import type { RequestSample } from '../bench/compare/client';

async function address(server: Server) {
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
  const value = server.address();
  if (!value || typeof value === 'string') throw new Error('Missing server address');
  return `http://127.0.0.1:${value.port}`;
}

async function close(server: Server) {
  await new Promise<void>(resolve => { server.close(() => resolve()); server.closeIdleConnections(); });
}

describe('Multi-replica outage workload and evidence', () => {
  it('keeps the measured setup fixed while labeling smoke and bounding user overrides', () => {
    const measured = parseOutageConfig([]), quick = parseOutageConfig(['--quick']);
    expect(measured).toMatchObject({ replicas: 3, quick: false, schedule: { stopMs: 5000, stoppedByMs: 8000, restartMs: 14000, durationMs: 24000 } });
    expect(measured.config.requests).toBe(7200);
    expect(quick.config.repetitions).toBe(1);
    expect(quick.quick).toBe(true);
    for (const flag of ['--replicas=1', '--replicas=9', '--repetitions=0', '--rate=0', '--rate=1001', '--seed=4294967296', '--profiles=hot']) {
      expect(() => parseOutageConfig([flag])).toThrow();
    }
  });

  it('routes consecutive arrivals to every replica without sticking a hot key to one process', () => {
    const replicas = 3, seed = 123;
    const routes = Array.from({ length: 12 }, (_, i) => routeReplica(i, replicas, seed));
    for (let i = 0; i < routes.length; i += replicas) expect(new Set(routes.slice(i, i + replicas)).size).toBe(replicas);
    expect(routes).toEqual(Array.from({ length: 12 }, (_, i) => routeReplica(i, replicas, seed)));
  });

  it('keeps pressure traces stable and schedules the shift inside confirmed downtime', () => {
    const study = parseOutageConfig([]);
    expect(makeOutageTrace(study, 'pressure', 0)).toEqual(makeTrace(study.config, 'pressure', 0));
    const shift = makeOutageTrace(study, 'shift', 0);
    const boundary = 3300;
    expect(shift.phases?.[1].startIndex).toBe(boundary);
    expect(phaseFor(shift.operations[boundary].arrivalMs, study.schedule)).toBe('outage');
    expect(shift.operations[boundary].arrivalMs).toBe(11000);
    expect(shift.operations.some(operation => operation.write)).toBe(false);
    expect(shift.hash).not.toBe(makeTrace(study.config, 'shift', 0).hash);
    expect(shift.hash).toBe(makeOutageTrace(study, 'shift', 0).hash);
  });

  it('calculates a rolling peak inside confirmed downtime and retains zero-origin cases', () => {
    expect(stoppedOriginLoad([0, 100, 200, 950, 1050, 1150, 1250, 2250, 2999, 3000], 500, 3000))
      .toMatchObject({ peakReadsPerSecond: 4, peakStart: 950, totalReads: 6, elapsedMs: 2500 });
    expect(stoppedOriginLoad([], 500, 3000).peakReadsPerSecond).toBe(0);
    // The last eligible window includes arrivals near the interval end.
    expect(stoppedOriginLoad([2500, 2999], 0, 3000)).toMatchObject({ peakReadsPerSecond: 2, peakStart: 2000 });
    expect(() => stoppedOriginLoad([2000, 1000], 0, 3000)).toThrow('timeline');
    expect(() => stoppedOriginLoad([], 0, 999)).toThrow('complete second');
  });

  it('keeps queued arrivals in their intended phase and includes failed requests in p99', () => {
    const { schedule } = parseOutageConfig([]);
    const sample = { index: 0, key: 'item:1', write: false, arrivalMs: 1000, dispatchMs: 9000, responseMs: 9500,
      status: 500, error: true, wrongValue: false, staleVersion: false, expiredValue: false, replica: 1 } satisfies RequestSample;
    const phases = summarizeOutageRequests([sample], schedule, 3);
    expect(phases.healthy).toMatchObject({ requests: 1, errors: 1, errorRate: 1, replicasSeen: [0, 1, 0], dispatchPastPhase: 1, completePastPhase: 1 });
    expect(phases.healthy.latencyMs.p99).toBe(8500);
    expect(phases.outage.requests).toBe(0);
  });

  it('requires the whole screen to pass and cannot infer improvement from a zero control peak', () => {
    const control: OutageScreenMetrics = { peakOriginReadsPerSecond: 100, healthyP99Ms: 10, healthyCpuMs: 100,
      recoveryP99Ms: 20, peakMemoryFractionOfLimit: 0.5, errors: 0, freshnessViolations: 0, recovered: true };
    const spill = { ...control, peakOriginReadsPerSecond: 50 };
    expect(screenSpill(spill, control).passed).toBe(true);
    expect(screenSpill(spill, { ...control, peakOriginReadsPerSecond: 0 })).toMatchObject({ peakReduction: null, passed: false });
    expect(screenSpill({ ...spill, healthyCpuMs: 111 }, control).checks.healthyCpu).toBe(false);
    expect(screenSpill({ ...spill, recovered: false }, control).passed).toBe(false);
    expect(compareOutages([], false).every(profile => !profile.passed)).toBe(true);
  });

  it('cannot pass a partially completed or duplicated repetition matrix', () => {
    const resource: Resources = { elapsedMs: 5000, cpuUserMs: 50, cpuSystemMs: 10,
      peakRssBytes: 30, peakHeapBytes: 20, peakExternalBytes: 5, peakArrayBufferBytes: 3,
      peakCgroupBytes: 50, cgroupLimitBytes: 192, eventLoopP95Ms: 0, eventLoopMaxMs: 0, sampleIntervalMs: 50, samples: [] };
    const phases = summarizeOutageRequests([], parseOutageConfig([]).schedule, 3);
    const trials = (['tricache-2tier', 'tricache-2tier-expanded', 'tricache-3tier'] as const).map((provider): OutageTrial => ({
      provider, profile: 'pressure', repetition: 0, traceHash: 'paired', health: [], appQuotas: [], reasons: [], phases,
      phaseResources: { healthy: [resource], outageAndRecovery: [resource] },
      origin: { peakReadsPerSecond: provider === 'tricache-3tier' ? 1 : 10, peakStart: 0, totalReads: 20, elapsedMs: 6000 },
      recovery: { independentRedisRead: true, replicaRedisReads: [true], closedBreakers: [true], diskHitsDuringWorkload: 1 },
    }));
    const partial = compareOutages(trials, false, 3)[0];
    expect(partial.pairs.every(pair => pair.screen?.passed)).toBe(true);
    expect(partial).toMatchObject({ complete: false, passed: false });
    expect(compareOutages(trials, false, 1)[0]).toMatchObject({ complete: true, passed: true });
    expect(compareOutages([...trials, trials[0]], false, 1)[0].passed).toBe(false);
    expect(compareOutages(trials, true, 1)[0].passed).toBe(false);
  });

  it('sends real HTTP load across replicas and rejects a corrupt replica without dropping its samples', async () => {
    const servers = [0, 1, 2].map(replica => createServer((request, response) => {
      const key = new URL(request.url!, 'http://test').searchParams.get('key')!;
      response.end(JSON.stringify({ value: makePayload(key, replica === 1 ? 2 : 1, 32, Date.now() + 60000), readStartedAt: Date.now() }));
    }));
    servers.forEach(server => server.listen(0, '127.0.0.1'));
    try {
      const urls = await Promise.all(servers.map(server => address(server)));
      const config = parseConfig(['--requests=6', '--rate=0', '--concurrency=3']);
      const trace = makeTrace(config, 'hot', 0);
      const result = await driveTrace({ urls, start: performance.now(), replicaFor: operation => operation.index % 3 }, 'test', trace, config);
      expect(result.samples.map(sample => sample.replica)).toEqual([0, 1, 2, 0, 1, 2]);
      expect(result.latencyMs.count).toBe(6);
      expect(result.wrongValues).toBe(2);
    } finally { await Promise.all(servers.map(server => close(server))); }
  });

  it('records aggregate origin arrivals and keeps post-measurement reads out of a closed interval', async () => {
    const server = startOrigin('test', 0);
    const url = await address(server);
    try {
      await checkedJson(`${url}/reset`, 'test', { method: 'POST', body: { originDelayMs: 0, payloadBytes: 32, ttlMs: 60000, recordReadStarts: true } });
      const before = await checkedJson<{ nowMs: number }>(`${url}/stats`, 'test');
      await Promise.all([0, 1, 2].map(i => checkedJson(`${url}/value?key=item:${i}`, 'test')));
      const after = await checkedJson<{ nowMs: number }>(`${url}/stats`, 'test');
      await checkedJson(`${url}/value?key=probe:after`, 'test');
      const record = await checkedJson<{ reads: number; readStarts: number[] }>(`${url}/read-starts`, 'test');
      expect(record.reads).toBe(4);
      expect(record.readStarts.filter(at => at >= before.nowMs && at < after.nowMs)).toHaveLength(3);
    } finally { await close(server); }
  });
});
