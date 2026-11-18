import type { Trial } from './report.ts';

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** Frozen v1 engineering screen, not a statistical test or production recommendation. */
export function screenVerifiedPilot(trials: Trial[]) {
  const profiles = [...new Set(trials.map(trial => trial.profile))];
  const rows = profiles.map(profile => {
    const baseline = trials.filter(trial => trial.profile === profile && trial.provider === 'tricache-3tier');
    const variant = trials.filter(trial => trial.profile === profile && trial.provider === 'tricache-3tier-verified');
    const complete = baseline.length === 3 && variant.length === 3 && [...baseline, ...variant].every(trial =>
      trial.eligible && trial.load && trial.resources && trial.redis && !trial.error) &&
      variant.every(trial => trial.verifiedSpill && baseline.some(reference =>
        reference.repetition === trial.repetition && reference.traceHash === trial.traceHash));
    if (!complete) return { profile, complete: false, exposed: false, passes: false };
    const skips = variant.map(trial => trial.verifiedSpill!.after.commitAccepted - trial.verifiedSpill!.before.commitAccepted);
    const exposed = skips.every(value => value >= 30);
    const cpu = (group: Trial[]) => median(group.map(trial => trial.resources!.cpuUserMs + trial.resources!.cpuSystemMs));
    const p99 = (group: Trial[]) => median(group.map(trial => trial.load!.latencyMs.p99));
    const commands = (group: Trial[]) => median(group.map(trial => trial.redis!.commandsExcludingInfo));
    const baseCpu = cpu(baseline), variantCpu = cpu(variant), baseP99 = p99(baseline), variantP99 = p99(variant);
    const baseCommands = commands(baseline), variantCommands = commands(variant);
    const cpuPass = variantCpu <= baseCpu * 0.95;
    const tailPass = variantP99 - baseP99 <= Math.max(2, baseP99 * 0.05);
    const redisPass = variantCommands <= baseCommands * 1.1;
    const originPass = variant.every(trial => {
      const reference = baseline.find(other => other.repetition === trial.repetition)!;
      return trial.originReads !== undefined && reference.originReads !== undefined && trial.originReads <= reference.originReads;
    });
    return { profile, complete, exposed, skips, cpuChangePct: (variantCpu / baseCpu - 1) * 100,
      p99ChangeMs: variantP99 - baseP99, redisCommandChange: variantCommands - baseCommands,
      redisCommandChangePct: baseCommands ? (variantCommands / baseCommands - 1) * 100 : null,
      cpuPass, tailPass, redisPass, originPass, passes: exposed && cpuPass && tailPass && redisPass && originPass };
  });
  const controlsComplete = trials.length === 36 && trials.every(trial => trial.eligible && !trial.error) &&
    profiles.length === 3 && ['pressure', 'scan', 'shift'].every(profile =>
      ['tricache-3tier', 'tricache-3tier-verified', 'tricache-2tier', 'tricache-2tier-expanded'].every(provider =>
        trials.filter(trial => trial.profile === profile && trial.provider === provider).length === 3));
  return { protocol: 'verified-spill-pilot-v1', controlsComplete, rows,
    enoughExposure: rows.filter(row => row.exposed).length >= 2,
    proceedToLargerStudy: controlsComplete && rows.filter(row => row.passes).length >= 2,
    interpretation: 'Engineering screen only. No production recommendation; workload-level outages and origin amplification remain unmeasured.' };
}

export function screenRepeatPilot(trials: Trial[]) {
  const profiles = [...new Set(trials.map(trial => trial.profile))];
  const rows = profiles.map(profile => {
    const baseline = trials.filter(trial => trial.profile === profile && trial.provider === 'tricache-3tier');
    const variant = trials.filter(trial => trial.profile === profile && trial.provider === 'tricache-3tier-repeat');
    const unrestricted = trials.filter(trial => trial.profile === profile && trial.provider === 'tricache-3tier-verified');
    const complete = baseline.length === 3 && variant.length === 3 && unrestricted.length === 3 && [...baseline, ...variant, ...unrestricted].every(trial =>
      trial.eligible && trial.load && trial.resources && trial.redis && !trial.error) && variant.every(trial => trial.verifiedSpill);
    if (!complete) return { profile, complete: false, exposed: false, passes: false };
    const skips = variant.map(trial => trial.verifiedSpill!.after.commitAccepted - trial.verifiedSpill!.before.commitAccepted);
    const filtered = variant.map(trial => trial.verifiedSpill!.after.candidateFiltered - trial.verifiedSpill!.before.candidateFiltered);
    const exposed = skips.every(value => value >= 30);
    const filteringExposed = filtered.every(value => value >= 30);
    const probes = (trial: Trial) => trial.verifiedSpill!.after.probes - trial.verifiedSpill!.before.probes;
    const probeReduction = variant.map(trial => {
      const paired = unrestricted.find(other => other.repetition === trial.repetition && other.traceHash === trial.traceHash)!;
      return 1 - probes(trial) / Math.max(1, probes(paired));
    });
    const cpu = (group: Trial[]) => median(group.map(trial => trial.resources!.cpuUserMs + trial.resources!.cpuSystemMs));
    const p99 = (group: Trial[]) => median(group.map(trial => trial.load!.latencyMs.p99));
    const commands = (group: Trial[]) => median(group.map(trial => trial.redis!.commandsExcludingInfo));
    const baseCpu = cpu(baseline), variantCpu = cpu(variant), baseP99 = p99(baseline), variantP99 = p99(variant);
    const baseCommands = commands(baseline), variantCommands = commands(variant);
    const cpuPass = variantCpu <= baseCpu * 0.95;
    const tailPass = variantP99 - baseP99 <= Math.max(2, baseP99 * 0.05);
    const unrestrictedCommands = commands(unrestricted);
    const redisPass = variantCommands <= baseCommands * 1.1 && variantCommands <= unrestrictedCommands * 1.1;
    const originPass = variant.every(trial => trial.originReads !== undefined && trial.originReads <= baseline.find(other => other.repetition === trial.repetition)!.originReads!);
    return { profile, complete, exposed, filteringExposed, probeReduction, skips, filtered, cpuChangePct: (variantCpu / baseCpu - 1) * 100,
      p99ChangeMs: variantP99 - baseP99, redisCommandChange: variantCommands - baseCommands,
      redisCommandChangePct: baseCommands ? (variantCommands / baseCommands - 1) * 100 : null,
      cpuPass, tailPass, redisPass, originPass, passes: exposed && filteringExposed &&
        probeReduction.every(value => value >= 0.3) && cpuPass && tailPass && redisPass && originPass };
  });
  const controlsComplete = trials.length === 45 && trials.every(trial => trial.eligible && !trial.error) && profiles.length === 3 &&
    ['pressure', 'scan', 'shift'].every(profile => ['tricache-3tier', 'tricache-3tier-verified', 'tricache-3tier-repeat', 'tricache-2tier', 'tricache-2tier-expanded']
      .every(provider => trials.filter(trial => trial.profile === profile && trial.provider === provider).length === 3));
  return { protocol: 'verified-spill-pilot-v1b', controlsComplete, rows,
    enoughExposure: rows.filter(row => row.exposed).length >= 2,
    proceedToLargerStudy: controlsComplete && rows.filter(row => row.passes).length >= 2,
    interpretation: 'Successor engineering screen only. Same gates as v1. No production recommendation; workload-level outages and origin amplification remain unmeasured.' };
}
