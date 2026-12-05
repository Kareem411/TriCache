import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fetchJson } from '../bench/compare/http.ts';
import { startM3Origin } from '../bench/compare/m3-origin.mjs';
import { callerWait, originKey, until, replicaPhase } from '../bench/compare/m3-common.mjs';
import { assessM3Trial, peakAttemptsPerSecond, alignedFleetMemory } from '../bench/compare/m3-report.mjs';
import { OriginCapacityLimiter, CacheCapacityError } from '../dist/index.js';
import { createServiceTelemetry } from '../bench/compare/service-telemetry.mjs';

const protocol = JSON.parse(readFileSync(new URL('../bench/compare/m3-local-protocol.proposed.json', import.meta.url)));

test('replica phases run concurrently and join surviving operations before reporting failure', async () => {
  const started = [], completed = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let settled = false;
  const phase = replicaPhase([0, 1, 2], async replica => {
    started.push(replica);
    if (replica === 0) throw new Error('replica failed');
    await gate;
    completed.push(replica);
  });
  const checked = assert.rejects(phase, /replica failed/).then(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, [0, 1, 2]);
  assert.equal(settled, false);
  release();
  await checked;
  assert.deepEqual(completed, [1, 2]);
});

test('caller deadline preserves physical capacity until the underlying origin settles', async () => {
  const limiter = new OriginCapacityLimiter({ maxConcurrent: 1 });
  let finish;
  const physical = limiter.run(() => new Promise(resolve => { finish = resolve; }));
  await assert.rejects(callerWait(physical, 10), { name: 'TimeoutError' });
  assert.equal(limiter.metrics().active, 1);
  await assert.rejects(limiter.run(() => 2), CacheCapacityError);
  finish(1); assert.equal(await physical, 1); assert.equal(limiter.metrics().active, 0);
  limiter.close();
});

test('a slow check cannot satisfy a recovery deadline after the deadline has elapsed', async () => {
  await assert.rejects(until(async () => { await sleep(30); return true; }, 10, 'late success'), /Timed out: late success/);
});

test('the real HTTP origin preserves a racing version and accounts for physical work', async () => {
  const token = 'synthetic-test-token';
  const origin = await startM3Origin({ token, protocol, port: 0, hostname: '127.0.0.1' });
  const base = `http://127.0.0.1:${origin.server.address().port}`;
  const key = originKey(protocol.readContract.namespaces[0], 'race');
  try {
    assert.equal((await fetchJson(`${base}/admin/state`, 'wrong')).status, 401);
    assert.equal((await fetchJson(`${base}/admin/delay`, token, { method: 'POST', body: { delayMs: protocol.workload.slowOriginDelayMs } })).status, 200);
    const read = fetchJson(`${base}/value?key=${key}&replica=0&request=read-1`, token);
    await until(() => origin.state().active === 1, 1000, 'read started');
    const write = await fetchJson(`${base}/write?key=${key}&replica=1&request=write-1`, token, { method: 'POST' });
    assert.equal(write.body.version, 2); assert.equal((await read).body.version, 1);
    const report = (await fetchJson(`${base}/admin/report`, token)).body;
    assert.equal(report.reads, 1); assert.equal(report.writes, 1); assert.equal(report.active, 0);
    assert.equal(report.timeline.length, 2); assert.ok(report.timeline.every(value => value.finishedAtMs >= value.startedAtMs));
    assert.ok(report.resources.samples.length > 0);
  } finally { await origin.close(); }
});

test('sliding fleet rate includes burst boundaries instead of fixed one-second buckets', () => {
  assert.equal(peakAttemptsPerSecond([990, 995, 1001, 1002].map(startedAtMs => ({ startedAtMs }))), 4);
  assert.equal(peakAttemptsPerSecond([0, 1000].map(startedAtMs => ({ startedAtMs }))), 1);
});

