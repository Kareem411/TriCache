import { describe, it, expect, afterEach } from 'vitest';
import { CacheService } from '../src/cache-service';
import { namespaceKey } from '../src/utils/namespace-key';
import { defaultCodec } from '../src/codec';
import type { WorkerPool } from '../src/worker-pool';
import { mkdtempSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';

function makeKey(len: number, char = 'a'): string {
  return Buffer.from(char.repeat(len)).toString('base64');
}

describe('Runtime dynamic key rotation (rotateEncryptionKey)', () => {
  let svc: CacheService | null = null;
  let diskDir: string | null = null;

  afterEach(async () => {
    if (svc) {
      await svc.destroy();
      svc = null;
    }
    if (diskDir) {
      try { rmSync(diskDir, { recursive: true, force: true }); } catch {}
      diskDir = null;
    }
  });

  it('rotates primary key and decrypts pre-rotation disk entries via previous key', async () => {
    diskDir = mkdtempSync(path.join(os.tmpdir(), 'tricache-rotation-test-'));
    const key1 = makeKey(32, '1');
    const key2 = makeKey(32, '2');

    svc = new CacheService({
      diskCacheDir: diskDir,
      disableDisk: false,
      disableRedis: true,
      encryptionKey: key1,
      encryptionMode: 'aes-256-gcm',
    });

    // Write value under Key 1 directly to disk tier
    const payload1 = defaultCodec.encode({ name: 'Alice', role: 'admin' });
    const disk = (svc as unknown as { disk: { save: (k: string, e: unknown) => Promise<void>; drain: () => Promise<boolean> } }).disk;
    await disk.save(namespaceKey('', 'user:profile:1'), {
      data: payload1,
      size: payload1.length,
      expiresAt: Date.now() + 60_000,
      priority: 0,
      hits: 1,
      lastAccess: Date.now(),
      isCompressed: true,
    });

    // Rotate to Key 2 dynamically
    // save() can return after its caller deadline while physical work continues.
    // This test needs the pre-rotation file, so wait for that work explicitly.
    expect(await disk.drain()).toBe(true);
    await svc.rotateEncryptionKey(key2, 'aes-256-gcm');

    // Read pre-rotation entry: should fall back to previous key seamlessly
    const val = await svc.get('user:profile:1', async () => ({ name: 'Fetched', role: 'guest' }));
    expect(val).toEqual({ name: 'Alice', role: 'admin' });

    // Write new entry under Key 2 to disk tier
    const payload2 = defaultCodec.encode({ name: 'Bob', role: 'user' });
    await disk.save(namespaceKey('', 'user:profile:2'), {
      data: payload2,
      size: payload2.length,
      expiresAt: Date.now() + 60_000,
      priority: 0,
      hits: 1,
      lastAccess: Date.now(),
      isCompressed: true,
    });

    expect(await disk.drain()).toBe(true);
    const val2 = await svc.get('user:profile:2', async () => ({ name: 'Fetched', role: 'guest' }));
    expect(val2).toEqual({ name: 'Bob', role: 'user' });
  });

  it('handles in-flight WorkerPool tasks during rotateEncryptionKey()', async () => {
    diskDir = mkdtempSync(path.join(os.tmpdir(), 'tricache-rotation-worker-'));
    const key1 = makeKey(32, 'a');
    const key2 = makeKey(32, 'b');

    svc = new CacheService({
      diskCacheDir: diskDir,
      disableRedis: true,
      encryptionKey: key1,
      encryptionMode: 'aes-256-gcm',
      compression: 'none',
      workerThreads: true,
      workerThresholdBytes: 10,
    });

    const pool = (svc as unknown as { _workerPool: { encrypt: (s: string, context?: string) => Promise<string> } | null })._workerPool;
    expect(pool).not.toBeNull();

    // Start an in-flight encrypt operation
    const largePayload = JSON.stringify({ items: Array.from({ length: 100 }, (_, i) => `item-${i}`) });
    const inFlightEncrypt = pool!.encrypt(largePayload, 'rotation-test-context');

    // Trigger key rotation concurrently
    const rotatePromise = svc.rotateEncryptionKey(key2, 'aes-256-gcm');

    const [encryptedResult] = await Promise.all([inFlightEncrypt, rotatePromise]);
    expect(encryptedResult).toBeDefined();
    expect(encryptedResult.startsWith('enc:v2:')).toBe(true);
  });

  it('retains worker count, compression and threshold through repeated key rotations', async () => {
    svc = new CacheService({ disableDisk: true, disableRedis: true, workerThreads: true, workerPoolSize: 1,
      workerThresholdBytes: 1, compression: 'gzip', compressionThresholdBytes: 17, encryptionKey: makeKey(32, 'a') });
    const internals = svc as unknown as { _workerPool: WorkerPool;
      _serializeAndEncrypt(value: string, context?: string): Promise<string> };
    const pool = internals._workerPool;
    const context = 'worker-rotation-test-context';
    expect(pool.isAvailable).toBe(true);
    let previous = await internals._serializeAndEncrypt('x'.repeat(100), context);
    expect(previous).toMatch(/^ecp:v1:/);
    for (const char of ['b', 'c']) {
      const pending = internals._serializeAndEncrypt('in-flight'.repeat(1000), context);
      await svc.rotateEncryptionKey(makeKey(32, char));
      expect((pool as unknown as { workers: unknown[] }).workers).toHaveLength(1);
      expect(await pool.decrypt(await pending, context)).toBe('in-flight'.repeat(1000));
      expect(await pool.decrypt(previous, context)).toBe('x'.repeat(100));
      previous = await internals._serializeAndEncrypt('x'.repeat(100), context);
      expect(previous).toMatch(/^ecp:v1:/);
      expect(await internals._serializeAndEncrypt('small', context)).toMatch(/^enc:v2:/);
    }
  });

  it('multi-rotation gracefully returns cache miss (calls fetchFn) for N-2 key entries without crashing', async () => {
    diskDir = mkdtempSync(path.join(os.tmpdir(), 'tricache-rotation-multi-'));
    const keyA = makeKey(32, 'a');
    const keyB = makeKey(32, 'b');
    const keyC = makeKey(32, 'c');

    svc = new CacheService({
      diskCacheDir: diskDir,
      disableRedis: true,
      encryptionKey: keyA,
      encryptionMode: 'aes-256-gcm',
    });

    // Write under Key A
    await svc.set('legacy:item', { version: 'A' }, 60);

    // Clear L1
    (svc as unknown as { l1: { delete: (k: string) => void } }).l1.delete(namespaceKey('', 'legacy:item'));

    // First rotation: Key A -> prevKey, Key B -> primary
    await svc.rotateEncryptionKey(keyB, 'aes-256-gcm');

    // Second rotation: Key B -> prevKey, Key C -> primary (Key A is dropped)
    await svc.rotateEncryptionKey(keyC, 'aes-256-gcm');

    // Attempt to read entry written under Key A:
    // Key C fails, Key B fails -> decrypt fails -> falls back to fetchFn (clean cache miss)
    let fetchCalled = false;
    const result = await svc.get('legacy:item', async () => {
      fetchCalled = true;
      return { version: 'refetched-under-key-c' };
    });

    expect(fetchCalled).toBe(true);
    expect(result).toEqual({ version: 'refetched-under-key-c' });

    // getIfFresh also returns null rather than throwing
    (svc as unknown as { l1: { delete: (k: string) => void } }).l1.delete(namespaceKey('', 'legacy:item'));
    const fresh = svc.getIfFresh('legacy:item');
    expect(fresh).toBeNull();
  });
});
