import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { root, hashes, writeReport } from './candidate-checks.mjs';
import { DEFAULT_CONFIG } from '../bench/compare/config.ts';
import { fetchJson } from '../bench/compare/http.ts';
import { validatePayload } from '../bench/compare/workload.ts';
import { checkM3Protocol } from '../bench/compare/m3-protocol.mjs';
import { originKey, until, replicaPhase } from '../bench/compare/m3-common.mjs';
import { assessM3Trial } from '../bench/compare/m3-report.mjs';
import { namespaceKey } from '../src/utils/namespace-key.ts';

const exec = promisify(execFile);
const runtimeFiles = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'scripts/run-m3-rehearsal.mjs', 'scripts/candidate-checks.mjs',
  ...['Dockerfile', 'Dockerfile.dockerignore', 'package.json', 'config.ts', 'http.ts', 'resources.ts', 'workload.ts',
    'm3-protocol.mjs', 'm3-common.mjs', 'm3-app.mjs', 'm3-origin.mjs', 'm3-report.mjs', 'service-telemetry.mjs'].map(file => `bench/compare/${file}`)];

async function runtimeIdentity() {
  const files = {};
  for (const file of runtimeFiles) files[file] = createHash('sha256').update(await fs.readFile(path.join(root, file))).digest('hex');
  return { files, source: await hashes(path.join(root, 'src')), compiled: await hashes(path.join(root, 'dist')) };
}

