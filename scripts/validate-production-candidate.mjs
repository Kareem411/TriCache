#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { root, hashes, command, pnpm, writeReport } from './candidate-checks.mjs';

const args = process.argv.slice(2);
const outputIndex = args.indexOf('--output'), stageIndex = args.indexOf('--stage');
if (outputIndex < 0 || !args[outputIndex + 1]) throw new Error('Usage: node scripts/validate-production-candidate.mjs --output <new external directory> [--stage all|freeze|local|linux|containers]');
const directory = path.resolve(args[outputIndex + 1]);
const stage = stageIndex < 0 ? 'all' : args[stageIndex + 1];
if (!['all', 'freeze', 'local', 'linux', 'containers'].includes(stage)) throw new Error(`Unknown stage: ${stage}`);
const relative = path.relative(root, directory);
if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
  throw new Error('The candidate must be outside the working tree');
}
const source = path.join(directory, 'source');
const manifestFile = path.join(directory, 'manifest.json');
let manifest;
try { manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const save = () => writeReport(manifestFile, manifest);
const git = (...gitArgs) => execFileSync('git', gitArgs, { cwd: root, maxBuffer: 128 * 1024 * 1024 });
if (!manifest) {
  // Refuse to merge with an earlier snapshot or overwrite someone else's files.
  await fs.mkdir(directory);
  await fs.mkdir(source);
  const files = {};
  const names = [...new Set(git('ls-files', '--cached', '--others', '--exclude-standard', '-z').toString().split('\0').filter(Boolean))].sort();
  for (const name of names) {
    const file = path.join(root, name);
    let data;
    try { data = await fs.readFile(file); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    const target = path.join(source, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, data);
    files[name] = { sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length };
  }
  await fs.writeFile(path.join(directory, 'starting.diff'), git('diff', '--binary', 'HEAD'));
  await fs.writeFile(path.join(directory, 'refs.txt'), git('show-ref'));
  await fs.writeFile(path.join(directory, 'status.txt'), git('status', '--short', '--branch'));
  manifest = { schemaVersion: 1, id: randomUUID(), createdAt: new Date().toISOString(), originalRoot: root,
    branch: git('branch', '--show-current').toString().trim(), head: git('rev-parse', 'HEAD').toString().trim(),
    sourceFingerprint: createHash('sha256').update(JSON.stringify(files)).digest('hex'), sourceFiles: files,
    toolchain: { node: process.version, platform: process.platform, arch: process.arch }, stages: {}, commands: [], cleanup: [], cleanupErrors: [] };
  await save();
}
async function verifySource() {
  for (const [name, expected] of Object.entries(manifest.sourceFiles)) {
    const data = await fs.readFile(path.join(source, name));
    if (createHash('sha256').update(data).digest('hex') !== expected.sha256) throw new Error(`Frozen source changed: ${name}`);
  }
}
await verifySource();
for (const file of ['scripts/validate-production-candidate.mjs', 'scripts/candidate-checks.mjs']) {
  const actual = createHash('sha256').update(await fs.readFile(path.join(root, file))).digest('hex');
  if (actual !== manifest.sourceFiles[file]?.sha256) throw new Error(`Validation runner changed; resume using ${path.join(source, file)}`);
}
async function run(label, program, argv, { env = process.env, timeoutMs = 300000, required = true, cwd = source } = {}) {
  const result = await command(program, argv, { cwd, env, timeoutMs, log: path.join(directory, `${label}.log`) });
  manifest.commands.push({ label, ...result });
  await save();
  console.log(`${label}: ${result.passed ? 'PASS' : 'FAIL'}`);
  if (required && !result.passed) throw new Error(`${label} failed; see ${result.log}`);
  return result;
}
async function capture(label, program, argv) {
  await run(label, program, argv, { required: false, timeoutMs: 15000 });
  return (await fs.readFile(path.join(directory, `${label}.log`), 'utf8')).trim();
}
const owned = [], images = [], networks = [];
async function startRedis(label, publish) {
  const name = `tricache-candidate-${manifest.id}-${label}`;
  networks.push(name);
  await run(`${label}-network`, 'docker', ['network', 'create', name]);
  owned.push(`${name}-redis`);
  await run(`${label}-redis`, 'docker', ['run', '-d', '--name', `${name}-redis`, '--network', name, '--network-alias', 'redis',
    ...(publish ? ['-p', '127.0.0.1::6379'] : []), '--memory', '128m', '--cpus', '1', 'redis:7-alpine']);
  // PING is independently bounded; readiness cannot extend this deadline.
  const deadline = performance.now() + 30000;
  while (true) {
    const check = await command('docker', ['exec', `${name}-redis`, 'redis-cli', 'ping'], { cwd: source, timeoutMs: 5000 });
    if (check.passed) break;
    if (performance.now() >= deadline) throw new Error('Candidate Redis did not become ready');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  manifest[`${label}RedisImageID`] = await capture(`${label}-redis-image`, 'docker', ['inspect', '--format', '{{.Image}}', `${name}-redis`]);
  return name;
}
async function executeStage(label, action) {
  if (manifest.stages[label]) throw new Error(`Stage ${label} already recorded; preserve it and use a new snapshot for another attempt`);
  manifest.stages[label] = { startedAt: new Date().toISOString(), passed: false };
  await save();
  try { await action(); manifest.stages[label].passed = true; }
  catch (error) { manifest.stages[label].error = String(error); process.exitCode = 1; }
  manifest.stages[label].finishedAt = new Date().toISOString();
  await save();
}
try {
  if (!manifest.toolchain.pnpm) {
    manifest.toolchain.pnpm = await capture('pnpm-version', ...pnpm(['--version']));
    manifest.toolchain.docker = await capture('docker-version', 'docker', ['version', '--format', '{{json .}}']);
  }
  if (stage === 'all' || stage === 'local') await executeStage('local', async () => {
    await run('install', ...pnpm(['install', '--frozen-lockfile', '--ignore-scripts']));
    const network = await startRedis('local', true);
    const port = await capture('local-redis-port', 'docker', ['port', `${network}-redis`, '6379/tcp']);
    const checkDirectory = path.join(directory, 'local-checks');
    const result = await run('local-checks', process.execPath, ['scripts/candidate-checks.mjs', checkDirectory], {
      env: { ...process.env, TEST_REDIS_REQUIRED: '1', TEST_REDIS_URL: `redis://${port}`, CI: 'true' }, timeoutMs: 900000, required: false });
    manifest.localChecks = JSON.parse(await fs.readFile(path.join(checkDirectory, 'report.json'), 'utf8'));
    if (!result.passed || !manifest.localChecks.passed) throw new Error('Local candidate checks failed');
  });
  if (stage === 'all' || stage === 'linux') await executeStage('linux', async () => {
    const image = `tricache-candidate:${manifest.id}`;
    images.push(image);
    await run('linux-build', 'docker', ['build', '-f', 'bench/validation/Dockerfile', '-t', image, '.'], { timeoutMs: 600000 });
    manifest.linuxImageID = await capture('linux-image', 'docker', ['image', 'inspect', '--format', '{{.Id}}', image]);
    const network = await startRedis('linux', false), container = `${network}-checks`;
    owned.push(container);
    const result = await run('linux-checks', 'docker', ['run', '--name', container, '--network', network,
      '--memory', '4g', '--cpus', '2', '-e', 'TEST_REDIS_REQUIRED=1', '-e', 'TEST_REDIS_URL=redis://redis:6379', image], { timeoutMs: 900000, required: false });
    await run('linux-copy-checks', 'docker', ['cp', `${container}:/workspace/bench/results/candidate-checks`, path.join(directory, 'linux-checks')]);
    manifest.linuxChecks = JSON.parse(await fs.readFile(path.join(directory, 'linux-checks', 'report.json'), 'utf8'));
    const linuxDist = path.join(directory, 'linux-dist');
    await run('linux-copy-dist', 'docker', ['cp', `${container}:/workspace/dist`, linuxDist]);
    manifest.linuxCompiledFiles = await hashes(linuxDist);
    if (!result.passed || !manifest.linuxChecks.passed) throw new Error('Linux candidate checks failed');
  });
  if (stage === 'all' || stage === 'containers') await executeStage('containers', async () => {
    const compiled = await hashes(path.join(source, 'dist'));
    if (JSON.stringify(compiled) !== JSON.stringify(manifest.localChecks?.compiledFiles)) throw new Error('Container probes require the recorded local build');
    const image = `tricache-candidate-probe:${manifest.id}`;
    images.push(image);
    await run('probe-image-build', 'docker', ['build', '-f', 'bench/compare/Dockerfile', '-t', image, '.']);
    manifest.probeImageID = await capture('probe-image', 'docker', ['image', 'inspect', '--format', '{{.Id}}', image]);
    const outcomes = [];
    for (const [label, script, argv, fault] of [
      ['shutdown', 'scripts/run-shutdown-probes.mjs', []],
      ['storage', 'scripts/run-storage-permission-probes.mjs', []],
      ['recovery', 'scripts/run-redis-recovery-probes.mjs', []],
      ['production-service', 'scripts/check-production-service.mjs', []],
      ['rollout', 'scripts/run-redis-recovery-probes.mjs', ['--rollout']],
      ...['startup-crash', 'startup-stall', 'reply-crash', 'reply-stall', 'exit-stall'].map(fault => [`rollout-${fault}`, 'scripts/run-redis-recovery-probes.mjs', ['--rollout'], fault]),
    ]) {
      const result = await run(label, process.execPath, [script, ...argv], {
        env: { ...process.env, TRICACHE_PROBE_IMAGE: image, ...(fault ? { ROLLOUT_FAULT: fault } : {}) }, required: false, timeoutMs: 180000 });
      const output = await fs.readFile(result.log, 'utf8');
      const match = output.match(/(?:Probe|Shutdown|Storage permission|Service example) artifacts: (.+)/);
      const probeReport = match ? JSON.parse(await fs.readFile(path.join(match[1].trim(), 'report.json'), 'utf8')) : null;
      const expectedErrors = { 'startup-crash': /disconnected|exited/, 'startup-stall': /startup timed out/,
        'reply-crash': /disconnected|exited/, 'reply-stall': /reply timed out/, 'exit-stall': /exit timed out/ };
      const replicaResult = probeReport?.result;
      const expectedFaultObserved = !fault || (expectedErrors[fault].test(replicaResult?.error ?? '') &&
        (!fault.endsWith('-crash') || replicaResult?.cleanup?.some(exit => exit.code === (fault === 'startup-crash' ? 23 : 24))));
      const passed = fault ? result.exitCode === 1 && !result.timedOut && expectedFaultObserved && !!probeReport?.error && probeReport.result?.passed === false &&
        probeReport.cleanupErrors.length === 0 && probeReport.remainingContainers === '' && probeReport.remainingNetworks === '' &&
        probeReport.result.cleanup.length > 0 && probeReport.result.cleanupErrors.length === 0 : result.passed;
      outcomes.push({ label, fault, expectedFaultObserved, passed, report: probeReport });
    }
    manifest.containerChecks = outcomes;
    manifest.probeReportFiles = {};
    for (const folder of ['shutdown', 'storage-permissions', 'redis-recovery', 'rollout', 'production-service']) {
      manifest.probeReportFiles[folder] = await hashes(path.join(source, 'bench/results', folder));
    }
    const prom = await run('prometheus', process.execPath, ['scripts/check-service-observability.mjs', '--output', path.join(directory, 'prometheus')], { required: false });
    if (!outcomes.every(outcome => outcome.passed) || !prom.passed) throw new Error('Container validation failed');
  });
} catch (error) { manifest.error = String(error); process.exitCode = 1; }
finally {
  for (const [kind, targets] of [['container', owned], ['network', networks], ['image', images]]) {
    for (const target of targets.reverse()) {
      const args = kind === 'container' ? ['rm', '-f', target] : [kind, 'rm', target];
      const result = await run(`cleanup-${target.replaceAll(':', '-')}`, 'docker', args, { required: false, timeoutMs: 15000 });
      manifest.cleanup.push({ kind, target, passed: result.passed });
      if (!result.passed) manifest.cleanupErrors.push(`${kind}: ${target}`);
    }
  }
  await verifySource();
  manifest.passed = ['local', 'linux', 'containers'].every(label => manifest.stages[label]?.passed) && manifest.cleanupErrors.length === 0;
  if (manifest.cleanupErrors.length) process.exitCode = 1;
  await save();
  console.log(`Candidate manifest: ${manifestFile}`);
}
