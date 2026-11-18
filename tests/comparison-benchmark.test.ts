import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, MiB, entryLimit, parseConfig, providerOrder, trialNamespace } from '../bench/compare/config';
import { makePayload, makeTrace, validatePayload } from '../bench/compare/workload';
import { commandCounts, distribution, measuredRedisInfo, parseRedisInfo, redisDelta } from '../bench/compare/statistics';
import { assessTrial, comparisons, markdownReport } from '../bench/compare/report';
import type { Trial } from '../bench/compare/report';
import { probeBackend } from '../bench/compare/probes';
import type { Backend } from '../bench/compare/backends';
import type { Payload } from '../bench/compare/workload';
import { SpillAdmissionShadow } from '../src/spill-admission-shadow';
import { shadowAccountingReasons, SHADOW_REASON_PROPOSALS, CALIBRATION_REASON_PROPOSALS, EXPLORATION_REASON_PROPOSALS } from '../bench/compare/shadow';
import { shadowProposal } from '../src/spill-admission-shadow';
import { calibrationProposal, SPILL_CALIBRATION_REASONS } from '../src/spill-shadow-calibration';
import { SPILL_EXPLORATION_REASONS, explorationProposal } from '../src/spill-shadow-exploration';
import { checkpointPlan } from '../bench/compare/checkpoints';
import { VerifiedSpillGate } from '../src/verified-spill-gate';
import { screenVerifiedPilot } from '../bench/compare/verified-screen';

function trial(provider: Trial['provider'] = 'tricache-2tier'): Trial {
  return { provider, profile: 'pressure', repetition: 0, traceHash: 'same-trace', warmRequests: 1024, requestedRequests: 3, eligible: true, eligibilityReasons: [],
    health: { settings: {}, probes: { originalExpiry: true, singleflight: true, mutationFence: true, details: {} }, setupWithProbesMs: 1, runtime: {} },
    resources: { elapsedMs: 3000, cpuUserMs: 20, cpuSystemMs: 10, peakRssBytes: 30 * MiB, peakHeapBytes: 10 * MiB,
      peakExternalBytes: MiB, peakArrayBufferBytes: MiB, peakCgroupBytes: 40 * MiB, cgroupLimitBytes: DEFAULT_CONFIG.appMemoryBytes,
      eventLoopP95Ms: 20, eventLoopMaxMs: 21, sampleIntervalMs: 50, samples: [] },
    load: { elapsedMs: 3000, requestsPerSecond: 1000, offeredRequestsPerSecond: 1000, loadModel: 'scheduled',
      latencyMs: distribution([1, 2, 3]), serviceLatencyMs: distribution([1, 2, 3]), dispatchBacklogMs: distribution([0, 0, 0]),
      errors: 0, wrongValues: 0, staleVersions: 0, expiredValues: 0, loadGeneratorCpuMs: 10 },
    quotas: { appMemoryBytes: DEFAULT_CONFIG.appMemoryBytes, appSwapBytes: DEFAULT_CONFIG.appMemoryBytes,
      appNanoCpus: 1000000000, redisNanoCpus: 1000000000 },
    redis: { commands: { get: 100 }, commandsExcludingInfo: 100, instrumentationInfoCommands: 1,
      inputBytesIncludingInstrumentation: 1000, outputBytesIncludingInstrumentation: 2000, usedMemoryBytes: MiB, peakMemoryBytes: MiB } };
}

