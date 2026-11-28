import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { setTimeout as sleep } from 'node:timers/promises';
import { agent, body, checked, json } from './http.mjs';
import { settings } from './config.mjs';

const token = process.env.STUDY_TOKEN;
if (!token) throw new Error('Missing study token');
const now = () => Number(process.hrtime.bigint()) / 1e6;
const waitUntil = async at => { const left = at - now(); if (left > 0) await sleep(Math.ceil(left)); };
const cpuStats = () => Object.fromEntries(readFileSync('/sys/fs/cgroup/cpu.stat', 'utf8').trim().split('\n').map(line => {
  const [key, value] = line.split(/\s+/); return [key, Number(value)];
}));
let resultPromise;
let poolFailure;
const workers = Array.from({ length: settings.replicas }, () => {
  const worker = new Worker(new URL('./load-worker.mjs', import.meta.url), { workerData: { token } });
  worker.on('error', error => { poolFailure = String(error); }); return worker;
});
await Promise.all(workers.map(worker => new Promise(resolve => worker.once('online', resolve))));
const runWorker = (worker, config) => new Promise((resolve, reject) => {
  const onError = error => { worker.removeListener('message', onMessage); reject(error); };
  const onMessage = result => { worker.removeListener('error', onError); if (result.error) reject(new Error(result.error)); else resolve(result); };
  worker.once('message', onMessage); worker.once('error', onError); worker.postMessage(config);
});
async function drive({ trace, times, profile, leadMs }) {
  if (poolFailure) throw new Error(poolFailure);
  const cpuBefore = cpuStats();
  const cpuStart = process.cpuUsage(), start = now() + leadMs;
  const boundaries = {};
  const fault = (async () => {
    if (profile !== 'slow-origin') return;
    await waitUntil(start + times.healthyEnd);
    await checked('http://origin:3001/slow', token, { method: 'POST', data: { enabled: true } });
    boundaries.slowStartMs = now() - start;
    await waitUntil(start + times.stressEnd);
    await checked('http://origin:3001/slow', token, { method: 'POST', data: { enabled: false } });
    boundaries.slowEndMs = now() - start;
  })();
  const faultOutcome = fault.then(() => null, error => error);
  const results = await Promise.all(workers.map((worker, replica) => runWorker(worker, { trace: trace.filter(item => item.replica === replica), start, end: times.end })));
  const error = await faultOutcome; if (error) throw error;
  const samples = results.flatMap(result => result.samples);
  samples.sort((a, b) => a.index - b.index);
  const cpuAfter = cpuStats();
  return { samples, boundaries, controller: { node: process.version, platform: process.platform, cpu: process.cpuUsage(cpuStart),
    cgroupCpu: Object.fromEntries(Object.keys(cpuAfter).map(key => [key, cpuAfter[key] - cpuBefore[key]])),
    workerPeakOutstanding: results.map(result => result.peakOutstanding), elapsedMs: now() - start, rss: process.memoryUsage().rss,
    cgroupLimit: Number(readFileSync('/sys/fs/cgroup/memory.max', 'utf8')) } };
}
const server = createServer(async (request, response) => {
  if (request.headers.authorization !== `Bearer ${token}`) { json(response, 401, {}); return; }
  try {
    if (request.url === '/health') { json(response, 200, { ready: true, node: process.version }); return; }
    if (request.url === '/prime' && request.method === 'POST') {
      const trace = Array.from({ length: 150 }, (_, index) => ({ index, arrivalMs: index * 1000 / 150, replica: index % settings.replicas,
        key: index % 5 === 0 ? `prime:${index}` : `hot:${index % 32}`, kind: index % 5 === 0 ? 'unique' : 'hot', phase: 'healthy' }));
      json(response, 200, await drive({ trace, times: { healthyEnd: 1000, stressEnd: 1000, end: 1000 }, profile: 'healthy-mixed', leadMs: 100 })); return;
    }
    if (request.url === '/start' && request.method === 'POST') {
      if (resultPromise) throw new Error('Driver already used');
      const config = await body(request); resultPromise = drive(config);
      // A rejected result must be observed even before /result is requested.
      void resultPromise.catch(() => {}); json(response, 200, { leadMs: config.leadMs }); return;
    }
    if (request.url === '/result' && resultPromise) { json(response, 200, await resultPromise); return; }
    json(response, 404, {});
  } catch (error) { json(response, 500, { code: 'driver-error', error: String(error) }); }
});
server.listen(3002, '0.0.0.0');
process.once('SIGTERM', () => { agent.destroy(); for (const worker of workers) void worker.terminate(); server.close(() => process.exit(0)); server.closeIdleConnections(); });
