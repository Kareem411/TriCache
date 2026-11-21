import { parentPort, workerData } from 'node:worker_threads';
import { setTimeout as sleep } from 'node:timers/promises';
import { call } from './http.mjs';
import { settings } from './config.mjs';

// process.hrtime uses the same monotonic clock in all threads of this process.
const now = () => Number(process.hrtime.bigint()) / 1e6;
const waitUntil = async at => { const left = at - now(); if (left > 0) await sleep(Math.ceil(left)); };
parentPort.on('message', async ({ trace, start, end }) => {
  try {
    const samples = [], pending = new Set(); let peakOutstanding = 0;
    for (const item of trace) {
      await waitUntil(start + item.arrivalMs); const dispatched = now();
      const operation = (async () => {
        const sample = { ...item, dispatchMs: Math.max(0, dispatched - start - item.arrivalMs) };
        try {
          const response = await call(`http://app-${item.replica}:3000/read?key=${encodeURIComponent(item.key)}`, workerData.token, { timeoutMs: settings.hardTimeoutMs });
          sample.status = response.status; sample.code = response.value.code;
          sample.wrong = response.status === 200 && (response.value.key !== item.key || response.value.version !== 1 || response.value.body !== 'x'.repeat(256));
        } catch (error) { sample.error = String(error); }
        sample.elapsedMs = now() - start - item.arrivalMs; samples.push(sample);
      })();
      pending.add(operation); void operation.finally(() => pending.delete(operation)); peakOutstanding = Math.max(peakOutstanding, pending.size);
    }
    await Promise.all(pending); await waitUntil(start + end);
    parentPort.postMessage({ samples, peakOutstanding });
  } catch (error) { parentPort.postMessage({ error: String(error) }); }
});
