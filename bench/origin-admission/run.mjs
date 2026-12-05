import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { agent, checked } from './http.mjs';
import { gates, makeTrace, policy, profiles, schedule, settings, variants } from './config.mjs';
import { decide, markdown, safety, summarize } from './report.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const args = process.argv.slice(2);
if (args.some(arg => !['--quick', '--measure', '--recovery-only'].includes(arg)) || (args.includes('--quick') === args.includes('--measure')) ||
    (args.includes('--recovery-only') && !args.includes('--quick'))) throw new Error('Use exactly one of --quick or --measure; --recovery-only is diagnostic smoke only');
const quick = args.includes('--quick'), repetitions = quick ? 1 : 3, times = schedule(quick), runId = randomUUID();
const recoveryOnly = args.includes('--recovery-only'), selectedProfiles = recoveryOnly ? ['redis-outage'] : profiles, selectedVariants = recoveryOnly ? ['none'] : variants;
const directory = path.join(root, 'bench/results/origin-admission', runId), owned = new Set(), cleanupFailures = [], trials = [];
mkdirSync(directory, { recursive: true });
const save = (name, data) => writeFileSync(path.join(directory, name), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
const command = (executable, options, timeoutMs = 30000, mergeOutput = false) => new Promise((resolve, reject) => {
  const child = spawn(executable, options, { cwd: root, windowsHide: true }); let output = '', error = '';
  const timer = setTimeout(() => { child.kill(); reject(new Error(`${executable} timed out`)); }, timeoutMs);
  child.stdout.on('data', data => { output = (output + data).slice(-2 * 1024 ** 2); });
  child.stderr.on('data', data => { error = (error + data).slice(-2 * 1024 ** 2); });
  child.on('error', cause => { clearTimeout(timer); reject(cause); });
  child.on('close', code => {
    clearTimeout(timer);
    if (code === 0) resolve((output + (mergeOutput ? error : '')).trim()); else reject(new Error(`${executable} (${code}): ${error || output}`));
  });
});
const docker = (options, timeoutMs, mergeOutput) => command('docker', options, timeoutMs, mergeOutput);
const files = [];
for (const folder of ['dist', 'src', 'bench/origin-admission']) {
  const visit = current => {
    for (const entry of readdirSync(path.join(root, current), { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const file = `${current}/${entry.name}`; if (entry.isDirectory()) visit(file); else files.push(file);
    }
  }; visit(folder);
}
files.push('package.json', 'pnpm-lock.yaml');
files.push('tests/origin-admission-study.test.mjs');
const hashes = Object.fromEntries(files.sort().map(file => [file, createHash('sha256').update(readFileSync(path.join(root, file))).digest('hex')]));
const fingerprint = createHash('sha256').update(JSON.stringify(hashes)).digest('hex');
const image = `tricache-origin-admission:${fingerprint.slice(0, 16)}`;
const redisImage = 'redis:7-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe';
const baseCommit = '82ee0d82cfe1fae1f144cd4a48b646b8c0fcb4cc';
const gitHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
execFileSync('git', ['merge-base', '--is-ancestor', baseCommit, gitHead], { cwd: root });
execFileSync('git', ['diff', '--exit-code', baseCommit, '--', 'src', 'package.json', 'pnpm-lock.yaml'], { cwd: root });
save('plan.json', { runId, createdAt: new Date().toISOString(), quick, recoveryOnly, repetitions, baseCommit, gitHead, fingerprint, hashes, settings, policy, gates, profiles: selectedProfiles, variants: selectedVariants, times, redisImage });
for (const file of files.filter(file => !file.startsWith('src/'))) {
  const target = path.join(directory, 'frozen', file); mkdirSync(path.dirname(target), { recursive: true }); copyFileSync(path.join(root, file), target);
}
const name = `tc-origin-${runId.slice(0, 10)}`;
let networkCreated = false, setupError, imageId, interrupted = false, finalWritten = false;
const journal = stage => writeFileSync(path.join(directory, 'controller-state.json'), JSON.stringify({ runId, stage, owned: [...owned], network: networkCreated ? name : null,
  completedTrials: trials.length, cleanupFailures, finalWritten }, null, 2));
const onExit = () => { if (!finalWritten) journal('incomplete exit; inspect owned resources'); };
const interrupt = () => { interrupted = true; };
process.once('exit', onExit); process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
const launch = async (container, options) => { owned.add(container); journal('launching'); await docker(['run', '--detach', '--name', container, '--network', name, ...options]); return container; };
const remove = async container => {
  try { await docker(['rm', '--force', container]); owned.delete(container); journal('cleaning'); }
  catch (error) { cleanupFailures.push(`${container}: ${String(error)}`); }
};
const endpoint = async (container, port) => {
  const until = performance.now() + 20000;
  do {
    try {
      const ports = await docker(['port', container, `${port}/tcp`]), match = /^127\.0\.0\.1:(\d+)$/m.exec(ports);
      if (match) return `http://127.0.0.1:${match[1]}`;
    } catch { /* Docker's published port may not be ready at detached launch. */ }
    const state = JSON.parse(await docker(['inspect', '--format', '{{json .State}}', container]));
    if (['exited', 'dead'].includes(state.Status)) throw new Error(`Startup failed: ${JSON.stringify(state)}`);
    await sleep(50);
  } while (performance.now() < until);
  throw new Error('Loopback endpoint never became available');
};
const ready = async (url, container) => {
  const until = performance.now() + 20000;
  do {
    try { return await checked(`${url}/health`, runId, { timeoutMs: 500 }); } catch { /* Bounded service readiness. */ }
    const state = JSON.parse(await docker(['inspect', '--format', '{{json .State}}', container]));
    if (['exited', 'dead'].includes(state.Status)) throw new Error(`${container} exited: ${JSON.stringify(state)}: ${await docker(['logs', container], 30000, true)}`);
    await sleep(50);
  } while (performance.now() < until);
  throw new Error('Service readiness exceeded 20s');
};
const pong = async container => {
  const until = performance.now() + 5000;
  do { try { if ((await docker(['exec', container, 'redis-cli', 'ping'], 2000)) === 'PONG') return; } catch { /* Dedicated Redis startup. */ } await sleep(30); } while (performance.now() < until);
  throw new Error('Redis did not become ready');
};
const waitUntil = async at => { const left = at - performance.now(); if (left > 0) await sleep(Math.ceil(left)); };
try {
  console.log(`Run ${runId}; ${quick ? 'smoke' : 'frozen measurement'}; ${selectedProfiles.length * selectedVariants.length * repetitions} trials`);
  console.log('Building exact source/bundle image...');
  try { imageId = await docker(['image', 'inspect', '--format', '{{.Id}}', image]); }
  catch {
    await docker(['build', '--file', 'bench/origin-admission/Dockerfile', '--tag', image, '--label', `tricache.origin.fingerprint=${fingerprint}`, '.'], 300000);
    imageId = await docker(['image', 'inspect', '--format', '{{.Id}}', image]);
  }
  save('image.json', { image, imageId, redisImage });
  await docker(['network', 'create', name]); networkCreated = true; journal('network created');
  for (let repetition = 0; repetition < repetitions; repetition++) for (const [profileIndex, profile] of selectedProfiles.entries()) {
    const order = selectedVariants.slice((repetition + profileIndex) % selectedVariants.length).concat(selectedVariants.slice(0, (repetition + profileIndex) % selectedVariants.length));
    if (profileIndex % 2) order.reverse();
    const trace = makeTrace(profile, quick, repetition), traceHash = createHash('sha256').update(JSON.stringify(trace)).digest('hex');
    for (const variant of order) {
      if (interrupted || cleanupFailures.length) throw new Error('Interrupted or cleanup failed');
      const index = trials.length, stem = `${name}-${index}`, created = [], trial = { index, profile, variant, repetition, traceHash, times,
        scheduled: trace.length, routed: Array.from({ length: settings.replicas }, (_, replica) => trace.filter(item => item.replica === replica).length), reasons: [] };
      trials.push(trial); save(`trace-${index}.json`, trace);
      console.log(`[${index + 1}] ${profile}/${variant} repetition ${repetition + 1}`);
      const add = async (suffix, options) => { const container = `${stem}-${suffix}`; created.push(container); return launch(container, options); };
      const quota = bytes => ['--memory', String(bytes), '--memory-swap', String(bytes), '--cpus', '1'];
      let urls, originUrl;
      try {
        const redis = await add('redis', ['--network-alias', 'redis', ...quota(settings.redisMemoryBytes), redisImage, 'redis-server', '--save', '', '--appendonly', 'no']); await pong(redis);
        const origin = await add('origin', ['--network-alias', 'origin', ...quota(settings.originMemoryBytes), '--publish', '127.0.0.1::3001', '--env', `STUDY_TOKEN=${runId}`, image, 'origin.mjs']);
        originUrl = await endpoint(origin, 3001); await ready(originUrl, origin);
        const apps = [];
        for (let replica = 0; replica < settings.replicas; replica++) apps.push(await add(`app-${replica}`, ['--network-alias', `app-${replica}`, ...quota(settings.appMemoryBytes), '--publish', '127.0.0.1::3000',
          '--env', `STUDY_TOKEN=${runId}`, '--env', `STUDY_VARIANT=${variant}`, '--env', `STUDY_REPLICA=${replica}`, '--env', `STUDY_DIAGNOSTIC=${recoveryOnly ? '1' : '0'}`, '--env', `STUDY_NAMESPACE=study-${index}`, image, 'app.mjs']));
        urls = await Promise.all(apps.map(container => endpoint(container, 3000)));
        const health = await Promise.all(urls.map((url, j) => ready(url, apps[j]))); save(`health-${index}.json`, health);
        for (const url of urls) await checked(`${url}/singleflight`, runId, { method: 'POST' });
        const remote = trace.filter(item => item.kind === 'remote').map(item => item.key);
        if (remote.length) await checked(`${urls[0]}/seed`, runId, { method: 'POST', data: { keys: remote }, timeoutMs: 20000 });
        for (const url of urls) {
          await checked(`${url}/clear-local`, runId, { method: 'POST' });
          await checked(`${url}/seed`, runId, { method: 'POST', data: { keys: Array.from({ length: 32 }, (_, j) => `hot:${j}`) } });
        }
        await checked(`${originUrl}/reset`, runId, { method: 'POST' });
        const driver = await add('driver', ['--memory', String(settings.driverMemoryBytes), '--memory-swap', String(settings.driverMemoryBytes), '--cpus', '3',
          '--publish', '127.0.0.1::3002', '--env', `STUDY_TOKEN=${runId}`, image, 'driver.mjs']);
        const driverUrl = await endpoint(driver, 3002); await ready(driverUrl, driver);
        save(`prime-${index}.json`, await checked(`${driverUrl}/prime`, runId, { method: 'POST', timeoutMs: 20000 }));
        await checked(`${originUrl}/reset`, runId, { method: 'POST' });
        const redisBefore = await docker(['exec', redis, 'redis-cli', 'INFO', 'commandstats']);
        await Promise.all(urls.map(url => checked(`${url}/begin`, runId, { method: 'POST' })));
        const beforeStart = performance.now();
        await checked(`${driverUrl}/start`, runId, { method: 'POST', data: { trace, times, profile, leadMs: 500 } });
        const afterStart = performance.now(), start = (beforeStart + afterStart) / 2 + 500;
        trial.startBounds = { roundTripMs: afterStart - beforeStart, hostStartEstimate: start };
        const fault = (async () => {
          if (profile === 'redis-outage') {
            await waitUntil(start + times.healthyEnd); const stopBeganMs = performance.now() - start;
            await docker(['stop', '--time', '0', redis], 5000); const stoppedMs = performance.now() - start;
            await waitUntil(start + times.stressEnd); const restartBeganMs = performance.now() - start;
            await docker(['start', redis], 5000); await pong(redis);
            trial.fault = { stopBeganMs, stoppedMs, restartBeganMs, pongMs: performance.now() - start };
          }
        })();
        // Observe the fault failure immediately without interrupting sample collection.
        const faultOutcome = fault.then(() => null, error => error);
        const driven = await checked(`${driverUrl}/result`, runId, { timeoutMs: 30000 });
        trial.controller = driven.controller; trial.slowBoundaries = driven.boundaries;
        const samples = driven.samples; save(`requests-${index}.json`, samples);
        trial.samplesSummary = summarize(samples);
        trial.phases = Object.fromEntries(['healthy', 'stress', 'recovery'].map(stage => [stage, summarize(samples.filter(item => item.phase === stage))]));
        const faultError = await faultOutcome; if (faultError) throw faultError;
        const deadline = performance.now() + 15000;
        let drained = false;
        while (!drained) {
          const appStats = await Promise.all(urls.map(url => checked(`${url}/stats`, runId))), originStats = await checked(`${originUrl}/stats`, runId);
          drained = !originStats.active && !originStats.queued && appStats.every(app => !app.activeReads && !app.activeOriginCalls && !app.gate.active && !app.gate.pending);
          if (drained) break;
          if (performance.now() > deadline) throw new Error('App/origin work did not drain'); await sleep(25);
        }
        trial.apps = await Promise.all(urls.map(url => checked(`${url}/finish`, runId, { method: 'POST' })));
        trial.origin = await checked(`${originUrl}/stats`, runId); save(`origin-${index}.json`, trial.origin);
        trial.recovery = await Promise.all(urls.map(url => checked(`${url}/verify`, runId, { method: 'POST', timeoutMs: 20000 })));
        trial.quotas = await Promise.all(apps.map(async container => {
          const data = JSON.parse(await docker(['inspect', '--format', '{{json .}}', container]));
          return { memory: data.HostConfig.Memory, swap: data.HostConfig.MemorySwap, nanoCpus: data.HostConfig.NanoCpus, oom: data.State.OOMKilled, running: data.State.Running };
        }));
        save(`redis-${index}.json`, { before: redisBefore, after: await docker(['exec', redis, 'redis-cli', 'INFO', 'commandstats']), countersResetByOutage: profile === 'redis-outage' });
      } catch (error) { trial.error = String(error); console.error(trial.error); }
      finally {
        trial.reasons = safety(trial, quick);
        for (const container of created) {
          try {
            writeFileSync(path.join(directory, `${container}.log`), await docker(['logs', container], 30000, true));
            save(`${container}-state.json`, JSON.parse(await docker(['inspect', '--format', '{{json .State}}', container])));
          } catch (error) { trial.reasons.push(`Log/state capture: ${String(error)}`); }
        }
        save(`trial-${index}.json`, trial);
        for (const container of created.reverse()) await remove(container);
      }
      console.log(`  useful stress ${(100 * (trial.phases?.stress.usefulFraction ?? 0)).toFixed(1)}%; ${trial.reasons.join('; ') || 'valid capture'}`);
    }
  }
} catch (error) { setupError = String(error); console.error(setupError); }
finally {
  for (const container of owned) await remove(container);
  if (networkCreated) { try { await docker(['network', 'rm', name]); networkCreated = false; } catch (error) { cleanupFailures.push(String(error)); } }
  const report = { schema: 1, runId, quick, recoveryOnly, baseCommit, gitHead, fingerprint, imageId, settings, policy, gates,
    controller: { node: process.version, platform: process.platform, cpu: os.cpus()[0]?.model }, setupError, interrupted, cleanupFailures,
    trials, screen: decide(trials, quick) };
  if (recoveryOnly) report.screen = { decision: 'recovery-diagnostic-only', valid: trials.length === 1 && trials.every(trial => !trial.reasons.length) };
  if (setupError || interrupted || cleanupFailures.length) report.screen = { decision: 'inconclusive-controller-or-cleanup', valid: false };
  save('report.json', report); writeFileSync(path.join(directory, 'report.md'), markdown(report), { flag: 'wx' });
  finalWritten = true; journal('complete'); process.removeListener('exit', onExit); process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt); agent.destroy();
  console.log(`Decision: ${report.screen.decision}\nArtifacts: ${directory}`); if (!report.screen.valid) process.exitCode = 1;
}
