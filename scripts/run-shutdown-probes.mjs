import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
const exec = promisify(execFile);
const docker = async (...args) => (await exec('docker', args, { timeout: 300000, maxBuffer: 4 * 1024 * 1024 })).stdout.trim();
const name = `tricache-shutdown-${randomUUID()}`, image = process.env.TRICACHE_PROBE_IMAGE || `${name}:test`;
const dir = path.resolve('bench/results/shutdown', name);
await fs.mkdir(dir, { recursive: true });
const owned = [], results = [];
let network = false;
try {
  if (!process.env.TRICACHE_PROBE_IMAGE) await docker('build', '-f', 'bench/compare/Dockerfile', '-t', image, '.');
  await docker('network', 'create', name); network = true;
  for (const mode of ['normal', 'deadline', 'redis-down']) {
    let redis;
    if (mode === 'redis-down') {
      redis = await docker('run', '-d', '--network', name, '--network-alias', 'redis',
        '--memory', '128m', '--cpus', '1', 'redis:7-alpine'); owned.push(redis);
    }
    const app = await docker('run', '-d', '--network', name, '--memory', '192m', '--cpus', '1',
      '--tmpfs', '/cache:rw,size=16m', '-e', `SHUTDOWN_MODE=${mode}`, image, 'shutdown-probe.mjs');
    owned.push(app);
    const deadline = Date.now() + 30000;
    while (!(await docker('logs', app)).includes('SHUTDOWN_PROBE_READY')) {
      if (Date.now() >= deadline || await docker('inspect', '--format', '{{.State.Running}}', app) !== 'true') {
        throw new Error(`Probe failed to become ready: ${await docker('logs', app)}`);
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (redis) await docker('stop', '--time', '1', redis);
    await docker('kill', '--signal', 'TERM', app);
    const exit = await exec('docker', ['wait', app], { timeout: 30000 });
    const logs = await docker('logs', app);
    await fs.writeFile(path.join(dir, `${mode}.log`), logs);
    if (exit.stdout.trim() !== '0') throw new Error(`${mode} failed: ${logs}`);
    const result = JSON.parse(logs.split('\n').find(line => line.startsWith('{') && line.includes('"passed"')));
    results.push(result); console.log(JSON.stringify(result));
  }
} catch (error) { process.exitCode = 1; console.error(error); }
finally {
  const cleanupErrors = [];
  for (const id of owned) try { await docker('rm', '-f', id); } catch (error) { cleanupErrors.push(String(error)); }
  if (network) try { await docker('network', 'rm', name); } catch (error) { cleanupErrors.push(String(error)); }
  let imageID;
  try {
    imageID = await docker('image', 'inspect', '--format', '{{.Id}}', image);
    if (!process.env.TRICACHE_PROBE_IMAGE) await docker('image', 'rm', image);
  }
  catch (error) { cleanupErrors.push(String(error)); }
  if (cleanupErrors.length) process.exitCode = 1;
  await fs.writeFile(path.join(dir, 'report.json'), JSON.stringify({ imageID, results, cleanupErrors, exitCode: process.exitCode ?? 0 }, null, 2));
  console.log(`Shutdown artifacts: ${dir}`);
}
