import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const exec = promisify(execFile);
const rollout = process.argv.includes('--rollout');
const fault = process.env.ROLLOUT_FAULT;
if (fault && (!rollout || !['startup-crash', 'startup-stall', 'reply-crash', 'reply-stall', 'exit-stall'].includes(fault))) {
  throw new Error('Unsupported rollout fault');
}
const probe = rollout ? 'rollout-probe.mjs' : 'redis-recovery-probe.mjs';
const name = `tricache-${rollout ? 'rollout' : 'recovery'}-${randomUUID()}`;
const image = process.env.TRICACHE_PROBE_IMAGE || `${name}:test`;
const directory = path.resolve('bench/results', rollout ? 'rollout' : 'redis-recovery', name);
await fs.mkdir(directory, { recursive: true });
const report = { createdAt: new Date().toISOString(), name, fault, deadlinesMs: { command: 10000, phase: 30000, build: 300000 },
  cleanupErrors: [], cleanup: [], commands: [], sourceHashes: {} };
const save = async () => {
  await fs.writeFile(path.join(directory, 'report.json.tmp'), JSON.stringify(report, null, 2));
  await fs.rename(path.join(directory, 'report.json.tmp'), path.join(directory, 'report.json'));
};
async function docker(args, timeout = report.deadlinesMs.command) {
  const command = { args, timeoutMs: timeout, startedAt: new Date().toISOString() };
  report.commands.push(command);
  const started = performance.now();
  try {
    const result = await exec('docker', args, { timeout: Math.max(1, Math.ceil(timeout)), maxBuffer: 4 * 1024 * 1024 });
    command.exitCode = 0;
    return result.stdout.trim();
  } catch (error) {
    command.exitCode = error.code;
    command.error = String(error);
    throw error;
  } finally { command.elapsedMs = performance.now() - started; }
}
const owned = [];
let buildAttempted = false, networkAttempted = false, app;
async function waitFor(check, label) {
  report.phase = label;
  await save();
  const end = performance.now() + report.deadlinesMs.phase;
  while (performance.now() < end) {
    if (await check(Math.min(report.deadlinesMs.command, end - performance.now()), end)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out: ${label}`);
}
async function phase(phaseName) {
  await waitFor(async (remaining, end) => {
    if (await docker(['inspect', '--format', '{{.State.Running}}', app], remaining) !== 'true') {
      throw new Error(`Probe exited before phase: ${phaseName}`);
    }
    const remainingMs = Math.max(1, Math.min(report.deadlinesMs.command, end - performance.now()));
    try { await docker(['exec', app, 'test', '-f', `/cache/${phaseName}`], remainingMs); return true; }
    catch { return false; }
  }, phaseName);
}
async function remove(kind, target) {
  try {
    const inspectArgs = kind === 'container' ? ['inspect', target] : [kind, 'inspect', target];
    try { await docker(inspectArgs); }
    catch (error) {
      if (/No such (object|container|network|image)/i.test(error.stderr ?? '')) {
        report.cleanup.push({ kind, target, absent: true });
        return;
      }
      throw error;
    }
    await docker(kind === 'container' ? ['rm', '-f', target] : [kind, 'rm', target]);
    report.cleanup.push({ kind, target, removed: true });
  } catch (error) { report.cleanupErrors.push(`${kind} ${target}: ${error}`); }
}
try {
  await save();
  for (const file of ['src/cache-service.ts', 'src/disk-tier.ts', 'src/types.ts', `bench/compare/${probe}`,
    'bench/compare/probe-replica.mjs', 'bench/compare/Dockerfile', 'package.json',
    'scripts/run-redis-recovery-probes.mjs', 'pnpm-lock.yaml']) {
    report.sourceHashes[file] = createHash('sha256').update(await fs.readFile(file)).digest('hex');
  }
  if (!process.env.TRICACHE_PROBE_IMAGE) {
    buildAttempted = true;
    await docker(['build', '-f', 'bench/compare/Dockerfile', '-t', image, '.'], report.deadlinesMs.build);
  }
  report.imageID = await docker(['image', 'inspect', '--format', '{{.Id}}', image]);
  networkAttempted = true;
  await docker(['network', 'create', '--label', `tricache.probe=${name}`, name]);
  const redis = `${name}-redis`;
  owned.push(redis);
  await docker(['run', '-d', '--name', redis, '--label', `tricache.probe=${name}`, '--network', name, '--network-alias', 'redis',
    '--memory', '128m', '--cpus', '1', 'redis:7-alpine', 'redis-server', '--save', '', '--appendonly', 'no']);
  await waitFor(async remaining => {
    try { return await docker(['exec', redis, 'redis-cli', 'ping'], remaining) === 'PONG'; } catch { return false; }
  }, 'Redis startup');
  report.redisImageID = await docker(['inspect', '--format', '{{.Image}}', redis]);
  report.redisAddress = await docker(['inspect', '--format', `{{(index .NetworkSettings.Networks "${name}").IPAddress}}`, redis]);
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(report.redisAddress)) throw new Error('Missing disposable Redis address');
  app = `${name}-app`;
  owned.push(app);
  await docker(['run', '-d', '--name', app, '--label', `tricache.probe=${name}`, '--network', name, '--user', '1000:1000', '--read-only',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '192m', '--cpus', '1', '--add-host', `redis:${report.redisAddress}`,
    '--tmpfs', '/cache:rw,size=16m,uid=1000,gid=1000,mode=0700', ...(fault ? ['-e', `ROLLOUT_FAULT=${fault}`] : []), image, probe]);
  await phase('primed');
  await docker(['stop', '--time', '1', redis]);
  if (await docker(['inspect', '--format', '{{.State.Running}}', redis]) !== 'false') throw new Error('Redis did not stop');
  report.stoppedObserved = true;
  await docker(['exec', app, 'touch', '/cache/primed-continue']);
  await phase('outage-checked');
  await docker(['start', redis]);
  await waitFor(async remaining => {
    try { return await docker(['exec', redis, 'redis-cli', 'ping'], remaining) === 'PONG'; } catch { return false; }
  }, 'Redis restart');
  report.restartPongObserved = true;
  const restartedAddress = await docker(['inspect', '--format', `{{(index .NetworkSettings.Networks "${name}").IPAddress}}`, redis]);
  if (restartedAddress !== report.redisAddress) throw new Error('Disposable Redis address changed during restart');
  await docker(['exec', app, 'touch', '/cache/outage-checked-continue']);
  const exit = await docker(['wait', app], report.deadlinesMs.phase);
  const logs = await docker(['logs', app]);
  const resultLine = logs.split('\n').find(line => line.startsWith('{'));
  if (resultLine) report.result = JSON.parse(resultLine);
  if (exit !== '0' || !report.result?.passed) throw new Error(`Probe exited ${exit}: ${logs}`);
  console.log(JSON.stringify(report.result));
} catch (error) { report.error = String(error); process.exitCode = 1; console.error(error); }
finally {
  if (app) {
    try {
      const logs = await exec('docker', ['logs', app], { timeout: report.deadlinesMs.command, maxBuffer: 4 * 1024 * 1024 });
      await fs.writeFile(path.join(directory, 'app.log'), logs.stdout + logs.stderr);
      const line = logs.stdout.split('\n').find(value => value.startsWith('{'));
      if (line) report.result = JSON.parse(line);
      report.appState = JSON.parse(await docker(['inspect', '--format', '{{json .State}}', app]));
      if (rollout && report.result) await fs.writeFile(path.join(directory, 'replicas.json'), JSON.stringify(report.result, null, 2));
    } catch (error) { report.evidenceError = String(error); }
  }
  for (const target of owned.reverse()) await remove('container', target);
  if (networkAttempted) await remove('network', name);
  if (buildAttempted) await remove('image', image);
  try {
    report.remainingContainers = await docker(['ps', '-aq', '--filter', `label=tricache.probe=${name}`]);
    report.remainingNetworks = await docker(['network', 'ls', '-q', '--filter', `label=tricache.probe=${name}`]);
    if (report.remainingContainers || report.remainingNetworks) report.cleanupErrors.push('Owned Docker resources remain');
  } catch (error) { report.cleanupErrors.push(String(error)); }
  if (report.cleanupErrors.length || report.evidenceError) process.exitCode = 1;
  report.exitCode = process.exitCode ?? 0;
  await save();
  console.log(`Probe artifacts: ${directory}`);
}
