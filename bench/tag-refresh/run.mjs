import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const args = process.argv.slice(2);
assert.ok(args.length === 4 || args.length === 5, 'Expected --control <index.js> --candidate <index.js> [--native-driver]');
assert.equal(args[0], '--control');
assert.equal(args[2], '--candidate');
if (args.length === 5) assert.equal(args[4], '--native-driver');
const driverMode = args.length === 5 ? 'native' : 'injected';
const implementations = { control: path.resolve(args[1]), candidate: path.resolve(args[3]) };
const id = randomUUID(), directory = path.join(root, 'bench/results/tag-refresh', id);
mkdirSync(directory, { recursive: true });
const sha = data => createHash('sha256').update(data).digest('hex');
const compiledHashes = file => {
  const folder = path.dirname(file);
  return Object.fromEntries(readdirSync(folder, { recursive: true }).filter(name => name.endsWith('.js'))
    .sort().map(name => [name.replaceAll('\\', '/'), sha(readFileSync(path.join(folder, name)))]));
};
const hashes = Object.fromEntries(Object.entries(implementations).map(([label, file]) => [label, compiledHashes(file)]));
const protocol = readFileSync(new URL(driverMode === 'native' ? 'NATIVE-PROTOCOL.md' : 'PROTOCOL.md', import.meta.url));
const image = 'redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe';
const modes = ['shared-refresh', 'shared-zero-ttl', 'distinct-refresh', 'cached-tags'];
const plan = { id, createdAt: new Date().toISOString(), implementations, hashes, protocolSha256: sha(protocol), driverMode, image,
  modes, repetitions: 3, node: process.version, platform: `${process.platform}/${process.arch}`, cpu: os.cpus()[0]?.model,
  workerSha256: sha(readFileSync(new URL('worker.mjs', import.meta.url))), runnerSha256: sha(readFileSync(fileURLToPath(import.meta.url))) };
writeFileSync(path.join(directory, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`, { flag: 'wx' });
writeFileSync(path.join(directory, 'protocol.md'), protocol, { flag: 'wx' });
console.log(`Tag refresh artifacts at ${directory}`);
const name = `tricache-tag-refresh-${id}`;
const docker = command => execFileSync('docker', command, { encoding: 'utf8', timeout: 60_000 }).trim();
const results = [], errors = [];
let created = false;
try {
  docker(['run', '-d', '--name', name, '--memory=128m', '--cpus=1', '--publish', '127.0.0.1::6379', image,
    'redis-server', '--save', '', '--appendonly', 'no']);
  created = true;
  const endpoint = docker(['port', name, '6379/tcp']);
  assert.match(endpoint, /^127\.0\.0\.1:\d+$/);
  const redisUrl = `redis://${endpoint}`;
  for (const mode of modes) for (let repetition = 0; repetition < 3; repetition++) {
    const order = repetition === 1 ? ['candidate', 'control'] : ['control', 'candidate'];
    for (const label of order) {
      const child = spawnSync(process.execPath, ['--max-old-space-size=96', fileURLToPath(new URL('worker.mjs', import.meta.url)),
        implementations[label], redisUrl, mode, String(repetition), driverMode], { cwd: root, encoding: 'utf8', timeout: 60_000 });
      writeFileSync(path.join(directory, `${mode}-${repetition}-${label}.log`), (child.stdout ?? '') + (child.stderr ?? ''), { flag: 'wx' });
      if (child.error || child.status !== 0) {
        errors.push(`${mode}/${repetition}/${label}: ${child.error?.message ?? child.status}`);
        continue;
      }
      results.push({ label, ...JSON.parse(child.stdout) });
    }
    console.log(`${mode}/${repetition} complete`);
  }
} catch (error) { errors.push(String(error)); }
finally {
  if (created) try { docker(['rm', '--force', name]); } catch (error) { errors.push(`Cleanup: ${String(error)}`); }
}
for (const [label, file] of Object.entries(implementations)) assert.deepEqual(compiledHashes(file), hashes[label], 'Compiled implementation changed during replay');
const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
const screen = modes.map(mode => {
  const controls = results.filter(row => row.mode === mode && row.label === 'control');
  const candidates = results.filter(row => row.mode === mode && row.label === 'candidate');
  if (controls.length !== 3 || candidates.length !== 3) return { mode, passed: false, reason: 'Incomplete matrix' };
  const paired = controls.map(control => ({ control, candidate: candidates.find(row => row.repetition === control.repetition) }));
  const stats = rows => ({ cpuMs: median(rows.map(row => row.cpuMs)), rss: median(rows.map(row => row.memoryPeak.rss)),
    p99Ms: median(rows.map(row => row.p99Ms)) });
  const control = stats(controls), candidate = stats(candidates);
  const shared = mode === 'shared-refresh';
  const checks = {
    accounting: paired.every(pair => shared ? pair.candidate.getCalls === 200 && pair.control.getCalls === 12_800 &&
      pair.candidate.getCalls <= pair.control.getCalls * 0.05 : mode === 'cached-tags' ?
        pair.candidate.getCalls === 0 && pair.control.getCalls === 0 : pair.candidate.getCalls === 12_800 && pair.control.getCalls === 12_800),
    correct: [...controls, ...candidates].every(row => row.requests === 12_800 && row.originCalls === 0),
    cpu: candidate.cpuMs - control.cpuMs <= Math.max(control.cpuMs * 0.10, 50),
    rss: candidate.rss - control.rss <= Math.max(control.rss * 0.10, 8 * 1024 ** 2),
    p99: candidate.p99Ms - control.p99Ms <= Math.max(control.p99Ms * 0.05, 2),
  };
  return { mode, control, candidate, checks, passed: Object.values(checks).every(Boolean) };
});
writeFileSync(path.join(directory, 'report.json'), `${JSON.stringify({ plan, results, errors, screen }, null, 2)}\n`, { flag: 'wx' });
if (errors.length) throw new Error(errors.join('\n'));
console.log(JSON.stringify(screen, null, 2));
