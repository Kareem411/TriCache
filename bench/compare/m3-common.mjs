import { setTimeout as sleep } from 'node:timers/promises';
import { resourceSampler, readCgroup } from './resources.ts';

export const monotonicMs = () => Number(process.hrtime.bigint()) / 1e6;
export const originKey = (namespace, key) => `item:${Buffer.from(JSON.stringify([namespace, key])).toString('base64url')}`;

// A phase must join every replica operation before the controller cleans up.
// The caller separates stop and start phases to preserve the fleet quota.
export async function replicaPhase(replicas, operation) {
  const results = await Promise.allSettled([...replicas].map(replica => Promise.resolve().then(() => operation(replica))));
  const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
  if (errors.length) throw new AggregateError(errors, `Replica phase failed: ${errors.map(String).join('; ')}`);
  return results.map(result => result.value);
}

export async function until(check, timeoutMs, label, intervalMs = 20) {
  const deadline = performance.now() + timeoutMs;
  do {
    const result = await check();
    if (performance.now() > deadline) break;
    if (result) return result;
    if (performance.now() >= deadline) break;
    await sleep(Math.min(intervalMs, Math.max(0, deadline - performance.now())));
  } while (performance.now() < deadline);
  throw new Error(`Timed out: ${label}`);
}

export function observeResources(intervalMs) {
  const monotonicStartMs = monotonicMs();
  const stop = resourceSampler(intervalMs);
  let final;
  return {
    current: () => ({ monotonicMs: monotonicMs(), cgroupBytes: readCgroup('usage'), cgroupLimitBytes: readCgroup('limit'), ...process.memoryUsage() }),
    finish: () => final ??= { monotonicStartMs, ...stop() },
  };
}

// Abandoning the HTTP caller never cancels the physical origin promise. The
// shared limiter keeps that reservation until the origin response actually ends.
export async function callerWait(work, timeoutMs, signal) {
  let timer, abandon;
  const stopped = new Promise((_, reject) => {
    abandon = () => reject(signal.reason ?? new DOMException('HTTP caller cancelled', 'AbortError'));
    if (signal?.aborted) abandon();
    else signal?.addEventListener('abort', abandon, { once: true });
    timer = setTimeout(() => reject(new DOMException('HTTP request deadline exceeded', 'TimeoutError')), timeoutMs);
  });
  try { return await Promise.race([work, stopped]); }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', abandon); }
}
