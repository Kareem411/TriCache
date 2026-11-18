import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseConfig, providerOrder, trialNamespace, MiB } from './config.ts';
import { makeTrace } from './workload.ts';
import { checkedJson } from './http.ts';
import { driveTrace, warmApplication } from './client.ts';
import { redisDelta } from './statistics.ts';
import { assessTrial, comparisons, markdownReport } from './report.ts';
import type { Trial } from './report.ts';
import type { Profiler } from 'node:inspector';
import { CPU_PROFILE_PATH, summarizeCpuProfile } from './profiling.ts';
import type { SpillAdmissionShadowMetrics } from '../../src/types.ts';
import type { CacheMetrics } from '../../src/types.ts';
import { screenRepeatPilot, screenVerifiedPilot } from './verified-screen.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
type MeasurementBoundary = { redis: Record<string, string>; originReads: number;
  backend?: { metrics?: { disk?: { admissionShadow?: SpillAdmissionShadowMetrics;
    verifiedSpillExperiment?: CacheMetrics['disk']['verifiedSpillExperiment'] } } } };

export function runtimeFingerprint(): string {
  const hash = createHash('sha256');
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'node_modules') continue;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (/\.(?:ts|js|cjs|json)$/.test(entry.name) || entry.name.startsWith('Dockerfile')) hash.update(path.relative(root, file).split(path.sep).join('/')).update(readFileSync(file));
    }
  };
  for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) hash.update(file).update(readFileSync(path.join(root, file)));
  visit(path.join(root, 'dist')); visit(path.join(root, 'bench', 'compare'));
  return hash.digest('hex');
}

async function command(executable: string, args: string[], timeoutMs = 30000, mergeOutput = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd: root, windowsHide: true });
    let stdout = '', stderr = '', settled = false;
    const timer = setTimeout(() => { child.kill(); if (!settled) { settled = true; reject(new Error(`${executable} command timed out`)); } }, timeoutMs);
    const add = (text: string, data: Buffer) => (text + data.toString()).slice(-1024 * 1024);
    child.stdout.on('data', data => { stdout = add(stdout, data); });
    child.stderr.on('data', data => { stderr = add(stderr, data); });
    child.on('error', error => { clearTimeout(timer); if (!settled) { settled = true; reject(error); } });
    child.on('exit', code => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (code === 0) resolve((stdout + (mergeOutput ? stderr : '')).trim());
      else reject(new Error(`${executable} failed (${code}): ${stderr.slice(-4000) || stdout.slice(-4000)}`));
    });
  });
}

const docker = (args: string[], timeoutMs?: number) => command('docker', args, timeoutMs);

async function endpoint(container: string, port: number): Promise<string> {
  const mapping = await docker(['port', container, `${port}/tcp`]);
  const match = mapping.match(/^127\.0\.0\.1:(\d+)$/m);
  if (!match) throw new Error('Docker did not bind the benchmark endpoint to loopback');
  return `http://127.0.0.1:${match[1]}`;
}

async function ready<T>(url: string, token: string, container: string): Promise<T> {
  const deadline = performance.now() + 30000;
  while (performance.now() < deadline) {
    try { return await checkedJson<T>(`${url}/health`, token, { timeoutMs: 1000 }); }
    catch { /* Bounded readiness, never a blind benchmark retry. */ }
    const state = JSON.parse(await docker(['inspect', '--format', '{{json .State}}', container]));
    if (!state.Running) throw new Error(`Benchmark service exited (OOM=${state.OOMKilled}): ${(await command('docker', ['logs', '--tail', '40', container], 30000, true)).slice(-2000)}`);
    await sleep(100);
  }
  throw new Error('Benchmark service never became ready');
}

async function removeContainer(id: string): Promise<void> {
  try { await docker(['stop', '--time', '2', id], 10000); } catch { /* Already exited. */ }
  try { await docker(['rm', '--force', id], 10000); }
  catch (error) { if (!(error instanceof Error && error.message.includes('No such container'))) throw error; }
}

