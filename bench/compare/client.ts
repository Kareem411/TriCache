import { setTimeout as sleep } from 'node:timers/promises';
import { checkedJson, fetchJson, makeAgent } from './http.ts';
import type { CompareConfig } from './config.ts';
import type { Operation, Trace } from './workload.ts';
import { validatePayload } from './workload.ts';
import type { ReadReply } from './app.ts';
import { distribution } from './statistics.ts';

export interface RequestSample { index: number; key: string; write: boolean; arrivalMs: number; dispatchMs: number; responseMs: number; status: number; error: boolean; errorCode?: string; timedOut?: boolean; wrongValue: boolean; staleVersion: boolean; expiredValue: boolean; requiredVersion?: number; observedVersion?: number; readStartedAt?: number; payloadValidUntil?: number; replica?: number }

interface FleetTarget {
  urls: readonly string[];
  replicaFor(operation: Operation): number;
  /** Anchor offered arrivals and fault scheduling to the same controller clock. */
  start: number;
}

export async function warmApplication(url: string, token: string, keys: string[], config: CompareConfig): Promise<void> {
  const agent = makeAgent(config.concurrency);
  let next = 0;
  try {
    await Promise.all(Array.from({ length: config.concurrency }, async () => {
      while (next < keys.length) {
        const key = keys[next++];
        const result = await checkedJson<ReadReply>(`${url}/value?key=${encodeURIComponent(key)}`, token, { agent, timeoutMs: config.requestTimeoutMs });
        if (!validatePayload(result.value, key)) throw new Error('Warm-up returned an invalid payload');
      }
    }));
    await checkedJson(`${url}/drain`, token);
  } finally { agent.destroy(); }
}

export async function driveTrace(target: string | FleetTarget, token: string, trace: Trace, config: CompareConfig) {
  const fleet = typeof target === 'string' ? undefined : target;
  const urls = typeof target === 'string' ? [target] : target.urls;
  const routes = fleet && trace.operations.map(operation => {
    const index = fleet.replicaFor(operation);
    if (!Number.isSafeInteger(index) || index < 0 || index >= urls.length) throw new Error(`Invalid replica for operation ${operation.index}`);
    return index;
  });
  const agent = makeAgent(config.concurrency);
  const pending = new Set<Promise<void>>();
  const samples: RequestSample[] = [];
  const versions = new Map<string, { version: number; acknowledgedAt: number }>();
  const start = fleet?.start ?? performance.now();
  const cpu = process.cpuUsage();
  const run = async (operation: Operation, replica: number) => {
    const dispatchMs = performance.now() - start;
    const expected = versions.get(operation.key);
    const requireVersion = expected && dispatchMs - expected.acknowledgedAt >= 100 ? expected.version : 1;
    const sample: RequestSample = { ...operation, dispatchMs, responseMs: 0, status: 0, error: false, wrongValue: false, staleVersion: false, expiredValue: false };
    if (fleet) sample.replica = replica;
    try {
      const response = await fetchJson<ReadReply>(`${urls[replica]}/${operation.write ? 'write' : 'value'}?key=${encodeURIComponent(operation.key)}`, token,
        { method: operation.write ? 'POST' : 'GET', agent, timeoutMs: config.requestTimeoutMs });
      sample.responseMs = performance.now() - start; // Do not time the benchmark's checksum validation.
      sample.status = response.status;
      sample.error = response.status !== 200;
      sample.timedOut = response.status === 504;
      if (sample.error) sample.errorCode = (response.body as unknown as { error?: string }).error;
      if (!sample.error) {
        sample.wrongValue = !Number.isFinite(response.body.readStartedAt) || !validatePayload(response.body.value, operation.key) ||
          (fleet !== undefined && response.body.value.version !== 1); // The outage runner uses read-only traces.
        if (!sample.wrongValue) {
          sample.requiredVersion = requireVersion;
          sample.observedVersion = response.body.value.version;
          sample.readStartedAt = response.body.readStartedAt;
          sample.payloadValidUntil = response.body.value.validUntil;
          if (operation.write) {
            const previous = versions.get(operation.key);
            if (!previous || response.body.value.version > previous.version) versions.set(operation.key,
              { version: response.body.value.version, acknowledgedAt: performance.now() - start });
          } else {
            sample.staleVersion = response.body.value.version < requireVersion;
            // Both timestamps originate in the same Docker VM; transport/admission gets 100ms slack.
            sample.expiredValue = response.body.readStartedAt > response.body.value.validUntil + 100;
          }
        }
      }
    } catch (error) {
      sample.error = true;
      const failure = error as { name?: string; code?: string; cause?: { name?: string } };
      sample.timedOut = failure?.name === 'TimeoutError' || failure?.cause?.name === 'TimeoutError' || failure?.code === 'ETIMEDOUT';
      sample.errorCode = sample.timedOut ? 'transport-timeout' : 'transport-error';
    }
    finally { if (!sample.responseMs) sample.responseMs = performance.now() - start; samples.push(sample); }
  };
  try {
    for (const [index, operation] of trace.operations.entries()) {
      if (config.rate) {
        // Timers can wake before a high-resolution deadline; never dispatch early.
        let wait = operation.arrivalMs - (performance.now() - start);
        while (wait > 0) {
          await sleep(Math.ceil(wait));
          wait = operation.arrivalMs - (performance.now() - start);
        }
      }
      if (pending.size >= config.concurrency) await Promise.race(pending);
      const promise = run(operation, routes?.[index] ?? 0);
      pending.add(promise);
      void promise.then(() => pending.delete(promise));
    }
    await Promise.all(pending);
    const elapsedMs = performance.now() - start;
    const used = process.cpuUsage(cpu);
    samples.sort((left, right) => left.index - right.index);
    return { samples, elapsedMs, requestsPerSecond: samples.length * 1000 / elapsedMs,
      offeredRequestsPerSecond: config.rate || null, loadModel: config.rate ? 'scheduled arrivals; queued latency includes dispatch backlog' : 'closed-loop concurrency',
      latencyMs: distribution(samples.map(value => value.responseMs - (config.rate ? value.arrivalMs : value.dispatchMs))),
      serviceLatencyMs: distribution(samples.map(value => value.responseMs - value.dispatchMs)),
      dispatchBacklogMs: config.rate ? distribution(samples.map(value => Math.max(0, value.dispatchMs - value.arrivalMs))) : null,
      errors: samples.filter(value => value.error).length, wrongValues: samples.filter(value => value.wrongValue).length,
      rejections: samples.filter(value => value.status === 503).length,
      timeouts: samples.filter(value => value.timedOut).length,
      transportErrors: samples.filter(value => value.status === 0 && !value.timedOut).length,
      staleVersions: samples.filter(value => value.staleVersion).length, expiredValues: samples.filter(value => value.expiredValue).length,
      loadGeneratorCpuMs: (used.user + used.system) / 1000 };
  } finally { agent.destroy(); }
}
