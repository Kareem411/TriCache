import { gates, policy, profiles, settings, variants } from './config.mjs';

export function distribution(values) {
  if (!values.length) return { count: 0, p50: null, p95: null, p99: null, max: null };
  if (values.some(value => !Number.isFinite(value) || value < 0)) throw new Error('Invalid sample');
  const sorted = [...values].sort((a, b) => a - b);
  const at = fraction => sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
  return { count: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: sorted.at(-1) };
}
export const median = values => {
  if (!values.length || values.some(value => !Number.isFinite(value))) throw new Error('Incomplete metrics');
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
export function summarize(samples) {
  const statuses = {};
  for (const sample of samples) { const name = sample.error ?? (sample.status === 200 ? '200' : sample.code ?? String(sample.status)); statuses[name] = (statuses[name] ?? 0) + 1; }
  const correct = samples.filter(sample => sample.status === 200 && !sample.wrong && !sample.error);
  const useful = correct.filter(sample => sample.elapsedMs <= settings.usefulDeadlineMs);
  return { requests: samples.length, useful: useful.length, usefulFraction: samples.length ? useful.length / samples.length : 0,
    correct: correct.length, lateCorrect: correct.length - useful.length, wrong: samples.filter(sample => sample.wrong).length,
    statuses, allLatencyMs: distribution(samples.map(sample => sample.elapsedMs)),
    correctLatencyMs: distribution(correct.map(sample => sample.elapsedMs)), dispatchMs: distribution(samples.map(sample => sample.dispatchMs)) };
}

export function safety(trial, quick) {
  const reasons = [];
  if (trial.error || !trial.apps || !trial.origin || !trial.samplesSummary) return [trial.error ?? 'Incomplete trial'];
  if (trial.samplesSummary.requests !== trial.scheduled || trial.samplesSummary.wrong) reasons.push('Missing samples or incorrect response');
  if (trial.samplesSummary.statuses['harness-error']) reasons.push('Application harness failed');
  if (trial.samplesSummary.dispatchMs.p99 > gates.maxDispatchP99Ms) reasons.push('Load-generator dispatch p99 exceeded 20ms');
  if (trial.origin.active || trial.origin.queued || trial.origin.rejected || trial.origin.jobs.some(job => !job.startedMs || !job.endedMs)) reasons.push('Origin did not drain or exceeded harness cap');
  if (trial.origin.peakActive > settings.originWorkers) reasons.push('Origin worker cap violated');
  if (trial.origin.jobs.length !== trial.apps.reduce((sum, app) => sum + app.originCalls, 0) ||
      new Set(trial.origin.jobs.map(job => job.id)).size !== trial.origin.jobs.length) reasons.push('Origin accounting mismatch');
  if (trial.apps.some((app, index) => app.activeReads || app.activeOriginCalls || app.gate.active || app.gate.pending ||
      app.originLaunches.length !== app.originCalls || app.originLaunches.some(work => work.deadline !== null && work.startedAt >= work.deadline) ||
      app.requests !== trial.routed[index] || app.memoryPeak >= gates.maxMemoryLimitFraction * settings.appMemoryBytes || app.cgroupLimit !== settings.appMemoryBytes)) {
    reasons.push('App drain, origin launch deadline, resource limit, or route accounting failed');
  }
  if (trial.variant !== 'none' && trial.apps.some(app => app.gate.peakActive > policy.concurrency ||
      app.peakOriginCalls > policy.concurrency || app.gate.peakPending > policy.maxPending)) reasons.push('Admission cap violated');
  if (trial.controller?.platform !== 'linux' || trial.controller.cgroupLimit !== settings.driverMemoryBytes) reasons.push('Linux load-generator quota missing');
  if (trial.recovery?.length !== settings.replicas || trial.recovery.some(result => !result.independentL2Read)) reasons.push('Independent Redis recovery failed');
  if (trial.quotas?.length !== settings.replicas || trial.quotas.some(quota => quota.oom || !quota.running || quota.memory !== settings.appMemoryBytes || quota.swap !== settings.appMemoryBytes || quota.nanoCpus !== 1e9)) reasons.push('App container quotas or liveness mismatch');
  if (trial.profile === 'redis-outage' && (!trial.fault || (!quick && (trial.fault.stoppedMs > trial.times.healthyEnd + 1000 ||
      trial.fault.pongMs > trial.times.stressEnd + 1000)))) reasons.push('Redis outage phase timing failed');
  return reasons;
}

export function decide(trials, quick) {
  if (quick) return { decision: 'smoke-only', valid: trials.length === profiles.length * variants.length && trials.every(trial => !trial.reasons.length) };
  if (trials.length !== 45 || trials.some(trial => trial.reasons.length)) return { decision: 'inconclusive-invalid-capture', valid: false };
  const rows = [];
  for (const profile of profiles) for (const variant of variants) {
    const group = trials.filter(trial => trial.profile === profile && trial.variant === variant);
    if (group.length !== 3) return { decision: 'inconclusive-incomplete', valid: false };
    rows.push({ profile, variant, stressUseful: median(group.map(trial => trial.phases.stress.usefulFraction)),
      recoveryUseful: median(group.map(trial => trial.phases.recovery.usefulFraction)), useful: median(group.map(trial => trial.samplesSummary.usefulFraction)),
      allP99Ms: median(group.map(trial => trial.samplesSummary.allLatencyMs.p99)),
      cpuMs: median(group.map(trial => trial.apps.reduce((sum, app) => sum + (app.cpu.user + app.cpu.system) / 1000, 0))),
      memoryBytes: median(group.map(trial => Math.max(...trial.apps.map(app => app.memoryPeak)))) });
  }
  const get = (profile, variant) => rows.find(row => row.profile === profile && row.variant === variant);
  const healthy = variant => ['healthy-mixed', 'healthy-misses'].map(profile => {
    const control = get(profile, 'none'), candidate = get(profile, variant);
    return { profile, useful: candidate.useful >= control.useful - gates.healthyUsefulLossPoints / 100,
      p99: candidate.allP99Ms <= control.allP99Ms + Math.max(gates.healthyP99AbsoluteMs, control.allP99Ms * gates.healthyP99Fraction),
      cpu: candidate.cpuMs <= control.cpuMs + Math.max(gates.healthyCpuAbsoluteMs, control.cpuMs * gates.healthyCpuFraction),
      memory: candidate.memoryBytes <= control.memoryBytes + Math.max(gates.healthyMemoryAbsoluteBytes, control.memoryBytes * gates.healthyMemoryFraction) };
  });
  const comparisons = ['p-limit', 'prototype'].map(variant => {
    const overloaded = ['cold-burst', 'redis-outage', 'slow-origin'].map(profile => {
      const pairedGains = Array.from({ length: 3 }, (_, repetition) => {
        const candidate = trials.find(trial => trial.profile === profile && trial.variant === variant && trial.repetition === repetition);
        const control = trials.find(trial => trial.profile === profile && trial.variant === 'none' && trial.repetition === repetition);
        return 100 * (candidate.phases.stress.usefulFraction - control.phases.stress.usefulFraction);
      });
      const gainPoints = 100 * (get(profile, variant).stressUseful - get(profile, 'none').stressUseful);
      return { profile, gainPoints, pairedGains, beneficial: gainPoints >= gates.benefitPoints && pairedGains.every(gain => gain > 0),
        recovery: get(profile, variant).recoveryUseful >= get(profile, 'none').recoveryUseful - gates.recoveryUsefulLossPoints / 100 };
    });
    const normal = healthy(variant);
    return { variant, healthy: normal, overload: overloaded,
      feasible: normal.every(row => row.useful && row.p99 && row.cpu && row.memory) && overloaded.every(row => row.recovery) &&
        overloaded.filter(row => row.beneficial).length >= gates.minimumBeneficialProfiles };
  });
  const native = ['cold-burst', 'redis-outage', 'slow-origin'].map(profile => {
    const pairedGains = Array.from({ length: 3 }, (_, repetition) => {
      const value = variant => trials.find(trial => trial.profile === profile && trial.variant === variant && trial.repetition === repetition).phases.stress.usefulFraction;
      return 100 * (value('prototype') - value('p-limit'));
    });
    return { profile, gainPoints: 100 * (get(profile, 'prototype').stressUseful - get(profile, 'p-limit').stressUseful), pairedGains };
  });
  const nativeGo = comparisons.find(row => row.variant === 'prototype').feasible && native.some(row => row.gainPoints >= gates.nativeBenefitPoints && row.pairedGains.every(gain => gain > 0));
  return { decision: nativeGo ? 'go-native-prototype-only' : comparisons.every(row => row.feasible) ? 'go-recipe-no-go-native-feature' : 'no-go-frozen-feasibility-screen',
    valid: true, rows, comparisons, native, nativeGo, customerAdoption: 'unmeasured' };
}

export function markdown(report) {
  const lines = ['# Origin admission screen', '', `Run: ${report.runId}`, '', `Decision: **${report.screen.decision}**.`, '',
    'Useful work = correct HTTP 200 within 350ms of scheduled arrival. Rejections and late replies remain in the denominator.', '',
    '| Profile | Arm | Stress useful % | Recovery useful % | All-response p99 ms | App CPU ms | Peak replica MiB |', '|---|---|---:|---:|---:|---:|---:|'];
  for (const row of report.screen.rows ?? []) lines.push(`| ${row.profile} | ${row.variant} | ${(row.stressUseful * 100).toFixed(2)} | ${(row.recoveryUseful * 100).toFixed(2)} | ${row.allP99Ms.toFixed(2)} | ${row.cpuMs.toFixed(1)} | ${(row.memoryBytes / 1024 ** 2).toFixed(2)} |`);
  lines.push('', 'All trial-level observations are retained in report.json and each trial artifact. Synthetic timer-based origin; no customer or real-database claim.', '');
  return lines.join('\n');
}