export async function runComparison(args: string[]): Promise<string> {
  const config = parseConfig(args);
  if (!existsSync(path.join(root, 'dist', 'index.js'))) throw new Error('Run pnpm build before the comparison; compiled artifacts are measured and hashed');
  const fingerprint = runtimeFingerprint();
  const image = `tricache-benchmark:${fingerprint.slice(0, 16)}`;
  await docker(['version', '--format', '{{.Server.Version}}']);
  if (!config.skipBuild) {
    console.log('Building the pinned Linux benchmark image (runtime dependencies only)...');
    await docker(['build', '--file', 'bench/compare/Dockerfile', '--tag', image, '--label', `tricache.benchmark.fingerprint=${fingerprint}`, '.'], 300000);
  }
  const imageInfo = JSON.parse(await docker(['image', 'inspect', '--format', '{{json .}}', image]));
  if (imageInfo.Config.Labels?.['tricache.benchmark.fingerprint'] !== fingerprint) throw new Error('Benchmark image does not match the compiled artifacts and adapters');
  const runId = randomUUID();
  const name = `tricache-bench-${runId.slice(0, 12)}`;
  const token = randomUUID();
  const output = path.resolve(root, config.output, runId);
  mkdirSync(output, { recursive: true });
  const trials: Trial[] = [];
  const cleanupFailures: string[] = [];
  const containers = new Set<string>();
  let network: string | undefined;
  let interrupted = false;
  const interrupt = () => { interrupted = true; };
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  const startContainer = async (options: string[]) => {
    const id = await docker(['run', '--detach', ...options]); containers.add(id); return id;
  };
  try {
    network = await docker(['network', 'create', name]);
    const origin = await startContainer(['--name', `${name}-origin`, '--network', network, '--network-alias', 'origin',
      '--memory', String(128 * MiB), '--memory-swap', String(128 * MiB), '--cpus', '1',
      '--publish', '127.0.0.1::3001', '--env', `BENCH_TOKEN=${token}`, image, 'origin.ts']);
    const originUrl = await endpoint(origin, 3001);
    await ready(originUrl, token, origin);
    for (let repetition = 0; repetition < config.repetitions; repetition++) {
      for (let profileIndex = 0; profileIndex < config.profiles.length; profileIndex++) {
        const profile = config.profiles[profileIndex];
        const trace = makeTrace(config, profile, repetition);
        for (const provider of providerOrder(config.providers, repetition, profileIndex)) {
          if (interrupted) throw new Error('Benchmark interrupted; partial results retained');
          const index = trials.length;
          const trial: Trial = { provider, profile, repetition, traceHash: trace.hash, warmRequests: trace.warmKeys.length, requestedRequests: config.requests, eligible: false, eligibilityReasons: [] };
          trials.push(trial);
          console.log(`[${index + 1}] ${profile}/${provider}, repetition ${repetition + 1}`);
          let app: string | undefined, redis: string | undefined;
          try {
            await checkedJson(`${originUrl}/reset`, token, { method: 'POST', body: config });
            redis = await startContainer(['--name', `${name}-redis-${index}`, '--network', network, '--network-alias', 'redis',
              '--memory', String(config.redisMemoryBytes), '--memory-swap', String(config.redisMemoryBytes), '--cpus', '1',
              config.redisImage, 'redis-server', '--save', '', '--appendonly', 'no', '--maxmemory', String(Math.floor(config.redisMemoryBytes * 0.7)), '--maxmemory-policy', 'allkeys-lru']);
            app = await startContainer(['--name', `${name}-app-${index}`, '--network', network,
              '--memory', String(config.appMemoryBytes), '--memory-swap', String(config.appMemoryBytes), '--cpus', '1',
              '--tmpfs', `/cache:rw,size=${Math.max(2 * config.diskBytes, MiB)},mode=1777`, '--publish', '127.0.0.1::3000',
              '--env', `BENCH_TOKEN=${token}`, '--env', `BENCH_PROVIDER=${provider}`, '--env', `BENCH_NAMESPACE=${trialNamespace(profile, repetition, trace.hash)}`,
              '--env', `BENCH_CONFIG=${JSON.stringify(config)}`, '--env', 'UV_THREADPOOL_SIZE=4', image,
              '--expose-gc', `--max-old-space-size=${config.heapMb}`, 'app.ts']);
            const url = await endpoint(app, 3000);
            trial.health = await ready<NonNullable<Trial['health']>>(url, token, app);
            const settings = JSON.parse(await docker(['inspect', '--format', '{{json .HostConfig}}', app]));
            const redisState = JSON.parse(await docker(['inspect', '--format', '{{json .}}', redis]));
            trial.quotas = { appMemoryBytes: settings.Memory, appSwapBytes: settings.MemorySwap, appNanoCpus: settings.NanoCpus,
              redisMemoryBytes: redisState.HostConfig.Memory, redisNanoCpus: redisState.HostConfig.NanoCpus, redisImageId: redisState.Image };
            const warmStart = performance.now();
            await warmApplication(url, token, trace.warmKeys, config);
            trial.warmMs = performance.now() - warmStart;
            await checkedJson(`${url}/begin`, token, { method: 'POST' });
            const load = await driveTrace(url, token, trace, config);
            const finish = await checkedJson<{ before: MeasurementBoundary; after: MeasurementBoundary; resources: NonNullable<Trial['resources']>; drainMs: number }>(`${url}/finish`, token, { method: 'POST', timeoutMs: 15000 });
            const { samples, checkpoints, ...summary } = load;
            if (config.spillShadowPhaseSnapshots) trial.checkpoints = checkpoints;
            if (config.cpuProfile) {
              trial.cpuProfileFile = `cpu-${index}.cpuprofile`;
              const profileFile = path.join(output, trial.cpuProfileFile);
              await docker(['cp', `${app}:${CPU_PROFILE_PATH}`, profileFile]);
              const profile = JSON.parse(readFileSync(profileFile, 'utf8')) as Profiler.Profile;
              writeFileSync(path.join(output, `cpu-summary-${index}.json`), JSON.stringify(summarizeCpuProfile(profile), null, 2), { flag: 'wx' });
            }
            trial.load = summary; trial.resources = finish.resources; trial.drainMs = finish.drainMs;
            trial.redis = redisDelta(finish.before.redis, finish.after.redis);
            trial.originReads = finish.after.originReads - finish.before.originReads;
            if (provider === 'tricache-3tier-verified' || provider === 'tricache-3tier-repeat') {
              const before = finish.before.backend?.metrics?.disk?.verifiedSpillExperiment;
              const after = finish.after.backend?.metrics?.disk?.verifiedSpillExperiment;
              if (before && after) trial.verifiedSpill = { before, after };
              writeFileSync(path.join(output, `verified-spill-${index}.json`), JSON.stringify({ before, after,
                interpretation: 'Real enforcement. Snapshot is not a lease; exact envelope and bounded probe limits unchanged. Deltas exclude priming. No inferred physical-write savings from net files.' }, null, 2), { flag: 'wx' });
            }
            writeFileSync(path.join(output, `requests-${index}.json`), JSON.stringify(samples), { flag: 'wx' });
            writeFileSync(path.join(output, `trace-${index}.json`), JSON.stringify(trace), { flag: 'wx' });
            writeFileSync(path.join(output, `measurement-${index}.json`), JSON.stringify(finish, null, 2), { flag: 'wx' });
            if (config.spillShadowPhaseSnapshots) writeFileSync(path.join(output, `checkpoints-${index}.json`), JSON.stringify(checkpoints, null, 2), { flag: 'wx' });
            if (config.spillShadow && provider === 'tricache-3tier') {
              trial.spillShadow = finish.after.backend?.metrics?.disk?.admissionShadow;
              writeFileSync(path.join(output, `spill-shadow-${index}.json`), JSON.stringify({
                before: finish.before.backend?.metrics?.disk?.admissionShadow, after: trial.spillShadow,
                interpretation: 'Diagnostic proposals only; actual spill behavior unchanged. Cumulative observations include priming. Optional exploration learns only from would-retain/exploration feedback; other actual outcomes are audit-only. Non-drained checkpoints can include earlier requests/observations. No counterfactual savings.',
              }, null, 2), { flag: 'wx' });
            }
          } catch (error) { trial.error = error instanceof Error ? error.message : String(error); }
          finally {
            for (const id of [app, redis]) if (id) {
              try { await removeContainer(id); containers.delete(id); }
              catch (error) { cleanupFailures.push(error instanceof Error ? error.message : String(error)); }
            }
          }
          trial.eligibilityReasons = assessTrial(trial, config.quick, config.appMemoryBytes, config.cpuProfile, config.spillShadow,
            config.spillShadowCalibration, config.spillShadowExploration, config.spillShadowPhaseSnapshots);
          trial.eligible = trial.eligibilityReasons.length === 0;
          writeFileSync(path.join(output, `trial-${index}.json`), JSON.stringify(trial, null, 2), { flag: 'wx' });
          console.log(`  p99=${trial.load?.latencyMs.p99.toFixed(2) ?? '—'}ms, Redis=${trial.redis?.commandsExcludingInfo ?? '—'}, ${trial.eligible ? 'eligible' : trial.eligibilityReasons.join('; ')}`);
        }
      }
    }
  } finally {
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
    for (const id of containers) {
      try { await removeContainer(id); }
      catch (error) { cleanupFailures.push(error instanceof Error ? error.message : String(error)); }
    }
    if (network) {
      try { await docker(['network', 'rm', network]); }
      catch (error) { cleanupFailures.push(error instanceof Error ? error.message : String(error)); }
    }
    const metadata = { schemaVersion: 1, runId, createdAt: new Date().toISOString(), config, compiledAndAdapterFingerprint: fingerprint,
      benchmarkImageId: imageInfo.Id, controller: { node: process.version, platform: process.platform, arch: process.arch, cpuModel: os.cpus()[0]?.model },
      limitations: ['synthetic HTTP origin, not a database', 'single replica; no library backplanes/SWR/compression/encryption',
        'cache entry/byte targets are not identical heap footprints; Docker quotas and measured cgroups are authoritative',
        'scheduled-arrival latency includes client dispatch backlog; service latency and load-generator CPU are separate',
        'Redis INFO instrumentation is excluded from command totals but included in wire bytes', 'smoke runs are not performance evidence',
        ...(config.spillShadow ? ['spill shadow is diagnostic only; writes unchanged, no hypothetical policy speed/savings claims',
          'shadow observations include priming, first validated disk reuse, bounded window negatives and censored/open records; not all future accesses',
          ...(config.spillShadowCalibration ? ['cohort-cost-v1 uses passive fresh samples and full-window small-entry outcomes; paired proposals are not an enforcing-policy comparison'] : []),
          ...(config.spillShadowExploration ? ['cohort-explore-v2 uses selected feedback and read-intent guards; all actual writes still occur, so this is not enforcing-policy performance'] : []),
          ...(config.spillShadowPhaseSnapshots ? ['dispatch-boundary checkpoints do not drain/reset; in-flight work can span phases and snapshot sweeps add overhead'] : [])] : [])],
      cleanupFailures, trials, comparisons: comparisons(trials),
      ...(config.verifiedSpillStudy === 'all' && !config.quick && { verifiedPilotScreen: screenVerifiedPilot(trials) }),
      ...(config.verifiedSpillStudy === 'repeat-pilot' && !config.quick && { verifiedRepeatPilotScreen: screenRepeatPilot(trials) }) };
    writeFileSync(path.join(output, 'report.json'), JSON.stringify(metadata, null, 2), { flag: 'wx' });
    writeFileSync(path.join(output, 'report.md'), markdownReport(trials, runId), { flag: 'wx' });
  }
  const incomplete = trials.filter(trial => trial.error || !trial.load).length;
  if (incomplete) throw new Error(`${incomplete} trial(s) incomplete; diagnostic artifacts retained at ${output}`);
  if (cleanupFailures.length) throw new Error(`Benchmark cleanup failed; inspect ${output}`);
  if ((config.quick || config.spillShadow) && trials.some(trial => trial.eligibilityReasons.some(reason => reason !== 'Smoke run; not performance evidence' && reason !== 'CPU-profile diagnostic; not performance evidence' && reason !== 'Spill-shadow diagnostic; not policy performance evidence'))) {
    throw new Error(`Smoke/diagnostic validation found incompatible or invalid trials; inspect ${output}`);
  }
  if (config.quick && config.verifiedSpillStudy === 'repeat-pilot' && trials.filter(trial => trial.provider === 'tricache-3tier-repeat').some(trial =>
    !trial.verifiedSpill || trial.health?.settings.verifiedSpillCandidate !== 'repeat-only' || trial.verifiedSpill.after.candidateFiltered <= trial.verifiedSpill.before.candidateFiltered)) {
    throw new Error(`Repeat-only smoke failed to verify filtered spills and enforcement ledger; inspect ${output}`);
  }
  return output;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--help')) console.log('pnpm bench:compare [--quick] [--cpu-profile (diagnostic only)] [--spill-shadow (diagnostic only)] [--spill-shadow-calibration] [--spill-shadow-exploration] [--spill-shadow-phase-snapshots] [--spill-shadow-max-tracked 1024] [--spill-shadow-window-ms 5000] [--providers tricache-2tier,tricache-3tier,tricache-2tier-expanded,bentocache,cache-manager,node-redis-csc] [--profiles hot,pressure,scan,churn,cold,shift] [--repetitions 3] [--requests 5000] [--rate 1000] [--concurrency 16] [--output bench/results]\nRun pnpm build first. Requires Docker. All services are benchmark-owned and loopback/private-network only.');
  else {
    try { console.log(`Comparison artifacts: ${await runComparison(process.argv.slice(2))}`); }
    catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
  }
}
