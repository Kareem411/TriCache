import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { driveTrace, warmApplication } from './client.ts';
import { MiB, providerOrder, trialNamespace } from './config.ts';
import { checkedJson } from './http.ts';
import { compareOutages, markdownOutageReport } from './outage-report.ts';
import type { AppQuota, FleetHealth, OutageProvider, OutageTrial, Resources } from './outage-report.ts';
import { makeOutageTrace, OUTAGE_PROVIDERS, OUTAGE_SCREEN, parseOutageConfig, routeReplica, stoppedOriginLoad, summarizeOutageRequests } from './outage-study.ts';
import { docker, endpoint, prepareBenchmarkImage, ready, removeContainer } from './runner.ts';

type OriginState = { reads: number; active: number; nowMs: number };
type DiskState = { stats: { metrics: { gets: { diskHits: number }; l2CircuitBreaker: { state: string } } } };
type ContainerState = { HostConfig: Omit<AppQuota, 'OOMKilled' | 'Running'>; State: Pick<AppQuota, 'OOMKilled' | 'Running'>; Image: string };

async function waitUntil(at: number) {
  const remaining = at - performance.now();
  if (remaining > 0) await sleep(Math.ceil(remaining));
}

async function awaitPong(container: string) {
  const end = performance.now() + 10000;
  do {
    try { if (await docker(['exec', container, 'redis-cli', 'ping'], 2000) === 'PONG') return; }
    catch { /* Wait within a bounded startup/restart budget. */ }
    await sleep(50);
  } while (performance.now() < end);
  throw new Error('Dedicated Redis did not return PONG');
}

async function containerState(id: string) {
  const state = JSON.parse(await docker(['inspect', '--format', '{{json .}}', id])) as ContainerState;
  const { Memory, MemorySwap, NanoCpus } = state.HostConfig;
  const { OOMKilled, Running } = state.State;
  return { quotas: { Memory, MemorySwap, NanoCpus, OOMKilled, Running }, imageId: state.Image };
}

