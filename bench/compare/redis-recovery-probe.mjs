import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { CacheService } from 'tricache';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const options = { namespace: 'recovery', disableRedis: false, disableDisk: false,
  redisHost: 'redis', redisPort: 6379, redisTls: false, redisCommandTimeoutMs: 200,
  l2CircuitBreakerThreshold: 1, l2CircuitBreakerCooldownMs: 500,
  invalidationBackplane: false, compression: 'none', oomProtection: false,
  l1MaxEntries: 1, l1EvictionWatermark: 1, diskCacheDir: '/cache/spill',
  snapshotPath: '/cache/snapshot', logger };
const cache = new CacheService(options);
const results = [];
async function waitFor(check, timeout = 10000) {
  const end = performance.now() + timeout;
  while (!await check()) {
    if (performance.now() >= end) throw new Error('Recovery assertion deadline exceeded');
    await sleep(20);
  }
}
async function phase(name) {
  fs.writeFileSync(`/cache/${name}`, 'ready');
  await waitFor(() => fs.existsSync(`/cache/${name}-continue`), 30000);
}
try {
  await cache.ready();
  // Real L1 eviction; ordinary production admission, without a disk.save hook.
  await cache.set('disk', 'retained', 60, 2);
  await cache.set('resident', 'resident', 60, 2);
  await waitFor(() => cache._pendingSpillCount === 0);
  assert.equal(await cache.disk.drain(), true);
  assert.equal(cache.metrics().disk.files, 1);
  await phase('primed'); // Controller stops Redis and observes its stopped state.
  let diskOriginCalls = 0;
  assert.equal(await cache.get('disk', async () => { diskOriginCalls++; return 'unexpected'; }), 'retained');
  assert.equal(diskOriginCalls, 0);
  let originCalls = 0;
  const values = await Promise.all(Array.from({ length: 32 }, () => cache.get('outage', async () => {
    originCalls++; await sleep(50); return 'origin';
  })));
  assert(values.every(value => value === 'origin'));
  assert.equal(originCalls, 1);
  assert.equal(cache.metrics().l2CircuitBreaker.state, 'open');
  assert.match(CacheService.toPrometheusText(cache.metrics()), /^tricache_l2_circuit_state\{namespace="recovery"\} 2$/m);
  assert.equal(cache.health().degraded, true);
  assert.equal(cache.health().healthy, true); // Default fail-open readiness.
  results.push({ phase: 'redis-down', requests: 32, originCalls, diskOriginCalls,
    degraded: true, healthy: true, circuit: 'open' });
  await phase('outage-checked'); // Controller restarts the same Redis and verifies PONG.
  await sleep(550); // Explicitly cross the configured half-open cooldown.
  await waitFor(async () => (await cache.ping()).l2 !== null, 10000);
  let recoveryOriginCalls = 0;
  assert.equal(await cache.get('recovered', async () => { recoveryOriginCalls++; return 'fresh'; }, 60), 'fresh');
  assert.equal(cache.metrics().l2CircuitBreaker.state, 'closed');
  assert.match(CacheService.toPrometheusText(cache.metrics()), /^tricache_l2_circuit_state\{namespace="recovery"\} 0$/m);
  const peer = new CacheService({ ...options, disableDisk: true, namespace: 'recovery' });
  try {
    assert.equal(await peer.peek('recovered'), 'fresh');
    assert.equal(peer.metrics().gets.l2Hits, 1);
  } finally { await peer.destroy(); }
  assert.equal(cache.health().degraded, false);
  results.push({ phase: 'recovered', circuit: 'closed', recoveryOriginCalls, independentRedisRead: true, degraded: false });
  console.log(JSON.stringify({ passed: true, results }));
} finally { await cache.destroy(); }
