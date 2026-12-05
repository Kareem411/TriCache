import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lookup } from 'node:dns/promises';
import { CacheService, CacheCapacityError, CacheInvalidationUnavailableError, OriginCapacityLimiter } from '../../dist/index.js';
import { fetchJson, json, readJson, makeAgent } from '../../bench/compare/http.ts';
import { callerWait, originKey, until } from '../../bench/compare/m3-common.mjs';
import { createServiceTelemetry, joinPrometheus } from '../../bench/compare/service-telemetry.mjs';
import { validatePayload } from '../../bench/compare/workload.ts';

export const NAMESPACES = ['service', 'service:a'];
export function authorize(header, token) {
  const digest = value => createHash('sha256').update(value).digest();
  return typeof header === 'string' && timingSafeEqual(digest(header), digest(`Bearer ${token}`));
}

/** Local integration reference. Replace the synthetic origin and agree staging limits before deployment. */
export async function startService({ readToken, controlToken, metricsToken, originToken, originUrl = 'http://origin:3001',
  redisHost = 'redis', redisPort = 6379, port = 3000, hostname = '0.0.0.0', cacheOptions = () => ({}) }) {
  const tokens = [readToken, controlToken, metricsToken, originToken];
  if (tokens.some(value => typeof value !== 'string' || value.length < 24) || new Set(tokens).size !== tokens.length) throw new Error('Four distinct tokens of at least 24 characters are required');
  const target = new URL(originUrl);
  if (target.protocol !== 'http:' || target.username || target.password) throw new Error('The local reference requires a private HTTP origin without URL credentials');
  const limiter = new OriginCapacityLimiter({ maxConcurrent: 4 });
  const agent = makeAgent(4), telemetry = createServiceTelemetry(NAMESPACES);
  const caches = new Map();
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  let stopping = false, mode = 'cache', active = 0, closing;
  try {
    for (const namespace of NAMESPACES) caches.set(namespace, new CacheService({
      ...cacheOptions(namespace), namespace, redisHost, redisPort, redisTls: false, disableDisk: true,
      invalidationBackplane: true, awaitInvalidationBackplane: true, backplaneMode: 'pubsub',
      rejectCachedReadsOnInvalidationLoss: true, failReadinessOnDegraded: true, backplaneMaxStalenessMs: 500,
      redisCommandTimeoutMs: 200, l2CircuitBreakerThreshold: 1, l2CircuitBreakerCooldownMs: 500,
      l1MaxEntries: 128, l1MaxBytes: 1024 * 1024, adaptiveTtl: false, ttlJitterFactor: 0,
      maxConcurrentFetches: 4, maxBackgroundRefreshes: 1, originCapacityLimiter: limiter,
      diskCacheDir: '/cache/spill', snapshotPath: '/cache/snapshot', logger,
    }));
    await Promise.all([...caches.values()].map(cache => cache.ready()));
  } catch (error) {
    limiter.close(); agent.destroy(); await Promise.allSettled([...caches.values()].map(cache => cache.destroy())); throw error;
  }
  const state = () => ({ stopping, mode, activeRequests: active, origin: limiter.metrics(), telemetry: telemetry.snapshot(),
    caches: [...caches].map(([namespace, cache]) => ({ namespace, health: cache.health() })) });
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://service');
    if (url.pathname === '/livez') { json(response, 200, { live: true }); return; }
    if (url.pathname === '/metrics') {
      if (!authorize(request.headers.authorization, metricsToken)) { json(response, 401, { error: 'unauthorized' }); return; }
      response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
      response.end(joinPrometheus(telemetry.toPrometheusText(), limiter.toPrometheusText(), ...[...caches.values()].map(cache => CacheService.toPrometheusText(cache.metrics())))); return;
    }
    const control = authorize(request.headers.authorization, controlToken);
    if (['/readyz', '/admin/state', '/admin/route'].includes(url.pathname)) {
      if (!control) { json(response, 401, { error: 'unauthorized' }); return; }
      if (url.pathname === '/readyz') {
        const ready = !stopping && (mode === 'origin' || [...caches.values()].every(cache => cache.health().healthy));
        json(response, ready ? 200 : 503, { ready, mode }); return;
      }
      if (url.pathname === '/admin/state' && request.method === 'GET') { json(response, 200, state()); return; }
      if (url.pathname === '/admin/route' && request.method === 'POST') {
        try {
          const input = await readJson(request, 1024);
          if (stopping || !['cache', 'origin'].includes(input.mode)) { json(response, 409, { error: 'route-unavailable' }); return; }
          if (input.mode === 'cache' && [...caches.values()].some(cache => cache.metrics().backplane.readProtectionActive)) {
            json(response, 409, { error: 'consumer-not-ready' }); return;
          }
          mode = input.mode; json(response, 200, { mode });
        } catch { json(response, 400, { error: 'invalid-route-request' }); }
        return;
      }
      json(response, 405, { error: 'method-not-allowed' }); return;
    }
    if (!['/value', '/write'].includes(url.pathname)) { json(response, 404, { error: 'not-found' }); return; }
    const started = performance.now(), namespace = url.searchParams.get('namespace') ?? NAMESPACES[0];
    const permitted = url.pathname === '/write' ? control : authorize(request.headers.authorization, readToken);
    let observed = false;
    const observe = status => { if (!observed) { observed = true; telemetry.observeRequest(permitted ? namespace : '__other__', (performance.now() - started) / 1000, status); } };
    response.once('finish', () => observe(response.statusCode)); response.once('close', () => observe(response.writableFinished ? response.statusCode : 499));
    if (!permitted) { json(response, 401, { error: 'unauthorized' }); return; }
    const cache = caches.get(namespace), key = url.searchParams.get('key') ?? '';
    if (!cache || !/^[a-zA-Z0-9:_-]{1,40}$/.test(key)) { json(response, 400, { error: 'invalid-key-or-namespace' }); return; }
    if (request.method !== (url.pathname === '/write' ? 'POST' : 'GET')) { json(response, 405, { error: 'method-not-allowed' }); return; }
    if (stopping) { json(response, 503, { error: 'shutdown' }); return; }
    const controller = new AbortController();
    const abandoned = () => { if (!response.writableFinished) controller.abort(new DOMException('Caller left', 'AbortError')); };
    response.once('close', abandoned);
    let physicalStarts = 0, committedVersion, route = mode;
    active++;
    try {
      const load = async () => {
        physicalStarts++; telemetry.originAttempt(namespace, url.pathname === '/write' ? 'write' : 'read');
        const encoded = originKey(namespace, key);
        const result = await fetchJson(`${originUrl}${url.pathname}?key=${encoded}`, originToken,
          { method: request.method, agent, timeoutMs: 5000 });
        if (result.status !== 200 || !validatePayload(result.body, encoded)) throw new Error('Invalid authoritative response');
        return result.body;
      };
      const work = async () => {
        if (url.pathname === '/write') {
          const value = await limiter.run(load); committedVersion = value.version;
          await cache.delete(key); return value;
        }
        if (mode === 'origin') { route = 'origin'; return limiter.run(load); }
        try { return await cache.get(key, load, 30); }
        catch (error) {
          if (!(error instanceof CacheInvalidationUnavailableError) || physicalStarts) throw error;
          route = 'origin-fallback'; return limiter.run(load);
        }
      };
      const value = await callerWait(work(), 2000, controller.signal);
      if (route === 'cache' && cache.metrics().backplane.readProtectionActive) throw new CacheInvalidationUnavailableError('service_gate_recheck', Date.now());
      json(response, 200, { value, route });
    } catch (error) {
      const partial = committedVersion !== undefined;
      const status = partial ? 503 : error instanceof CacheCapacityError ? 503 : error instanceof CacheInvalidationUnavailableError ? 503 : error.name === 'TimeoutError' ? 504 : stopping ? 503 : error.name === 'AbortError' ? 499 : 502;
      const code = partial ? 'invalidation-unacknowledged' : error instanceof CacheCapacityError ? 'capacity' : error instanceof CacheInvalidationUnavailableError ? 'invalidation' : status === 504 ? 'deadline' : stopping ? 'shutdown' : 'origin-unavailable';
      if (!response.destroyed) json(response, status, { error: code, originCommitted: partial, committedVersion });
    } finally { active--; response.removeListener('close', abandoned); }
  });
  server.headersTimeout = 5000; server.requestTimeout = 5000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, hostname, resolve); });
  return { server, state, close: () => closing ??= (async () => {
    stopping = true; limiter.close();
    await Promise.all([...caches.values()].map(cache => cache.destroy()));
    await until(() => active === 0 && limiter.metrics().active === 0, 5000, 'service physical drain');
    await new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); }); agent.destroy();
    return state();
  })() };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = await startService({ readToken: process.env.APP_READ_TOKEN, controlToken: process.env.APP_CONTROL_TOKEN,
    metricsToken: process.env.METRICS_TOKEN, originToken: process.env.ORIGIN_TOKEN,
    redisHost: (await lookup(process.env.REDIS_HOST ?? 'redis', { family: 4 })).address });
  const stop = () => { app.close().then(() => console.log('Service drained')).catch(() => { console.error('Service drain failed'); process.exitCode = 1; }); };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
}
