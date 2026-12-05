import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, MiB, entryLimit, parseConfig, providerOrder, trialNamespace } from '../bench/compare/config';
import { makePayload, makeTrace, validatePayload } from '../bench/compare/workload';
import { commandCounts, distribution, measuredRedisInfo, parseRedisInfo, redisDelta } from '../bench/compare/statistics';
import { assessTrial, comparisons, markdownReport } from '../bench/compare/report';
import type { Trial } from '../bench/compare/report';
import { probeBackend } from '../bench/compare/probes';
import type { Backend } from '../bench/compare/backends';
import type { Payload } from '../bench/compare/workload';
import { createServer } from 'node:http';
import { driveTrace } from '../bench/compare/client';

function trial(provider: Trial['provider'] = 'tricache-2tier'): Trial {
  return { provider, profile: 'pressure', repetition: 0, traceHash: 'same-trace', warmRequests: 1024, requestedRequests: 3, eligible: true, eligibilityReasons: [],
    health: { settings: {}, probes: { originalExpiry: true, singleflight: true, mutationFence: true, details: {} }, setupWithProbesMs: 1, runtime: {} },
    resources: { elapsedMs: 3000, cpuUserMs: 20, cpuSystemMs: 10, peakRssBytes: 30 * MiB, peakHeapBytes: 10 * MiB,
      peakExternalBytes: MiB, peakArrayBufferBytes: MiB, peakCgroupBytes: 40 * MiB, cgroupLimitBytes: DEFAULT_CONFIG.appMemoryBytes,
      eventLoopP95Ms: 20, eventLoopMaxMs: 21, sampleIntervalMs: 50, samples: [] },
    load: { elapsedMs: 3000, requestsPerSecond: 1000, offeredRequestsPerSecond: 1000, loadModel: 'scheduled',
      latencyMs: distribution([1, 2, 3]), serviceLatencyMs: distribution([1, 2, 3]), dispatchBacklogMs: distribution([0, 0, 0]),
      errors: 0, rejections: 0, timeouts: 0, transportErrors: 0, wrongValues: 0, staleVersions: 0, expiredValues: 0, loadGeneratorCpuMs: 10 },
    quotas: { appMemoryBytes: DEFAULT_CONFIG.appMemoryBytes, appSwapBytes: DEFAULT_CONFIG.appMemoryBytes,
      appNanoCpus: 1000000000, redisNanoCpus: 1000000000 },
    redis: { commands: { get: 100 }, commandsExcludingInfo: 100, instrumentationInfoCommands: 1,
      inputBytesIncludingInstrumentation: 1000, outputBytesIncludingInstrumentation: 2000, usedMemoryBytes: MiB, peakMemoryBytes: MiB } };
}

