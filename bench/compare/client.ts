import { setTimeout as sleep } from 'node:timers/promises';
import { checkedJson, fetchJson, makeAgent } from './http.ts';
import type { CompareConfig } from './config.ts';
import type { Operation, Trace } from './workload.ts';
import { validatePayload } from './workload.ts';
import type { ReadReply } from './app.ts';
import { distribution } from './statistics.ts';
import { checkpointPlan, validCheckpointReply } from './checkpoints.ts';
import type { CheckpointReply, RequestCheckpoint } from './checkpoints.ts';

export interface RequestSample { index: number; key: string; write: boolean; arrivalMs: number; dispatchMs: number; responseMs: number; status: number; error: boolean; wrongValue: boolean; staleVersion: boolean; expiredValue: boolean; requiredVersion?: number; observedVersion?: number; readStartedAt?: number; payloadValidUntil?: number }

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

export async function driveTrace(url: string, token: string, trace: Trace, config: CompareConfig) {
  const agent = makeAgent(config.concurrency);
  const pending = new Set<Promise<void>>();
  const samples: RequestSample[] = [];
  const checkpoints: RequestCheckpoint[] = [];
  const points = new Map(checkpointPlan(config, trace).map(point => [point.index, point]));
  const versions = new Map<string, { version: number; acknowledgedAt: number }>();
  const start = performance.now();
  const cpu = process.cpuUsage();
  const run = async (operation: Operation) => {
    const dispatchMs = performance.now() - start;
    const expected = versions.get(operation.key);
    const requireVersion = expected && dispatchMs - expected.acknowledgedAt >= 100 ? expected.version : 1;
    const sample: RequestSample = { ...operation, dispatchMs, responseMs: 0, status: 0, error: false, wrongValue: false, staleVersion: false, expiredValue: false };
    try {
      const response = await fetchJson<ReadReply>(`${url}/${operation.write ? 'write' : 'value'}?key=${encodeURIComponent(operation.key)}`, token,
        { method: operation.write ? 'POST' : 'GET', agent, timeoutMs: config.requestTimeoutMs });
      sample.responseMs = performance.now() - start; // Do not time the benchmark's checksum validation.
      sample.status = response.status;
      sample.error = response.status !== 200;
      if (!sample.error) {
        sample.wrongValue = !Number.isFinite(response.body.readStartedAt) || !validatePayload(response.body.value, operation.key);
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
    } catch { sample.error = true; }
    finally { if (!sample.responseMs) sample.responseMs = performance.now() - start; samples.push(sample); }
  };
  try {
    for (const operation of trace.operations) {
      if (config.rate) {
        const wait = operation.arrivalMs - (performance.now() - start);
        if (wait > 0) await sleep(Math.ceil(wait));
      }
      if (pending.size >= config.concurrency) await Promise.race(pending);
      const point = points.get(operation.index);
      if (point) {
        const checkpoint: RequestCheckpoint = { ...point, requestedAtMs: performance.now() - start, completedAtMs: 0,
          completedBefore: samples.length, pendingBefore: pending.size, completedAfter: 0, pendingAfter: 0 };
        try {
          const snapshot = await checkedJson<CheckpointReply>(`${url}/checkpoint`, token, { method: 'POST', timeoutMs: config.requestTimeoutMs });
          if (!validCheckpointReply(snapshot)) throw new Error('Invalid checkpoint reply');
          checkpoint.snapshot = snapshot;
        } catch (error) { checkpoint.error = (error instanceof Error ? error.message : String(error)).slice(0, 500); }
        checkpoint.completedAtMs = performance.now() - start; checkpoint.completedAfter = samples.length; checkpoint.pendingAfter = pending.size;
        checkpoints.push(checkpoint);
      }
      const promise = run(operation);
      pending.add(promise);
      void promise.then(() => pending.delete(promise));
    }
    await Promise.all(pending);
    const elapsedMs = performance.now() - start;
    const used = process.cpuUsage(cpu);
    samples.sort((left, right) => left.index - right.index);
    return { samples, checkpoints, elapsedMs, requestsPerSecond: samples.length * 1000 / elapsedMs,
      offeredRequestsPerSecond: config.rate || null, loadModel: config.rate ? 'scheduled arrivals; queued latency includes dispatch backlog' : 'closed-loop concurrency',
      latencyMs: distribution(samples.map(value => value.responseMs - (config.rate ? value.arrivalMs : value.dispatchMs))),
      serviceLatencyMs: distribution(samples.map(value => value.responseMs - value.dispatchMs)),
      dispatchBacklogMs: config.rate ? distribution(samples.map(value => Math.max(0, value.dispatchMs - value.arrivalMs))) : null,
      errors: samples.filter(value => value.error).length, wrongValues: samples.filter(value => value.wrongValue).length,
      staleVersions: samples.filter(value => value.staleVersion).length, expiredValues: samples.filter(value => value.expiredValue).length,
      loadGeneratorCpuMs: (used.user + used.system) / 1000 };
  } finally { agent.destroy(); }
}
