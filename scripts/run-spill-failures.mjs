import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const exec = promisify(execFile);
const name = `tricache-spill-failure-${randomUUID()}`;
const directory = path.resolve('bench/results/verified-spill-failures', name);
const image = 'redis:7-alpine';
await fs.mkdir(directory, { recursive: true });
const docker = async (...args) => (await exec('docker', args, { timeout: 30000 })).stdout.trim();
const manifest = { contract: 'verified-spill-failure-v1', image, container: name, node: process.version,
  platform: process.platform, createdAt: new Date().toISOString(), memoryBytes: 128 * 1024 * 1024,
  cpus: 1, redisMaxmemory: '48mb', redisPolicy: 'allkeys-lru', persistence: false, cleanup: 'pending' };
const sources = ['scripts/run-spill-failures.mjs', 'vitest.spill-failures.config.ts',
  'tests/integration/verified-spill-failures.test.ts', 'docs/verified-spill-safety.md',
  'src/verified-spill-gate.ts', 'src/cache-service.ts', 'src/disk-tier.ts',
  'src/smart-memory-cache.ts', 'pnpm-lock.yaml'];
manifest.sourceSha256 = Object.fromEntries(await Promise.all(sources.map(async file =>
  [file, createHash('sha256').update(await fs.readFile(file)).digest('hex')])));
let created = false;
try {
  await docker('run', '--detach', '--name', name, '--memory', '128m', '--cpus', '1',
    '--publish', '127.0.0.1::6379', image, 'redis-server', '--save', '', '--appendonly', 'no',
    '--maxmemory', '48mb', '--maxmemory-policy', 'allkeys-lru');
  created = true;
  manifest.imageID = await docker('inspect', '--format', '{{.Image}}', name);
  const address = await docker('port', name, '6379/tcp');
  const match = /^127\.0\.0\.1:(\d+)$/.exec(address);
  if (!match) throw new Error(`Unexpected private Redis binding: ${address}`);
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['node_modules/vitest/vitest.mjs', 'run',
      '--config', 'vitest.spill-failures.config.ts', '--reporter=verbose', '--reporter=json',
      `--outputFile.json=${path.join(directory, 'vitest.json')}`], {
      stdio: 'inherit',
      env: { ...process.env, TEST_SPILL_FAILURE_CONTAINER: name, TEST_SPILL_FAILURE_URL: `redis://${address}`,
        TEST_SPILL_FAILURE_ARTIFACTS: directory },
    });
    child.once('error', reject);
    child.once('exit', code => resolve(code ?? 1));
  });
  manifest.exitCode = code;
  process.exitCode = code;
} catch (error) {
  manifest.error = String(error);
  process.exitCode = 1;
  console.error(error);
} finally {
  if (created) {
    try { await docker('rm', '--force', name); manifest.cleanup = 'removed'; }
    catch (error) { manifest.cleanup = String(error); process.exitCode = 1; }
  } else manifest.cleanup = 'not-created';
  await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`Spill failure artifacts: ${directory}`);
}
