import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { median } from './report.mjs';

// Descriptive analysis retains every trial, including invalid captures. It never
// replaces, reclassifies or relaxes the original frozen screening decision.
assert.ok(process.argv[2], 'Usage: node describe.mjs <run-directory>');
const directory = path.resolve(process.argv[2]);
const report = JSON.parse(readFileSync(path.join(directory, 'report.json'), 'utf8'));
const plan = JSON.parse(readFileSync(path.join(directory, 'plan.json'), 'utf8'));
assert.equal(report.quick, false);
const rows = [];
for (const profile of plan.profiles) for (const variant of plan.variants) {
  const trials = report.trials.filter(trial => trial.profile === profile && trial.variant === variant);
  assert.equal(trials.length, 3); assert.ok(trials.every(trial => trial.phases && trial.apps && !trial.error));
  rows.push({ profile, variant, invalidTrials: trials.filter(trial => trial.reasons.length).map(trial => trial.index + 1),
    stressUsefulPercent: median(trials.map(trial => 100 * trial.phases.stress.usefulFraction)),
    recoveryUsefulPercent: median(trials.map(trial => 100 * trial.phases.recovery.usefulFraction)),
    healthyUsefulPercent: median(trials.map(trial => 100 * trial.phases.healthy.usefulFraction)),
    allP99Ms: median(trials.map(trial => trial.samplesSummary.allLatencyMs.p99)),
    correctP99Ms: median(trials.map(trial => trial.samplesSummary.correctLatencyMs.p99)),
    appCpuMs: median(trials.map(trial => trial.apps.reduce((sum, app) => sum + (app.cpu.user + app.cpu.system) / 1000, 0))),
    peakReplicaMiB: median(trials.map(trial => Math.max(...trial.apps.map(app => app.memoryPeak)) / 1024 ** 2)),
    stressStatuses: Object.fromEntries(trials.map(trial => [trial.repetition + 1, trial.phases.stress.statuses])) });
}
const pairs = ['cold-burst', 'redis-outage', 'slow-origin'].map(profile => ({ profile,
  repetitions: Array.from({ length: 3 }, (_, repetition) => ({ repetition: repetition + 1,
    observations: Object.fromEntries(plan.variants.map(variant => {
      const trial = report.trials.find(item => item.profile === profile && item.variant === variant && item.repetition === repetition);
      return [variant, { usefulPercent: 100 * trial.phases.stress.usefulFraction, invalidReasons: trial.reasons }];
    })) })) }));
const invalidTrials = report.trials.filter(trial => trial.reasons.length).map(trial => ({ trial: trial.index + 1, profile: trial.profile, variant: trial.variant,
  repetition: trial.repetition + 1, reasons: trial.reasons, dispatchP99Ms: trial.samplesSummary.dispatchMs.p99,
  fault: trial.fault, startHandshakeMs: trial.startBounds.roundTripMs }));
const counters = { requests: report.trials.reduce((sum, trial) => sum + trial.scheduled, 0),
  wrong: report.trials.reduce((sum, trial) => sum + trial.samplesSummary.wrong, 0),
  correct: report.trials.reduce((sum, trial) => sum + trial.samplesSummary.correct, 0),
  useful: report.trials.reduce((sum, trial) => sum + trial.samplesSummary.useful, 0),
  lateCorrect: report.trials.reduce((sum, trial) => sum + trial.samplesSummary.lateCorrect, 0),
  recoveryReads: report.trials.flatMap(trial => trial.recovery).filter(item => item.independentL2Read).length,
  originJobs: report.trials.reduce((sum, trial) => sum + trial.origin.jobs.length, 0),
  maxReplicaMiB: Math.max(...report.trials.flatMap(trial => trial.apps.map(app => app.memoryPeak))) / 1024 ** 2,
  minDispatchP99Ms: Math.min(...report.trials.map(trial => trial.samplesSummary.dispatchMs.p99)),
  maxDispatchP99Ms: Math.max(...report.trials.map(trial => trial.samplesSummary.dispatchMs.p99)),
  statuses: {} };
for (const trial of report.trials) for (const [status, count] of Object.entries(trial.samplesSummary.statuses)) counters.statuses[status] = (counters.statuses[status] ?? 0) + count;
const analysis = { runId: report.runId, frozenDecision: report.screen, classification: 'descriptive-all-trials-including-invalid', rows, pairs, invalidTrials, counters };
writeFileSync(path.join(directory, 'descriptive.json'), JSON.stringify(analysis, null, 2) + '\n', { flag: 'wx' });
const lines = ['# Descriptive observations — not a passing screen', '', `Run: ${report.runId}`, '',
  `Frozen decision: **${report.screen.decision}**. Every trial is retained. Rows include invalid captures; these medians do not establish a performance pass.`, '',
  '| Profile | Arm | Invalid trials (1-based) | Stress useful % | Recovery useful % | All-response p99 ms | App CPU ms | Peak replica MiB |', '|---|---|---|---:|---:|---:|---:|---:|'];
for (const row of rows) lines.push(`| ${row.profile} | ${row.variant} | ${row.invalidTrials.join(', ') || 'none'} | ${row.stressUsefulPercent.toFixed(2)} | ${row.recoveryUsefulPercent.toFixed(2)} | ${row.allP99Ms.toFixed(2)} | ${row.appCpuMs.toFixed(1)} | ${row.peakReplicaMiB.toFixed(2)} |`);
lines.push('', '## Invalid captures', '');
for (const trial of invalidTrials) lines.push(`- Trial ${trial.trial}, ${trial.profile}/${trial.variant}, repetition ${trial.repetition}: ${trial.reasons.join('; ')}. Dispatch p99 ${trial.dispatchP99Ms.toFixed(2)}ms. Fault: ${JSON.stringify(trial.fault ?? null)}.`);
lines.push('', '## Counters', '', '```json', JSON.stringify(counters, null, 2), '```', '');
writeFileSync(path.join(directory, 'descriptive.md'), lines.join('\n'), { flag: 'wx' });
console.log(JSON.stringify(analysis, null, 2));
