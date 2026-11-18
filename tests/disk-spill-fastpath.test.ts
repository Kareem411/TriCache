import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DiskTier } from '../src/disk-tier';
import { CacheCodec } from '../src/codec';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const disks: DiskTier[] = [];
const directories: string[] = [];
const codec = new CacheCodec();

function fixture() {
  const tempRoot = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(fs.existsSync(tempRoot) ? tempRoot : os.tmpdir(), 'tricache-spill-fastpath-'));
  directories.push(dir);
  const disk = new DiskTier({ dir, maxBytes: 1024 * 1024, entryMaxBytes: 128 * 1024, logger,
    codec, diskWriteTimeoutMs: 5000, diskMaxConcurrentWrites: 4, diskMaxPendingWrites: 8 });
  // These filesystem invariants must also hold when node:sqlite is unavailable.
  (disk as unknown as { _initSqlite(): void })._initSqlite = () => {};
  disks.push(disk);
  return { disk, dir };
}

function entry(value: string) {
  const data = codec.encode(value);
  return { data, size: data.length, isCompressed: true, expiresAt: Date.now() + 60000,
    setAt: Date.now(), hits: 1, lastAccess: Date.now(), priority: 2 };
}

function sameBucketKeys(count: number): string[] {
  const bucket = createHash('sha256').update('key:0').digest('hex').slice(0, 2);
  const keys: string[] = [];
  for (let index = 0; keys.length < count && index < 10000; index++) {
    const key = `key:${index}`;
    if (createHash('sha256').update(key).digest('hex').startsWith(bucket)) keys.push(key);
  }
  if (keys.length !== count) throw new Error('Unable to build same-bucket test keys');
  return keys;
}

function bucketPath(dir: string, key: string): string {
  return path.join(dir, createHash('sha256').update(key).digest('hex').slice(0, 2));
}
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const disk of disks.splice(0)) disk.close();
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Spill filesystem hot-path invariants', () => {
  it('does not unlink a nonexistent staging file after a successful atomic rename', async () => {
    const { disk } = fixture();
    const unlink = vi.spyOn(fs.promises, 'unlink');
    await disk.save('key', entry('value'));
    expect(unlink.mock.calls.filter(([file]) => String(file).endsWith('.tmp'))).toHaveLength(0);
    expect(codec.decode(disk.load('key')!.data as Buffer)).toBe('value');
  });

  it('creates a bucket once for repeated successful spills', async () => {
    const { disk, dir } = fixture();
    const keys = sameBucketKeys(3);
    const mkdir = vi.spyOn(fs.promises, 'mkdir');
    for (const key of keys) await disk.save(key, entry(key));
    expect(mkdir.mock.calls.filter(([directory]) => String(directory) === bucketPath(dir, keys[0]))).toHaveLength(1);
    for (const key of keys) expect(codec.decode(disk.load(key)!.data as Buffer)).toBe(key);
  });

  it('coalesces concurrent creation of the same bucket', async () => {
    const { disk, dir } = fixture();
    const keys = sameBucketKeys(4), started = gate(), release = gate();
    const create = fs.promises.mkdir.bind(fs.promises);
    const mkdir = vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (...args) => {
      started.resolve(); await release.promise; return create(...args);
    });
    const pending = keys.map(key => disk.save(key, entry(key)));
    try {
      await started.promise;
      await new Promise<void>(done => setImmediate(done));
      expect(mkdir.mock.calls.filter(([directory]) => String(directory) === bucketPath(dir, keys[0]))).toHaveLength(1);
    } finally { release.resolve(); await Promise.all(pending); }
    expect(disk.stats.files).toBe(4);
  });

  it('retries bucket creation after a failed mkdir instead of caching failure', async () => {
    const { disk, dir } = fixture();
    const create = fs.promises.mkdir.bind(fs.promises);
    let fail = true;
    const mkdir = vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (...args) => {
      if (fail) { fail = false; throw Object.assign(new Error('injected mkdir failure'), { code: 'EIO' }); }
      return create(...args);
    });
    await disk.save('key', entry('failed'));
    await disk.save('key', entry('recovered'));
    expect(mkdir.mock.calls.filter(([directory]) => String(directory) === bucketPath(dir, 'key'))).toHaveLength(2);
    expect(codec.decode(disk.load('key')!.data as Buffer)).toBe('recovered');
  });

  it('recovers if a previously created bucket is removed externally', async () => {
    const { disk, dir } = fixture();
    const keys = sameBucketKeys(2);
    await disk.save(keys[0], entry('first'));
    fs.rmSync(bucketPath(dir, keys[0]), { recursive: true, force: true });
    await disk.save(keys[1], entry('second'));
    expect(codec.decode(disk.load(keys[1])!.data as Buffer)).toBe('second');
  });

  it('cleans a partially written staging file once when writing fails', async () => {
    const { disk, dir } = fixture();
    const write = fs.promises.writeFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
      await write(...args); throw Object.assign(new Error('injected late write failure'), { code: 'EIO' });
    });
    const unlink = vi.spyOn(fs.promises, 'unlink');
    await disk.save('key', entry('partial'));
    expect(unlink.mock.calls.filter(([file]) => String(file).endsWith('.tmp'))).toHaveLength(1);
    expect(fs.readdirSync(bucketPath(dir, 'key')).filter(file => file.endsWith('.tmp'))).toHaveLength(0);
    expect(disk.load('key')).toBeNull();
  });

  it('still removes staging data when invalidation occurs during a physical write', async () => {
    const { disk, dir } = fixture();
    const write = fs.promises.writeFile.bind(fs.promises), staged = gate(), release = gate();
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
      await write(...args); staged.resolve(); await release.promise;
    });
    const pending = disk.save('key', entry('old'));
    try { await staged.promise; disk.invalidate('key'); }
    finally { release.resolve(); await pending; }
    expect(disk.load('key')).toBeNull();
    expect(fs.readdirSync(bucketPath(dir, 'key')).filter(file => file.endsWith('.tmp'))).toHaveLength(0);
  });

  it('does not retry unrelated storage failures such as ENOSPC', async () => {
    const { disk } = fixture();
    const write = vi.spyOn(fs.promises, 'writeFile').mockRejectedValue(Object.assign(new Error('storage full'), { code: 'ENOSPC' }));
    await disk.save('key', entry('failed'));
    expect(write).toHaveBeenCalledTimes(1);
    expect(disk.backpressure.getStats().spillsDropped).toBe(1);
    expect(disk.load('key')).toBeNull();
  });

  it('does not start a staging write after closing during bucket creation', async () => {
    const { disk } = fixture();
    const create = fs.promises.mkdir.bind(fs.promises), started = gate(), release = gate();
    vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (...args) => { started.resolve(); await release.promise; return create(...args); });
    const write = vi.spyOn(fs.promises, 'writeFile');
    const pending = disk.save('key', entry('cancelled'));
    try { await started.promise; disk.close(); }
    finally { release.resolve(); await pending; }
    expect(write).not.toHaveBeenCalled();
    expect(disk.backpressure.getStats().activeWrites).toBe(0);
  });
});
