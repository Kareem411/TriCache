import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { CacheService } from '../../dist/index.js';
import { AdmissionError, OriginGate } from './gate.mjs';
import { PLimitControl } from './p-limit-control.mjs';
import { body, checked, json, payload } from './http.mjs';
import { policy, settings, variants } from './config.mjs';

const token = process.env.STUDY_TOKEN, variant = process.env.STUDY_VARIANT, replica = Number(process.env.STUDY_REPLICA);
if (!token || !variants.includes(variant) || !Number.isInteger(replica)) throw new Error('Invalid app configuration');
const diagnostic = process.env.STUDY_DIAGNOSTIC === '1', redisEvents = [];
const record = (message, context) => { if (diagnostic) { redisEvents.push({ at: performance.now(), message, context }); if (redisEvents.length > 100) redisEvents.shift(); } };
const cache = new CacheService({ namespace: process.env.STUDY_NAMESPACE, redisHost: 'redis', redisPort: 6379, redisTls: false,
  disableDisk: true, disableRedis: false, compression: 'none', invalidationBackplane: false, oomProtection: false, enableIpc: false,
  l1MaxEntries: 4096, l1MaxBytes: 8 * 1024 ** 2, categoryLimits: { default: { maxEntries: 4096, maxSizeBytes: 8 * 1024 ** 2 } },
  redisCommandTimeoutMs: 80, l2CircuitBreakerThreshold: 3, l2CircuitBreakerCooldownMs: 300, ttlJitterFactor: 0,
  logger: { debug: record, info: record, warn: record, error: record } });
await cache.ready(); await cache.getRedis();
const connectionEvents = [];
for (const event of ['connect', 'ready', 'close', 'reconnecting', 'end', 'error']) cache.redis.on(event, value => {
  connectionEvents.push({ at: performance.now(), event, detail: value instanceof Error ? value.message : value ?? null });
  if (connectionEvents.length > 100) connectionEvents.shift();
});
const createGate = () => variant === 'prototype' ? new OriginGate(policy) : variant === 'p-limit' ? new PLimitControl(policy) : null;
let gate = createGate(), requests = 0, activeReads = 0, originCalls = 0, activeOriginCalls = 0, peakOriginCalls = 0, blockedLateStarts = 0;
let originLaunches = [];
let sampling, cpuStart, rssPeak = 0, memoryPeak = 0, measurements = [];
const memory = file => Number(readFileSync(`/sys/fs/cgroup/${file}`, 'utf8').trim());
const snapshot = () => ({ gate: gate?.snapshot() ?? { active: activeOriginCalls, pending: 0, peakActive: peakOriginCalls, peakPending: 0 },
  requests, activeReads, originCalls, activeOriginCalls, peakOriginCalls, blockedLateStarts, originLaunches,
  breaker: cache.metrics().l2CircuitBreaker.state, redisStatus: cache.redis?.status,
  redisAddress: cache.redis?.connector?.stream?.remoteAddress, connectionEvents, redisEvents, cache: cache.metrics().gets });
