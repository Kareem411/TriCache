import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { decide, safety, summarize } from './report.mjs';

const directory = path.resolve(process.argv[2] ?? '');
assert.ok(process.argv[2], 'Usage: node audit.mjs <run-directory>');
const read = name => JSON.parse(readFileSync(path.join(directory, name), 'utf8'));
const plan = read('plan.json'), report = read('report.json'), journal = read('controller-state.json');
const hash = data => createHash('sha256').update(data).digest('hex');
assert.equal(report.runId, plan.runId); assert.equal(journal.runId, report.runId);
assert.equal(report.fingerprint, hash(JSON.stringify(plan.hashes)));
let verifiedFiles = 0;
for (const [file, expected] of Object.entries(plan.hashes)) {
  const frozen = path.join(directory, 'frozen', file);
  if (!existsSync(frozen)) { assert.ok(file.startsWith('src/'), `Missing snapshot: ${file}`); continue; }
  assert.equal(hash(readFileSync(frozen)), expected, `Frozen file changed: ${file}`); verifiedFiles++;
}
let requests = 0, originJobs = 0, correct = 0, useful = 0, lateCorrect = 0, rejected = 0, invalidTrials = 0;
for (const trial of report.trials) {
  if (trial.error || !existsSync(path.join(directory, `requests-${trial.index}.json`))) { invalidTrials++; continue; }
  const trace = read(`trace-${trial.index}.json`), samples = read(`requests-${trial.index}.json`);
  assert.equal(hash(JSON.stringify(trace)), trial.traceHash);
  assert.equal(samples.length, trace.length); assert.equal(new Set(samples.map(sample => sample.index)).size, trace.length);
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index], scheduled = trace[index];
    for (const field of ['index', 'key', 'replica', 'arrivalMs', 'kind', 'phase']) assert.equal(sample[field], scheduled[field], `Request ${index} ${field}`);
    assert.ok(Number.isFinite(sample.elapsedMs) && sample.elapsedMs >= sample.dispatchMs);
  }
  assert.deepEqual(summarize(samples), trial.samplesSummary);
  for (const phase of ['healthy', 'stress', 'recovery']) assert.deepEqual(summarize(samples.filter(sample => sample.phase === phase)), trial.phases[phase]);
  assert.deepEqual(safety(trial, report.quick), trial.reasons);
  if (trial.reasons.length) invalidTrials++;
  requests += samples.length; correct += trial.samplesSummary.correct; useful += trial.samplesSummary.useful; lateCorrect += trial.samplesSummary.lateCorrect;
  rejected += samples.filter(sample => sample.status !== 200).length;
  if (trial.origin && trial.apps) {
    const launches = trial.apps.flatMap(app => app.originLaunches);
    const byId = new Map(launches.map(work => [work.id, work]));
    assert.equal(launches.length, trial.origin.jobs.length);
    for (const work of trial.origin.jobs) {
      assert.equal(work.key, byId.get(work.id)?.key); assert.ok(work.endedMs >= work.startedMs && work.startedMs >= work.arrivedMs);
    }
    originJobs += trial.origin.jobs.length;
  }
}
assert.deepEqual(report.screen, report.recoveryOnly ? { decision: 'recovery-diagnostic-only', valid: report.trials.length === 1 && report.trials.every(trial => !trial.reasons.length) }
  : decide(report.trials, report.quick));
assert.deepEqual(report.cleanupFailures, []); assert.deepEqual(journal.owned, []); assert.equal(journal.network, null); assert.equal(journal.finalWritten, true);
console.log(JSON.stringify({ runId: report.runId, verifiedFiles, trials: report.trials.length, invalidTrials, requests, correct, useful, lateCorrect, rejected, originJobs,
  decision: report.screen.decision, cleanup: 'verified' }, null, 2));
