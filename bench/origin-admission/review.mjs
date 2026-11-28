import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Package the result and raw evidence locally; does not publish or upload.
const root = fileURLToPath(new URL('../../', import.meta.url));
const destination = path.resolve(process.argv[2] ?? '');
assert.ok(process.argv[2], 'Usage: node review.mjs <new-output-directory>');
mkdirSync(destination, { recursive: false });
const results = path.join(root, 'bench/results/origin-admission');
const runs = readdirSync(results, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => {
  const directory = path.join(results, entry.name);
  const report = JSON.parse(readFileSync(path.join(directory, 'report.json'), 'utf8'));
  return { runId: entry.name, quick: report.quick, diagnostic: report.recoveryOnly ?? false, decision: report.screen.decision,
    valid: report.screen.valid, trials: report.trials.length, cleanupFailures: report.cleanupFailures,
    fingerprint: report.fingerprint, imageId: report.imageId };
});
assert.ok(runs.some(run => !run.quick), 'No measured run to package');
assert.ok(runs.every(run => run.cleanupFailures.length === 0), 'Inspect incomplete cleanup before packaging');
const archive = path.join(destination, 'origin-admission-evidence.tar.gz');
execFileSync('tar', ['-czf', archive, '-C', results, ...runs.map(run => run.runId)], { cwd: root, stdio: 'pipe' });
const files = [archive];
for (const file of ['bench/results-examples/2026-11-21-origin-admission.md', 'bench/origin-admission/PROTOCOL.md']) {
  const target = path.join(destination, path.basename(file)); copyFileSync(path.join(root, file), target); files.push(target);
}
const manifest = { createdAt: new Date().toISOString(), branch: execFileSync('git', ['branch', '--show-current'], { cwd: root, encoding: 'utf8' }).trim(),
  head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), runs,
  files: Object.fromEntries(files.map(file => [path.basename(file), { bytes: readFileSync(file).length,
    sha256: createHash('sha256').update(readFileSync(file)).digest('hex') }])) };
writeFileSync(path.join(destination, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ destination, runs: runs.length, measuredRuns: runs.filter(run => !run.quick).length, files: manifest.files }, null, 2));
