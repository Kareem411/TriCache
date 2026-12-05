import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { json, readJson } from './http.ts';
import { makePayload } from './workload.ts';

export function startOrigin(token: string, port = 3001) {
  const versions = new Map<string, number>();
  let reads = 0, writes = 0, active = 0;
  let delayMs = 8, payloadBytes = 2048, ttlMs = 60000;
  const readStarts: number[] = [];
  let recordReadStarts = false;
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) { json(response, 401, { error: 'Unauthorized' }); return; }
    const url = new URL(request.url ?? '/', 'http://origin');
    try {
      if (url.pathname === '/health') { json(response, 200, { ready: true }); return; }
      if (url.pathname === '/stats') { json(response, 200, { reads, writes, active, nowMs: performance.now() }); return; }
      if (url.pathname === '/read-starts' && recordReadStarts) {
        json(response, 200, { reads, active, readStarts }); return;
      }
      if (url.pathname === '/reset' && request.method === 'POST') {
        if (active) throw new Error('Cannot reset origin while requests are active');
        const config = await readJson(request) as { originDelayMs: number; payloadBytes: number; ttlMs: number; recordReadStarts?: boolean };
        if (![config.originDelayMs, config.payloadBytes, config.ttlMs].every(Number.isSafeInteger) || config.originDelayMs < 0 || config.payloadBytes < 1 || config.payloadBytes > 65536 || config.ttlMs < 1) throw new Error('Invalid origin settings');
        delayMs = config.originDelayMs; payloadBytes = config.payloadBytes; ttlMs = config.ttlMs;
        recordReadStarts = config.recordReadStarts === true; readStarts.length = 0;
        versions.clear(); reads = 0; writes = 0;
        json(response, 200, { reset: true }); return;
      }
      const key = url.searchParams.get('key') ?? '';
      if (!/^(?:item|scan|probe):[a-zA-Z0-9_-]{1,80}$/.test(key)) { json(response, 400, { error: 'Invalid synthetic key' }); return; }
      if (url.pathname === '/write' && request.method === 'POST') {
        const version = (versions.get(key) ?? 1) + 1;
        versions.set(key, version); writes++;
        json(response, 200, makePayload(key, version, payloadBytes, Date.now() + ttlMs)); return;
      }
      if (url.pathname !== '/value') { json(response, 404, { error: 'Not found' }); return; }
      // Capture before the delay to expose in-flight invalidation races, like an old query snapshot.
      const version = versions.get(key) ?? 1;
      active++; reads++;
      if (recordReadStarts && readStarts.length < 50000) readStarts.push(performance.now());
      try {
        if (delayMs) await sleep(delayMs);
        json(response, 200, makePayload(key, version, payloadBytes, Date.now() + ttlMs));
      } finally { active--; }
    } catch { json(response, 500, { error: 'Synthetic origin operation failed' }); }
  });
  server.listen(port, '0.0.0.0');
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const token = process.env.BENCH_TOKEN;
  if (!token) throw new Error('BENCH_TOKEN is required');
  const server = startOrigin(token);
  const stop = () => { server.close(() => process.exit(0)); server.closeIdleConnections(); };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
}
