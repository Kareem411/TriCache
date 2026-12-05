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

type MeasurementBoundary = { redis: Record<string, string>; originReads: number; originWrites: number; backend: unknown };

const root = fileURLToPath(new URL('../../', import.meta.url));

export function runtimeFingerprint(): string {
  const hash = createHash('sha256');
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'node_modules') continue;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (/\.(?:ts|js|mjs|cjs|json)$/.test(entry.name) || entry.name.startsWith('Dockerfile')) hash.update(path.relative(root, file).split(path.sep).join('/')).update(readFileSync(file));
    }
  };
  for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) hash.update(file).update(readFileSync(path.join(root, file)));
  visit(path.join(root, 'dist')); visit(path.join(root, 'bench', 'compare'));
  return hash.digest('hex');
}

async function command(executable: string, args: string[], timeoutMs = 30000, mergeOutput = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd: root, windowsHide: true });
    let stdout = '', stderr = '', settled = false, timedOut = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true; child.kill();
      escalation = setTimeout(() => child.kill('SIGKILL'), 2000);
    }, timeoutMs);
    const add = (text: string, data: Buffer) => (text + data.toString()).slice(-1024 * 1024);
    child.stdout.on('data', data => { stdout = add(stdout, data); });
    child.stderr.on('data', data => { stderr = add(stderr, data); });
    child.on('error', error => { clearTimeout(timer); clearTimeout(escalation); if (!settled) { settled = true; reject(error); } });
    child.on('close', code => {
      clearTimeout(timer);
      clearTimeout(escalation);
      if (settled) return;
      settled = true;
      if (timedOut) reject(new Error(`${executable} command timed out; partial output: ${stderr.slice(-4000) || stdout.slice(-4000)}`));
      else if (code === 0) resolve((stdout + (mergeOutput ? stderr : '')).trim());
      else reject(new Error(`${executable} failed (${code}): ${stderr.slice(-4000) || stdout.slice(-4000)}`));
    });
  });
}

export const docker = (args: string[], timeoutMs?: number) => command('docker', args, timeoutMs);

export async function endpoint(container: string, port: number): Promise<string> {
  const mapping = await docker(['port', container, `${port}/tcp`]);
  const match = mapping.match(/^127\.0\.0\.1:(\d+)$/m);
  if (!match) throw new Error('Docker did not bind the benchmark endpoint to loopback');
  return `http://127.0.0.1:${match[1]}`;
}

