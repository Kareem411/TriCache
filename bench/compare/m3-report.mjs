import { originKey } from './m3-common.mjs';
import { metricSamples } from './service-telemetry.mjs';

export function p99(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.99) - 1)];
}

export function peakAttemptsPerSecond(timeline) {
  const starts = timeline.map(entry => entry.startedAtMs).sort((a, b) => a - b);
  let left = 0, peak = 0;
  for (let right = 0; right < starts.length; right++) {
    while (starts[right] - starts[left] >= 1000) left++;
    peak = Math.max(peak, right - left + 1);
  }
  return peak;
}

export function alignedFleetMemory(protocol, trial) {
  const series = Array.from({ length: protocol.topology.replicas }, (_, replica) => (trial.appReports ?? [])
    .filter(app => app.replica === replica).flatMap(app => (app.resources?.samples ?? []).map(sample => ({ atMs: app.resources.monotonicStartMs + sample.elapsedMs, bytes: sample.cgroupUsage }))));
  series.push((trial.originReport?.resources?.samples ?? []).map(sample => ({ atMs: trial.originReport.resources.monotonicStartMs + sample.elapsedMs, bytes: sample.cgroupUsage })));
  for (const values of series) values.sort((a, b) => a.atMs - b.atMs);
  const observations = [];
  for (const redis of trial.redisMemorySamples ?? []) {
    if (!Number.isFinite(redis.monotonicMs)) continue;
    const samples = [];
    for (const values of series) {
      let low = 0, high = values.length;
      while (low < high) { const middle = (low + high) >>> 1; if (values[middle].atMs < redis.monotonicMs) low = middle + 1; else high = middle; }
      const nearest = [values[low - 1], values[low]].filter(Boolean).sort((a, b) => Math.abs(a.atMs - redis.monotonicMs) - Math.abs(b.atMs - redis.monotonicMs))[0];
      if (!nearest || !Number.isFinite(nearest.atMs) || !Number.isFinite(nearest.bytes) || nearest.bytes <= 0 || Math.abs(nearest.atMs - redis.monotonicMs) > protocol.resources.sampleIntervalMs) break;
      samples.push(nearest);
    }
    if (samples.length === series.length && Number.isFinite(redis.bytes) && redis.bytes > 0) observations.push({ atMs: redis.monotonicMs,
      bytes: redis.bytes + samples.reduce((sum, value) => sum + value.bytes, 0),
      maximumSampleSkewMs: Math.max(...samples.map(value => Math.abs(value.atMs - redis.monotonicMs))) });
  }
  return { method: 'nearest per-container cgroup samples within the configured interval; not a sum of independent peaks',
    peakAlignedBytes: observations.length ? Math.max(...observations.map(value => value.bytes)) : null,
    unmatchedRedisSamples: (trial.redisMemorySamples ?? []).length - observations.length, observations };
}

