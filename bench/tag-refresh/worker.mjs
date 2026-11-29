import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const [implementation, redisUrl, mode, repetition, driverMode = 'injected'] = process.argv.slice(2);
const require = createRequire(pathToFileURL(implementation));
const { Redis } = require('ioredis');
const { CacheService } = await import(pathToFileURL(implementation));
const namespace = `tag-bench-${mode}-${repetition}`;
const keys = Array.from({ length: 64 }, (_, i) => `value:${i}`);
const tags = mode === 'distinct-refresh' ? keys.map((_, i) => `tag-${i}`) : ['shared'];
const driver = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null,
  commandTimeout: 2500, enableAutoPipelining: false });
driver.on('error', () => {});
await driver.connect();
const endpoint = new URL(redisUrl);
const connection = driverMode === 'native' ? { redisHost: endpoint.hostname, redisPort: Number(endpoint.port), redisTls: false } : { redisClient: driver };
const cache = new CacheService({ namespace, ...connection, disableRedis: false, disableDisk: true,
  compression: 'none', l2WriteMode: 'read-only', tagStrategy: 'generational', tagVersionTtlMs: mode === 'shared-zero-ttl' ? 0 : 60_000,
  invalidationBackplane: false, enableIpc: false, oomProtection: false, cloneStrategy: 'none', ttlJitterFactor: 0,
  l1MaxEntries: 512, l1MaxBytes: 2 * 1024 ** 2, categoryLimits: { default: { maxEntries: 512, maxSizeBytes: 2 * 1024 ** 2 } },
  logger: { debug() {}, info() {}, warn() {}, error() {} } });
let originCalls = 0;
try {
  // Historical controls use untyped keys; current builds expose the typed domain helper.
  for (const tag of tags) await driver.set(typeof cache.tagVersionKey === 'function'
    ? cache.tagVersionKey(tag) : `${namespace}:tag_ver:${tag}`, '1');
  for (const [i, key] of keys.entries()) await cache.set(key, { id: i, version: 1, payload: 'x'.repeat(128) }, 300, undefined,
    { tags: [mode === 'distinct-refresh' ? tags[i] : tags[0]] });
  const burst = async latencies => {
    if (mode.endsWith('-refresh')) cache.refreshTagVersions();
    await Promise.all(keys.map(async (key, i) => {
      const begin = performance.now();
      const found = await cache.get(key, async () => { originCalls++; throw new Error('Unexpected origin miss'); });
      const elapsed = performance.now() - begin;
      assert.equal(found.id, i);
      assert.equal(found.version, 1);
      assert.equal(found.payload.length, 128);
      if (latencies) latencies.push(elapsed);
    }));
  };
  for (let i = 0; i < 20; i++) await burst();
  const calls = async () => {
    const stats = await driver.info('commandstats');
    const matched = stats.match(/^cmdstat_get:calls=(\d+),/m);
    return matched ? Number(matched[1]) : 0;
  };
  const before = await calls();
  const latencies = [];
  const peak = process.memoryUsage();
  const cpuStart = process.cpuUsage(), wallStart = performance.now();
  for (let i = 0; i < 200; i++) {
    await burst(latencies);
    const memory = process.memoryUsage();
    for (const key of Object.keys(peak)) peak[key] = Math.max(peak[key], memory[key]);
  }
  const wallMs = performance.now() - wallStart, cpu = process.cpuUsage(cpuStart);
  const getCalls = await calls() - before;
  latencies.sort((a, b) => a - b);
  assert.equal(latencies.length, 12_800);
  const percentile = fraction => latencies[Math.ceil(fraction * latencies.length) - 1];
  console.log(JSON.stringify({ mode, driverMode, repetition: Number(repetition), implementation, requests: latencies.length, originCalls, getCalls,
    cpuMs: (cpu.user + cpu.system) / 1000, cpuUserMs: cpu.user / 1000, cpuSystemMs: cpu.system / 1000,
    wallMs, p50Ms: percentile(0.50), p99Ms: percentile(0.99), maxMs: percentile(1), memoryPeak: peak, node: process.version }));
} finally {
  await cache.destroy();
  driver.disconnect();
}