function passingEvidence() {
  const samples = [], requests = [], timeline = [];
  for (const scenario of protocol.scenarios) {
    const count = scenario === 'healthy' ? protocol.workload.healthyReadsPerSecond * protocol.workload.healthyDurationMs / 1000 : 1;
    for (let index = 0; index < count; index++) {
      const id = `request-${samples.length}`, replica = index % protocol.topology.replicas, time = samples.length * 100;
      samples.push({ scenario, replica, generation: 0, status: 200, requestId: id, scheduledLatencyMs: 20 });
      requests.push({ requestId: id, replica, namespace: protocol.readContract.namespaces[0], key: 'key', originKey: originKey(protocol.readContract.namespaces[0], 'key'),
        status: 200, route: 'cache', gateAfter: false, physicalStarts: 1, version: 1, validUntil: 2000, responseEpochMs: 1000, finishedAtMs: time + 10 });
      timeline.push({ requestId: id, replica, key: requests.at(-1).originKey, operation: 'read', version: 1, startedAtMs: time, finishedAtMs: time + 5 });
    }
  }
  const memory = component => ({ cgroupLimitBytes: protocol.resources[component].memoryBytes, peakCgroupBytes: 1024,
    monotonicStartMs: 0, samples: [{ elapsedMs: 0, cgroupUsage: 1024 }] });
  const scrapes = Array.from({ length: protocol.topology.replicas }, (_, replica) => {
    const telemetry = createServiceTelemetry(protocol.readContract.namespaces, () => 1024);
    return { replica, generation: 0, telemetry: telemetry.snapshot(), prometheus: telemetry.toPrometheusText() };
  });
  return { samples, scrapes, scenarios: protocol.scenarios.map(name => ({ name, passed: true, successes: samples.filter(value => value.scenario === name).length })),
    appReports: Array.from({ length: 3 }, (_, replica) => {
      const requestLog = requests.filter(value => value.replica === replica);
      const telemetry = createServiceTelemetry(protocol.readContract.namespaces, () => 1024);
      for (const request of requestLog) { telemetry.observeRequest(request.namespace, 0.02, request.status); telemetry.originAttempt(request.namespace); }
      return { replica, generation: 0, origin: { active: 0 }, activeRequests: 0, peakPhysical: 1, queuedPeak: 0,
        requestLog, resources: memory('app'), telemetry: telemetry.snapshot(), prometheus: telemetry.toPrometheusText(),
        caches: protocol.readContract.namespaces.map(() => ({ destroyed: true, health: { healthy: false } })) };
    }),
    originReport: { active: 0, peakActive: 3, reads: timeline.length, writes: 0, timeline, resources: memory('origin') },
    redisMemorySamples: [{ monotonicMs: 0, bytes: 1024 }],
    containerStates: ['app', 'app', 'app', 'origin', 'redis'].map(component => ({ component, memoryBytes: protocol.resources[component].memoryBytes,
      memorySwapBytes: protocol.resources[component].memoryBytes, nanoCpus: protocol.resources[component].cpus * 1e9, oomKilled: false })) };
}

test('assessment rejects missing scenarios, all-rejection traffic and incomplete healthy load', () => {
  assert.equal(assessM3Trial(protocol, passingEvidence()).passed, true);
  const missing = passingEvidence(); missing.scenarios.pop(); assert.equal(assessM3Trial(protocol, missing).passed, false);
  const rejected = passingEvidence(); rejected.samples.forEach(value => { value.status = 503; });
  assert.match(assessM3Trial(protocol, rejected).failures.join('\n'), /Successful request evidence/);
  const partial = passingEvidence(); partial.samples.shift();
  assert.match(assessM3Trial(protocol, partial).failures.join('\n'), /Healthy scheduled workload is incomplete/);
});