export async function runOutageStudy(args: string[]) {
  const study = parseOutageConfig(args);
  const { config, replicas, quick, schedule } = study;
  const { image, imageId, fingerprint } = await prepareBenchmarkImage(config.skipBuild);
  const protocol = readFileSync(new URL('./OUTAGE.md', import.meta.url), 'utf8');
  const protocolSha256 = createHash('sha256').update(protocol).digest('hex');
  const runId = randomUUID();
  const name = `tricache-outage-${runId}`;
  const directory = fileURLToPath(new URL(`../../bench/results/outage/${runId}/`, import.meta.url));
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, 'protocol.md'), protocol, { flag: 'wx' });
  const save = (filename: string, contents: unknown) => writeFileSync(path.join(directory, filename), JSON.stringify(contents, null, 2) + '\n', { flag: 'wx' });
  const trials: OutageTrial[] = [];
  const containers = new Set<string>();
  const cleanupFailures: string[] = [];
  let network: string | undefined, interrupted = false, setupError: string | undefined;
  let finalReportWritten = false;
  const stateFile = path.join(directory, 'controller-state.json');
  const recordState = (stage: string, exitCode?: number) => writeFileSync(stateFile,
    JSON.stringify({ runId, benchmarkImageId: imageId, fingerprint, stage, exitCode, network,
      ownedContainers: [...containers], completedTrialRecords: trials.length, cleanupFailures }, null, 2) + '\n');
  const onExit = (code: number) => {
    if (!finalReportWritten) {
      try { recordState('controller exited without a final report; inspect and clean listed owned resources', code); }
      catch { /* Preserve the original process failure. */ }
    }
  };
  process.once('exit', onExit);
  const interrupt = () => { interrupted = true; };
  process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
  const launch = async (container: string, options: string[]) => {
    // Track UUID-owned names before launch so a timed-out Docker command can still be cleaned up.
    containers.add(container);
    recordState('launching owned container');
    await docker(['run', '--detach', '--name', container, ...options]);
    return container;
  };
  const remove = async (id: string) => {
    try { await removeContainer(id); containers.delete(id); recordState('cleaning owned resources'); }
    catch (error) { cleanupFailures.push(`${id}: ${String(error)}`); }
  };
  try {
    network = name;
    recordState('creating owned network');
    await docker(['network', 'create', name]);
    const origin = await launch(`${name}-origin`, ['--network', network, '--network-alias', 'origin',
      '--memory', String(128 * MiB), '--memory-swap', String(128 * MiB), '--cpus', '1',
      '--publish', '127.0.0.1::3001', '--env', `BENCH_TOKEN=${runId}`, image, 'origin.ts']);
    const originUrl = await endpoint(origin, 3001);
    await ready(originUrl, runId, origin);
    const originStats = () => checkedJson<OriginState>(`${originUrl}/stats`, runId, { timeoutMs: 2000 });
    for (let repetition = 0; repetition < config.repetitions; repetition++) {
      for (const [profileIndex, profile] of (['pressure', 'shift'] as const).entries()) {
        const trace = makeOutageTrace(study, profile, repetition);
        if (trace.operations.some(operation => operation.write)) throw new Error('Outage study requires a read-only trace');
        const order = providerOrder([...OUTAGE_PROVIDERS], repetition, profileIndex) as OutageProvider[];
        for (const provider of order) {
          if (interrupted) throw new Error('Outage study interrupted; partial results retained');
          if (cleanupFailures.length) throw new Error('Cannot continue after an owned resource failed to clean up');
          const index = trials.length;
          const trial: OutageTrial = { provider, profile, repetition, traceHash: trace.hash, health: [], appQuotas: [], reasons: [] };
          trials.push(trial);
          console.log(`[${index + 1}] ${profile}/${provider}, ${replicas} replicas, repetition ${repetition + 1}`);
          const created: string[] = [];
          const add = (container: string, options: string[]) => { created.push(container); return launch(container, options); };
          try {
            await checkedJson(`${originUrl}/reset`, runId, { method: 'POST', body: { ...config, recordReadStarts: true } });
            const redis = await add(`${name}-redis-${index}`, ['--network', network, '--network-alias', 'redis',
              '--memory', String(config.redisMemoryBytes), '--memory-swap', String(config.redisMemoryBytes), '--cpus', '1',
              config.redisImage, 'redis-server', '--save', '', '--appendonly', 'no', '--maxmemory', String(Math.floor(config.redisMemoryBytes * 0.7)), '--maxmemory-policy', 'allkeys-lru']);
            await awaitPong(redis);
            const redisState = await containerState(redis);
            trial.redisQuota = { ...redisState.quotas, imageId: redisState.imageId };
            const appPromises = Array.from({ length: replicas }, (_, replica) => add(`${name}-app-${index}-${replica}`, ['--network', network!,
              '--memory', String(config.appMemoryBytes), '--memory-swap', String(config.appMemoryBytes), '--cpus', '1',
              '--tmpfs', `/cache:rw,size=${2 * config.diskBytes},mode=1777`, '--publish', '127.0.0.1::3000',
              '--env', `BENCH_TOKEN=${runId}`, '--env', `BENCH_PROVIDER=${provider}`, '--env', `BENCH_NAMESPACE=${trialNamespace(profile, repetition, trace.hash)}`,
              '--env', `BENCH_CONFIG=${JSON.stringify(config)}`, '--env', `BENCH_REPLICAS=${replicas}`, '--env', `BENCH_REPLICA_INDEX=${replica}`,
              '--env', 'UV_THREADPOOL_SIZE=4', image, '--expose-gc', `--max-old-space-size=${config.heapMb}`, 'app.ts']));
            const launched = await Promise.allSettled(appPromises);
            const apps = launched.map(value => { if (value.status === 'rejected') throw value.reason; return value.value; });
            const urls = await Promise.all(apps.map(id => endpoint(id, 3000)));
            trial.health = await Promise.all(urls.map((url, i) => ready<FleetHealth>(url, runId, apps[i])));
            if (trial.health.some(value => value.provider !== provider || value.settings.replicas !== replicas || !value.probes.originalExpiry || !value.probes.singleflight)) {
              trial.reasons.push('Replica setup, original-expiry, or singleflight preflight failed');
            }
            // Warm every replica with the same keys. Assign an equal warm-up
            // order across trials, rather than letting a fleet race alter L1 order.
            for (const url of urls) await warmApplication(url, runId, trace.warmKeys, { ...config, concurrency: 1 });
            const phaseCall = <T>(route: string, method = 'POST') => Promise.all(urls.map(url => checkedJson<T>(`${url}${route}`, runId, { method })));
            const startDisk = await phaseCall<DiskState>('/drain', 'GET');
            await phaseCall('/sample/start');
            const start = performance.now();
            let healthy: Resources[] | undefined;
            const outage = (async () => {
              await waitUntil(start + schedule.stopMs);
              healthy = await phaseCall<Resources>('/sample/stop?continue=1');
              if (await docker(['inspect', '--format', '{{.State.Running}}', redis], 2000) !== 'true') throw new Error('Redis was not running before the planned stop');
              const stopBegunMs = performance.now() - start;
              await docker(['stop', '--time', '1', redis], 5000);
              const stoppedState = JSON.parse(await docker(['inspect', '--format', '{{json .State}}', redis], 2000)) as { Running: boolean; OOMKilled: boolean };
              if (stoppedState.Running || stoppedState.OOMKilled) throw new Error('Redis did not stop normally or was OOM-killed');
              const stoppedMs = performance.now() - start;
              // Use the origin's monotonic clock, not Date.now() across the
              // host/VM boundary. Round-trip bounds conservatively exclude edge
              // events around the common outage measurement window.
              const beforeOriginMarkMs = performance.now() - start;
              const { nowMs: originMarkMs } = await originStats();
              const afterOriginMarkMs = performance.now() - start;
              const downOriginStartMs = originMarkMs + schedule.stoppedByMs - beforeOriginMarkMs;
              const downOriginEndMs = originMarkMs + schedule.restartMs - afterOriginMarkMs;
              await waitUntil(start + schedule.restartMs);
              const restartBegunMs = performance.now() - start;
              await docker(['start', redis], 5000);
              await awaitPong(redis);
              const pongMs = performance.now() - start;
              trial.fault = { stopBegunMs, stoppedMs, restartBegunMs, pongMs, downOriginStartMs, downOriginEndMs,
                originClockMark: { beforeMs: beforeOriginMarkMs, afterMs: afterOriginMarkMs, originMs: originMarkMs } };
            })();
            const traffic = driveTrace({ urls, start, replicaFor: operation => routeReplica(operation.index, replicas, trace.seed) }, runId, trace, config);
            const [load, fault] = await Promise.allSettled([traffic, outage]);
            if (load.status === 'rejected') throw load.reason;
            trial.phases = summarizeOutageRequests(load.value.samples, schedule, replicas);
            save(`requests-${index}.json`, load.value);
            save(`trace-${index}.json`, { ...trace, replicas, routeSeed: trace.seed });
            const outageAndRecovery = await phaseCall<Resources>('/sample/stop');
            if (healthy) trial.phaseResources = { healthy, outageAndRecovery };
            if (fault.status === 'rejected') throw fault.reason;
            const originIdleDeadline = performance.now() + config.requestTimeoutMs;
            while ((await originStats()).active) {
              if (performance.now() >= originIdleDeadline) throw new Error('Origin still has outstanding work');
              await sleep(30);
            }
            const { readStarts, reads, active } = await checkedJson<{ readStarts: number[]; reads: number; active: number }>(`${originUrl}/read-starts`, runId);
            save(`origin-${index}.json`, { readStarts, reads, active });
            if (active || reads !== readStarts.length) throw new Error('Incomplete origin read timeline');
            const times = trial.fault!;
            trial.origin = stoppedOriginLoad(readStarts, times.downOriginStartMs, times.downOriginEndMs);
            trial.originFullDowntime = stoppedOriginLoad(readStarts, times.originClockMark!.originMs, times.downOriginEndMs);
            if (times.stopBegunMs < schedule.stopMs || times.stopBegunMs - schedule.stopMs > 500 || times.stoppedMs > schedule.stoppedByMs ||
                times.restartBegunMs < schedule.restartMs || times.restartBegunMs - schedule.restartMs > 500 || times.pongMs >= schedule.durationMs - 1000) {
              trial.reasons.push('Fault timing missed a predeclared phase boundary');
            }
            if (!load.value.samples.some(sample => sample.dispatchMs >= times.stoppedMs && sample.dispatchMs < times.restartBegunMs)) {
              trial.reasons.push('No requests dispatched while Redis was confirmed stopped');
            }
            if (load.value.samples.length !== config.requests || Object.values(trial.phases).some(phase => phase.replicasSeen.some(count => count === 0))) {
              trial.reasons.push('Incomplete workload or replica routing');
            }
            const finalDisk = await phaseCall<DiskState>('/drain', 'GET');
            trial.appQuotas = await Promise.all(apps.map(async id => (await containerState(id)).quotas));
            if (trial.appQuotas.some(value => !value.Running || value.OOMKilled || value.Memory !== config.appMemoryBytes || value.MemorySwap !== config.appMemoryBytes || value.NanoCpus !== 1e9) ||
                !trial.redisQuota.Running || trial.redisQuota.Memory !== config.redisMemoryBytes || trial.redisQuota.MemorySwap !== config.redisMemoryBytes || trial.redisQuota.NanoCpus !== 1e9 ||
                trial.health.some(value => value.runtime.cgroupLimitBytes !== config.appMemoryBytes || value.runtime.filesystemType !== 0x01021994) ||
                !healthy || [...healthy, ...outageAndRecovery].some(value => value.cgroupLimitBytes !== config.appMemoryBytes || value.peakCgroupBytes === null)) {
              trial.reasons.push('Docker resource ceilings, tmpfs or cgroup measurements missing/mismatched');
            }
            const closedBreakers = finalDisk.map(value => value.stats.metrics.l2CircuitBreaker.state === 'closed');
            const peer = await phaseCall<{ independentRedisRead: boolean }>('/verify-redis');
            trial.recovery = { closedBreakers, replicaRedisReads: peer.map(value => value.independentRedisRead), independentRedisRead: peer.every(value => value.independentRedisRead),
              diskHitsDuringWorkload: finalDisk.reduce((sum, value, i) => sum + value.stats.metrics.gets.diskHits - startDisk[i].stats.metrics.gets.diskHits, 0) };
            console.log(`  origin peak ${trial.origin.peakReadsPerSecond}/s; recovery p99 ${trial.phases.recovery.latencyMs.p99.toFixed(2)}ms; Redis writes recovered on ${peer.filter(value => value.independentRedisRead).length}/${replicas}; ${trial.reasons.join('; ') || 'valid capture'}`);
          } catch (error) {
            trial.error = error instanceof Error ? error.message : String(error);
            console.error(`  ${trial.error}`);
          } finally {
            try { save(`trial-${index}.json`, trial); }
            finally { for (const id of created.reverse()) await remove(id); }
          }
        }
      }
    }
  } catch (error) { setupError = error instanceof Error ? error.message : String(error); }
  finally {
    for (const id of containers) await remove(id);
    if (network) {
      try { await docker(['network', 'rm', network]); }
      catch (error) { cleanupFailures.push(`${name}: ${String(error)}`); }
    }
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
    const report = { schemaVersion: 1, runId, createdAt: new Date().toISOString(), study, protocolSha256, screeningLimits: OUTAGE_SCREEN,
      benchmarkImageId: imageId, compiledAndAdapterFingerprint: fingerprint,
      controller: { node: process.version, platform: process.platform, cpuModel: os.cpus()[0]?.model, arch: process.arch },
      interrupted, setupError, cleanupFailures, trials, comparisons: compareOutages(trials, quick, config.repetitions) };
    save('report.json', report);
    writeFileSync(path.join(directory, 'report.md'), markdownOutageReport(runId, trials, quick, config.repetitions), { flag: 'wx' });
    finalReportWritten = true;
    recordState('complete');
    process.removeListener('exit', onExit);
  }
  const smokeFailure = (trial: OutageTrial) => !trial.recovery?.independentRedisRead || !trial.recovery.closedBreakers.every(Boolean) ||
    (trial.provider === 'tricache-3tier' && !trial.recovery.diskHitsDuringWorkload) ||
    (trial.phases && Object.values(trial.phases).some(phase => phase.errors || phase.wrongValues || phase.expiredValues || phase.staleVersions));
  if (setupError || interrupted || cleanupFailures.length || trials.some(trial => trial.error || trial.reasons.length || (quick && smokeFailure(trial)))) {
    throw new Error(`${setupError ?? 'Invalid outage study or cleanup'}; inspect ${directory}`);
  }
  return directory;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--help')) console.log('pnpm bench:outage [--quick] [--replicas=3] [--repetitions=3] [--rate=300] [--seed=3735928559] [--skip-build]\nRequires pnpm build and Linux Docker. Only run-owned Redis is stopped.');
  else {
    try { console.log(`Outage artifacts: ${await runOutageStudy(process.argv.slice(2))}`); }
    catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
  }
}
