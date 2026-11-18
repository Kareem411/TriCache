import { createRequire } from 'node:module';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { CompareConfig, Provider } from './config.ts';
import { entryLimit } from './config.ts';
import type { Payload } from './workload.ts';
import type { CacheService as SourceCacheService } from '../../src/cache-service.ts';

export interface Backend {
  get(key: string, loader: () => Promise<Payload>, ttlMs: number): Promise<Payload>;
  put(key: string, value: Payload, ttlMs: number): Promise<void>;
  delete(key: string): Promise<void>;
  drain(): Promise<void>;
  stats(): unknown;
  close(): Promise<void>;
  settings: Record<string, unknown>;
}

const require = createRequire(import.meta.url);
const logger = { debug() {}, info() {}, warn() {}, error() {} };

export function packageVersion(name: string, from = require): string {
  let directory = path.dirname(from.resolve(name));
  while (true) {
    const manifest = path.join(directory, 'package.json');
    if (existsSync(manifest)) {
      const json = JSON.parse(readFileSync(manifest, 'utf8'));
      if (json.name === name) return String(json.version);
    }
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error(`Cannot locate package version: ${name}`);
    directory = parent;
  }
}

export async function makeBackend(provider: Provider, config: CompareConfig, namespace: string, redisUrl: string, directory: string): Promise<Backend> {
  const expanded = provider === 'tricache-2tier-expanded';
  const entries = entryLimit(config, expanded);
  const bytes = config.l1Bytes + (expanded ? config.diskBytes : 0);
  const common = { provider, ttlMs: config.ttlMs, l1Entries: entries, localByteTarget: bytes,
    immutablePayloads: true, swr: false, compression: 'none', encryption: false, replicas: 1,
    backplane: 'disabled; this suite does not measure fleet consistency' };

  if (provider.startsWith('tricache-')) {
    const diskEnabled = provider === 'tricache-3tier' || provider === 'tricache-3tier-verified' || provider === 'tricache-3tier-repeat';
    // CI typechecks before dist exists; execution still loads the fingerprinted compiled package.
    const library = 'tricache';
    const { CacheService } = await import(library) as { CacheService: typeof SourceCacheService };
    const target = new URL(redisUrl);
    mkdirSync(directory, { recursive: true });
    const cache = new CacheService({ namespace, disableDisk: !diskEnabled, disableRedis: false,
      tagStrategy: config.verifiedSpillStudy ? 'generational' : 'set',
      verifiedSpillExperiment: provider === 'tricache-3tier-verified' || provider === 'tricache-3tier-repeat',
      verifiedSpillCandidate: provider === 'tricache-3tier-repeat' ? 'repeat-only' : 'all',
      redisHost: target.hostname, redisPort: Number(target.port || 6379), redisTls: false,
      l1MaxEntries: entries, l1MaxBytes: bytes, categoryLimits: { default: { maxEntries: entries, maxSizeBytes: bytes } },
      l1AdmissionPolicy: 'wtinylfu', l1EvictionWatermark: 1, compression: 'none',
      diskCacheDir: path.join(directory, 'spill'), snapshotPath: path.join(directory, 'snapshot'),
      diskMaxBytes: config.diskBytes, diskMaxConcurrentWrites: 4, diskMaxPendingWrites: 512,
      spillAdmissionShadow: provider === 'tricache-3tier' && config.spillShadow
        ? { maxTrackedEntries: config.spillShadowMaxTracked, observationWindowMs: config.spillShadowWindowMs,
          calibration: config.spillShadowCalibration, exploration: config.spillShadowExploration } : false,
      diskLatencyWatchdog: true, invalidationBackplane: false, adaptiveTtl: false,
      ttlJitterFactor: 0, cloneStrategy: 'none', oomProtection: true, oomCheckIntervalMs: 250, logger });
    await cache.ready();
    const internal = cache as unknown as { _pendingSpillCount: number; _pendingDiskDeletes: Set<string>; disk: { indexMode: string } };
    const drain = async () => {
      const deadline = performance.now() + 10000;
      let settled = 0;
      do {
        await new Promise<void>(resolve => setImmediate(resolve));
        const state = cache.stats().disk.backpressure;
        const probeActive = config.verifiedSpillStudy ? cache.metrics().disk.verifiedSpillExperiment?.active ?? 0 : 0;
        if (!internal._pendingSpillCount && !internal._pendingDiskDeletes.size && !state?.activeWrites && !state?.pendingWrites && !probeActive) settled++;
        else settled = 0;
        if (settled >= 2) return;
        await sleep(5);
      } while (performance.now() < deadline);
      throw new Error('Disk work did not drain before the measurement deadline');
    };
    return {
      get: (key, loader, ttlMs) => cache.get(key, loader, ttlMs / 1000),
      put: async (key, value, ttlMs) => { await cache.set(key, value, ttlMs / 1000); },
      delete: key => cache.delete(key), drain,
      stats: () => ({ metrics: cache.metrics(), admission: cache.getWTinyLfuStats(), diskIndexMode: internal.disk.indexMode }),
      close: async () => { try { await drain(); } finally { await cache.destroy(); } },
      settings: { ...common, admission: 'W-TinyLFU', l1LimitKind: 'entries and packed bytes',
        tagStrategy: config.verifiedSpillStudy ? 'generational' : 'set',
        verifiedSpillExperiment: provider === 'tricache-3tier-verified' || provider === 'tricache-3tier-repeat',
        verifiedSpillCandidate: provider === 'tricache-3tier-repeat' ? 'repeat-only' : 'all',
        spillBytes: diskEnabled ? config.diskBytes : 0,
        spillAdmission: provider === 'tricache-3tier' && config.spillShadow
          ? { mode: 'shadow; writes unchanged', maxTrackedEntries: config.spillShadowMaxTracked, observationWindowMs: config.spillShadowWindowMs,
            calibration: config.spillShadowCalibration ? 'cohort-cost-v1; paired proposals, not enforced' : false,
            exploration: config.spillShadowExploration ? 'cohort-explore-v2; selected feedback, not enforced' : false }
          : { mode: 'unchanged; shadow disabled' },
        version: packageVersion('tricache'), redisClientVersion: packageVersion('ioredis', createRequire(require.resolve('tricache'))) },
    };
  }

  if (provider === 'bentocache') {
    const [{ BentoCache, bentostore }, { memoryDriver }, { redisDriver }, { default: Redis }] = await Promise.all([
      import('bentocache'), import('bentocache/drivers/memory'), import('bentocache/drivers/redis'), import('ioredis'),
    ]);
    const client = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 2500 });
    client.on('error', () => {});
    await client.connect();
    const cache = new BentoCache({ default: 'main', prefix: namespace, grace: false, ttl: config.ttlMs,
      stores: { main: bentostore().useL1Layer(memoryDriver({ maxItems: entries, maxSize: bytes, serialize: true }))
        .useL2Layer(redisDriver({ connection: client })) } });
    return {
      get: (key, factory, ttl) => cache.getOrSet({ key, factory, ttl, grace: false }),
      put: async (key, value, ttl) => { await cache.set({ key, value, ttl, grace: false }); },
      delete: async key => { await cache.delete({ key }); }, drain: async () => {},
      stats: () => ({ tierCountersAvailable: false }), close: async () => { await cache.disconnectAll(); client.disconnect(); },
      settings: { ...common, admission: 'LRU', serializedMemory: true, l1LimitKind: 'entries and serialized bytes; supported default memory mode',
        version: packageVersion('bentocache'), redisClientVersion: packageVersion('ioredis') },
    };
  }

  if (provider === 'cache-manager') {
    const [{ createCache }, { createKeyv: memoryKeyv }, { createKeyv: redisKeyv }] = await Promise.all([
      import('cache-manager'), import('@cacheable/memory'), import('@keyv/redis'),
    ]);
    const memory = memoryKeyv({ namespace, lruSize: entries, ttl: config.ttlMs, useClone: false, checkInterval: 0 });
    const remote = redisKeyv(redisUrl, { namespace, throwOnConnectError: true, throwOnErrors: true });
    memory.on('error', () => {});
    remote.on('error', () => {});
    const cache = createCache({ stores: [memory, remote], ttl: config.ttlMs, refreshThreshold: 0, nonBlocking: false });
    // Exercise and remove a setup key, outside every measured phase, to connect the store.
    await cache.set('__ready__', 1, 1000);
    await cache.del('__ready__');
    return {
      get: (key, factory, ttl) => cache.wrap(key, factory, {
        ttl: value => Math.max(1, Math.min(ttl, value.validUntil - Date.now())), refreshThreshold: 0,
      }),
      put: async (key, value, ttl) => { await cache.set(key, value, ttl); },
      delete: async key => { await cache.del(key); }, drain: async () => {}, stats: () => ({ tierCountersAvailable: false }),
      close: () => cache.disconnect(), settings: { ...common, admission: 'LRU', l1LimitKind: 'entry count; byte target approximated with fixed payloads',
        version: packageVersion('cache-manager'), memoryVersion: packageVersion('@cacheable/memory'),
        keyvVersion: packageVersion('keyv'), redisAdapterVersion: packageVersion('@keyv/redis'),
        ttlPolicy: 'documented value-based TTL function preserves payload deadline during promotion' },
    };
  }

  const { createClient, BasicClientSideCache } = await import('redis');
  const local = new BasicClientSideCache({ ttl: config.ttlMs, maxEntries: entries, evictPolicy: 'LRU' });
  const client = createClient({ url: redisUrl, RESP: 3, clientSideCache: local,
    socket: { connectTimeout: 2500, reconnectStrategy: false } });
  client.on('error', () => {});
  await client.connect();
  const inflight = new Map<string, Promise<Payload>>();
  const epochs = new Map<string, number>();
  const keyFor = (key: string) => `${namespace}:${key}`;
  const put = async (key: string, value: Payload, ttlMs: number) => {
    local.invalidate(keyFor(key));
    await client.set(keyFor(key), JSON.stringify({ value, expiresAt: Date.now() + ttlMs }), { PX: ttlMs });
  };
  return {
    get: async (key, loader, ttlMs) => {
      const existing = inflight.get(key);
      if (existing) return existing;
      const epoch = epochs.get(key) ?? 0;
      const pending = Promise.resolve().then(async () => {
        try {
          const raw = await client.get(keyFor(key));
          if (raw !== null) {
            const stored = JSON.parse(raw) as { value: Payload; expiresAt: number };
            if (stored.expiresAt > Date.now()) return stored.value;
            local.invalidate(keyFor(key));
          }
          const value = await loader();
          if ((epochs.get(key) ?? 0) === epoch) await put(key, value, ttlMs);
          return value;
        } finally { if (inflight.get(key) === pending) inflight.delete(key); }
      });
      inflight.set(key, pending);
      return pending;
    }, put,
    delete: async key => {
      epochs.set(key, (epochs.get(key) ?? 0) + 1);
      inflight.delete(key);
      local.invalidate(keyFor(key));
      await client.del(keyFor(key));
    },
    drain: async () => { await Promise.allSettled(inflight.values()); }, stats: () => ({ clientSideCache: local.stats() }),
    close: async () => { if (client.isOpen) client.destroy(); },
    settings: { ...common, admission: 'LRU', l1LimitKind: 'entry count; byte target approximated with fixed payloads',
      version: packageVersion('redis'), wrapper: 'benchmark-owned read-through, singleflight, mutation fence, and absolute expiry envelope; not native framework features' },
  };
}
