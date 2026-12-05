import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { hashes, writeReport } from './candidate-checks.mjs';

const options = {};
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index].replace(/^--/, '');
  if (!['baseline', 'candidate', 'm3', 'observability', 'output'].includes(key) || options[key] || !process.argv[index + 1]) throw new Error('Use --baseline <manifest> --candidate <manifest> --m3 <report> --observability <report> --output <new-directory>');
  options[key] = path.resolve(process.argv[index + 1]);
}
if (['baseline', 'candidate', 'm3', 'observability', 'output'].some(key => !options[key])) throw new Error('Every evidence path and a fresh output directory are required');
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const baseline = await read(options.baseline), candidate = await read(options.candidate);
const m3 = await read(options.m3), observability = await read(options.observability);
assert.equal(baseline.passed, true, 'Starting candidate must have a passing frozen manifest');
assert.equal(candidate.passed, true, 'Changed candidate must have a passing frozen manifest');
assert.equal(m3.localAcceptancePassed, true, 'Local M3 evidence is required');
assert.equal(observability.passed, true, 'Automated observability evidence is required');
for (const manifestPath of [options.baseline, options.candidate]) {
  const frozen = path.dirname(manifestPath), relative = path.relative(frozen, options.output);
  if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) throw new Error('Comparison output must be outside the frozen evidence directories');
}
await fs.mkdir(path.dirname(options.output), { recursive: true }); await fs.mkdir(options.output);
const report = { createdAt: new Date().toISOString(), scope: 'local synthetic M5 preparation', passed: false, milestoneAccepted: false,
  externalGates: { stagingQualification: 'pending', independentOperatorExercise: 'pending', independentPilot: 'pending' },
  inputs: options, provenance: {}, runs: [], trials: [], cleanupErrors: [] };
