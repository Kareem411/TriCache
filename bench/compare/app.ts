import { createServer } from 'node:http';
import { mkdirSync, statfsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import v8 from 'node:v8';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createClient } from 'redis';
import type { CompareConfig, Provider } from './config.ts';
import { PROVIDERS } from './config.ts';
import type { Backend } from './backends.ts';
import { makeBackend } from './backends.ts';
import { probeBackend } from './probes.ts';
import { checkedJson, json, makeAgent } from './http.ts';
import { measuredRedisInfo } from './statistics.ts';
import { resourceSampler, readCgroup } from './resources.ts';
import type { Payload } from './workload.ts';
import { CPU_PROFILE_PATH, startCpuProfile } from './profiling.ts';

export interface ReadReply { value: Payload; readStartedAt: number }
export interface AppEnvironment { config: CompareConfig; provider: Provider; namespace: string; token: string; redisUrl: string; originUrl: string; directory: string;
  fleet?: { replicas: number; index: number } }

export async function startApp(environment: AppEnvironment, port = 3000) {
  const { config, provider, namespace, token, redisUrl, originUrl, directory, fleet } = environment;
  mkdirSync(directory, { recursive: true });
  const filesystemType = Number(statfsSync(directory).type);
  if (config.spillStorage === 'overlay') {
    if (filesystemType !== 0x794c7630) throw new Error('Overlay benchmark requires a real Linux overlay filesystem');
  } else if (provider === 'tricache-3tier' && filesystemType !== 0x01021994) {
    throw new Error('Three-tier benchmark requires a real Linux tmpfs mount');
  }
  const boot = performance.now();
  const originAgent = makeAgent(config.concurrency);
  // The healthy runner reads INFO before/after its measurement. An outage trial
  // stops Redis and resets its counters, so do not open that observer connection.
  const observer = fleet ? undefined : createClient({ url: redisUrl, socket: { connectTimeout: 2500, reconnectStrategy: false } });
  observer?.on('error', () => {});
  await observer?.connect();
  const probeNamespace = `${namespace}-probe${fleet ? `-${fleet.index}` : ''}`;
  const probes = await probeBackend(reader => makeBackend(provider, config, probeNamespace, redisUrl,
    path.join(directory, reader ? 'probe-reader' : 'probe-writer'), fleet?.replicas), config.payloadBytes);
  const backend: Backend = await makeBackend(provider, config, namespace, redisUrl, path.join(directory, 'main'), fleet?.replicas);
  global.gc?.(); // Same setup-only GC policy; never force GC during measured traffic.
  const setupWithProbesMs = performance.now() - boot;
  let active = 0, errors = 0, originReads = 0, originWrites = 0;
  let stopSampling: ReturnType<typeof resourceSampler> | undefined;
  let profiler: Awaited<ReturnType<typeof startCpuProfile>> | undefined;
  let before: { redis: Record<string, string>; backend: unknown; originReads: number; originWrites: number; errors: number } | undefined;
  const load = async (key: string) => {
    originReads++;
    return checkedJson<Payload>(`${originUrl}/value?key=${encodeURIComponent(key)}`, token, { agent: originAgent, timeoutMs: config.requestTimeoutMs });
  };
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) { json(response, 401, { error: 'Unauthorized' }); return; }
    const url = new URL(request.url ?? '/', 'http://app');
    try {
      if (url.pathname === '/health') {
        json(response, 200, { ready: true, provider, settings: backend.settings, probes, setupWithProbesMs,
          runtime: { node: process.version, versions: process.versions, platform: process.platform, arch: process.arch,
            cpus: os.availableParallelism(), heapLimitBytes: v8.getHeapStatistics().heap_size_limit,
            cgroupLimitBytes: readCgroup('limit'), filesystemType, forcedSetupGc: typeof global.gc === 'function' } });
        return;
      }
      if (fleet && url.pathname === '/sample/start' && request.method === 'POST') {
        if (active || stopSampling) throw new Error('Cannot start overlapping sampling');
        stopSampling = resourceSampler(config.sampleMs);
        json(response, 200, { started: true }); return;
      }
      if (fleet && url.pathname === '/sample/stop' && request.method === 'POST') {
        if (!stopSampling) throw new Error('Sampling not started');
        const resources = stopSampling();
        stopSampling = url.searchParams.get('continue') === '1' ? resourceSampler(config.sampleMs) : undefined;
        json(response, 200, resources); return;
      }
      if (fleet && url.pathname === '/verify-redis' && request.method === 'POST') {
        if (active) throw new Error('Verify only after the measured requests settle');
        // No ping or synthetic key during measurement. Afterwards, verify the
        // existing writer through a cold peer with a separate Redis connection.
        const key = `probe:recovery-${fleet.index}`;
        const peer = await makeBackend(provider, config, namespace, redisUrl, path.join(directory, 'recovery-peer'), fleet.replicas);
        let independentRedisRead = false;
        try {
          const value = await checkedJson<Payload>(`${originUrl}/value?key=${key}`, token, { agent: originAgent, timeoutMs: config.requestTimeoutMs });
          await backend.put(key, value, config.ttlMs);
          let missed = false;
          const found = await peer.get(key, async () => { missed = true; return value; }, config.ttlMs);
          independentRedisRead = !missed && found.key === key && found.checksum === value.checksum;
        } finally { await peer.close(); }
        json(response, 200, { independentRedisRead });
        return;
      }
      if (observer && url.pathname === '/begin' && request.method === 'POST') {
        if (active || stopSampling) throw new Error('Cannot start overlapping measurement');
        await backend.drain();
        before = { redis: measuredRedisInfo(await observer.info('all')), backend: backend.stats(), originReads, originWrites, errors };
        if (config.cpuProfile) profiler = await startCpuProfile();
        stopSampling = resourceSampler(config.sampleMs);
        json(response, 200, { started: true }); return;
      }
      if (observer && url.pathname === '/finish' && request.method === 'POST') {
        if (active || !stopSampling || !before) throw new Error('Measurement is not idle or not started');
        const drainStart = performance.now();
        await backend.drain();
        const drainMs = performance.now() - drainStart;
        const resources = stopSampling(); stopSampling = undefined;
        if (profiler) {
          const profile = await profiler.stop(); profiler = undefined;
          writeFileSync(CPU_PROFILE_PATH, JSON.stringify(profile), { flag: 'wx' });
        }
        const after = { redis: measuredRedisInfo(await observer.info('all')), backend: backend.stats(), originReads, originWrites, errors };
        json(response, 200, { before, after, resources, drainMs }); return;
      }
      if (url.pathname === '/drain') { await backend.drain(); json(response, 200, { drained: true, stats: backend.stats() }); return; }
      const key = url.searchParams.get('key') ?? '';
      if (!/^(?:item|scan):[a-zA-Z0-9_-]{1,80}$/.test(key)) { json(response, 400, { error: 'Invalid synthetic key' }); return; }
      active++;
      const readStartedAt = Date.now();
      try {
        if (url.pathname === '/write' && request.method === 'POST') {
          const write = () => {
            originWrites++;
            return checkedJson<Payload>(`${originUrl}/write?key=${encodeURIComponent(key)}`, token,
              { method: 'POST', agent: originAgent, timeoutMs: config.requestTimeoutMs });
          };
          const value = await (backend.runOrigin ? backend.runOrigin(write) : write());
          await backend.delete(key);
          json(response, 200, { value, readStartedAt } satisfies ReadReply);
        } else if (url.pathname === '/value') {
          const value = await backend.get(key, () => load(key), config.ttlMs);
          json(response, 200, { value, readStartedAt } satisfies ReadReply);
        } else json(response, 404, { error: 'Not found' });
      } finally { active--; }
    } catch (error) {
      errors++;
      const name = error instanceof Error ? error.name : '';
      const code = name === 'CacheCapacityError' ? 'capacity' : name === 'CacheInvalidationUnavailableError' ? 'invalidation' : 'unexpected';
      json(response, code === 'unexpected' ? 500 : 503, { error: code });
    }
  });
  server.listen(port, '0.0.0.0');
  return { server, close: async () => {
    stopSampling?.(); stopSampling = undefined;
    profiler?.dispose(); profiler = undefined;
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeIdleConnections(); });
    try { await backend.close(); } finally { originAgent.destroy(); if (observer?.isOpen) observer.destroy(); }
  } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const provider = process.env.BENCH_PROVIDER as Provider;
  const token = process.env.BENCH_TOKEN;
  if (!token || !PROVIDERS.includes(provider) || !process.env.BENCH_CONFIG || !process.env.BENCH_NAMESPACE) throw new Error('Invalid benchmark application environment');
  const fleet = process.env.BENCH_REPLICAS === undefined ? undefined : { replicas: Number(process.env.BENCH_REPLICAS), index: Number(process.env.BENCH_REPLICA_INDEX) };
  if (fleet && (!Number.isInteger(fleet.replicas) || fleet.replicas < 2 || fleet.replicas > 8 ||
    !Number.isInteger(fleet.index) || fleet.index < 0 || fleet.index >= fleet.replicas || !provider.startsWith('tricache-'))) throw new Error('Invalid benchmark replica configuration');
  const application = await startApp({ config: JSON.parse(process.env.BENCH_CONFIG), provider, token,
    namespace: process.env.BENCH_NAMESPACE, redisUrl: process.env.BENCH_REDIS_URL ?? 'redis://redis:6379',
    originUrl: 'http://origin:3001', directory: '/cache', fleet });
  let stopping = false;
  const stop = async () => { if (stopping) return; stopping = true; await application.close(); process.exit(0); };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
}