describe('Reproducible comparison configuration and traces', () => {
  it('keeps smoke settings explicit and separate from measured defaults', () => {
    const quick = parseConfig(['--quick']);
    expect(quick.quick).toBe(true);
    expect(quick.repetitions).toBe(1);
    expect(parseConfig([]).quick).toBe(false);
    quick.providers.pop();
    expect(DEFAULT_CONFIG.providers).toHaveLength(7);
  });

  it('accepts bounded explicit settings in either CLI spelling', () => {
    const config = parseConfig(['--requests=3000', '--rate', '1000', '--profiles', 'pressure,churn', '--providers=tricache-2tier,tricache-3tier']);
    expect(config.requests).toBe(3000);
    expect(config.profiles).toEqual(['pressure', 'churn']);
    expect(parseConfig(['--spill-storage=overlay', '--providers=lru-redis']).spillStorage).toBe('overlay');
    expect(() => parseConfig(['--spill-storage=nvme'])).toThrow();
    expect(parseConfig(['--read-protection=true', '--providers=tricache-2tier']).readProtection).toBe(true);
    expect(() => parseConfig(['--read-protection=true', '--providers=lru-redis'])).toThrow(/contracts must be reported separately/);
  });

  it('preserves the historical pressure trace', () => {
    const config = parseConfig(['--requests=10000', '--rate=500']);
    expect(makeTrace(config, 'pressure', 0).hash).toBe('7438d3ef72f3cd56ec900307c9ab2d744c2c627d15217ab729bb2d52a1e48d82');
  });

  it('keeps disk-read diagnostics optional and watchdog policy explicit', () => {
    expect(parseConfig([])).toMatchObject({ diskWatchdog: true, diskReadDiagnostics: false });
    expect(parseConfig(['--disk-watchdog=false', '--disk-read-diagnostics'])).toMatchObject({ diskWatchdog: false, diskReadDiagnostics: true });
    expect(parseConfig(['--disk-watchdog=true']).diskWatchdog).toBe(true);
  });

  it('adds a seeded scan-to-new-key reuse shift without giving the library a workload label', () => {
    const config = parseConfig(['--requests=1000', '--rate=500', '--profiles=shift', '--seed=12648430']);
    const trace = makeTrace(config, 'shift', 0), boundary = 700;
    expect(trace.warmKeys).toHaveLength(64);
    expect(trace.phases?.[1].startIndex).toBe(boundary);
    expect(trace.operations.slice(0, boundary).some(operation => operation.key.startsWith('scan:'))).toBe(true);
    expect(trace.operations.slice(boundary).every(operation => operation.key.startsWith('item:') && Number(operation.key.slice(5)) >= trace.workingSet)).toBe(true);
    expect(new Set(trace.operations.slice(boundary).map(operation => operation.key)).size).toBeLessThan(300);
    expect(makeTrace(config, 'shift', 0)).toEqual(trace);
    expect(makeTrace(config, 'shift', 1).hash).not.toBe(trace.hash);
  });


  it.each([
    ['--toString=1'], ['--requests=Infinity'], ['--requests=-1'], ['--providers=unknown'], ['--disk-watchdog=maybe'],
    ['--providers=tricache-2tier,tricache-2tier'], ['--heap-mb=192'], ['--sample-ms=1'], ['--requests=100001'], ['--rate=1'],
  ])('rejects unsafe or unknown settings: %s', argument => { expect(() => parseConfig([argument])).toThrow(); });

  it('reallocates the spill byte target into the expanded two-tier control', () => {
    expect(entryLimit(DEFAULT_CONFIG, true)).toBeGreaterThan(entryLimit(DEFAULT_CONFIG));
    expect(entryLimit(DEFAULT_CONFIG) * (DEFAULT_CONFIG.payloadBytes + 512)).toBeLessThanOrEqual(DEFAULT_CONFIG.l1Bytes);
  });

  it('generates identical request/priming traces for paired providers', () => {
    const config = parseConfig(['--quick']);
    const first = makeTrace(config, 'pressure', 0);
    expect(makeTrace(config, 'pressure', 0)).toEqual(first);
    expect(makeTrace(config, 'pressure', 1).hash).not.toBe(first.hash);
    expect(first.warmKeys).not.toEqual([...first.warmKeys].sort());
    expect(first.operations[10].arrivalMs).toBe(50);
  });

  it('includes cold and scan workloads instead of only favorable warm hits', () => {
    const config = parseConfig(['--quick']);
    expect(makeTrace(config, 'cold', 0).warmKeys).toHaveLength(0);
    expect(makeTrace(config, 'scan', 0).operations.some(value => value.key.startsWith('scan:'))).toBe(true);
  });

  it('rotates/reverses provider order without dropping any baseline', () => {
    const first = providerOrder([...DEFAULT_CONFIG.providers], 0, 0);
    const next = providerOrder([...DEFAULT_CONFIG.providers], 1, 0);
    expect(new Set(next)).toEqual(new Set(first));
    expect(next).not.toEqual(first);
  });

  it('uses the same physical namespace for a matched trace, not a per-provider UUID', () => {
    expect(trialNamespace('pressure', 0, 'abcdef0123456789')).toBe('bench-pressure-0-abcdef0123456789');
    expect(trialNamespace('pressure', 1, 'abcdef0123456789')).not.toBe(trialNamespace('pressure', 0, 'abcdef0123456789'));
  });

  it('checks payload identity and integrity rather than trusting a HIT response', () => {
    const payload = makePayload('item:1', 1, 128, 1000);
    expect(validatePayload(payload, 'item:1')).toBe(true);
    expect(validatePayload(payload, 'item:2')).toBe(false);
    expect(validatePayload({ ...payload, data: 'corrupt' }, 'item:1')).toBe(false);
  });
});