export async function ready<T>(url: string, token: string, container: string): Promise<T> {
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

export async function removeContainer(id: string): Promise<void> {
  try { await docker(['stop', '--time', '2', id], 10000); } catch { /* Already exited. */ }
  try { await docker(['rm', '--force', id], 10000); }
  catch (error) { if (!(error instanceof Error && error.message.includes('No such container'))) throw error; }
}

export async function prepareBenchmarkImage(skipBuild: boolean) {
  if (!existsSync(path.join(root, 'dist', 'index.js'))) throw new Error('Run pnpm build before the comparison; compiled artifacts are measured and hashed');
  const fingerprint = runtimeFingerprint();
  const image = `tricache-benchmark:${fingerprint.slice(0, 16)}`;
  await docker(['version', '--format', '{{.Server.Version}}']);
  if (!skipBuild) {
    console.log('Building the pinned Linux benchmark image (runtime dependencies only)...');
    await docker(['build', '--file', 'bench/compare/Dockerfile', '--tag', image, '--label', `tricache.benchmark.fingerprint=${fingerprint}`, '.'], 300000);
  }
  const imageInfo = JSON.parse(await docker(['image', 'inspect', '--format', '{{json .}}', image])) as { Id: string; Config: { Labels?: Record<string, string> } };
  if (imageInfo.Config.Labels?.['tricache.benchmark.fingerprint'] !== fingerprint) throw new Error('Benchmark image does not match the compiled artifacts and adapters');
  return { image, imageId: imageInfo.Id, fingerprint };
}

export async function runComparison(args: string[]): Promise<string> {
  const config = parseConfig(args);
  const { image, imageId, fingerprint } = await prepareBenchmarkImage(config.skipBuild);
  const runId = randomUUID();
  const name = `tricache-bench-${runId.slice(0, 12)}`;
  const token = randomUUID();
  const output = path.resolve(root, config.output, runId);
  mkdirSync(output, { recursive: true });
  const trials: Trial[] = [];
  const cleanupFailures: string[] = [];
  const containers = new Set<string>();
  let network: string | undefined;
  let remainingContainers = '', remainingNetworks = '';
  let interrupted = false;
  const interrupt = () => { interrupted = true; };
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  const startContainer = async (options: string[]) => {
    const id = options[options.indexOf('--name') + 1];
    if (options.indexOf('--name') < 0 || !id) throw new Error('Owned benchmark containers require an explicit name');
    containers.add(id);
    await docker(['run', '--detach', '--label', `tricache.benchmark.run=${runId}`, ...options]);
    return id;
  };
  try {
    network = name;
    await docker(['network', 'create', '--label', `tricache.benchmark.run=${runId}`, network]);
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
              ...(config.spillStorage === 'tmpfs' ? ['--tmpfs', `/cache:rw,size=${Math.max(2 * config.diskBytes, MiB)},mode=1777`] : []), '--publish', '127.0.0.1::3000',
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
            const { samples, ...summary } = load;
            trial.load = summary;
            writeFileSync(path.join(output, `requests-${index}.json`), JSON.stringify(samples), { flag: 'wx' });
            writeFileSync(path.join(output, `trace-${index}.json`), JSON.stringify(trace), { flag: 'wx' });
            const finish = await checkedJson<{ before: MeasurementBoundary; after: MeasurementBoundary; resources: NonNullable<Trial['resources']>; drainMs: number }>(`${url}/finish`, token, { method: 'POST', timeoutMs: 15000 });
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
            trial.originWrites = finish.after.originWrites - finish.before.originWrites;
            trial.originAttempts = trial.originReads + trial.originWrites;
            if (config.diskReadDiagnostics && provider === 'tricache-3tier') {
              const beforeStats = finish.before.backend as { diskReads?: { allowed: number; diverted: number; samples: number; totalMs: number;
                durationBuckets: number[] }; diskWatchdog?: { bypassedTotal: number } };
              const afterStats = finish.after.backend as typeof beforeStats;
              const a = beforeStats.diskReads, b = afterStats.diskReads;
              if (!a || !b || !beforeStats.diskWatchdog || !afterStats.diskWatchdog) throw new Error('Disk-read diagnostics were not captured');
              trial.diskReadDiagnostics = {
                watchdogEnabled: config.diskWatchdog,
                allowedChecks: b.allowed - a.allowed,
                divertedChecks: b.diverted - a.diverted,
                readSamples: b.samples - a.samples,
                meanReadMs: (b.samples - a.samples) ? (b.totalMs - a.totalMs) / (b.samples - a.samples) : 0,
                durationBucketsUpperMs: [1, 5, 10, 25, 50, null],
                durationBuckets: b.durationBuckets.map((count, index) => count - a.durationBuckets[index]),
                bypassStageActivations: afterStats.diskWatchdog.bypassedTotal - beforeStats.diskWatchdog.bypassedTotal,
                endingWatchdog: afterStats.diskWatchdog,
              };
            }
            writeFileSync(path.join(output, `measurement-${index}.json`), JSON.stringify(finish, null, 2), { flag: 'wx' });
          } catch (error) { trial.error = error instanceof Error ? error.message : String(error); }
          finally {
            for (const id of [app, redis]) if (id) {
              try { await removeContainer(id); containers.delete(id); }
              catch (error) { cleanupFailures.push(error instanceof Error ? error.message : String(error)); }
            }
          }
          trial.eligibilityReasons = assessTrial(trial, config.quick, config.appMemoryBytes, config.cpuProfile);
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
    try {
      remainingContainers = await docker(['ps', '-aq', '--filter', `label=tricache.benchmark.run=${runId}`]);
      remainingNetworks = await docker(['network', 'ls', '-q', '--filter', `label=tricache.benchmark.run=${runId}`]);
      if (remainingContainers || remainingNetworks) cleanupFailures.push('Owned benchmark containers or networks remain');
    } catch (error) { cleanupFailures.push(`Cleanup inventory: ${String(error)}`); }
    const metadata = { schemaVersion: 1, runId, createdAt: new Date().toISOString(), config, compiledAndAdapterFingerprint: fingerprint,
      benchmarkImageId: imageId, controller: { node: process.version, platform: process.platform, arch: process.arch, cpuModel: os.cpus()[0]?.model },
      limitations: ['synthetic HTTP origin, not a database', config.readProtection ? 'single replica; strict Streams consumer-progress contract measured separately; no SWR/compression/encryption' : 'single replica; no library backplanes/SWR/compression/encryption',
        'cache entry/byte targets are not identical heap footprints; Docker quotas and measured cgroups are authoritative',
        'scheduled-arrival latency includes client dispatch backlog; service latency and load-generator CPU are separate',
              'Redis INFO instrumentation is excluded from command totals but included in wire bytes', 'smoke runs are not performance evidence'],
      storageScope: config.spillStorage === 'tmpfs' ? 'tmpfs; charged to container memory' : 'container overlay; backing physical device unverified, not an SSD/NVMe claim',
      cleanupFailures, remainingContainers, remainingNetworks, trials, comparisons: comparisons(trials) };
    writeFileSync(path.join(output, 'report.json'), JSON.stringify(metadata, null, 2), { flag: 'wx' });
    writeFileSync(path.join(output, 'report.md'), markdownReport(trials, runId), { flag: 'wx' });
  }
  const incomplete = trials.filter(trial => trial.error || !trial.load).length;
  if (incomplete) throw new Error(`${incomplete} trial(s) incomplete; diagnostic artifacts retained at ${output}`);
  if (cleanupFailures.length) throw new Error(`Benchmark cleanup failed; inspect ${output}`);
  if (config.quick && trials.some(trial => trial.eligibilityReasons.some(reason => reason !== 'Smoke run; not performance evidence' && reason !== 'CPU-profile diagnostic; not performance evidence'))) {
    throw new Error(`Smoke validation found incompatible or invalid trials; inspect ${output}`);
  }
  return output;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--help')) console.log('pnpm bench:compare [--quick] [--cpu-profile (diagnostic only)] [--disk-watchdog true|false] [--disk-read-diagnostics (diagnostic counters)] [--read-protection true|false (strict cost runs require only tricache-2tier)] [--providers tricache-2tier,tricache-3tier,tricache-2tier-expanded,bentocache,cache-manager,node-redis-csc,lru-redis] [--profiles hot,pressure,scan,churn,cold,shift] [--repetitions 3] [--requests 5000] [--rate 1000] [--concurrency 16] [--spill-storage tmpfs|overlay] [--output bench/results]\nRun pnpm build first. Requires Docker. All services are benchmark-owned and loopback/private-network only.');
  else {
    try { console.log(`Comparison artifacts: ${await runComparison(process.argv.slice(2))}`); }
    catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
  }
}