export async function runM3Rehearsal(options) {
  const protocolBytes = await fs.readFile(options.protocol);
  const agreementBytes = await fs.readFile(options.agreement);
  const agreement = JSON.parse(agreementBytes);
  const preflight = checkM3Protocol(protocolBytes, agreement);
  if (!preflight.readyForRehearsal) throw new Error(`M3 protocol is not agreed: ${[...preflight.protocolErrors, ...preflight.agreementErrors].join('; ')}`);
  const protocol = JSON.parse(protocolBytes);
  if (options.fault && !['startup-crash', 'startup-stall'].includes(options.fault)) throw new Error('Unsupported rehearsal supervision fault');
  const directory = path.resolve(options.output);
  await fs.mkdir(path.dirname(directory), { recursive: true });
  await fs.mkdir(directory); // Never overwrite an earlier attempt.
  const runId = randomUUID(), name = `tricache-m3-${runId}`, image = `${name}:test`, token = randomUUID();
  const report = { schemaVersion: 1, milestone: 'M3', scope: 'local-synthetic', createdAt: new Date().toISOString(), runId,
    protocolSha256: preflight.protocolSha256, agreement, fault: options.fault, localAcceptancePassed: false,
    deploymentQualified: false, milestoneAccepted: false, previousApplicationImageRollback: 'not-run', independentPilot: 'not-run',
    host: { node: process.version, platform: process.platform, arch: process.arch }, commands: [], trials: [], cleanup: [], cleanupErrors: [] };
  let saving = Promise.resolve();
  const save = () => {
    const snapshot = structuredClone(report);
    const next = saving.then(() => writeReport(path.join(directory, 'report.json'), snapshot));
    saving = next.catch(() => {});
    return next;
  };
  await fs.writeFile(path.join(directory, 'protocol.json'), protocolBytes, { flag: 'wx' });
  await fs.writeFile(path.join(directory, 'agreement.json'), agreementBytes, { flag: 'wx' });
  const containers = new Set();
  let networkAttempted = false, buildAttempted = false, interrupted = false;
  const interrupt = () => { interrupted = true; };
  process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
  async function docker(args, timeoutMs = 10000) {
    const command = { args, timeoutMs, startedAt: new Date().toISOString() };
    report.commands.push(command);
    const started = performance.now();
    try {
      const result = await exec('docker', args, { timeout: Math.ceil(timeoutMs), maxBuffer: 16 * 1024 * 1024 });
      command.exitCode = 0;
      if (args[0] === 'build') await fs.writeFile(path.join(directory, 'image-build.log'), result.stdout + result.stderr);
      return result.stdout.trim();
    } catch (error) {
      command.exitCode = error.code; command.error = String(error);
      if (args[0] === 'build') await fs.writeFile(path.join(directory, 'image-build.log'), (error.stdout ?? '') + (error.stderr ?? ''));
      throw error;
    } finally { command.elapsedMs = performance.now() - started; }
  }
  async function remove(kind, target) {
    try {
      await docker(kind === 'container' ? ['rm', '-f', target] : [kind, 'rm', target]);
      report.cleanup.push({ kind, target, removed: true });
      if (kind === 'container') containers.delete(target);
    } catch (error) {
      if (/No such (object|container|network|image)/i.test(error.stderr ?? '')) {
        report.cleanup.push({ kind, target, absent: true }); if (kind === 'container') containers.delete(target);
      } else report.cleanupErrors.push(`${kind} ${target}: ${String(error)}`);
    }
  }
  try {
    report.phase = 'record runtime identity'; await save();
    report.runtimeIdentity = await runtimeIdentity();
    buildAttempted = true; report.phase = 'build isolated rehearsal image'; await save();
    await docker(['build', '-f', 'bench/compare/Dockerfile', '-t', image, '.'], 300000);
    report.imageId = await docker(['image', 'inspect', '--format', '{{.Id}}', image]);
    report.docker = JSON.parse(await docker(['info', '--format', '{{json .}}']));
    // Keep a small host identity; daemon plugin/registry configuration is unrelated evidence.
    report.docker = Object.fromEntries(['ServerVersion', 'OSType', 'NCPU', 'MemTotal'].map(key => [key, report.docker[key]]));
    networkAttempted = true;
    await docker(['network', 'create', '--label', `tricache.m3=${runId}`, name]);
    for (let repetition = 0; repetition < protocol.workload.repetitions; repetition++) {
      if (interrupted) throw new Error('M3 rehearsal interrupted');
      const trial = { repetition, scenarios: [], samples: [], appReports: [], containerStates: [], redisMemorySamples: [], scrapes: [] };
      report.trials.push(trial);
      const owned = new Set(), apps = new Map(), generations = new Map();
      const trialDirectory = path.join(directory, `trial-${repetition}`);
      await fs.mkdir(trialDirectory);
      const redisDirectory = path.join(trialDirectory, 'redis');
      await fs.mkdir(redisDirectory); await fs.chmod(redisDirectory, 0o777);
      const redis = `${name}-${repetition}-redis`, origin = `${name}-${repetition}-origin`;
      let originUrl, redisAddress, scenarioName = 'setup';
      async function launch(id, component, extra, command) {
        owned.add(id); containers.add(id); report.phase = `launch ${id}`; await save();
        const resource = protocol.resources[component];
        await docker(['run', '-d', '--name', id, '--label', `tricache.m3=${runId}`, '--network', name,
          '--memory', String(resource.memoryBytes), '--memory-swap', String(resource.memoryBytes), '--cpus', String(resource.cpus),
          ...extra, ...command]);
      }
      async function endpoint(id, port) { return `http://${await docker(['port', id, `${port}/tcp`])}`; }
      async function control(url, route, body) {
        const result = await fetchJson(`${url}${route}`, token, { timeoutMs: 2000, ...(body === undefined ? {} : { method: 'POST', body }) });
        assert.equal(result.status, 200, `Control failed: ${route}`); return result.body;
      }
      async function quota(id, component) {
        const value = JSON.parse(await docker(['inspect', '--format', '{{json .}}', id]));
        const observation = { id, component, imageId: value.Image, memoryBytes: value.HostConfig.Memory,
          memorySwapBytes: value.HostConfig.MemorySwap, nanoCpus: value.HostConfig.NanoCpus, oomKilled: value.State.OOMKilled,
          running: value.State.Running, exitCode: value.State.ExitCode };
        trial.containerStates.push(observation); return observation;
      }
      async function startApp(replica) {
        const generation = generations.get(replica) ?? 0; generations.set(replica, generation + 1);
        const id = `${name}-${repetition}-r${replica}-g${generation}`;
        await launch(id, 'app', ['--user', '1000:1000', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--add-host', `redis:${redisAddress}`,
          '--tmpfs', '/cache:rw,size=16m,uid=1000,gid=1000,mode=0700', '--publish', '127.0.0.1::3000',
          '-e', `M3_TOKEN=${token}`, '-e', `M3_PROTOCOL=${JSON.stringify(protocol)}`, '-e', `M3_REPLICA=${replica}`, '-e', `M3_GENERATION=${generation}`,
          ...(options.fault && replica === 0 && generation === 0 ? ['-e', `M3_FAULT=${options.fault}`] : [])],
          [image, `--max-old-space-size=${protocol.resources.app.heapMiB}`, 'm3-app.mjs']);
        const url = await endpoint(id, 3000), app = { id, replica, generation, url };
        apps.set(replica, app);
        await until(async () => {
          assert.equal(await docker(['inspect', '--format', '{{.State.Running}}', id]), 'true', 'Replica exited before readiness');
          try {
            const state = await control(url, '/admin/state');
            return state.caches.every(cache => !cache.backplane.readProtectionActive);
          } catch { return false; }
        }, protocol.limits.localRestartRecoveryMs, 'replica consumer readiness', 50);
        await quota(id, 'app');
        return app;
      }
      async function stopApp(replica, alreadySignalled = false) {
        const app = apps.get(replica);
        if (!app) return;
        if (!alreadySignalled) await docker(['kill', '--signal', 'TERM', app.id]);
        const exit = await docker(['wait', app.id], protocol.limits.shutdownDrainMs + 2000);
        const logs = await docker(['logs', app.id]);
        await fs.writeFile(path.join(trialDirectory, `${app.id}.log`), logs);
        const line = logs.split('\n').find(value => value.startsWith('{') && JSON.parse(value).event === 'm3-app-final');
        assert.equal(exit, '0', `Replica stopped unsuccessfully: ${app.id}`);
        assert.ok(line, 'Missing physical-drain report');
        trial.appReports.push(JSON.parse(line));
        const state = await quota(app.id, 'app'); assert.equal(state.oomKilled, false);
        await remove('container', app.id); owned.delete(app.id); apps.delete(replica);
      }
      async function state(replica) { return control(apps.get(replica).url, '/admin/state'); }
      const allStates = () => Promise.all([...apps.keys()].map(state));
      async function drain() {
        await until(async () => (await allStates()).every(value => !value.origin.active && !value.activeRequests) && !(await control(originUrl, '/admin/state')).active,
          protocol.limits.shutdownDrainMs, 'physical reservations drain');
      }
      async function request(replica, key, { namespace = 0, write = false, route, scheduledAt = performance.now(), allowed = [] } = {}) {
        const dispatchedAt = performance.now(), scenario = scenarioName;
        const target = apps.get(replica);
        const sample = { scenario, replica, generation: target.generation, namespace: protocol.readContract.namespaces[namespace], key, write, dispatchBacklogMs: dispatchedAt - scheduledAt };
        trial.samples.push(sample);
        try {
          const result = await fetchJson(`${target.url}/${write ? 'write' : 'value'}?namespace=${encodeURIComponent(sample.namespace)}&key=${encodeURIComponent(key)}${route ? `&route=${route}` : ''}`, token,
            { method: write ? 'POST' : 'GET', timeoutMs: protocol.workload.requestDeadlineMs + 1000 });
          sample.status = result.status; sample.errorCode = result.body.error; sample.requestId = result.body.requestId; sample.route = result.body.route;
          sample.responseReplica = result.body.replica; sample.responseGeneration = result.body.generation;
          assert.equal(result.body.replica, replica, 'Response came from the wrong replica');
          assert.equal(result.body.generation, target.generation, 'Response came from the wrong application generation');
          if (result.status === 200) {
            assert.ok(validatePayload(result.body.value, originKey(sample.namespace, key)), 'Wrong namespace, key or corrupt response');
            sample.version = result.body.value.version;
          } else sample.unexpected = !allowed.includes(result.body.error);
          return { ...result, sample };
        } catch (error) { sample.error = String(error); sample.unexpected = true; return { status: 0, body: {}, sample }; }
        finally { sample.serviceLatencyMs = performance.now() - dispatchedAt; sample.scheduledLatencyMs = performance.now() - scheduledAt; }
      }
      function version(result, expected) {
        assert.equal(result.status, 200, `Expected a successful version response; received ${result.status}: ${result.body.error ?? result.sample.error}`);
        assert.equal(result.body.value.version, expected);
        return result;
      }
      async function readsAll(key, expected, namespace = 0) {
        const results = await Promise.all([...apps.keys()].map(replica => request(replica, key, { namespace })));
        for (const result of results) { assert.equal(result.status, 200); if (expected !== undefined) assert.equal(result.body.value.version, expected); }
        return results;
      }
      async function recoveredReadsAll(key, expected) {
        return until(async () => {
          const results = await Promise.all([...apps.keys()].map(replica => request(replica, key, { allowed: ['invalidation'] })));
          for (const result of results) {
            if (result.status === 200) assert.equal(result.body.value.version, expected);
            else { assert.equal(result.status, 503); assert.equal(result.body.error, 'invalidation'); }
          }
          return results.every(result => result.status === 200) && results;
        }, protocol.limits.safeReadRecoveryMs, 'fresh reads after recovery fences', protocol.resources.sampleIntervalMs);
      }
      async function scenario(name, work) {
        scenarioName = name; report.phase = `trial ${repetition + 1}: ${name}`; await save();
        const observation = { name, passed: false, startedAt: new Date().toISOString() }; trial.scenarios.push(observation);
        const offset = trial.samples.length, started = performance.now();
        try { observation.details = await work(); observation.passed = true; }
        finally {
          observation.elapsedMs = performance.now() - started;
          observation.successes = trial.samples.slice(offset).filter(value => value.status === 200).length;
          observation.rejections = trial.samples.slice(offset).filter(value => value.status === 503).length;
          await save();
        }
        console.log(`M3 trial ${repetition + 1}: ${name} passed (${observation.successes} successes, ${observation.rejections} rejections)`);
      }
      async function collisionReads() {
        await readsAll('a:item:0', 2, 0); await readsAll('item:0', 3, 1);
      }
      async function scheduledReads(count, key, allowed = []) {
        const started = performance.now(), pending = [];
        for (let index = 0; index < count; index++) {
          if (interrupted) throw new Error('M3 rehearsal interrupted');
          const scheduledAt = started + index * 1000 / protocol.workload.healthyReadsPerSecond;
          if (performance.now() < scheduledAt) await sleep(scheduledAt - performance.now());
          pending.push(request(index % protocol.topology.replicas, key(index), { scheduledAt, allowed }));
        }
        return Promise.all(pending);
      }
      async function burst(prefix, mixedRoutes = false) {
        const before = await allStates(), originBefore = await control(originUrl, '/admin/state');
        const scheduledAt = performance.now();
        const values = await Promise.all([...apps.keys()].flatMap(replica => Array.from({ length: protocol.workload.distinctKeysPerReplica }, (_, index) =>
          request(replica, `${prefix}-${replica}-${index}`, { scheduledAt, allowed: ['capacity'],
            namespace: mixedRoutes ? index % 2 : 0, route: mixedRoutes && index % 2 ? 'origin' : undefined }))));
        await drain();
        const after = await allStates(), originAfter = await control(originUrl, '/admin/state');
        for (let replica = 0; replica < protocol.topology.replicas; replica++) {
          const own = values.filter(value => value.sample.replica === replica);
          assert.equal(own.filter(value => value.status === 200).length, protocol.topology.originConcurrencyPerReplica);
          assert.equal(own.filter(value => value.status === 503 && value.body.error === 'capacity').length, protocol.workload.distinctKeysPerReplica - protocol.topology.originConcurrencyPerReplica);
          assert.equal(after[replica].origin.started - before[replica].origin.started, protocol.topology.originConcurrencyPerReplica);
          assert.equal(after[replica].origin.active, 0); assert.equal(after[replica].queuedPeak, 0);
          if (mixedRoutes) {
            assert.ok(own.some(value => value.status === 200 && value.body.route === 'origin-direct'));
            assert.ok(own.some(value => value.status === 200 && value.body.route !== 'origin-direct'));
          }
        }
        assert.equal(originAfter.reads - originBefore.reads, protocol.topology.replicas * protocol.topology.originConcurrencyPerReplica);
        return { physicalStarts: originAfter.reads - originBefore.reads, activeAfterCooldown: originAfter.active };
      }
      try {
        const sampler = [
          '(while :; do', 'read -r uptime rest < /proc/uptime',
          'if [ -r /sys/fs/cgroup/memory.current ]; then read -r memory < /sys/fs/cgroup/memory.current; else read -r memory < /sys/fs/cgroup/memory/memory.usage_in_bytes; fi',
          'printf "%s %s\\n" "$uptime" "$memory" >> /data/m3-memory.log', 'sleep 0.05', 'done) &',
          'exec redis-server --save "" --appendonly no',
        ].join('\n');
        await launch(redis, 'redis', ['--network-alias', 'redis', '--mount', `type=bind,source=${redisDirectory},target=/data`], [DEFAULT_CONFIG.redisImage, 'sh', '-c', sampler]);
        await until(async () => { try { return await docker(['exec', redis, 'redis-cli', 'ping'], 2000) === 'PONG'; } catch { return false; } }, 10000, 'Redis startup');
        redisAddress = await docker(['inspect', '--format', `{{(index .NetworkSettings.Networks "${name}").IPAddress}}`, redis]);
        assert.match(redisAddress, /^\d{1,3}(?:\.\d{1,3}){3}$/); trial.redisAddress = redisAddress;
        await quota(redis, 'redis');
        await launch(origin, 'origin', ['--network-alias', 'origin', '--publish', '127.0.0.1::3001', '--read-only',
          '-e', `M3_TOKEN=${token}`, '-e', `M3_PROTOCOL=${JSON.stringify(protocol)}`], [image, 'm3-origin.mjs']);
        originUrl = await endpoint(origin, 3001);
        await until(async () => { try { return !!await control(originUrl, '/health'); } catch { return false; } }, 10000, 'origin startup');
        await quota(origin, 'origin');
        for (let replica = 0; replica < protocol.topology.replicas; replica++) await startApp(replica);
        await scenario('healthy', async () => {
          const count = protocol.workload.healthyReadsPerSecond * protocol.workload.healthyDurationMs / 1000;
          const results = await scheduledReads(count, index => `healthy-${index % 8}`);
          assert.ok(results.every(value => value.status === 200));
          const written = await request(0, 'mutation', { write: true }); assert.equal(written.status, 200);
          await until(async () => (await readsAll('mutation')).every(value => value.body.value.version === 2), protocol.limits.maxStaleMs, 'mutation convergence');
          version(await request(0, 'a:item:0', { write: true, namespace: 0 }), 2);
          version(await request(0, 'item:0', { write: true, namespace: 1 }), 2);
          version(await request(0, 'item:0', { write: true, namespace: 1 }), 3);
          await collisionReads();
          return { scheduledReads: count, writes: 4 };
        });
        await scenario('invalidation-loss-data-healthy', async () => {
          await readsAll('consumer-key', 1);
          const started = performance.now();
          await control(apps.get(1).url, '/admin/invalidation', { action: 'disconnect' });
          const closed = await until(async () => { const value = await state(1); return value.caches.every(cache => cache.backplane.readProtectionActive) && value; }, protocol.limits.invalidationObservationMs, 'consumer failure observed');
          assert.ok(performance.now() - started <= protocol.limits.invalidationObservationMs);
          const ping = await control(apps.get(1).url, '/admin/ping');
          assert.ok(ping.pings.every(value => typeof value.l2 === 'number'));
          assert.ok(ping.caches.every(cache => cache.health.details.redisConnected && cache.backplane.readProtectionActive));
          version(await request(0, 'consumer-key', { write: true }), 2);
          const direct = await request(1, 'consumer-key'); assert.equal(direct.status, 200); assert.equal(direct.body.route, 'origin-fallback'); assert.equal(direct.body.value.version, 2);
          await collisionReads();
          assert.equal((await fetchJson(`${apps.get(1).url}/readyz`, token)).status, 503);
          assert.equal((await fetchJson(`${apps.get(1).url}/livez`, token)).status, 200);
          await control(apps.get(1).url, '/admin/invalidation', { action: 'reconnect' });
          await until(async () => (await state(1)).caches.every(cache => !cache.backplane.readProtectionActive), protocol.limits.safeReadRecoveryMs, 'consumer challenge recovery');
          await readsAll('consumer-key', 2);
          return { observedConsumerClosed: closed.caches.length, dataChannelStayedHealthy: true };
        });
        await scenario('redis-stop-empty-restart', async () => {
          await readsAll('redis-key', 1);
          const primedRedisKey = namespaceKey(protocol.readContract.namespaces[0], 'redis-key');
          assert.equal(await docker(['exec', redis, 'redis-cli', 'exists', primedRedisKey]), '1');
          await docker(['stop', '--time', '1', redis]);
          assert.equal(await docker(['inspect', '--format', '{{.State.Running}}', redis]), 'false'); await quota(redis, 'redis');
          await until(async () => (await allStates()).every(value => value.caches.every(cache => cache.backplane.readProtectionActive)), protocol.limits.invalidationObservationMs, 'Redis-loss gates');
          const committed = await request(0, 'redis-key', { write: true, allowed: ['invalidation-unacknowledged'] });
          assert.equal(committed.status, 503); assert.equal(committed.body.error, 'invalidation-unacknowledged');
          assert.equal(committed.body.originCommitted, true); assert.equal(committed.body.committedVersion, 2);
          await readsAll('redis-key', 2); await collisionReads();
          const recovery = performance.now(); await docker(['start', redis]);
          await until(async () => { try { return await docker(['exec', redis, 'redis-cli', 'ping'], 2000) === 'PONG'; } catch { return false; } }, 10000, 'empty Redis restart');
          assert.equal(await docker(['inspect', '--format', `{{(index .NetworkSettings.Networks "${name}").IPAddress}}`, redis]), redisAddress);
          assert.equal(await docker(['exec', redis, 'redis-cli', 'exists', primedRedisKey]), '0');
          await until(async () => (await allStates()).every(value => value.caches.every(cache => !cache.backplane.readProtectionActive)), protocol.limits.safeReadRecoveryMs, 'Redis consumer recovery');
          await recoveredReadsAll('redis-key', 2);
          const recoveryMs = performance.now() - recovery;
          assert.ok(recoveryMs <= protocol.limits.safeReadRecoveryMs);
          await until(async () => await docker(['exec', redis, 'redis-cli', 'exists', primedRedisKey]) === '1', protocol.limits.safeReadRecoveryMs, 'shared cache refill');
          const restart = performance.now(); await stopApp(2); await startApp(2);
          const cold = await request(2, 'redis-key'); assert.equal(cold.body.value.version, 2); assert.equal((await state(2)).origin.started, 0);
          assert.ok(performance.now() - restart <= protocol.limits.localRestartRecoveryMs);
          return { emptyRestart: true, independentColdSharedRead: true, recoveryMs, outageWriteCommitted: true, invalidationAcknowledged: false };
        });
        await scenario('slow-origin-mixed-routes', async () => {
          await control(originUrl, '/admin/delay', { delayMs: protocol.workload.slowOriginDelayMs });
          await control(apps.get(1).url, '/admin/invalidation', { action: 'disconnect' });
          const result = await burst('mixed', true);
          await control(apps.get(1).url, '/admin/invalidation', { action: 'reconnect' });
          await until(async () => (await allStates()).every(value => value.caches.every(cache => !cache.backplane.readProtectionActive)), protocol.limits.safeReadRecoveryMs, 'mixed-route recovery');
          return result;
        });
        await scenario('distinct-key-overload', () => burst('distinct'));
        await scenario('hot-key-fan-in', async () => {
          const before = await allStates(), scheduledAt = performance.now();
          const results = await Promise.all([...apps.keys()].flatMap(replica => Array.from({ length: protocol.workload.hotKeyCallersPerReplica }, () => request(replica, 'fan-in', { scheduledAt }))));
          assert.ok(results.every(value => value.status === 200)); await drain();
          const after = await allStates();
          assert.ok(after.every((value, index) => value.origin.started - before[index].origin.started <= 1));
          return { callers: results.length, physicalStarts: after.reduce((sum, value, index) => sum + value.origin.started - before[index].origin.started, 0) };
        });
        await scenario('sigterm-active-requests', async () => {
          const inflight = Array.from({ length: protocol.topology.originConcurrencyPerReplica }, (_, index) => request(0, `shutdown-${index}`, { allowed: ['shutdown', 'invalidation'] }));
          await until(async () => (await state(0)).origin.active === protocol.topology.originConcurrencyPerReplica, protocol.workload.requestDeadlineMs, 'physical work before SIGTERM');
          const signal = docker(['kill', '--signal', 'TERM', apps.get(0).id]);
          await until(async () => (await state(0)).stopping, protocol.limits.shutdownDrainMs, 'SIGTERM observed');
          assert.equal((await fetchJson(`${apps.get(0).url}/readyz`, token)).status, 503);
          assert.equal((await fetchJson(`${apps.get(0).url}/livez`, token)).status, 200);
          const refused = await request(0, 'after-sigterm', { allowed: ['shutdown'] }); assert.equal(refused.status, 503);
          await signal; const values = await Promise.all(inflight); assert.ok(values.every(value => value.status === 503));
          await stopApp(0, true);
          const stopped = trial.appReports.at(-1), start = stopped.events.find(value => value.event === 'shutdown-start'), end = stopped.events.find(value => value.event === 'shutdown-drained');
          assert.ok(end.atMs - start.atMs <= protocol.limits.shutdownDrainMs); assert.equal(stopped.origin.active, 0);
          await startApp(0); await control(originUrl, '/admin/delay', { delayMs: protocol.workload.originDelayMs });
          await readsAll('consumer-key', 2);
          return { drainMs: end.atMs - start.atMs, physicalActiveAfterShutdown: stopped.origin.active, rejectedNewWork: true };
        });
        await scenario('route-cutover-cold-recovery', async () => {
          await readsAll('cutover', 1);
          const traffic = scheduledReads(protocol.workload.healthyReadsPerSecond, () => 'cutover');
          const cutover = performance.now();
          await Promise.all([...apps.values()].map(app => control(app.url, '/admin/route', { mode: 'origin' })));
          const direct = await readsAll('cutover', 1); assert.ok(direct.every(value => value.body.route === 'origin-direct'));
          const cutoverMs = performance.now() - cutover;
          assert.ok(cutoverMs <= protocol.limits.fallbackCutoverMs);
          assert.ok((await traffic).every(value => value.status === 200)); await drain();
          version(await request(0, 'cutover', { write: true }), 2);
          await readsAll('cutover', 2);
          const restart = performance.now();
           await replicaPhase([...apps.keys()], replica => stopApp(replica));
           await replicaPhase(Array.from({ length: protocol.topology.replicas }, (_, replica) => replica), startApp);
          version(await request(0, 'cutover'), 2);
          await until(async () => await docker(['exec', redis, 'redis-cli', 'exists', namespaceKey(protocol.readContract.namespaces[0], 'cutover')]) === '1',
            protocol.limits.safeReadRecoveryMs, 'cold verified Redis refill');
          version(await request(1, 'cutover'), 2); version(await request(2, 'cutover'), 2);
          assert.ok((await allStates()).filter(value => value.replica !== 0).every(value => value.origin.started === 0));
          assert.ok(performance.now() - restart <= protocol.limits.localRestartRecoveryMs);
          return { cutoverMs, coldRecoveryMs: performance.now() - restart, previousApplicationImageRollback: 'not-run' };
        });
        await scenario('namespace-isolation', async () => { await collisionReads(); return { namespaces: protocol.readContract.namespaces, collidingLogicalComposite: 'm3-service:a:item:0' }; });
        await drain();
        for (const app of apps.values()) {
          const before = await state(app.replica);
          const response = await fetch(`${app.url}/metrics`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(2000) });
          assert.equal(response.status, 200); assert.match(response.headers.get('content-type'), /^text\/plain/);
          const text = await response.text();
          await fs.writeFile(path.join(trialDirectory, `r${app.replica}-g${app.generation}-metrics.prom`), text);
          trial.scrapes.push({ replica: app.replica, generation: app.generation, prometheus: text, telemetry: before.telemetry });
        }
        for (const replica of apps.keys()) await stopApp(replica);
        trial.originReport = await control(originUrl, '/admin/report');
        await quota(origin, 'origin'); await quota(redis, 'redis');
      } catch (error) { trial.error = String(error); report.error = trial.error; }
      finally {
        for (const [replica, app] of apps) {
          try {
            const logs = await docker(['logs', app.id]); await fs.writeFile(path.join(trialDirectory, `${app.id}-partial.log`), logs);
            const partial = await control(app.url, '/admin/report'); await writeReport(path.join(trialDirectory, `r${replica}-partial.json`), partial);
          } catch { /* An early exit still has its Docker state and controller failure. */ }
          try { await stopApp(replica); }
          catch (error) { (trial.partialEvidenceErrors ??= []).push(`Replica ${replica} drain: ${String(error)}`); }
        }
        if (!trial.originReport && originUrl) {
          try { trial.originReport = await control(originUrl, '/admin/report'); }
          catch (error) { (trial.partialEvidenceErrors ??= []).push(`Origin report: ${String(error)}`); }
        }
        for (const id of [...owned].reverse()) {
          try {
            await fs.writeFile(path.join(trialDirectory, `${id}-container.json`), await docker(['inspect', id]));
            await fs.writeFile(path.join(trialDirectory, `${id}-container.log`), await docker(['logs', id]));
          } catch (error) { report.cleanupErrors.push(`Evidence capture ${id}: ${String(error)}`); }
          await remove('container', id);
        }
        try {
          const text = await fs.readFile(path.join(redisDirectory, 'm3-memory.log'), 'utf8');
          trial.redisMemorySamples = text.trim().split('\n').map(line => { const [seconds, bytes] = line.trim().split(/\s+/).map(Number); return { monotonicMs: seconds * 1000, bytes }; });
        } catch (error) { trial.memoryEvidenceError = String(error); }
        trial.assessment = assessM3Trial(protocol, trial);
        await writeReport(path.join(trialDirectory, 'trial.json'), trial); await save();
      }
      if (!trial.assessment.passed || report.cleanupErrors.length) break;
    }
    assert.deepEqual(await runtimeIdentity(), report.runtimeIdentity, 'Runtime or compiled artifacts changed during rehearsal');
    report.runtimeIdentityVerifiedAfter = true;
  } catch (error) { report.error = String(error); }
  finally {
    report.phase = 'cleanup'; await save();
    for (const id of [...containers].reverse()) await remove('container', id);
    if (networkAttempted) await remove('network', name);
    if (buildAttempted) await remove('image', image);
    try {
      report.remainingContainers = await docker(['ps', '-aq', '--filter', `label=tricache.m3=${runId}`]);
      report.remainingNetworks = await docker(['network', 'ls', '-q', '--filter', `label=tricache.m3=${runId}`]);
      if (report.remainingContainers || report.remainingNetworks) report.cleanupErrors.push('Owned Docker resources remain');
    } catch (error) { report.cleanupErrors.push(`Cleanup inventory: ${String(error)}`); }
    report.interrupted = interrupted;
    report.localAcceptancePassed = !report.error && !interrupted && !options.fault && report.runtimeIdentityVerifiedAfter === true && report.cleanupErrors.length === 0 &&
      report.trials.length === protocol.workload.repetitions && report.trials.every(trial => trial.assessment.passed);
    report.phase = 'complete'; report.completedAt = new Date().toISOString(); await save();
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
  }
  return { directory, report };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = {}, args = process.argv.slice(2);
    for (let index = 0; index < args.length; index++) {
      const name = args[index].replace(/^--/, '');
      if (!['protocol', 'agreement', 'output', 'fault'].includes(name) || Object.hasOwn(options, name) || !args[index + 1] || args[index + 1].startsWith('--')) throw new Error('Use --protocol <json> --agreement <json> --output <new-directory> [--fault startup-crash|startup-stall]');
      options[name] = args[++index];
    }
    if (!options.protocol || !options.agreement || !options.output) throw new Error('Protocol, agreement and a fresh output directory are required');
    const { directory, report } = await runM3Rehearsal(options);
    console.log(JSON.stringify({ directory, localAcceptancePassed: report.localAcceptancePassed, trials: report.trials.length, error: report.error, cleanupErrors: report.cleanupErrors }));
    if (!report.localAcceptancePassed) process.exitCode = 1;
  } catch (error) { console.error(String(error)); process.exitCode = 2; }
}
