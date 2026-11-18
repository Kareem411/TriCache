import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CacheService } from 'tricache';
import { Redis } from 'ioredis';

const mode = process.env.SHUTDOWN_MODE;
assert(['normal', 'deadline', 'redis-down'].includes(mode));
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const redis = mode === 'redis-down' ? new Redis('redis://redis:6379', {
  lazyConnect: true, commandTimeout: 300, connectTimeout: 1000, maxRetriesPerRequest: 0,
  enableOfflineQueue: false, retryStrategy: () => null,
}) : null;
redis?.on('error', () => {});
if (redis) { await redis.connect(); assert.equal(await redis.ping(), 'PONG'); }
const cache = new CacheService({ disableDisk: false, disableRedis: !redis, redisClient: redis ?? undefined,
  invalidationBackplane: false, oomProtection: false, compression: 'none', logger,
  diskCacheDir: '/cache/spill', snapshotPath: '/cache/snapshot',
  l1MaxEntries: 1, l1EvictionWatermark: 1, diskWriteTimeoutMs: 100 });
const disk = cache.disk;
const originalWrite = fs.promises.writeFile.bind(fs.promises);
let release;
const held = new Promise(resolve => { release = resolve; });
let started;
const entered = new Promise(resolve => { started = resolve; });
fs.promises.writeFile = async (...args) => {
  await originalWrite(...args);
  started();
  await held;
};
let closed;
const indexClosed = new Promise(resolve => { closed = resolve; });
const close = disk.close.bind(disk);
let closeCount = 0;
disk.close = () => { closeCount++; close(); closed(); };
let handled = false;
const keepAlive = setInterval(() => {}, 1000);
process.on('SIGTERM', async () => {
  if (handled) return;
  handled = true;
  try {
    const start = performance.now();
    let outageObserved = false;
    if (redis) {
      await assert.rejects(redis.ping()); outageObserved = true;
      assert.equal(await cache.get('outage-read', async () => 'origin'), 'origin');
    }
    setTimeout(release, mode === 'deadline' ? 9000 : 250);
    let snapshotFlushed = null;
    if (mode !== 'deadline') snapshotFlushed = await cache.flushSnapshotOnShutdown(2000);
    await cache.destroy();
    const destroyElapsedMs = performance.now() - start;
    const activeAtReturn = disk.backpressure.getStats().activeWrites;
    if (mode === 'deadline') {
      assert.equal(closeCount, 0);
      assert.equal(activeAtReturn, 1);
    } else {
      assert.equal(snapshotFlushed, true);
      assert.equal(closeCount, 1);
      assert.equal(activeAtReturn, 0);
    }
    await indexClosed;
    assert.equal(disk.backpressure.getStats().activeWrites, 0);
    assert.equal(fs.readdirSync('/cache/spill', { recursive: true }).some(file => String(file).endsWith('.tmp')), false);
    fs.promises.writeFile = originalWrite;
    const reopened = new CacheService({ disableRedis: true, disableDisk: false, compression: 'none',
      logger, oomProtection: false, diskCacheDir: '/cache/spill', snapshotPath: '/cache/no-snapshot' });
    assert.equal(await reopened.peek('first'), 'persisted');
    await reopened.destroy();
    console.log(JSON.stringify({ mode, signal: 'SIGTERM', snapshotFlushed, outageObserved,
      destroyElapsedMs, activeAtReturn, recoveredValue: true, temporaryFiles: 0, passed: true }));
    redis?.disconnect(); clearInterval(keepAlive);
    process.exit(0);
  } catch (error) { console.error(error); process.exit(1); }
});
await cache.set('first', 'persisted', 60);
await cache.set('second', 'resident', 60);
await entered;
console.log('SHUTDOWN_PROBE_READY');
