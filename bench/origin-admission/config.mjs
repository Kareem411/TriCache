export const MiB = 1024 ** 2;
export const variants = ['none', 'p-limit', 'prototype'];
export const profiles = ['healthy-mixed', 'healthy-misses', 'cold-burst', 'redis-outage', 'slow-origin'];
export const policy = { concurrency: 4, maxPending: 8, queueWaitMs: 120 };
export const settings = { replicas: 3, appMemoryBytes: 192 * MiB, originMemoryBytes: 192 * MiB, redisMemoryBytes: 128 * MiB,
  driverMemoryBytes: 256 * MiB,
  originWorkers: 12, serviceMs: 80, slowServiceMs: 240, usefulDeadlineMs: 350, hardTimeoutMs: 6000,
  originTimeoutMs: 5000, seed: 3735928559 };
export const gates = { benefitPoints: 20, minimumBeneficialProfiles: 2, nativeBenefitPoints: 10,
  healthyUsefulLossPoints: 1, recoveryUsefulLossPoints: 2, healthyP99AbsoluteMs: 2, healthyP99Fraction: 0.05,
  healthyCpuAbsoluteMs: 25, healthyCpuFraction: 0.10, healthyMemoryAbsoluteBytes: 8 * MiB, healthyMemoryFraction: 0.15,
  maxMemoryLimitFraction: 0.9, maxDispatchP99Ms: 20 };

export function schedule(quick) { return quick ? { healthyEnd: 500, stressEnd: 1250, end: 4250 } : { healthyEnd: 2000, stressEnd: 5000, end: 8000 }; }
export function phase(at, times) { return at < times.healthyEnd ? 'healthy' : at < times.stressEnd ? 'stress' : 'recovery'; }

export function makeTrace(profile, quick, repetition) {
  const times = schedule(quick), trace = [];
  for (const [stage, begin, end] of [['healthy', 0, times.healthyEnd], ['stress', times.healthyEnd, times.stressEnd], ['recovery', times.stressEnd, times.end]]) {
    const rate = profile === 'healthy-misses' ? 90 : profile === 'healthy-mixed' ? 180 : stage === 'stress'
      ? profile === 'slow-origin' ? 180 : 360 : stage === 'healthy' ? 180 : 90;
    for (let j = 0; j < Math.round((end - begin) * rate / 1000); j++) {
      const index = trace.length, replica = (index + repetition) % settings.replicas;
      // Hashing the index avoids accidental alignment between key class and replica routing.
      const bucket = ((Math.imul(index + 1, 2654435761) ^ settings.seed ^ repetition) >>> 0) % 10;
      const kind = profile === 'healthy-misses' || (stage === 'stress' && ['cold-burst', 'slow-origin'].includes(profile)) ? 'unique'
        : profile === 'redis-outage' ? bucket < 2 ? 'hot' : bucket < 7 ? 'remote' : 'unique' : bucket < 8 ? 'hot' : 'unique';
      const key = kind === 'hot' ? `hot:${index % 32}` : `${kind}:${repetition}:${index}`;
      trace.push({ index, arrivalMs: begin + j * 1000 / rate, replica, key, kind, phase: stage });
    }
  }
  return trace;
}
