import { createHash } from 'node:crypto';

export const M3_SCENARIOS = Object.freeze([
  'healthy', 'invalidation-loss-data-healthy', 'redis-stop-empty-restart',
  'slow-origin-mixed-routes', 'distinct-key-overload', 'hot-key-fan-in',
  'sigterm-active-requests', 'route-cutover-cold-recovery', 'namespace-isolation',
]);

const fields = {
  '$': ['schemaVersion', 'milestone', 'scope', 'protocolId', 'topology', 'resources', 'workload', 'limits', 'readContract', 'scenarios'],
  topology: ['replicas', 'maxReplicasIncludingOverlap', 'originConcurrencyPerReplica', 'fleetOriginConcurrency', 'originConnectionsPerReplica', 'fleetOriginConnections'],
  resources: ['app', 'origin', 'redis', 'fleetMemoryBytes', 'fleetCpus', 'sampleIntervalMs'],
  'resources.app': ['memoryBytes', 'cpus', 'heapMiB'],
  'resources.origin': ['memoryBytes', 'cpus'],
  'resources.redis': ['memoryBytes', 'cpus'],
  workload: ['repetitions', 'healthyReadsPerSecond', 'healthyDurationMs', 'distinctKeysPerReplica', 'hotKeyCallersPerReplica', 'payloadBytes', 'ttlMs', 'originDelayMs', 'slowOriginDelayMs', 'requestDeadlineMs', 'automaticRetries'],
  limits: ['healthyRequestP99Ms', 'faultRequestP99Ms', 'peakFleetOriginAttemptsPerSecond', 'originAttemptsPerExternalRead', 'queuedOriginCallers', 'unexpectedErrors', 'wrongNamespaceValues', 'forbiddenCachedResponses', 'maxStaleMs', 'invalidationDeadlineMs', 'invalidationObservationMs', 'safeReadRecoveryMs', 'fallbackCutoverMs', 'shutdownDrainMs', 'localRestartRecoveryMs'],
  readContract: ['invalidationMode', 'rejectCachedReadsOnInvalidationLoss', 'failureRoute', 'serveExpired', 'namespaces'],
};

const at = (object, key) => key === '$' ? object : key.split('.').reduce((value, name) => value?.[name], object);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isUtcTimestamp = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return false;
  const instant = Date.parse(value);
  return Number.isFinite(instant) && new Date(instant).toISOString() === (value.includes('.') ? value : value.replace('Z', '.000Z'));
};

function objectErrors(value, names, location) {
  if (!isObject(value)) return [`${location} must be an object`];
  return [
    ...names.filter(name => !Object.hasOwn(value, name)).map(name => `${location}.${name} is required`),
    ...Object.keys(value).filter(name => !names.includes(name)).map(name => `${location}.${name} is unsupported`),
  ];
}

