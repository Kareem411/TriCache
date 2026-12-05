import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { json, readJson } from './http.ts';
import { makePayload } from './workload.ts';
import { monotonicMs, observeResources, until } from './m3-common.mjs';
import { validateM3Protocol } from './m3-protocol.mjs';

export async function startM3Origin({ token, protocol, port = 3001, hostname = '0.0.0.0' }) {
  if (!token || validateM3Protocol(protocol).length) throw new Error('Invalid M3 origin configuration');
  const resources = observeResources(protocol.resources.sampleIntervalMs);
  const versions = new Map(), timeline = [];
  let active = 0, peakActive = 0, reads = 0, writes = 0, truncated = false;
  let delayMs = protocol.workload.originDelayMs;
  const state = () => ({ active, peakActive, reads, writes, truncated, monotonicMs: monotonicMs(), resources: resources.current() });
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) { json(response, 401, { error: 'Unauthorized' }); return; }
    const url = new URL(request.url ?? '/', 'http://origin');
    try {
      if (url.pathname === '/health' || url.pathname === '/admin/state') { json(response, 200, state()); return; }
      if (url.pathname === '/admin/report') { json(response, 200, { ...state(), timeline, resources: resources.finish() }); return; }
      if (url.pathname === '/admin/delay' && request.method === 'POST') {
        const input = await readJson(request, 1024);
        if (![protocol.workload.originDelayMs, protocol.workload.slowOriginDelayMs].includes(input.delayMs)) throw new Error('Delay is outside the agreed protocol');
        delayMs = input.delayMs; json(response, 200, { delayMs }); return;
      }
      const key = url.searchParams.get('key') ?? '';
      const replica = Number(url.searchParams.get('replica'));
      const requestId = url.searchParams.get('request') ?? '';
      if (!/^item:[a-zA-Z0-9_-]{1,256}$/.test(key) || !Number.isInteger(replica) || replica < 0 || replica >= protocol.topology.replicas ||
        !/^[a-zA-Z0-9_-]{1,80}$/.test(requestId)) { json(response, 400, { error: 'Invalid synthetic origin request' }); return; }
      const write = url.pathname === '/write' && request.method === 'POST';
      if (!write && url.pathname !== '/value') { json(response, 404, { error: 'Not found' }); return; }
      const version = (versions.get(key) ?? 1) + (write ? 1 : 0);
      if (write) { versions.set(key, version); writes++; } else reads++;
      active++; peakActive = Math.max(peakActive, active);
      const entry = { startedAtMs: monotonicMs(), replica, requestId, key, version, operation: write ? 'write' : 'read', activeAtStart: active };
      if (timeline.length < 50000) timeline.push(entry); else truncated = true;
      try {
        // Capture the version before delay, preserving an actual racing-fill case.
        // Client abandonment does not stop this physical synthetic origin work.
        if (!write && delayMs) await sleep(delayMs);
        json(response, 200, makePayload(key, version, protocol.workload.payloadBytes, Date.now() + protocol.workload.ttlMs));
      } finally { entry.finishedAtMs = monotonicMs(); active--; }
    } catch { if (!response.headersSent) json(response, 500, { error: 'Synthetic origin operation failed' }); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, hostname, resolve); });
  return { server, state, close: async () => {
    await until(() => active === 0, protocol.limits.shutdownDrainMs, 'origin physical work drain');
    await new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); });
    return { ...state(), timeline, resources: resources.finish() };
  } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const origin = await startM3Origin({ token: process.env.M3_TOKEN, protocol: JSON.parse(process.env.M3_PROTOCOL ?? 'null') });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    try { console.log(JSON.stringify({ event: 'm3-origin-final', ...await origin.close() })); }
    catch (error) { console.error(String(error)); process.exitCode = 1; }
  };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
}
