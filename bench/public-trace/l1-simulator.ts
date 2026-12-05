import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const simulatorPolicies = ['sieve', 's3fifo'] as const;
export const recipeFiles = ['Dockerfile', 'Dockerfile.dockerignore', 'adapter/main.c', 'adapter/check-removals.c', 'adapter/libcachesim-removals.patch'];

export function simulatorImage(root: string) {
  const recipe = createHash('sha256');
  for (const file of recipeFiles) recipe.update(readFileSync(new URL(file, import.meta.url)));
  const digest = recipe.digest('hex');
  const tag = `tricache-public-trace:${digest.slice(0, 16)}`;
  const inspect = () => execFileSync('docker', ['image', 'inspect', '--format', '{{json .}}', tag],
    { cwd: root, encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] });
  let raw: string;
  try { raw = inspect(); } catch {
    execFileSync('docker', ['build', '--file', 'bench/public-trace/Dockerfile', '--label', `tricache.trace.recipe=${digest}`, '--tag', tag, '.'],
      { cwd: root, stdio: 'inherit', timeout: 600_000 });
    raw = inspect();
  }
  const info = JSON.parse(raw) as { Id: string; Config: { Labels: Record<string, string> } };
  if (info.Config.Labels?.['tricache.trace.recipe'] !== digest) throw new Error('Simulator Docker recipe label differs');
  return info.Id;
}

export function runSimulatorReference(root: string, directory: string, projection: string, image: string,
  algorithm: typeof simulatorPolicies[number], capacityBytes: number) {
  const child = spawnSync('docker', ['run', '--rm', '--network=none', '--memory=1536m', '--memory-swap=1536m', '--cpus=1',
    '--mount', `type=bind,source=${directory},target=/trace,readonly`, image, `/trace/${projection}.csv`, algorithm, String(capacityBytes)],
  { cwd: root, encoding: 'utf8', timeout: 60_000 });
  const label = `${projection}-${algorithm}-${capacityBytes}`;
  const raw = child.stdout ?? '';
  writeFileSync(path.join(directory, `${label}.log`), raw + (child.stderr ?? ''), { flag: 'wx' });
  if (child.error || child.status !== 0) throw new Error(`${label} failed (${child.error?.message ?? child.status})`);
  const prefix = 'PUBLIC_TRACE_RESULT ';
  const lines = raw.split(/\r?\n/).filter(line => line.startsWith(prefix));
  if (lines.length !== 1) throw new Error(`${label} produced ${lines.length} results`);
  const result = JSON.parse(lines[0].slice(prefix.length)) as {
    capacityBytes: number; reads: number; misses: number; readBytes: number; missBytes: number; events: number;
  };
  if (result.capacityBytes !== capacityBytes) throw new Error(`${label} capacity mismatch`);
  return { algorithm, ...result };
}
