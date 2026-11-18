import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CacheService } from 'tricache';

assert.equal(process.platform, 'linux');
assert.notEqual(process.getuid(), 0, 'Permission test must not run as root');
const mode = process.env.STORAGE_INDEX;
assert(['sqlite', 'file-only'].includes(mode));
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const cache = new CacheService({ disableRedis: true, disableDisk: false, oomProtection: false,
  compression: 'none', logger, diskCacheDir: '/cache/spill', snapshotPath: '/cache/snapshot' });
const disk = cache.disk;
if (mode === 'file-only') disk._initSqlite = () => {};
const now = Date.now(), data = cache.codec.encode('x'.repeat(4096));
try {
  await disk.save('permission-key', { data, size: data.length, isCompressed: true,
    setAt: now, expiresAt: now + 60000, hits: 1, lastAccess: now, priority: 2 });
  assert.equal(await disk.drain(), true);
  assert.equal(disk.indexMode, mode);
  const before = disk.stats;
  assert.equal(before.files, 1);
  const buckets = fs.readdirSync('/cache/spill', { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => `/cache/spill/${entry.name}`);
  assert.equal(buckets.length, 1);
  const file = `${buckets[0]}/${fs.readdirSync(buckets[0])[0]}`;
  let observedError;
  disk.opts.maxBytes = 1; // Trigger explicit pruning without filling the mount.
  try {
    fs.chmodSync(buckets[0], 0o500);
    assert.throws(() => fs.unlinkSync(file), error => {
      observedError = error.code;
      return error.code === 'EACCES' || error.code === 'EPERM';
    });
    const start = performance.now();
    assert.equal(await disk.triggerChunkedPrune(), 0);
    assert(performance.now() - start < 2000, 'Pruning failed to stop promptly');
    assert.equal(disk.stats.files, before.files);
    assert.equal(disk.stats.sizeKB, before.sizeKB);
    assert.equal(disk.isPruning, false);
    assert.equal(disk.getPruningStats().entriesPruned, 0);
    assert.equal(fs.existsSync(file), true);
  } finally { fs.chmodSync(buckets[0], 0o700); }
  assert.equal(await disk.triggerChunkedPrune(), 1);
  assert.equal(disk.stats.files, 0);
  assert.equal(disk.stats.sizeKB, 0);
  assert.equal(fs.existsSync(file), false);
  console.log(JSON.stringify({ mode, uid: process.getuid(), observedError,
    accountingPreserved: true, recovered: true, passed: true }));
} finally { await cache.destroy(); }