const sample = () => {
  rssPeak = Math.max(rssPeak, process.memoryUsage().rss); memoryPeak = Math.max(memoryPeak, memory('memory.current'));
  measurements.push({ at: performance.now(), cpu: process.cpuUsage(cpuStart), memoryBytes: memory('memory.current'), rssBytes: process.memoryUsage().rss });
};
const load = async key => {
  const enqueuedAt = performance.now();
  const task = async () => {
    const startedAt = performance.now(), deadline = gate ? enqueuedAt + policy.queueWaitMs : null;
    if (deadline !== null && startedAt >= deadline) { blockedLateStarts++; throw new AdmissionError('expired'); }
    activeOriginCalls++; peakOriginCalls = Math.max(peakOriginCalls, activeOriginCalls);
    const id = `${replica}-${++originCalls}`;
    originLaunches.push({ id, key, enqueuedAt, startedAt, deadline });
    try { return await checked(`http://origin:3001/value?key=${encodeURIComponent(key)}&id=${id}`, token, { timeoutMs: settings.originTimeoutMs }); }
    finally { activeOriginCalls--; }
  };
  return gate ? gate.run(task) : task();
};
const server = createServer(async (request, response) => {
  if (request.headers.authorization !== `Bearer ${token}`) { json(response, 401, {}); return; }
  const url = new URL(request.url, 'http://app');
  try {
    if (url.pathname === '/health') {
      json(response, 200, { ready: true, variant, replica, node: process.version, cgroupLimit: memory('memory.max') }); return;
    }
    if (url.pathname === '/seed' && request.method === 'POST') {
      const { keys } = await body(request);
      for (let offset = 0; offset < keys.length; offset += 64) await Promise.all(keys.slice(offset, offset + 64).map(key => cache.set(key, payload(key), 60)));
      json(response, 200, { seeded: keys.length }); return;
    }
    if (url.pathname === '/clear-local' && request.method === 'POST') { cache.l1.clear(); json(response, 200, {}); return; }
    if (url.pathname === '/singleflight' && request.method === 'POST') {
      const before = originCalls, key = `probe:${replica}`;
      const values = await Promise.all(Array.from({ length: 32 }, () => cache.get(key, () => load(key), 60)));
      if (originCalls - before !== 1 || values.some(value => value.key !== key || value.version !== 1)) throw new Error('Same-key coalescing failed');
      json(response, 200, { originCalls: originCalls - before, values: values.length }); return;
    }
    if (url.pathname === '/begin' && request.method === 'POST') {
      if (activeReads || activeOriginCalls || gate?.snapshot().pending) throw new Error('App is not drained');
      gate?.close(); gate = createGate(); requests = 0; originCalls = 0; peakOriginCalls = 0; blockedLateStarts = 0;
      originLaunches = [];
      cpuStart = process.cpuUsage(); measurements = []; rssPeak = 0; memoryPeak = 0; sample(); sampling = setInterval(sample, 50);
      json(response, 200, {}); return;
    }
    if (url.pathname === '/stats') { json(response, 200, snapshot()); return; }
    if (url.pathname === '/finish' && request.method === 'POST') {
      clearInterval(sampling); sample();
      json(response, 200, { ...snapshot(), cpu: process.cpuUsage(cpuStart), rssPeak, memoryPeak, measurements, cgroupLimit: memory('memory.max') }); return;
    }
    if (url.pathname === '/verify' && request.method === 'POST') {
      const breakerBeforeCooldown = cache.metrics().l2CircuitBreaker.state;
      // This explicit post-measurement probe is separate from timed traffic.
      // Allow the disclosed 300ms cooldown once; never retry the verification read.
      await new Promise(resolve => setTimeout(resolve, 310));
      const reconnectStarted = performance.now(), statusBeforeWait = cache.redis?.status;
      if (statusBeforeWait !== 'ready') await new Promise((resolve, reject) => {
        const client = cache.redis;
        const finish = error => { clearTimeout(timer); client.removeListener('ready', ready); if (error) reject(error); else resolve(); };
        const ready = () => finish();
        const timer = setTimeout(() => finish(new Error(`Reconnect readiness exceeded 15s: ${JSON.stringify(connectionEvents)}`)), 15000);
        client.once('ready', ready);
      });
      const reconnectWaitMs = performance.now() - reconnectStarted;
      // An open breaker may have been re-opened by an earlier timed-out command.
      await new Promise(resolve => setTimeout(resolve, 310));
      const key = `verify:${replica}`, value = payload(key);
      await cache.set(key, value, 60); cache.l1.clear();
      const got = await cache.get(key, async () => { throw new Error(`Recovery origin called; status=${cache.redis?.status}; breaker=${cache.metrics().l2CircuitBreaker.state}; events=${JSON.stringify(redisEvents.slice(-10))}`); }, 60);
      if (JSON.stringify(got) !== JSON.stringify(value)) throw new Error('Independent L2 recovery read failed');
      json(response, 200, { independentL2Read: true, breakerBeforeCooldown, statusBeforeWait, reconnectWaitMs,
        connectionEvents, breakerAfter: cache.metrics().l2CircuitBreaker.state }); return;
    }
    if (url.pathname !== '/read') { json(response, 404, {}); return; }
    const key = url.searchParams.get('key');
    if (!key || !/^[a-z0-9:-]{1,100}$/.test(key)) throw new Error('Invalid synthetic key');
    requests++; activeReads++;
    try { json(response, 200, await cache.get(key, () => load(key), 60)); }
    catch (error) { json(response, error instanceof AdmissionError ? 503 : 502, { code: error.code ?? 'origin-error', error: String(error) }); }
    finally { activeReads--; }
  } catch (error) { json(response, 500, { code: 'harness-error', error: String(error) }); }
});
server.listen(3000, '0.0.0.0');
process.once('SIGTERM', () => {
  clearInterval(sampling); gate?.close();
  server.close(async () => { await cache.destroy(); process.exit(0); }); server.closeIdleConnections();
});
