import { createServer } from 'node:http';
import { body, json, payload } from './http.mjs';
import { settings } from './config.mjs';

const token = process.env.STUDY_TOKEN;
if (!token) throw new Error('Missing study token');
let active = 0, slow = false, jobs = [], queue = [], peakActive = 0, peakQueued = 0, rejected = 0;
const pump = () => {
  while (active < settings.originWorkers && queue.length) {
    const { job, response } = queue.shift();
    active++; peakActive = Math.max(peakActive, active);
    job.startedMs = performance.now(); job.serviceMs = slow ? settings.slowServiceMs : settings.serviceMs;
    setTimeout(() => {
      job.endedMs = performance.now(); active--;
      json(response, 200, payload(job.key)); pump();
    }, job.serviceMs);
  }
};
const server = createServer(async (request, response) => {
  if (request.headers.authorization !== `Bearer ${token}`) { json(response, 401, {}); return; }
  const url = new URL(request.url, 'http://origin');
  try {
    if (url.pathname === '/health') { json(response, 200, { ready: true, node: process.version }); return; }
    if (url.pathname === '/stats') { json(response, 200, { active, queued: queue.length, peakActive, peakQueued, rejected, jobs }); return; }
    if (url.pathname === '/reset' && request.method === 'POST') {
      if (active || queue.length) throw new Error('Origin is not drained');
      jobs = []; peakActive = 0; peakQueued = 0; rejected = 0; slow = false; json(response, 200, {}); return;
    }
    if (url.pathname === '/slow' && request.method === 'POST') { slow = (await body(request)).enabled === true; json(response, 200, { slow }); return; }
    if (url.pathname !== '/value') { json(response, 404, {}); return; }
    const key = url.searchParams.get('key'), id = url.searchParams.get('id');
    if (!key || !/^[a-z0-9:-]{1,100}$/.test(key) || !id) throw new Error('Invalid synthetic request');
    if (queue.length >= 4096) { rejected++; json(response, 503, { code: 'origin-full' }); return; }
    const job = { key, id, arrivedMs: performance.now() }; jobs.push(job);
    response.once('close', () => { if (!response.writableEnded) job.disconnectedMs = performance.now(); });
    queue.push({ job, response }); peakQueued = Math.max(peakQueued, queue.length); pump();
  } catch (error) { json(response, 500, { code: 'origin-error', error: String(error) }); }
});
server.listen(3001, '0.0.0.0');
process.once('SIGTERM', () => { server.close(() => process.exit(0)); server.closeIdleConnections(); });
