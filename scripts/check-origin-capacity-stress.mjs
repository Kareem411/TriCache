#!/usr/bin/env node
import { OriginCapacityLimiter, CacheCapacityError } from '../dist/index.js';

const capacity = 8;
const burstSize = 128;
const waves = 64;
const limiter = new OriginCapacityLimiter({ maxConcurrent: capacity });
let physicalActive = 0;
let physicalPeak = 0;
let started = 0;
let rejected = 0;
let queuedPeak = 0;
let heapPeak = process.memoryUsage().heapUsed;
const heapStart = heapPeak;
let heapAfterCooldown = heapPeak;

for (let wave = 0; wave < waves; wave++) {
  let releasePhysical;
  const physicalGate = new Promise(resolve => { releasePhysical = resolve; });
  let settledCallers = 0;
  const requests = Array.from({ length: burstSize }, () => limiter.run(async () => {
    started++;
    physicalActive++;
    physicalPeak = Math.max(physicalPeak, physicalActive);
    try { return await physicalGate; }
    finally { physicalActive--; }
  }).then(value => { settledCallers++; return value; }, error => {
    settledCallers++;
    if (!(error instanceof CacheCapacityError)) throw error;
    return undefined;
  }));

  await new Promise(resolve => setImmediate(resolve));
  const active = limiter.metrics().active;
  const queued = requests.length - settledCallers - active;
  queuedPeak = Math.max(queuedPeak, queued);
  if (active !== capacity || queued !== 0 || physicalActive !== capacity) {
    throw new Error(`Wave ${wave}: active=${active}, physical=${physicalActive}, queued=${queued}`);
  }
  rejected += settledCallers;
  heapPeak = Math.max(heapPeak, process.memoryUsage().heapUsed);

  releasePhysical();
  const outcomes = await Promise.allSettled(requests);
  const errors = outcomes.filter(outcome => outcome.status === 'rejected');
  if (errors.length !== 0 || limiter.metrics().active !== 0 || physicalActive !== 0) {
    throw new Error(`Wave ${wave}: failed to drain all physical work`);
  }
  heapAfterCooldown = process.memoryUsage().heapUsed;
  heapPeak = Math.max(heapPeak, heapAfterCooldown);
}

if (typeof global.gc === 'function') global.gc();
const metrics = limiter.metrics();
if (physicalPeak !== capacity || queuedPeak !== 0 || metrics.active !== 0 ||
    started !== waves * capacity || rejected !== waves * (burstSize - capacity) ||
    metrics.completed !== started || metrics.rejected !== rejected) {
  throw new Error('Final origin-capacity stress invariants failed');
}

console.log(JSON.stringify({
  result: 'passed',
  capacity,
  burstSize,
  waves,
  started,
  rejected,
  physicalPeak,
  queuedPeak,
  activeAfterCooldown: metrics.active,
  heapBytes: {
    start: heapStart,
    peak: heapPeak,
    afterCooldown: heapAfterCooldown,
    afterGc: process.memoryUsage().heapUsed,
    informationalOnly: true,
  },
}));
