import { createServer } from 'node:http';
import { setImmediate as nextTurn } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CacheService, CacheCapacityError, CacheInvalidationUnavailableError, OriginCapacityLimiter } from '../../dist/index.js';
import { fetchJson, json, readJson, makeAgent } from './http.ts';
import { validatePayload } from './workload.ts';
import { callerWait, monotonicMs, observeResources, originKey, until } from './m3-common.mjs';
import { validateM3Protocol } from './m3-protocol.mjs';
import { createServiceTelemetry, joinPrometheus } from './service-telemetry.mjs';

export async function startM3App({ token, protocol, replica, generation = 0, originUrl = 'http://origin:3001', redisHost = 'redis', port = 3000, hostname = '0.0.0.0' }) {
  if (!token || validateM3Protocol(protocol).length || !Number.isInteger(replica) || replica < 0 || replica >= protocol.topology.replicas ||
    !Number.isSafeInteger(generation) || generation < 0) throw new Error('Invalid M3 application configuration');
  const limiter = new OriginCapacityLimiter({ maxConcurrent: protocol.topology.originConcurrencyPerReplica });
  const agent = makeAgent(protocol.topology.originConnectionsPerReplica);
  const resources = observeResources(protocol.resources.sampleIntervalMs);
  const telemetry = createServiceTelemetry(protocol.readContract.namespaces);
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const caches = new Map();
  const requests = [], events = [];
  let sequence = 0, activeRequests = 0, peakPhysical = 0, queuedPeak = 0, truncated = false, stopping = false, mode = 'cache';
  const sampleAdmission = () => {
    peakPhysical = Math.max(peakPhysical, limiter.metrics().active);
    queuedPeak = Math.max(queuedPeak, Object.values(agent.requests).reduce((sum, values) => sum + values.length, 0));
  };
  const admissionTimer = setInterval(sampleAdmission, protocol.resources.sampleIntervalMs);
  admissionTimer.unref();
  try {
    for (const namespace of protocol.readContract.namespaces) {
      const cache = new CacheService({ namespace, redisHost, redisTls: false, disableDisk: true,
        invalidationBackplane: true, awaitInvalidationBackplane: true, backplaneMode: protocol.readContract.invalidationMode,
        rejectCachedReadsOnInvalidationLoss: true, failReadinessOnDegraded: true,
        backplaneMaxStalenessMs: protocol.limits.invalidationDeadlineMs, backplaneStreamBlockMs: 50,
        redisCommandTimeoutMs: 200, l2CircuitBreakerThreshold: 1, l2CircuitBreakerCooldownMs: 500,
        diskCacheDir: '/cache/spill', snapshotPath: '/cache/snapshot',
        l1MaxEntries: 128, l1MaxBytes: 1024 * 1024, adaptiveTtl: false, ttlJitterFactor: 0,
        originCapacityLimiter: limiter, logger });
      caches.set(namespace, cache);
    }
    await Promise.all([...caches.values()].map(cache => cache.ready()));
  } catch (error) {
    clearInterval(admissionTimer); limiter.close(); agent.destroy(); resources.finish();
    await Promise.allSettled([...caches.values()].map(cache => cache.destroy()));
    throw error;
  }
  const cacheStates = () => [...caches].map(([namespace, cache]) => ({ namespace, destroyed: cache.health().reasons.includes('cache_destroyed'),
    health: cache.health(), backplane: cache.metrics().backplane }));
  const state = () => ({ replica, generation, stopping, mode, activeRequests, origin: limiter.metrics(), peakPhysical, queuedPeak,
    requests: requests.length, truncated, caches: cacheStates(), resources: resources.current(), telemetry: telemetry.snapshot() });
  const physical = async (namespace, key, requestId, write = false) => {
    sampleAdmission();
    const encoded = originKey(namespace, key);
    telemetry.originAttempt(namespace, write ? 'write' : 'read');
    try {
      const result = await fetchJson(`${originUrl}/${write ? 'write' : 'value'}?key=${encoded}&replica=${replica}&request=${requestId}`, token,
        { agent, method: write ? 'POST' : 'GET', timeoutMs: Math.max(protocol.limits.shutdownDrainMs, protocol.workload.requestDeadlineMs) });
      if (result.status !== 200 || !validatePayload(result.body, encoded)) throw new Error('Authoritative origin response failed validation');
      return result.body;
    } finally { await nextTurn(); sampleAdmission(); }
  };
  const metricsText = () => joinPrometheus(telemetry.toPrometheusText(), limiter.toPrometheusText(),
    ...[...caches.values()].map(cache => CacheService.toPrometheusText(cache.metrics())));
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://app');
    if (['/value', '/write'].includes(url.pathname)) {
      const started = monotonicMs();
      const namespace = request.headers.authorization === `Bearer ${token}` ? url.searchParams.get('namespace') ?? protocol.readContract.namespaces[0] : '__other__';
      let observed = false;
      const observe = status => { if (!observed) { observed = true; telemetry.observeRequest(namespace, (monotonicMs() - started) / 1000, status); } };
      response.once('finish', () => observe(response.statusCode));
      response.once('close', () => observe(response.writableFinished ? response.statusCode : 499));
    }
    if (url.pathname === '/livez') { json(response, 200, { live: true }); return; }
    if (request.headers.authorization !== `Bearer ${token}`) { json(response, 401, { error: 'Unauthorized' }); return; }
    if (url.pathname === '/readyz') {
      const ready = !stopping && (mode === 'origin' || [...caches.values()].every(cache => cache.health().healthy));
      json(response, ready ? 200 : 503, { ready }); return;
    }
    try {
      if (url.pathname === '/admin/state') { sampleAdmission(); json(response, 200, state()); return; }
      if (url.pathname === '/admin/report') { sampleAdmission(); json(response, 200, { ...state(), requestLog: requests, events, resources: resources.finish() }); return; }
      if (url.pathname === '/metrics') {
        const text = metricsText();
        response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' }); response.end(text); return;
      }
      if (url.pathname === '/admin/route' && request.method === 'POST') {
        const input = await readJson(request, 1024);
        if (stopping || !['cache', 'origin'].includes(input.mode)) { json(response, 409, { error: 'Route unavailable' }); return; }
        mode = input.mode; const event = { event: 'route', mode, atMs: monotonicMs() }; events.push(event); json(response, 200, event); return;
      }
      if (url.pathname === '/admin/invalidation' && request.method === 'POST') {
        const input = await readJson(request, 1024);
        if (stopping || !['disconnect', 'reconnect'].includes(input.action)) { json(response, 409, { error: 'Invalidation control unavailable' }); return; }
        const event = { event: 'invalidation', action: input.action, atMs: monotonicMs() }; events.push(event);
        for (const cache of caches.values()) {
          const consumer = cache[protocol.readContract.invalidationMode === 'stream' ? 'streamClient' : 'subClient'];
          if (input.action === 'disconnect') consumer.disconnect(); else await consumer.connect();
        }
        json(response, 200, { ...event, caches: cacheStates() }); return;
      }
      if (url.pathname === '/admin/ping') {
        const pings = await Promise.all([...caches.values()].map(cache => cache.ping()));
        json(response, 200, { pings, caches: cacheStates() }); return;
      }
    } catch { json(response, 500, { error: 'Rehearsal control failed' }); return; }
    const namespace = url.searchParams.get('namespace') ?? protocol.readContract.namespaces[0];
    const key = url.searchParams.get('key') ?? '';
    const requestedRoute = url.searchParams.get('route');
    const cache = caches.get(namespace);
    if (!cache || !/^[a-zA-Z0-9:_-]{1,40}$/.test(key) || !['/value', '/write'].includes(url.pathname) ||
      (requestedRoute !== null && requestedRoute !== 'origin')) { json(response, 400, { error: 'Invalid synthetic request' }); return; }
    const controller = new AbortController();
    const abandoned = () => { if (!response.writableFinished) controller.abort(new DOMException('HTTP caller left', 'AbortError')); };
    request.once('aborted', abandoned); response.once('close', abandoned);
    const entry = { requestId: `r${replica}g${generation}q${++sequence}`, namespace, key, operation: url.pathname === '/write' ? 'write' : 'read',
      startedAtMs: monotonicMs(), mode: requestedRoute ?? mode, gateBefore: cache.metrics().backplane.readProtectionActive, physicalStarts: 0 };
    activeRequests++;
    let status = 200, errorCode;
    try {
      if (stopping) { status = 503; errorCode = 'shutdown'; }
      else {
        const load = async () => { entry.physicalStarts++; return physical(namespace, key, entry.requestId, entry.operation === 'write'); };
        const work = async () => {
          if (entry.operation === 'write') {
            entry.route = 'authoritative-write';
            const value = await limiter.run(load);
            entry.committedVersion = value.version;
            try { await cache.delete(key); }
            catch (error) {
              if (!cache.health().details.redisConnected || cache.metrics().backplane.readProtectionActive) {
                const failure = new Error('Origin committed; invalidation was not acknowledged');
                failure.name = 'OriginCommitInvalidationError'; throw failure;
              }
              throw error;
            }
            return value;
          }
          if (entry.mode === 'origin') { entry.route = 'origin-direct'; return limiter.run(load); }
          entry.route = 'cache';
          try { return await cache.get(key, load, protocol.workload.ttlMs / 1000); }
          catch (error) {
            if (!(error instanceof CacheInvalidationUnavailableError) || entry.physicalStarts) throw error;
            entry.route = 'origin-fallback'; return limiter.run(load);
          }
        };
        const value = await callerWait(work(), protocol.workload.requestDeadlineMs, controller.signal);
        entry.gateAfter = cache.metrics().backplane.readProtectionActive;
        if (entry.route === 'cache' && entry.gateAfter) throw new CacheInvalidationUnavailableError('fixture_gate_recheck', Date.now());
        entry.version = value.version; entry.originKey = value.key; entry.validUntil = value.validUntil; entry.responseEpochMs = Date.now();
        json(response, 200, { value, replica, generation, route: entry.route, gateAfter: entry.gateAfter, requestId: entry.requestId });
      }
    } catch (error) {
      if (error instanceof CacheCapacityError) { status = 503; errorCode = 'capacity'; }
      else if (error instanceof CacheInvalidationUnavailableError) { status = 503; errorCode = 'invalidation'; }
      else if (error.name === 'OriginCommitInvalidationError') { status = 503; errorCode = 'invalidation-unacknowledged'; }
      else if (error.name === 'TimeoutError') { status = 504; errorCode = 'deadline'; }
      else if (stopping) { status = 503; errorCode = 'shutdown'; }
      else if (error.name === 'AbortError') { status = 499; errorCode = 'caller-abandoned'; }
      else { status = 500; errorCode = 'unexpected'; }
    } finally {
      entry.status = status; entry.errorCode = errorCode; entry.finishedAtMs = monotonicMs();
      if (status !== 200 && !response.destroyed) json(response, status, { error: errorCode, requestId: entry.requestId, replica, generation,
        originCommitted: entry.committedVersion !== undefined, committedVersion: entry.committedVersion });
      activeRequests--; sampleAdmission();
      if (requests.length < 10000) requests.push(entry); else truncated = true;
      request.removeListener('aborted', abandoned); response.removeListener('close', abandoned);
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, hostname, resolve); });
  return { server, state, close: async () => {
    stopping = true; events.push({ event: 'shutdown-start', atMs: monotonicMs() });
    limiter.close();
    await Promise.all([...caches.values()].map(cache => cache.destroy()));
    await until(() => activeRequests === 0 && limiter.metrics().active === 0, protocol.limits.shutdownDrainMs, 'application physical drain');
    await new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); });
    sampleAdmission(); clearInterval(admissionTimer); agent.destroy();
    events.push({ event: 'shutdown-drained', atMs: monotonicMs() });
    return { ...state(), requestLog: requests, events, resources: resources.finish(), prometheus: metricsText() };
  } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.env.M3_FAULT === 'startup-crash') process.exit(23);
  if (process.env.M3_FAULT === 'startup-stall') await new Promise(() => { setInterval(() => {}, 1000); });
  const app = await startM3App({ token: process.env.M3_TOKEN, protocol: JSON.parse(process.env.M3_PROTOCOL ?? 'null'),
    replica: Number(process.env.M3_REPLICA), generation: Number(process.env.M3_GENERATION ?? 0) });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    try { console.log(JSON.stringify({ event: 'm3-app-final', ...await app.close() })); }
    catch (error) { console.error(String(error)); process.exitCode = 1; }
  };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
}