describe('Individual timings, Redis accounting, and report eligibility', () => {
  it('calculates nearest-rank percentiles without averaging request batches', () => {
    const values = Array.from({ length: 100 }, (_, index) => index + 1);
    expect(distribution(values)).toMatchObject({ count: 100, p50: 50, p95: 95, p99: 99, max: 100 });
    expect(values[0]).toBe(1);
    expect(() => distribution([NaN])).toThrow();
    expect(() => distribution([-0.1])).toThrow('Invalid timing sample');
    expect(() => distribution([Infinity])).toThrow('Invalid timing sample');
  });

  it('counts transaction and metadata commands while separating measurement INFO', () => {
    const before = parseRedisInfo('# Commands\r\ncmdstat_get:calls=10,usec=1\r\ncmdstat_info:calls=2,usec=1\r\ntotal_net_input_bytes:100\r\n');
    const after = parseRedisInfo('cmdstat_get:calls=15,usec=1\ncmdstat_pttl:calls=5,usec=1\ncmdstat_multi:calls=5,usec=1\ncmdstat_exec:calls=5,usec=1\ncmdstat_info:calls=3,usec=1\ntotal_net_input_bytes:200\n');
    expect(commandCounts(before).get).toBe(10);
    expect(redisDelta(before, after)).toMatchObject({ commandsExcludingInfo: 20, instrumentationInfoCommands: 1, inputBytesIncludingInstrumentation: 100 });
    expect(() => redisDelta(after, before)).toThrow('counters reset');
  });

  it('fails missing Redis command statistics instead of reporting zero traffic', () => {
    expect(() => measuredRedisInfo('redis_version:7.4.12\ntotal_net_input_bytes:1\ntotal_net_output_bytes:1\n')).toThrow('INFO ALL');
    expect(measuredRedisInfo('redis_version:7.4.12\ncmdstat_info:calls=1,usec=1\ntotal_net_input_bytes:1\ntotal_net_output_bytes:1\n').redis_version).toBe('7.4.12');
    // A server's first INFO reply does not yet count that INFO command itself.
    expect(measuredRedisInfo('redis_version:7.4.12\ncmdstat_get:calls=1,usec=1\ntotal_net_input_bytes:1\ntotal_net_output_bytes:1\n').redis_version).toBe('7.4.12');
  });

  it('refuses to turn smoke timings into comparative evidence', () => {
    expect(assessTrial(trial(), true, DEFAULT_CONFIG.appMemoryBytes)).toContain('Smoke run; not performance evidence');
  });

  it('keeps CPU-profile diagnostics out of performance comparisons', () => {
    expect(parseConfig(['--cpu-profile']).cpuProfile).toBe(true);
    expect(parseConfig([]).cpuProfile).toBe(false);
    expect(assessTrial(trial(), false, DEFAULT_CONFIG.appMemoryBytes, true)).toContain('CPU-profile diagnostic; not performance evidence');
  });

  it('disqualifies expired values and unmeasured container memory', () => {
    const value = trial();
    value.load!.expiredValues = 1;
    value.resources!.peakCgroupBytes = null;
    expect(assessTrial(value, false, DEFAULT_CONFIG.appMemoryBytes)).toEqual(expect.arrayContaining([
      'Request or freshness violations', 'Container memory accounting unavailable/mismatched',
    ]));
  });

  it('requires actual Docker CPU and swap ceilings, not just configured targets', () => {
    const value = trial();
    value.quotas!.appNanoCpus = 0;
    expect(assessTrial(value, false, DEFAULT_CONFIG.appMemoryBytes)).toContain('Docker CPU/memory/swap ceilings mismatched');
  });

  it('never claims a speed win for a baseline with a different freshness contract', () => {
    const reference = trial();
    const variant = trial('tricache-3tier');
    reference.eligible = false;
    reference.eligibilityReasons = ['Original-deadline TTL contract failed'];
    const pair = comparisons([reference, variant])[0];
    expect(pair).toMatchObject({ eligible: false, p99ChangeMs: null, redisCommandReductionPct: null });
    expect(markdownReport([reference, variant], 'test')).toContain('Original-deadline TTL contract failed');
  });

  it('compares matching traces and exposes regressions with their actual sign', () => {
    const reference = trial();
    const variant = trial('tricache-3tier');
    variant.redis!.commandsExcludingInfo = 150;
    variant.load!.latencyMs.p99 = 5;
    expect(comparisons([reference, variant])[0]).toMatchObject({ eligible: true, redisCommandReductionPct: -50, p99ChangeMs: 2 });
    variant.traceHash = 'different';
    expect(comparisons([reference, variant])).toHaveLength(0);
  });
});

