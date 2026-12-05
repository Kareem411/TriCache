import { setTimeout as sleep } from 'node:timers/promises';
import type { Backend } from './backends.ts';
import { makePayload } from './workload.ts';

export interface ProbeResults { originalExpiry: boolean; singleflight: boolean; mutationFence: boolean; details: Record<string, unknown> }
export interface ProbeClock { now(): number; wait(ms: number): Promise<void> }

export async function probeBackend(factory: (reader: boolean) => Promise<Backend>, payloadBytes: number,
  clock: ProbeClock = { now: () => Date.now(), wait: ms => sleep(ms) }): Promise<ProbeResults> {
  const ttlMs = 2000;
  const writer = await factory(false);
  let writerClosed = false;
  let reader: Backend | undefined;
  try {
    const expiresAt = clock.now() + ttlMs;
    await writer.put('probe:deadline', makePayload('probe:deadline', 1, payloadBytes, expiresAt), ttlMs);
    await clock.wait(600);
    await writer.close();
    writerClosed = true;
    reader = await factory(true); // Cold local state, same Redis namespace, different spill directory.
    let earlyMiss = false;
    const early = await reader.get('probe:deadline', async () => {
      earlyMiss = true;
      return makePayload('probe:deadline', 2, payloadBytes, clock.now() + ttlMs);
    }, ttlMs);
    const promotedBeforeExpiry = !earlyMiss && early.version === 1 && clock.now() < expiresAt;
    await clock.wait(Math.max(0, expiresAt - clock.now() + 150));
    const late = await reader.get('probe:deadline', async () => makePayload('probe:deadline', 2, payloadBytes, clock.now() + ttlMs), ttlMs);

    let calls = 0;
    const herd = await Promise.all(Array.from({ length: 16 }, () => reader!.get('probe:herd', async () => {
      calls++; await clock.wait(20);
      return makePayload('probe:herd', 1, payloadBytes, clock.now() + ttlMs);
    }, ttlMs)));

    let start!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const old = reader.get('probe:race', async () => {
      start(); await gate;
      return makePayload('probe:race', 1, payloadBytes, clock.now() + ttlMs);
    }, ttlMs);
    await started;
    let deleteFinished = false;
    const deletion = reader.delete('probe:race').then(() => { deleteFinished = true; });
    // A backend may serialize deletion behind the factory. Do not deadlock that valid strategy.
    try { await Promise.race([deletion, clock.wait(50)]); }
    finally { release(); }
    const deletionWasSerialized = !deleteFinished;
    await Promise.allSettled([old]);
    await deletion;
    const next = await reader.get('probe:race', async () => makePayload('probe:race', 2, payloadBytes, clock.now() + ttlMs), ttlMs);
    return { originalExpiry: promotedBeforeExpiry && late.version === 2, singleflight: calls === 1 && herd.every(value => value.version === 1),
      mutationFence: next.version === 2, details: { promotedBeforeExpiry, returnedVersionAfterOriginalExpiry: late.version,
        coalescedFactoryCalls: calls, deletionWasSerialized, returnedVersionAfterMutation: next.version } };
  } finally {
    if (reader) await reader.close();
    if (!writerClosed) await writer.close();
  }
}