report.controller = { node: process.version, sha256: createHash('sha256').update(await fs.readFile(fileURLToPath(import.meta.url))).digest('hex') };
const save = () => writeReport(path.join(options.output, 'report.json'), report);
const exec = promisify(execFile), ownedImages = new Set();
const commonSource = path.join(path.dirname(options.candidate), 'source');
async function verifyManifest(manifest, manifestFile) {
  const source = path.join(path.dirname(manifestFile), 'source');
  for (const [file, expected] of Object.entries(manifest.sourceFiles)) {
    const data = await fs.readFile(path.join(source, file));
    assert.equal(createHash('sha256').update(data).digest('hex'), expected.sha256, `Frozen source changed: ${file}`);
  }
  assert.deepEqual(await hashes(path.join(source, 'dist')), manifest.localChecks.compiledFiles, 'Compiled candidate differs from its validation record');
  return source;
}
async function workspace(label, manifest, manifestFile) {
  const source = await verifyManifest(manifest, manifestFile);
  const destination = path.join(options.output, label); await fs.mkdir(destination);
  for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.dockerignore']) await fs.copyFile(path.join(commonSource, file), path.join(destination, file));
  await fs.mkdir(path.join(destination, 'bench'));
  await fs.cp(path.join(commonSource, 'bench/compare'), path.join(destination, 'bench/compare'), { recursive: true,
    filter: file => !file.split(path.sep).includes('node_modules') });
  await fs.cp(path.join(source, 'dist'), path.join(destination, 'dist'), { recursive: true });
  const runner = await import(pathToFileURL(path.join(destination, 'bench/compare/runner.ts')).href);
  const fingerprint = runner.runtimeFingerprint();
  report.provenance[label] = { manifestFile, manifestSha256: createHash('sha256').update(await fs.readFile(manifestFile)).digest('hex'),
    librarySourceFingerprint: manifest.sourceFingerprint, compiledFiles: manifest.localChecks.compiledFiles, commonHarnessSourceFingerprint: candidate.sourceFingerprint,
    runtimeFingerprint: fingerprint, directory: destination };
  return { destination, runner, fingerprint, image: `tricache-benchmark:${fingerprint.slice(0, 16)}` };
}
async function measured(label, workspace, providers, profiles, repetition, payloadBytes, strict = false) {
  const run = { label, repetition, payloadBytes, contract: strict ? 'strict-consumer-progress' : 'default-availability', startedAt: new Date().toISOString() };
  report.runs.push(run); await save();
  const seed = (0xdeadbeef ^ Math.imul(repetition, 0x9e3779b1)) >>> 0;
  const args = ['--providers', providers, '--profiles', profiles, '--repetitions', '1', '--requests', '600', '--rate', '100', '--concurrency', '8',
    '--seed', String(seed), '--l1-entries', '64', '--l1-bytes', '131072', '--payload-bytes', String(payloadBytes), '--heap-mb', '96',
    '--app-memory-bytes', String(192 * 1024 ** 2), '--redis-memory-bytes', String(128 * 1024 ** 2),
    '--read-protection', strict ? 'true' : 'false', '--output', path.join(options.output, 'raw')];
  try {
    try { await exec('docker', ['image', 'inspect', workspace.image]); args.push('--skip-build'); }
    catch { ownedImages.add(workspace.image); }
    run.arguments = args;
    const directory = await workspace.runner.runComparison(args); run.directory = directory;
    const result = await read(path.join(directory, 'report.json'));
    assert.equal(result.compiledAndAdapterFingerprint, workspace.fingerprint);
    assert.equal(workspace.runner.runtimeFingerprint(), workspace.fingerprint, 'Benchmark workspace changed');
    assert.equal(result.cleanupFailures.length, 0);
    for (const trial of result.trials) report.trials.push({ ...trial, variant: label, pairedRepetition: repetition, payloadBytes, contract: run.contract, rawReport: path.join(directory, 'report.json') });
    run.passed = result.trials.length === profiles.split(',').length && result.trials.every(trial => trial.eligible && Number.isFinite(trial.originAttempts));
  } catch (error) { run.error = String(error); run.passed = false; }
  run.completedAt = new Date().toISOString(); await save();
  console.log(`${label}/${payloadBytes}/${repetition + 1}: ${run.passed ? 'PASS' : 'FAIL'}${run.error ? ` ${run.error}` : ''}`);
}
function markdown() {
  const lines = ['# Local production-candidate comparison', '',
    `Created ${report.createdAt}. Scope: local synthetic preparation; complete M5 acceptance, staging/operator qualification and an independent pilot remain pending.`,
    '', 'Every requested trial remains in report.json, including errors and incompatible results. Strict consumer-progress rows have a separate contract. No elective optimization or performance superiority is claimed.', '',
    '| Payload | Variant | Profile | Seed pair | Scheduled p99 ms | Service p99 ms | Backlog p99 ms | CPU ms | Peak cgroup MiB | Origin attempts | Redis commands | Errors / rejects / timeouts / transport | Freshness errors | Eligible |',
    '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | --- |'];
  const number = value => Number.isFinite(value) ? value.toFixed(2) : '—';
  for (const trial of report.trials) lines.push(`| ${trial.payloadBytes} | ${trial.variant} | ${trial.profile} | ${trial.pairedRepetition + 1} | ${number(trial.load?.latencyMs.p99)} | ${number(trial.load?.serviceLatencyMs.p99)} | ${number(trial.load?.dispatchBacklogMs?.p99)} | ${number(trial.resources ? trial.resources.cpuUserMs + trial.resources.cpuSystemMs : null)} | ${number(trial.resources?.peakCgroupBytes / 1048576)} | ${trial.originAttempts ?? '—'} | ${trial.redis?.commandsExcludingInfo ?? '—'} | ${trial.load?.errors ?? '—'} / ${trial.load?.rejections ?? '—'} / ${trial.load?.timeouts ?? '—'} / ${trial.load?.transportErrors ?? '—'} | ${trial.load ? trial.load.wrongValues + trial.load.staleVersions + trial.load.expiredValues : '—'} | ${trial.eligible} |`);
  lines.push('', '## Retained failures', '');
  for (const run of report.runs.filter(value => !value.passed)) lines.push(`- ${run.label}/${run.payloadBytes}/${run.repetition + 1}: ${run.error ?? 'One or more trials were ineligible; inspect the raw report.'}`);
  lines.push('', 'CPU, process/container memory, origin load and freshness must be considered together. The workload is a synthetic HTTP authority; byte/entry targets are not identical retained heaps. Three repetitions do not establish significance. Actual platform, image and library/harness fingerprints are retained in the JSON and raw reports.', '');
  return lines.join('\n');
}
try {
  report.docker = JSON.parse((await exec('docker', ['info', '--format', '{{json .}}'])).stdout);
  report.docker = Object.fromEntries(['ServerVersion', 'OSType', 'NCPU', 'MemTotal'].map(key => [key, report.docker[key]]));
  const starting = await workspace('starting-default', baseline, options.baseline);
  const changed = await workspace('changed-default', candidate, options.candidate);
  for (const [payloadBytes, profiles] of [[2048, 'hot,pressure,churn,cold'], [32768, 'pressure,churn']]) {
    for (let repetition = 0; repetition < 3; repetition++) {
      const variants = [['starting-default', starting, 'tricache-2tier'], ['changed-default', changed, 'tricache-2tier'], ['lru-redis-control', changed, 'lru-redis']];
      const offset = repetition % variants.length;
      for (const [label, work, provider] of [...variants.slice(offset), ...variants.slice(0, offset)]) await measured(label, work, provider, profiles, repetition, payloadBytes);
    }
  }
  for (let repetition = 0; repetition < 3; repetition++) await measured('changed-strict', changed, 'tricache-2tier', 'hot,pressure,churn,cold', repetition, 2048, true);
  for (const trial of report.trials.filter(value => value.contract === 'default-availability')) {
    const paired = report.trials.filter(value => value.payloadBytes === trial.payloadBytes && value.pairedRepetition === trial.pairedRepetition && value.profile === trial.profile && value.contract === trial.contract);
    assert.equal(paired.length, 3, 'Incomplete matched candidate/control pair');
    assert.equal(new Set(paired.map(value => value.traceHash)).size, 1, 'Paired traces differ');
  }
  report.passed = report.runs.length === 21 && report.runs.every(run => run.passed) && report.trials.length === 66;
} catch (error) { report.error = String(error); }
finally {
  for (const image of ownedImages) {
    try { await exec('docker', ['image', 'rm', image], { timeout: 30000 }); }
    catch (error) { report.cleanupErrors.push(String(error)); }
  }
  report.passed &&= report.cleanupErrors.length === 0;
  report.completedAt = new Date().toISOString(); await save(); await fs.writeFile(path.join(options.output, 'report.md'), markdown());
  console.log(JSON.stringify({ directory: options.output, passed: report.passed, trials: report.trials.length, error: report.error, cleanupErrors: report.cleanupErrors }));
  if (!report.passed) process.exitCode = 1;
}
