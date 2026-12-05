import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makePayload } from '../../bench/compare/workload.ts';
import { json } from '../../bench/compare/http.ts';
import { authorize } from './service.mjs';

/** Disposable synthetic authority, deliberately separate from cache/Redis state. */
export async function startOrigin({ token, port = 3001, hostname = '0.0.0.0', delayMs = 10 }) {
  if (typeof token !== 'string' || token.length < 24) throw new Error('Origin token is required');
  const versions = new Map();
  const server = createServer(async (request, response) => {
    if (!authorize(request.headers.authorization, token)) { json(response, 401, { error: 'unauthorized' }); return; }
    const url = new URL(request.url ?? '/', 'http://origin');
    const key = url.searchParams.get('key') ?? '';
    if (!/^item:[a-zA-Z0-9_-]{1,256}$/.test(key)) { json(response, 400, { error: 'invalid-key' }); return; }
    if (!['/value', '/write'].includes(url.pathname) || request.method !== (url.pathname === '/write' ? 'POST' : 'GET')) { json(response, 405, { error: 'method-not-allowed' }); return; }
    if (url.pathname === '/write' && !versions.has(key) && versions.size >= 1024) { json(response, 503, { error: 'synthetic-origin-capacity' }); return; }
    const version = (versions.get(key) ?? 1) + (url.pathname === '/write' ? 1 : 0);
    if (url.pathname === '/write') versions.set(key, version);
    else await sleep(delayMs);
    json(response, 200, makePayload(key, version, 2048, Date.now() + 30000));
  });
  server.headersTimeout = 5000; server.requestTimeout = 5000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, hostname, resolve); });
  return { server, close: () => new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); }) };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const origin = await startOrigin({ token: process.env.ORIGIN_TOKEN });
  process.once('SIGTERM', () => origin.close()); process.once('SIGINT', () => origin.close());
}