describe('Reproducible comparison configuration and traces', () => {
  it('does not promote an incomplete or zero-exposure enforcing pilot', () => {
    const value = trial('tricache-3tier-verified');
    const gate = new VerifiedSpillGate({ read: async () => [], decode: () => null });
    const snapshot = { ...gate.snapshot(), candidate: 'all' as const, candidateFiltered: 0 };
    value.verifiedSpill = { before: snapshot, after: { ...snapshot } };
    const screen = screenVerifiedPilot([value]);
    expect(screen).toMatchObject({ controlsComplete: false, enoughExposure: false, proceedToLargerStudy: false });
  });
  it('keeps enforcing studies explicit and separates them from shadow/profiling', () => {
    const args = ['--verified-spill-study', '--providers=tricache-3tier,tricache-3tier-verified,tricache-2tier,tricache-2tier-expanded'];
    const config = parseConfig(args);
    expect(config.verifiedSpillStudy).toBe('all');
    expect(parseConfig([]).providers).not.toContain('tricache-3tier-verified');
    expect(makeTrace(config, 'shift', 0)).toEqual(makeTrace(parseConfig([]), 'shift', 0));
    expect(() => parseConfig(['--providers=tricache-3tier-verified'])).toThrow(/requires a verified spill study/);
    expect(() => parseConfig([...args, '--cpu-profile'])).toThrow();
    expect(() => parseConfig([...args, '--spill-shadow'])).toThrow();
    const repeat = parseConfig(['--verified-spill-repeat-pilot', '--providers=tricache-3tier,tricache-3tier-verified,tricache-3tier-repeat,tricache-2tier,tricache-2tier-expanded']);
    expect(repeat.verifiedSpillStudy).toBe('repeat-pilot');
  });

  it('requires enforcement acknowledgement and bounded complete ledgers, not a nonzero skip claim', () => {
    const value = trial('tricache-3tier-verified');
    expect(assessTrial(value, false, DEFAULT_CONFIG.appMemoryBytes)).toContain('Verified-spill settings/ledger unavailable or inconsistent');
    const gate = new VerifiedSpillGate({ read: async () => [], decode: () => null });
    value.health!.settings = { verifiedSpillExperiment: true, verifiedSpillCandidate: 'all', tagStrategy: 'generational' };
    const snapshot = { ...gate.snapshot(), candidate: 'all' as const, candidateFiltered: 0 };
    value.verifiedSpill = { before: snapshot, after: { ...snapshot } };
    expect(assessTrial(value, false, DEFAULT_CONFIG.appMemoryBytes)).toEqual([]);
    const report = markdownReport([value], 'test');
    expect(report).toContain('Zero committed skips is inadequate exposure');
    value.verifiedSpill!.after.active = 1;
    expect(assessTrial(value, false, DEFAULT_CONFIG.appMemoryBytes)).toContain('Verified-spill settings/ledger unavailable or inconsistent');
  });

  it('keeps smoke settings explicit and separate from measured defaults', () => {
    const quick = parseConfig(['--quick']);
    expect(quick.quick).toBe(true);
    expect(quick.repetitions).toBe(1);
    expect(parseConfig([]).quick).toBe(false);
    quick.providers.pop();
    expect(DEFAULT_CONFIG.providers).toHaveLength(6);
  });

  it('accepts bounded explicit settings in either CLI spelling', () => {
    const config = parseConfig(['--requests=3000', '--rate', '1000', '--profiles', 'pressure,churn', '--providers=tricache-2tier,tricache-3tier']);
    expect(config.requests).toBe(3000);
    expect(config.profiles).toEqual(['pressure', 'churn']);
  });

  it('enables bounded spill shadow diagnostics explicitly without changing seeded traces', () => {
    const config = parseConfig(['--spill-shadow', '--spill-shadow-max-tracked=4096', '--spill-shadow-window-ms', '2000']);
    expect(config).toMatchObject({ spillShadow: true, spillShadowMaxTracked: 4096, spillShadowWindowMs: 2000 });
    expect(parseConfig([]).spillShadow).toBe(false);
    expect(makeTrace(config, 'pressure', 0)).toEqual(makeTrace(parseConfig([]), 'pressure', 0));
    for (const args of [['--spill-shadow-max-tracked=2'], ['--spill-shadow', '--spill-shadow-max-tracked=4097'],
      ['--spill-shadow', '--spill-shadow-window-ms=99'], ['--spill-shadow', '--providers=tricache-2tier']]) {
      expect(() => parseConfig(args)).toThrow();
    }
  });

  it('requires explicit paired calibration and preserves the historical pressure trace', () => {
    const config = parseConfig(['--spill-shadow', '--spill-shadow-calibration', '--requests=10000', '--rate=500']);
    expect(config.spillShadowCalibration).toBe(true);
    expect(parseConfig([]).spillShadowCalibration).toBe(false);
    expect(() => parseConfig(['--spill-shadow-calibration'])).toThrow('require --spill-shadow');
    expect(makeTrace(config, 'pressure', 0).hash).toBe('7438d3ef72f3cd56ec900307c9ab2d744c2c627d15217ab729bb2d52a1e48d82');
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

  it('requires opt-in exploration and creates bounded, deduplicated checkpoint plans', () => {
    expect(() => parseConfig(['--spill-shadow', '--spill-shadow-exploration'])).toThrow('requires --spill-shadow-calibration');
    expect(() => parseConfig(['--spill-shadow-phase-snapshots'])).toThrow('require --spill-shadow');
    const config = parseConfig(['--spill-shadow', '--spill-shadow-calibration', '--spill-shadow-exploration', '--spill-shadow-phase-snapshots', '--requests=10000']);
    expect(config.spillShadowExploration).toBe(true);
    expect(checkpointPlan(config, makeTrace(config, 'shift', 0)).map(point => point.index)).toEqual([5000, 7000, 8000, 9000]);
    expect(checkpointPlan(parseConfig([]), makeTrace(parseConfig([]), 'shift', 0))).toEqual([]);
  });

  it.each([
    ['--toString=1'], ['--requests=Infinity'], ['--requests=-1'], ['--providers=unknown'],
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

  it('excludes shadow runs from policy speed claims and requires complete diagnostic accounting', () => {
    const reference = trial(), variant = trial('tricache-3tier');
    variant.spillShadow = new SpillAdmissionShadow().snapshot();
    expect(shadowAccountingReasons(variant.spillShadow)).toEqual([]);
    for (const value of [reference, variant]) {
      value.eligibilityReasons = assessTrial(value, false, DEFAULT_CONFIG.appMemoryBytes, false, true);
      value.eligible = false;
      expect(value.eligibilityReasons).toEqual(['Spill-shadow diagnostic; not policy performance evidence']);
    }
    expect(comparisons([reference, variant])[0]).toMatchObject({ eligible: false, cpuChangeMs: null, redisCommandReductionPct: null });
    expect(markdownReport([reference, variant], 'shadow')).toContain('Proposed skips are not actual avoided writes');
    delete variant.spillShadow;
    expect(assessTrial(variant, false, DEFAULT_CONFIG.appMemoryBytes, false, true)).toContain('Spill shadow accounting unavailable');
  });

  it('detects missing/censored/pending shadow records rather than manufacturing observed non-reuse', () => {
    const shadow = new SpillAdmissionShadow();
    const entry = { token: 1, bytes: 100, preparationMs: 1, setAt: 1000, expiresAt: 61000, hits: 1, lastAccess: 1000, frequency: 1, priority: 2 };
    shadow.prepare('key', entry, { redisAvailable: true, writePressure: false }, 0, 1000);
    expect(shadowAccountingReasons(shadow.snapshot(0, 1000))).toContain('Spill shadow accounting inconsistent');
    shadow.settled('key', 1, 'stored', 1, 0, 1, 1001);
    const snapshot = shadow.snapshot(1, 1001);
    expect(shadowAccountingReasons(snapshot)).toEqual([]); // Open stored observations are legitimate, not negative outcomes.
    snapshot.observations.skip.noObservedReuseWithinWindow++;
    expect(shadowAccountingReasons(snapshot)).toContain('Spill shadow accounting inconsistent');
    expect(shadowAccountingReasons({ mode: 'shadow', policyVersion: 'reuse-cost-v0' } as never)).toContain('Spill shadow accounting inconsistent');
  });

  it('verifies reason matrices and paired calibration rather than accepting aggregate-only replacements', () => {
    const value = trial('tricache-3tier');
    value.spillShadow = new SpillAdmissionShadow({ calibration: true }).snapshot();
    expect(shadowAccountingReasons(value.spillShadow, true, true)).toEqual([]);
    expect(assessTrial(value, false, DEFAULT_CONFIG.appMemoryBytes, false, true, true)).toEqual(['Spill-shadow diagnostic; not policy performance evidence']);
    const corrupted = structuredClone(value.spillShadow);
    corrupted.byReason['low-reuse'].reused++;
    expect(shadowAccountingReasons(corrupted, true, true)).toContain('Spill shadow accounting inconsistent');
    const learning = structuredClone(value.spillShadow);
    learning.calibration!.learning.cold.resolvedSamples++;
    expect(shadowAccountingReasons(learning, true, true)).toContain('Spill shadow accounting inconsistent');
    const missing = new SpillAdmissionShadow().snapshot();
    expect(shadowAccountingReasons(missing, true, true)).toContain('Spill calibration accounting unavailable');
  });

  it('retains legacy aggregate snapshots without inventing unavailable reason-by-outcome data', () => {
    const snapshot = new SpillAdmissionShadow().snapshot();
    const { byReason: _byReason, observationVersion: _version, ...legacy } = snapshot;
    expect(shadowAccountingReasons(legacy as never)).toEqual([]);
    expect(shadowAccountingReasons(legacy as never, true)).toContain('Spill shadow reason accounting unavailable');
    for (const [reason, proposal] of Object.entries(SHADOW_REASON_PROPOSALS)) expect(shadowProposal(reason as never)).toBe(proposal);
    expect(Object.keys(CALIBRATION_REASON_PROPOSALS)).toEqual(SPILL_CALIBRATION_REASONS);
    for (const reason of SPILL_CALIBRATION_REASONS) expect(calibrationProposal(reason)).toBe(CALIBRATION_REASON_PROPOSALS[reason]);
  });

  it('checks selected-feedback learning and exploration budgets without treating pending phase snapshots as failed trials', () => {
    const shadow = new SpillAdmissionShadow({ calibration: true, exploration: true });
    const entry = { token: 1, bytes: 100, preparationMs: 1, setAt: 1000, expiresAt: 61000, hits: 1, lastAccess: 1000, frequency: 1, priority: 2 };
    shadow.prepare('key', entry, { redisAvailable: true, writePressure: false }, 0, 1000);
    const pending = shadow.snapshot(0, 1000);
    expect(shadowAccountingReasons(pending, true, true, true, false)).toEqual([]);
    expect(shadowAccountingReasons(pending, true, true, true)).toContain('Spill shadow accounting inconsistent');
    shadow.settled('key', 1, 'stored', 1, 0, 1, 1001, 100);
    const value = shadow.snapshot(1, 1001);
    expect(shadowAccountingReasons(value, true, true, true)).toEqual([]);
    const invalid = structuredClone(value); invalid.exploration!.guard.pendingExplorations = 5;
    expect(shadowAccountingReasons(invalid, true, true, true)).toContain('Spill shadow accounting inconsistent');
    const learning = structuredClone(value); learning.exploration!.learning.excludedNotSelected++;
    expect(shadowAccountingReasons(learning, true, true, true)).toContain('Spill shadow accounting inconsistent');
    expect(shadowAccountingReasons(new SpillAdmissionShadow({ calibration: true }).snapshot(), true, true, true)).toContain('Spill exploration accounting unavailable');
    expect(Object.keys(EXPLORATION_REASON_PROPOSALS)).toEqual(SPILL_EXPLORATION_REASONS);
    for (const reason of SPILL_EXPLORATION_REASONS) expect(explorationProposal(reason)).toBe(EXPLORATION_REASON_PROPOSALS[reason]);
  });

  it('fails missing/failed phase snapshots instead of converting diagnostic timing into evidence', () => {
    const value = trial('tricache-3tier');
    value.spillShadow = new SpillAdmissionShadow({ calibration: true, exploration: true }).snapshot();
    expect(assessTrial(value, false, DEFAULT_CONFIG.appMemoryBytes, false, true, true, true, true)).toContain('Phase snapshots unavailable/inconsistent');
    value.checkpoints = [{ index: 1, label: 'mid-workload', requestedAtMs: 1, completedAtMs: 2,
      completedBefore: 0, completedAfter: 0, pendingBefore: 1, pendingAfter: 1,
      snapshot: { appElapsedMs: 1, activeRequests: 1, backend: { metrics: { disk: { admissionShadow: value.spillShadow } } } } }];
    expect(assessTrial(value, false, DEFAULT_CONFIG.appMemoryBytes, false, true, true, true, true)).toEqual(['Spill-shadow diagnostic; not policy performance evidence']);
    value.checkpoints[0].error = 'captured failure';
    expect(assessTrial(value, false, DEFAULT_CONFIG.appMemoryBytes, false, true, true, true, true)).toContain('Phase snapshots unavailable/inconsistent');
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
