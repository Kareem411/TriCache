import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export async function writeReport(file, report) {
  const temporary = `${file}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(report, null, 2));
  await fs.rename(temporary, file);
}

export async function hashes(directory) {
  const files = {};
  async function visit(current, relative = '') {
    for (const entry of (await fs.readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) await visit(file, name);
      else if (entry.isFile()) {
        const data = await fs.readFile(file);
        files[name] = { sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length };
      } else throw new Error(`Unexpected link in artifact: ${file}`);
    }
  }
  await visit(directory);
  return files;
}

export function pnpm(args) {
  // Only fixed command tokens are accepted by the Windows command shim.
  if (args.some(argument => !/^[a-zA-Z0-9:._=/-]+$/.test(argument))) throw new Error('Unsafe pnpm argument');
  return process.platform === 'win32'
    ? [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `pnpm ${args.join(' ')}`]]
    : ['pnpm', args];
}

// Persist a command's partial log even on timeout. Killing the process tree also
// covers test workers and a package-manager shim that outlives its caller.
export async function command(program, args, { cwd = root, env = process.env, timeoutMs = 300000, log } = {}) {
  const result = { program, args, cwd, startedAt: new Date().toISOString(), timeoutMs, log };
  const started = performance.now();
  const handle = log ? await fs.open(log, 'w') : null;
  let writes = Promise.resolve(), timer;
  try {
    await new Promise(resolve => {
      const child = spawn(program, args, { cwd, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
      const record = data => { if (handle) writes = writes.then(() => handle.write(data)).then(() => {}); };
      child.stdout.on('data', record);
      child.stderr.on('data', record);
      child.on('error', error => { result.error = String(error); });
      timer = setTimeout(() => {
        result.timedOut = true;
        if (!child.pid) return;
        if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], () => {});
        else { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ } }
      }, timeoutMs);
      child.on('close', (code, signal) => { result.exitCode = code; result.signal = signal; resolve(); });
    });
    result.passed = result.exitCode === 0 && !result.timedOut && !result.error;
  } finally {
    clearTimeout(timer);
    await writes;
    await handle?.close();
    result.elapsedMs = performance.now() - started;
  }
  return result;
}

export async function checkCandidate(directory) {
  await fs.mkdir(directory, { recursive: true });
  const report = { createdAt: new Date().toISOString(), node: process.version, platform: process.platform, arch: process.arch,
    liveRedisRequired: process.env.TEST_REDIS_REQUIRED === '1', commands: [] };
  const save = () => writeReport(path.join(directory, 'report.json'), report);
  async function run(label, program, args, timeoutMs) {
    const result = await command(program, args, { timeoutMs, log: path.join(directory, `${label}.log`),
      env: { ...process.env, CI: 'true', FORCE_COLOR: '0', NO_COLOR: '1' } });
    report.commands.push({ label, ...result });
    await save();
    console.log(`${label}: ${result.passed ? 'PASS' : 'FAIL'} (${Math.round(result.elapsedMs)} ms)`);
    return result.passed;
  }
  for (const script of ['typecheck:all', 'lint', 'lint:bench', 'check:rehearsal-runner']) {
    await run(script.replaceAll(':', '-'), ...pnpm(['run', script]));
  }
  const unit = await run('unit', ...pnpm(['run', 'test', '--reporter=dot']));
  if (unit) await run('test-badge', process.execPath, ['scripts/check-test-badge.mjs', path.join(directory, 'unit.log')]);
  if (report.liveRedisRequired) await run('live-redis', ...pnpm(['run', 'test:integration', '--reporter=dot']));
  if (await run('build', ...pnpm(['run', 'build']))) {
    report.compiledFiles = await hashes(path.join(root, 'dist'));
    await run('origin-capacity-stress', process.execPath, ['--expose-gc', 'scripts/check-origin-capacity-stress.mjs']);
    for (const script of ['check:package', 'check:production-start', 'check:spill-crash', 'check:m3-rehearsal']) {
      await run(script.replaceAll(':', '-'), ...pnpm(['run', script]));
    }
  }
  await run('docs', ...pnpm(['run', 'docs:build']));
  report.passed = report.liveRedisRequired && report.commands.every(result => result.passed) && !!report.compiledFiles;
  await save();
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await checkCandidate(path.resolve(process.argv[2] || 'bench/results/candidate-checks'));
  if (!report.passed) process.exitCode = 1;
}