export function validateM3Protocol(protocol) {
  const errors = Object.entries(fields).flatMap(([location, names]) => objectErrors(at(protocol, location), names, location));
  if (errors.length) return errors;
  const expect = (condition, message) => { if (!condition) errors.push(message); };
  const number = (key, min = 1, max = Number.MAX_SAFE_INTEGER, integer = true) => {
    const value = at(protocol, key);
    expect(typeof value === 'number' && Number.isFinite(value) && (!integer || Number.isSafeInteger(value)) && value >= min && value <= max,
      `${key} must be ${integer ? 'an integer' : 'a finite number'} between ${min} and ${max}`);
  };
  expect(protocol.schemaVersion === 1, 'schemaVersion must be 1');
  expect(protocol.milestone === 'M3', 'milestone must be M3');
  expect(protocol.scope === 'local-synthetic', 'scope must be local-synthetic; this checker does not qualify staging');
  expect(typeof protocol.protocolId === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(protocol.protocolId), 'protocolId must be a bounded identifier');
  number('topology.replicas', 3, 3);
  number('topology.maxReplicasIncludingOverlap', 3, 8);
  for (const key of ['originConcurrencyPerReplica', 'originConnectionsPerReplica']) number(`topology.${key}`, 1, 128);
  for (const key of ['fleetOriginConcurrency', 'fleetOriginConnections']) number(`topology.${key}`, 1, 1024);
  for (const component of ['app', 'origin', 'redis']) {
    number(`resources.${component}.memoryBytes`, 1, 8 * 1024 ** 3);
    number(`resources.${component}.cpus`, 0.01, 32, false);
  }
  number('resources.app.heapMiB', 1, 8192);
  number('resources.fleetMemoryBytes', 1, 80 * 1024 ** 3);
  number('resources.fleetCpus', 0.01, 320, false);
  number('resources.sampleIntervalMs', 10, 1000);
  number('workload.repetitions', 3, 20);
  number('workload.healthyReadsPerSecond', 1, 10000);
  number('workload.healthyDurationMs', 1000, 300000);
  number('workload.distinctKeysPerReplica', 2, 1024);
  number('workload.hotKeyCallersPerReplica', 2, 1024);
  number('workload.payloadBytes', 1, 65536);
  number('workload.ttlMs', 1000, 300000);
  number('workload.originDelayMs', 0, 120000);
  number('workload.slowOriginDelayMs', 1, 120000);
  number('workload.requestDeadlineMs', 1, 120000);
  number('workload.automaticRetries', 0, 0);
  for (const key of ['healthyRequestP99Ms', 'faultRequestP99Ms', 'maxStaleMs', 'invalidationDeadlineMs', 'invalidationObservationMs', 'safeReadRecoveryMs', 'fallbackCutoverMs', 'shutdownDrainMs', 'localRestartRecoveryMs']) number(`limits.${key}`, 1, 120000);
  number('limits.peakFleetOriginAttemptsPerSecond', 1, 100000);
  number('limits.originAttemptsPerExternalRead', 1, 1);
  for (const key of ['queuedOriginCallers', 'unexpectedErrors', 'wrongNamespaceValues', 'forbiddenCachedResponses']) number(`limits.${key}`, 0, 0);
  const { topology, resources, workload, limits, readContract } = protocol;
  expect(readContract.invalidationMode === 'stream' || readContract.invalidationMode === 'pubsub', 'readContract.invalidationMode must be stream or pubsub');
  expect(readContract.rejectCachedReadsOnInvalidationLoss === true, 'readContract.rejectCachedReadsOnInvalidationLoss must be true');
  expect(readContract.failureRoute === 'shared-limited-authoritative-origin', 'readContract.failureRoute must use the shared limiter');
  expect(readContract.serveExpired === false, 'readContract.serveExpired must be false');
  expect(Array.isArray(readContract.namespaces) && readContract.namespaces.length === 2 && new Set(readContract.namespaces).size === 2 &&
    readContract.namespaces.every(value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,79}$/.test(value)), 'readContract.namespaces must contain two distinct bounded synthetic namespaces');
  expect(Array.isArray(protocol.scenarios) && protocol.scenarios.length === M3_SCENARIOS.length && new Set(protocol.scenarios).size === M3_SCENARIOS.length &&
    protocol.scenarios.every(value => M3_SCENARIOS.includes(value)), 'scenarios must include every required M3 scenario exactly once');
  if (errors.length) return errors;
  expect(topology.fleetOriginConcurrency >= topology.maxReplicasIncludingOverlap * topology.originConcurrencyPerReplica, 'topology.fleetOriginConcurrency must cover all replicas including rollout overlap');
  expect(topology.originConnectionsPerReplica >= topology.originConcurrencyPerReplica, 'topology.originConnectionsPerReplica must cover physical concurrency without a hidden socket queue');
  expect(topology.fleetOriginConnections >= topology.maxReplicasIncludingOverlap * topology.originConnectionsPerReplica, 'topology.fleetOriginConnections must cover all replicas including rollout overlap');
  expect(resources.app.heapMiB * 1024 ** 2 < resources.app.memoryBytes, 'resources.app.memoryBytes must leave headroom beyond the V8 heap');
  expect(resources.fleetMemoryBytes >= topology.maxReplicasIncludingOverlap * resources.app.memoryBytes + resources.origin.memoryBytes + resources.redis.memoryBytes, 'resources.fleetMemoryBytes must cover applications, origin, and Redis including rollout overlap');
  const cpuTotal = topology.maxReplicasIncludingOverlap * resources.app.cpus + resources.origin.cpus + resources.redis.cpus;
  expect(resources.fleetCpus + Number.EPSILON * Math.max(1, cpuTotal) >= cpuTotal, 'resources.fleetCpus must cover applications, origin, and Redis including rollout overlap');
  expect(workload.distinctKeysPerReplica > topology.originConcurrencyPerReplica, 'workload.distinctKeysPerReplica must exceed physical capacity to exercise overload');
  expect(workload.slowOriginDelayMs > workload.originDelayMs, 'workload.slowOriginDelayMs must exceed ordinary origin delay');
  expect(limits.healthyRequestP99Ms <= workload.requestDeadlineMs, 'limits.healthyRequestP99Ms must fit the request deadline');
  expect(limits.faultRequestP99Ms >= limits.healthyRequestP99Ms, 'limits.faultRequestP99Ms must cover the healthy p99 limit');
  expect(limits.invalidationObservationMs >= limits.invalidationDeadlineMs, 'limits.invalidationObservationMs must cover the configured detection deadline');
  expect(limits.maxStaleMs >= limits.invalidationDeadlineMs, 'limits.maxStaleMs must cover the selected detection window; immediate consistency is not established');
  return errors;
}

export function checkM3Protocol(protocolBytes, agreement) {
  const protocolSha256 = createHash('sha256').update(protocolBytes).digest('hex');
  let protocol;
  let protocolErrors;
  try { protocol = JSON.parse(protocolBytes.toString()); protocolErrors = validateM3Protocol(protocol); }
  catch { protocolErrors = ['protocol must contain valid JSON']; }
  const agreementErrors = [];
  if (agreement === undefined) agreementErrors.push('numeric limits have not been agreed for this protocol SHA-256');
  else {
    agreementErrors.push(...objectErrors(agreement, ['schemaVersion', 'scope', 'protocolSha256', 'agreedByRole', 'agreedAt'], 'agreement'));
    if (!agreementErrors.length) {
      if (agreement.schemaVersion !== 1) agreementErrors.push('agreement.schemaVersion must be 1');
      if (agreement.scope !== 'local-synthetic') agreementErrors.push('agreement.scope must be local-synthetic');
      if (agreement.protocolSha256 !== protocolSha256) agreementErrors.push('agreement.protocolSha256 does not match the exact protocol bytes');
      if (!['workspace-user', 'service-owner'].includes(agreement.agreedByRole)) agreementErrors.push('agreement.agreedByRole must identify the agreeing role');
      if (!isUtcTimestamp(agreement.agreedAt)) agreementErrors.push('agreement.agreedAt must be a UTC timestamp');
    }
  }
  return {
    schemaVersion: 1, milestone: 'M3', stage: 'protocol-preflight', scope: 'local-synthetic', protocolSha256,
    protocolValid: protocolErrors.length === 0, agreementMatches: agreementErrors.length === 0,
    readyForRehearsal: protocolErrors.length === 0 && agreementErrors.length === 0,
    scenarioMatrixRun: false, deploymentQualified: false, milestoneAccepted: false,
    protocolErrors, agreementErrors,
  };
}