async function fakeProbe(resetPromotion: boolean, mutationFence: boolean) {
  let now = 10000;
  const shared = new Map<string, { value: Payload; expiresAt: number }>();
  const factory = async (): Promise<Backend> => {
    const local = new Map<string, { value: Payload; expiresAt: number }>();
    const epochs = new Map<string, number>();
    const inflight = new Map<string, Promise<Payload>>();
    const put = async (key: string, value: Payload, ttl: number) => { const entry = { value, expiresAt: now + ttl }; local.set(key, entry); shared.set(key, entry); };
    return {
      get: async (key, loader, ttl) => {
        const entry = local.get(key);
        if (entry && entry.expiresAt > now) return entry.value;
        const remote = shared.get(key);
        if (remote && remote.expiresAt > now) {
          local.set(key, { value: remote.value, expiresAt: resetPromotion ? now + ttl : remote.expiresAt });
          return remote.value;
        }
        const existing = inflight.get(key);
        if (existing) return existing;
        const epoch = epochs.get(key) ?? 0;
        const pending = Promise.resolve().then(async () => {
          try { const value = await loader(); if (!mutationFence || (epochs.get(key) ?? 0) === epoch) await put(key, value, ttl); return value; }
          finally { if (inflight.get(key) === pending) inflight.delete(key); }
        });
        inflight.set(key, pending);
        return pending;
      }, put,
      delete: async key => { epochs.set(key, (epochs.get(key) ?? 0) + 1); local.delete(key); shared.delete(key); inflight.delete(key); },
      close: async () => { local.clear(); }, drain: async () => {}, stats: () => ({}), settings: {},
    };
  };
  return probeBackend(factory, 32, { now: () => now, wait: async ms => { now += ms; } });
}

describe('Freshness preflight verifies behavior', () => {
  it('distinguishes an actual HTTP deadline from a refused connection', async () => {
    const server = createServer(() => {});
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing HTTP test address');
    const config = { ...DEFAULT_CONFIG, requests: 1, concurrency: 1, rate: 0, requestTimeoutMs: 25 };
    const trace = makeTrace(config, 'cold', 0);
    try {
      const timedOut = await driveTrace(`http://127.0.0.1:${address.port}`, 'test', trace, config);
      expect(timedOut).toMatchObject({ errors: 1, timeouts: 1, transportErrors: 0 });
    } finally {
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    }
    const refused = await driveTrace(`http://127.0.0.1:${address.port}`, 'test', trace, { ...config, requestTimeoutMs: 1000 });
    expect(refused).toMatchObject({ errors: 1, timeouts: 0, transportErrors: 1 });
  });
  it('accepts expiry-preserving, fenced, singleflight behavior', async () => {
    expect(await fakeProbe(false, true)).toMatchObject({ originalExpiry: true, mutationFence: true, singleflight: true });
  });
  it('detects a full-TTL restart on cold local promotion', async () => {
    expect(await fakeProbe(true, true)).toMatchObject({ originalExpiry: false, mutationFence: true });
  });
  it('detects old in-flight work repopulating an invalidated key', async () => {
    expect(await fakeProbe(false, false)).toMatchObject({ mutationFence: false, originalExpiry: true });
  });
});
