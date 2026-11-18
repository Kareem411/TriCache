import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DiskTier } from '../src/disk-tier';
import { CacheCodec } from '../src/codec';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const disks: DiskTier[] = [], dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const disk of disks.splice(0)) disk.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it.each([true, false])('preserves storage accounting and stops retrying undeletable files (SQLite allowed: %s)', async sqlite => {
  const root = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(root, 'tricache-prune-failure-')); dirs.push(dir);
  const codec = new CacheCodec();
  const options = { dir, maxBytes: 1024 * 1024, entryMaxBytes: 65536, codec, logger };
  const disk = new DiskTier(options); disks.push(disk);
  if (!sqlite) (disk as unknown as { _initSqlite(): void })._initSqlite = () => {};
  const now = Date.now(), data = codec.encode('x'.repeat(4096));
  await disk.save('key', { data, size: data.length, isCompressed: true, setAt: now,
    expiresAt: now + 60000, hits: 1, lastAccess: now, priority: 2 });
  const before = disk.stats;
  options.maxBytes = 1; // Force pruning without racing an automatic high-watermark pass.
  const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {
    throw Object.assign(new Error('read-only mount'), { code: 'EROFS' });
  });
  // Bound the regression itself: the old file-only loop would otherwise run indefinitely.
  const walk = disk as unknown as { walkCacheFiles(): string[] };
  const originalWalk = walk.walkCacheFiles.bind(disk);
  let walks = 0;
  vi.spyOn(walk, 'walkCacheFiles').mockImplementation(() => {
    if (++walks > 2) throw new Error('Pruning retried without progress');
    return originalWalk();
  });
  expect(await disk.triggerChunkedPrune()).toBe(0);
  expect(unlink).toHaveBeenCalledOnce();
  expect(disk.stats).toMatchObject({ files: before.files, sizeKB: before.sizeKB });
  expect(disk.getPruningStats()).toMatchObject({ active: false, entriesPruned: 0 });
  unlink.mockRestore();
  walks = 0;
  expect(await disk.triggerChunkedPrune()).toBe(1);
  expect(disk.stats).toMatchObject({ files: 0, sizeKB: 0 });
});

it('reconciles an externally removed indexed file without claiming a physical prune', async () => {
  const root = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(root, 'tricache-prune-missing-')); dirs.push(dir);
  const codec = new CacheCodec(), options = { dir, maxBytes: 1048576, entryMaxBytes: 65536, codec, logger };
  const disk = new DiskTier(options); disks.push(disk);
  const now = Date.now(), data = codec.encode('payload');
  await disk.save('key', { data, size: data.length, isCompressed: true, setAt: now,
    expiresAt: now + 60000, hits: 1, lastAccess: now, priority: 2 });
  if (disk.indexMode !== 'sqlite') return;
  for (const file of fs.readdirSync(dir, { recursive: true })) {
    const target = path.join(dir, String(file));
    if (path.dirname(target) !== dir && fs.statSync(target).isFile()) fs.unlinkSync(target);
  }
  options.maxBytes = 1;
  expect(await disk.triggerChunkedPrune()).toBe(0);
  expect(disk.stats).toMatchObject({ files: 0, sizeKB: 0 });
  expect(disk.getPruningStats().entriesPruned).toBe(0);
});