export function assessM3Trial(protocol, trial) {
  const failures = [];
  const require = (condition, message) => { if (!condition) failures.push(message); };
  const samples = trial.samples ?? [];
  require(!trial.error, 'Scenario controller reported a failure');
  for (const name of protocol.scenarios) {
    const scenario = trial.scenarios?.find(value => value.name === name);
    require(scenario?.passed === true, `Missing or failed scenario: ${name}`);
    const successes = samples.filter(sample => sample.scenario === name && sample.status === 200).length;
    require(successes > 0 && successes === scenario?.successes, `Successful request evidence missing or inconsistent for scenario: ${name}`);
  }
  require(trial.scenarios?.length === protocol.scenarios.length, 'Incomplete or duplicate scenario matrix');
  require(samples.length > 0, 'No end-to-end request samples');
  require(samples.filter(value => value.scenario === 'healthy' && !value.write && value.status === 200).length >=
    protocol.workload.healthyReadsPerSecond * protocol.workload.healthyDurationMs / 1000, 'Healthy scheduled workload is incomplete');
  require(new Set(samples.filter(value => value.scenario === 'healthy' && value.status === 200).map(value => value.replica)).size === protocol.topology.replicas, 'Healthy traffic did not reach every replica');
  const unexpected = samples.filter(sample => sample.unexpected || !Number.isFinite(sample.scheduledLatencyMs));
  require(unexpected.length === 0, 'Unexpected request errors, missing timings or unclassified rejections');
  const healthy = p99(samples.filter(value => value.scenario === 'healthy').map(value => value.scheduledLatencyMs));
  const fault = p99(samples.filter(value => value.scenario !== 'healthy').map(value => value.scheduledLatencyMs));
  require(healthy !== null && healthy <= protocol.limits.healthyRequestP99Ms, 'Healthy request p99 exceeds its agreed limit or is missing');
  require(fault !== null && fault <= protocol.limits.faultRequestP99Ms, 'Fault request p99 exceeds its agreed limit or is missing');
  const apps = trial.appReports ?? [];
  require(trial.scrapes?.length === protocol.topology.replicas && new Set(trial.scrapes.map(value => value.replica)).size === protocol.topology.replicas,
    'Protected live service scrapes missing for one or more replicas');
  for (const scrape of trial.scrapes ?? []) {
    const counts = metricSamples(scrape.prometheus, 'tricache_app_request_duration_seconds_count');
    const origins = metricSamples(scrape.prometheus, 'tricache_app_origin_calls_total');
    require(counts.length > 0 && counts.reduce((sum, value) => sum + value.value, 0) === scrape.telemetry?.requestCount &&
      origins.length > 0 && origins.reduce((sum, value) => sum + value.value, 0) === scrape.telemetry?.originAttempts,
      'Live service exposition does not match known requests and origin attempts');
  }
  require(apps.length >= protocol.topology.replicas, 'Missing application reports');
  require(new Set(apps.map(app => app.replica)).size === protocol.topology.replicas, 'Not all replicas supplied application evidence');
  const requests = apps.flatMap(app => (app.requestLog ?? []).map(request => ({ ...request, ownerReplica: app.replica, ownerGeneration: app.generation })));
  require(requests.length === samples.length, 'Application and end-to-end request counts do not reconcile');
  require(new Set(requests.map(value => value.requestId)).size === requests.length, 'Duplicate request identities across replica generations');
  const samplesById = new Map(samples.map(sample => [sample.requestId, sample]));
  require(samplesById.size === samples.length && requests.every(request => {
    const sample = samplesById.get(request.requestId);
    return sample?.replica === request.ownerReplica && sample?.generation === request.ownerGeneration && sample.status === request.status;
  }), 'Request identities, outcomes, replicas or generations do not reconcile');
  for (const app of apps) {
    require(!app.truncated, 'Application trace was truncated');
    require(app.origin?.active === 0 && app.activeRequests === 0, 'Application reservations or requests did not drain');
    require(app.peakPhysical <= protocol.topology.originConcurrencyPerReplica, 'Per-replica physical budget exceeded');
    require(app.queuedPeak === 0, 'Origin HTTP socket queue observed');
    require(app.resources?.cgroupLimitBytes === protocol.resources.app.memoryBytes && Number.isFinite(app.resources?.peakCgroupBytes), 'Application cgroup evidence missing or mismatched');
    require(app.resources?.peakCgroupBytes <= protocol.resources.app.memoryBytes, 'Application container memory limit exceeded');
    require(app.caches?.length === protocol.readContract.namespaces.length && app.caches.every(cache => cache.destroyed && !cache.health.healthy), 'Destroyed cache became ready or shutdown evidence missing');
    const physicalStarts = (app.requestLog ?? []).reduce((sum, value) => sum + value.physicalStarts, 0);
    require(app.telemetry?.requestCount === app.requestLog?.length && app.telemetry?.originAttempts === physicalStarts,
      'Service request or physical-origin telemetry does not reconcile');
    for (const [metric, expected] of [['tricache_app_request_duration_seconds_count', app.requestLog?.length],
      ['tricache_app_requests_total', app.requestLog?.length], ['tricache_app_origin_calls_total', physicalStarts]]) {
      const series = metricSamples(app.prometheus, metric);
      require(series.length > 0 && series.every(value => Number.isFinite(value.value)) && series.reduce((sum, value) => sum + value.value, 0) === expected,
        `Required service exposition missing or inconsistent: ${metric}`);
    }
    const memory = metricSamples(app.prometheus, 'tricache_app_container_memory_bytes');
    require(memory.length === 1 && memory[0].value > 0 && memory[0].value <= protocol.resources.app.memoryBytes && !memory[0].labels.includes('namespace'),
      'Container memory exposition missing, duplicated by namespace or outside the limit');
  }
  const origin = trial.originReport;
  require(origin?.active === 0 && !origin?.truncated, 'Origin work did not drain or timeline was truncated/missing');
  const timeline = origin?.timeline ?? [];
  require(timeline.length > 0 && timeline.length === (origin?.reads ?? 0) + (origin?.writes ?? 0), 'Origin attempt counts and timeline do not reconcile');
  require(timeline.every(entry => Number.isFinite(entry.finishedAtMs) && entry.finishedAtMs >= entry.startedAtMs), 'Missing origin physical completions');
  require(origin?.peakActive <= protocol.topology.fleetOriginConcurrency, 'Fleet physical origin budget exceeded');
  const peakRate = peakAttemptsPerSecond(timeline);
  require(peakRate <= protocol.limits.peakFleetOriginAttemptsPerSecond, 'Fleet origin attempts/s exceeds its agreed limit');
  require(origin?.resources?.cgroupLimitBytes === protocol.resources.origin.memoryBytes && Number.isFinite(origin?.resources?.peakCgroupBytes), 'Origin cgroup evidence missing or mismatched');
  require(origin?.resources?.peakCgroupBytes <= protocol.resources.origin.memoryBytes, 'Origin container memory limit exceeded');
  require(trial.redisMemorySamples?.length > 0 && trial.redisMemorySamples.every(value => Number.isFinite(value.bytes) && value.bytes > 0 && value.bytes <= protocol.resources.redis.memoryBytes), 'Redis total-cgroup memory samples missing or outside the limit');
  const fleetMemory = alignedFleetMemory(protocol, trial);
  require(fleetMemory.observations.length > 0 && fleetMemory.peakAlignedBytes <= protocol.resources.fleetMemoryBytes, 'Aligned fleet memory evidence missing or outside the limit');
  for (const quota of trial.containerStates ?? []) {
    require(quota.memoryBytes === protocol.resources[quota.component]?.memoryBytes && quota.memorySwapBytes === quota.memoryBytes &&
      quota.nanoCpus === protocol.resources[quota.component]?.cpus * 1e9 && !quota.oomKilled, 'Container quotas mismatched or OOM observed');
  }
  require((trial.containerStates ?? []).filter(value => value.component === 'app').length >= protocol.topology.replicas &&
    ['origin', 'redis'].every(component => trial.containerStates.some(value => value.component === component)), 'Container quota evidence incomplete');
  const attemptsByRequest = new Map();
  for (const entry of timeline) attemptsByRequest.set(entry.requestId, (attemptsByRequest.get(entry.requestId) ?? 0) + 1);
  require([...attemptsByRequest.values()].every(value => value <= protocol.limits.originAttemptsPerExternalRead), 'An external request caused extra physical origin attempts');
  require([...attemptsByRequest.keys()].every(id => requests.some(value => value.requestId === id)), 'Origin attempt has no recorded application request');
  require(timeline.every(entry => requests.some(request => request.requestId === entry.requestId && request.ownerReplica === entry.replica)), 'Origin attempt replica disagrees with its recorded owner');
  require(requests.reduce((sum, value) => sum + value.physicalStarts, 0) === timeline.length, 'Application physical starts and authoritative attempts do not reconcile');
  for (const request of requests) {
    if (request.status !== 200) continue;
    require(request.originKey === originKey(request.namespace, request.key), 'Wrong-namespace or wrong-key response');
    require(request.validUntil > request.responseEpochMs, 'Expired response served');
    require(request.route !== 'cache' || !request.gateAfter, 'Forbidden cached response after invalidation gate closure');
    const changes = timeline.filter(value => value.operation === 'write' && value.key === request.originKey && value.version > request.version && value.startedAtMs <= request.finishedAtMs);
    require(changes.every(value => request.finishedAtMs - value.startedAtMs <= protocol.limits.maxStaleMs), 'Response exceeded the agreed mutation freshness window');
  }
  return { passed: failures.length === 0, failures, requests: samples.length, applicationRequests: requests.length,
    healthyRequestP99Ms: healthy, faultRequestP99Ms: fault, originAttempts: timeline.length, peakFleetOriginAttemptsPerSecond: peakRate,
    peakFleetOriginActive: origin?.peakActive, fleetMemory, deploymentQualified: false, previousApplicationImageRollback: 'not-run' };
}
