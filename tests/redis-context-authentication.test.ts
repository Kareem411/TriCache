import { afterEach, describe, expect, it } from 'vitest';
import { CacheService } from '../src/cache-service.js';
import { CacheEncryption, type EncryptionMode } from '../src/encryption.js';
import { namespaceKey } from '../src/utils/namespace-key.js';
import { MemoryRedis } from './helpers/memory-redis.js';
import type { CacheOptions } from '../src/types.js';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const instances: CacheService[] = [];
function cache(redis: MemoryRedis, options: CacheOptions = {}) {
  const instance = new CacheService({ redisClient: redis, disableRedis: false, disableDisk: true,
    compression: 'none', encryptionKey: Buffer.alloc(32, 1).toString('base64'), logger,
    invalidationBackplane: false, oomProtection: false, ...options });
  instances.push(instance);
  return instance;
}
afterEach(async () => { await Promise.all(instances.splice(0).map(instance => instance.destroy())); });

describe.each(['aes-256-gcm', 'aes-128-gcm'] as EncryptionMode[])('%s authenticated Redis context', mode => {
  const encryptionKey = Buffer.alloc(mode === 'aes-256-gcm' ? 32 : 16, 1).toString('base64');
  it.each([false, true])('rejects ciphertext moved to another key/namespace (compressed: %s)', async compressed => {
    const redis = new MemoryRedis();
    const options: CacheOptions = { encryptionMode: mode, encryptionKey,
      compression: compressed ? 'gzip' : 'none', compressionThresholdBytes: 1 };
    const writer = cache(redis, { ...options, namespace: 'tenant-a' });
    const value = { secret: 'value'.repeat(100) };
    await writer.set('one', value, 60);
    const raw = await redis.get(namespaceKey('tenant-a', 'one'));
    expect(raw).toBeTruthy();
    await redis.setex(namespaceKey('tenant-a', 'two'), 60, raw!);
    await redis.setex(namespaceKey('tenant-b', 'one'), 60, raw!);
    const reader = cache(redis, { ...options, namespace: 'tenant-a' });
    expect(await reader.peek('one')).toEqual(value);
    expect(await reader.peek('two')).toBeNull();
    expect(await cache(redis, { ...options, namespace: 'tenant-b' }).peek('one')).toBeNull();
    expect(await cache(redis, { ...options, namespace: 'tenant-a' }).mget(['one', 'two'])).toEqual([value, undefined]);
  });

  it('authenticates tag generations, expiry, revision, tags and dependencies before trusting hash metadata', async () => {
    const redis = new MemoryRedis();
    const options: CacheOptions = { encryptionMode: mode, encryptionKey, tagStrategy: 'generational' };
    const writer = cache(redis, options);
    await writer.set('one', 'secret', 60, undefined, { tags: ['catalog'], dependsOn: ['source'] });
    const original = { ...redis.state.hashes.get(namespaceKey('', 'one'))! };
    expect(await cache(redis, options).peek('one')).toBe('secret');
    const tampered = { e: String(Date.now() + 999_000), tv: '{"catalog":999}',
      r: '00000000-0000-4000-8000-000000000000', tags: '["other"]', deps: '["other"]' };
    for (const [field, value] of Object.entries(tampered)) {
      redis.state.hashes.set(namespaceKey('', 'one'), { ...original, [field]: value });
      expect(await cache(redis, options).peek('one'), field).toBeNull();
      expect(redis.state.hashes.has(namespaceKey('', 'one'))).toBe(true);
    }
    redis.state.hashes.set(namespaceKey('', 'two'), original);
    expect(await cache(redis, options).peek('two')).toBeNull();
  });

  it('retains legacy v1 reads and previous-key decryption while binding new writes', async () => {
    const redis = new MemoryRedis();
    const legacy = new CacheEncryption(encryptionKey, logger, mode);
    await redis.setex(namespaceKey('', 'legacy'), 60, legacy.encrypt(JSON.stringify({ old: true })));
    const instance = cache(redis, { encryptionMode: mode, encryptionKey, allowLegacyPlaintextRead: true });
    expect(await instance.peek('legacy')).toEqual({ old: true });
    await instance.set('current', 'value', 60);
    const raw = await redis.get(namespaceKey('', 'current'));
    expect(raw).toMatch(/^(?:enc|a128):v2:/);
    await instance.rotateEncryptionKey(Buffer.alloc(mode === 'aes-256-gcm' ? 32 : 16, 2).toString('base64'));
    const rotated = cache(redis, { encryptionMode: mode,
      encryptionKey: Buffer.alloc(mode === 'aes-256-gcm' ? 32 : 16, 2).toString('base64'), previousEncryptionKey: encryptionKey });
    expect(await rotated.peek('current')).toBe('value');
    expect(() => legacy.decrypt(raw!)).toThrow('authenticated context');
  });

  it('rejects legacy/plaintext cache values unless migration reads are explicitly enabled', async () => {
    const redis = new MemoryRedis();
    await redis.setex(namespaceKey('', 'plaintext'), 60, JSON.stringify({ secret: true }));
    expect(await cache(redis, { encryptionMode: mode, encryptionKey }).peek('plaintext')).toBeNull();
  });

  it('keeps touched encrypted hashes readable by cold replicas', async () => {
    const redis = new MemoryRedis();
    const options: CacheOptions = { encryptionMode: mode, encryptionKey, tagStrategy: 'generational' };
    const writer = cache(redis, options);
    await writer.set('touch', 'value', 60, undefined, { tags: ['catalog'] });
    expect(await writer.touch('touch', 120)).toBe(true);
    expect(await cache(redis, options).peek('touch')).toBe('value');
    await Promise.all([writer.touch('touch', 180), writer.touch('touch', 240)]);
    expect(await cache(redis, options).peek('touch')).toBe('value');
  });
});

it('binds worker compression/encryption and conditional writes to their Redis keys', async () => {
  const redis = new MemoryRedis();
  const options: CacheOptions = { workerThreads: true, workerPoolSize: 1, workerThresholdBytes: 1,
    compression: 'gzip', compressionThresholdBytes: 1 };
  const writer = cache(redis, options);
  expect(await writer.setIfAbsent('one', 'secret'.repeat(100), 60)).toBe(true);
  const raw = await redis.get(namespaceKey('', 'one'));
  await redis.setex(namespaceKey('', 'two'), 60, raw!);
  const reader = cache(redis, options);
  expect(await reader.peek('one')).toBe('secret'.repeat(100));
  expect(await reader.peek('two')).toBeNull();
});
