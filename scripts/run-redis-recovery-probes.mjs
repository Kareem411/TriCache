import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
const exec = promisify(execFile);
const docker = async (...args) => (await exec('docker', args, { timeout: 300000, maxBuffer: 4 * 1024 * 1024 })).stdout.trim();
const name = `tricache-recovery-${randomUUID()}`, image = `${name}:test`;
const directory = path.resolve('bench/results/redis-recovery', name);
await fs.mkdir(directory, { recursive: true });
const report = { createdAt: new Date().toISOString(), cleanupErrors: [], sourceHashes: {} };
for (const file of ['src/cache-service.ts', 'src/disk-tier.ts', 'bench/compare/redis-recovery-probe.mjs', 'scripts/run-redis-recovery-probes.mjs', 'pnpm-lock.yaml']) {
  report.sourceHashes[file] = createHash('sha256').update(await fs.readFile(file)).digest('hex');
}
const owned = [];
let built = false, network = false, app;
async function waitFor(check, label) {
  const end = Date.now() + 30000;
  while (!await check()) {
    if (Date.now() > end) throw new Error(`Timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}
async function phase(name) {
  await waitFor(async () => {
    if (await docker('inspect', '--format', '{{.State.Running}}', app) !== 'true') throw new Error('Probe exited before phase');
    try { await docker('exec', app, 'test', '-f', `/cache/${name}`); return true; } catch { return false; }
  }, name);
}
try {
  await docker('build', '-f', 'bench/compare/Dockerfile', '-t', image, '.'); built = true;
  report.imageID = await docker('image', 'inspect', '--format', '{{.Id}}', image);
  await docker('network', 'create', name); network = true;
  const redis = await docker('run', '-d', '--network', name, '--network-alias', 'redis',
    '--memory', '128m', '--cpus', '1', 'redis:7-alpine', 'redis-server', '--save', '', '--appendonly', 'no');
  owned.push(redis);
  await waitFor(async () => { try { return await docker('exec', redis, 'redis-cli', 'ping') === 'PONG'; } catch { return false; } }, 'Redis startup');
  report.redisImageID = await docker('inspect', '--format', '{{.Image}}', redis);
  app = await docker('run', '-d', '--network', name, '--user', '1000:1000', '--read-only',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '192m', '--cpus', '1',
    '--tmpfs', '/cache:rw,size=16m,uid=1000,gid=1000,mode=0700', image, 'redis-recovery-probe.mjs');
  owned.push(app);
  await phase('primed');
  await docker('stop', '--time', '1', redis);
  if (await docker('inspect', '--format', '{{.State.Running}}', redis) !== 'false') throw new Error('Redis did not stop');
  report.stoppedObserved = true;
  await docker('exec', app, 'touch', '/cache/primed-continue');
  await phase('outage-checked');
  await docker('start', redis);
  await waitFor(async () => { try { return await docker('exec', redis, 'redis-cli', 'ping') === 'PONG'; } catch { return false; } }, 'Redis restart');
  report.restartPongObserved = true;
  await docker('exec', app, 'touch', '/cache/outage-checked-continue');
  const exit = await exec('docker', ['wait', app], { timeout: 30000 });
  const logs = await exec('docker', ['logs', app]);
  if (exit.stdout.trim() !== '0') throw new Error(`Probe exited ${exit.stdout.trim()}: ${logs.stdout}${logs.stderr}`);
  const resultLine = logs.stdout.trim().split('\n').find(line => line.startsWith('{'));
  if (!resultLine) throw new Error(`Probe emitted no result: ${logs.stdout}${logs.stderr}`);
  report.result = JSON.parse(resultLine);
  if (!report.result.passed) throw new Error(`Probe failed: ${logs.stdout}${logs.stderr}`);
  console.log(JSON.stringify(report.result));
} catch (error) { report.error = String(error); process.exitCode = 1; console.error(error); }
finally {
  if (app) {
    try { const logs = await exec('docker', ['logs', app]); await fs.writeFile(path.join(directory, 'app.log'), logs.stdout + logs.stderr); }
    catch (error) { report.cleanupErrors.push(String(error)); }
  }
  for (const id of owned) try { await docker('rm', '-f', id); } catch (error) { report.cleanupErrors.push(String(error)); }
  if (network) try { await docker('network', 'rm', name); } catch (error) { report.cleanupErrors.push(String(error)); }
  if (built) try { await docker('image', 'rm', image); } catch (error) { report.cleanupErrors.push(String(error)); }
  if (report.cleanupErrors.length) process.exitCode = 1;
  report.exitCode = process.exitCode ?? 0;
  await fs.writeFile(path.join(directory, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`Redis recovery artifacts: ${directory}`);
}
