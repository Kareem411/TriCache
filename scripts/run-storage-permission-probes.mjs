import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
const exec = promisify(execFile);
const docker = async (...args) => (await exec('docker', args, { timeout: 300000, maxBuffer: 4 * 1024 * 1024 })).stdout.trim();
const name = `tricache-storage-${randomUUID()}`, image = process.env.TRICACHE_PROBE_IMAGE || `${name}:test`;
const directory = path.resolve('bench/results/storage-permissions', name);
await fs.mkdir(directory, { recursive: true });
const report = { createdAt: new Date().toISOString(), results: [], cleanupErrors: [], sourceHashes: {} };
for (const file of ['src/disk-tier.ts', 'bench/compare/storage-permission-probe.mjs', 'scripts/run-storage-permission-probes.mjs', 'pnpm-lock.yaml']) {
  report.sourceHashes[file] = createHash('sha256').update(await fs.readFile(file)).digest('hex');
}
const owned = [];
let built = false;
try {
  if (!process.env.TRICACHE_PROBE_IMAGE) {
    await docker('build', '-f', 'bench/compare/Dockerfile', '-t', image, '.'); built = true;
  }
  report.imageID = await docker('image', 'inspect', '--format', '{{.Id}}', image);
  for (const mode of ['sqlite', 'file-only']) {
    const id = await docker('run', '-d', '--network', 'none', '--user', '1000:1000',
      '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--memory', '192m', '--memory-swap', '192m', '--cpus', '1',
      '--tmpfs', '/cache:rw,size=16m,uid=1000,gid=1000,mode=0700',
      '-e', `STORAGE_INDEX=${mode}`, image, 'storage-permission-probe.mjs');
    owned.push(id);
    const exit = await exec('docker', ['wait', id], { timeout: 30000 });
    const logs = await exec('docker', ['logs', id], { timeout: 10000 });
    await fs.writeFile(path.join(directory, `${mode}.log`), logs.stdout + logs.stderr);
    if (exit.stdout.trim() !== '0') throw new Error(`${mode} failed: ${logs.stdout}${logs.stderr}`);
    const result = JSON.parse(logs.stdout.trim().split('\n').find(line => line.startsWith('{')));
    if (!result.passed) throw new Error('Missing successful assertion result');
    report.results.push(result); console.log(JSON.stringify(result));
  }
} catch (error) { report.error = String(error); process.exitCode = 1; console.error(error); }
finally {
  for (const id of owned) try { await docker('rm', '-f', id); } catch (error) { report.cleanupErrors.push(String(error)); }
  if (built) try { await docker('image', 'rm', image); } catch (error) { report.cleanupErrors.push(String(error)); }
  if (report.cleanupErrors.length) process.exitCode = 1;
  report.exitCode = process.exitCode ?? 0;
  await fs.writeFile(path.join(directory, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`Storage permission artifacts: ${directory}`);
}