test('assessment rejects stale, wrong-namespace and forbidden cached responses', () => {
  for (const change of [{ originKey: 'wrong-key' }, { gateAfter: true }, { validUntil: 999 }]) {
    const evidence = passingEvidence(); Object.assign(evidence.appReports[0].requestLog[0], change);
    assert.equal(assessM3Trial(protocol, evidence).passed, false);
  }
  const stale = passingEvidence();
  const request = stale.appReports[0].requestLog.at(-1);
  Object.assign(stale.originReport.timeline[0], { operation: 'write', version: 2, key: request.originKey });
  assert.match(assessM3Trial(protocol, stale).failures.join('\n'), /freshness window/);
});

test('assessment rejects missing cgroup evidence, hidden queues, unrecorded starts and OOMs', () => {
  const mutations = [
    evidence => { evidence.appReports[0].resources.peakCgroupBytes = null; },
    evidence => { delete evidence.appReports[0].resources.monotonicStartMs; },
    evidence => { evidence.appReports[0].queuedPeak = 1; },
    evidence => { evidence.originReport.timeline[0].requestId = 'unrecorded'; },
    evidence => { evidence.samples[0].replica = 1; },
    evidence => { evidence.samples[0].generation = 1; },
    evidence => { evidence.containerStates[0].oomKilled = true; },
    evidence => { evidence.redisMemorySamples = []; },
    evidence => { evidence.appReports[0].telemetry.requestCount--; },
    evidence => { evidence.scrapes.pop(); },
    evidence => { evidence.scrapes[0].telemetry.originAttempts++; },
    evidence => { evidence.appReports[0].prometheus = ''; },
    evidence => { evidence.appReports[0].prometheus += 'tricache_app_container_memory_bytes{namespace="duplicate"} 1024\n'; },
  ];
  for (const mutate of mutations) { const evidence = passingEvidence(); mutate(evidence); assert.equal(assessM3Trial(protocol, evidence).passed, false); }
});

test('fleet memory aligns observations instead of summing unrelated replica peaks', () => {
  const evidence = passingEvidence();
  for (const [index, app] of evidence.appReports.entries()) app.resources.samples = [
    { elapsedMs: 0, cgroupUsage: index === 0 ? 100 : 1 }, { elapsedMs: 1000, cgroupUsage: index === 1 ? 100 : 1 }];
  evidence.originReport.resources.samples = [{ elapsedMs: 0, cgroupUsage: 1 }, { elapsedMs: 1000, cgroupUsage: 1 }];
  evidence.redisMemorySamples = [{ monotonicMs: 0, bytes: 1 }, { monotonicMs: 1000, bytes: 1 }];
  assert.equal(alignedFleetMemory(protocol, evidence).peakAlignedBytes, 104);
  evidence.originReport.resources.samples = [];
  assert.match(assessM3Trial(protocol, evidence).failures.join('\n'), /Aligned fleet memory evidence missing/);
});

test('the controller rejects changed or absent agreement before creating artifacts or invoking Docker', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'tricache-m3-gate-'));
  try {
    const proposal = path.join(directory, 'protocol.json'), agreement = path.join(directory, 'agreement.json'), output = path.join(directory, 'must-not-exist');
    writeFileSync(proposal, JSON.stringify(protocol));
    writeFileSync(agreement, JSON.stringify({ schemaVersion: 1, scope: 'local-synthetic', protocolSha256: '0'.repeat(64),
      agreedByRole: 'workspace-user', agreedAt: '2026-12-02T12:00:00Z' }));
    const script = fileURLToPath(new URL('../scripts/run-m3-rehearsal.mjs', import.meta.url));
    for (const agreementPath of [agreement, path.join(directory, 'missing.json')]) {
      const result = spawnSync(process.execPath, [script, '--protocol', proposal, '--agreement', agreementPath, '--output', output],
        { cwd: directory, encoding: 'utf8', timeout: 10000, env: { ...process.env, PATH: '' } });
      assert.equal(result.status, 2); assert.equal(existsSync(output), false);
      assert.match(result.stderr, /not agreed|ENOENT/);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
