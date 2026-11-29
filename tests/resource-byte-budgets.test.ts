import { afterEach, describe, expect, it } from 'vitest';
import { WorkerPool } from '../src/worker-pool.js';
import { CacheCapacityError } from '../src/utils/work-limits.js';
import { TriCacheHandler } from '../src/next/cache-handler.js';
import { CacheService } from '../src/cache-service.js';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const caches = new Set<CacheService>();
function handler(options: Record<string, unknown> = {}) {
  const result = new TriCacheHandler({ namespace: `bytes-${crypto.randomUUID()}`, disableRedis: true,
    disableDisk: true, oomProtection: false, logger, ...options });
  caches.add((result as unknown as { cache: CacheService }).cache);
  return result;
}
afterEach(async () => { await Promise.all([...caches].map(cache => cache.destroy())); caches.clear(); });

describe('worker input byte admission', () => {
  it('bounds outstanding bytes and releases them after success and decode failure', async () => {
    const pool = new WorkerPool({ keyBase64: '', mode: 'aes-256-gcm', size: 1, maxPendingBytes: 16 });
    try {
      const first = pool.encrypt('12345678');
      await expect(pool.encrypt('x')).rejects.toBeInstanceOf(CacheCapacityError);
      expect(await first).toBe('12345678');
      await expect(pool.encrypt(new Uint8Array(17))).rejects.toBeInstanceOf(CacheCapacityError);
      expect(await pool.encrypt('ok')).toBe('ok');
    } finally { await pool.destroy(); }
  });

  it('counts UTF-16/string and context storage before dispatch', async () => {
    const pool = new WorkerPool({ keyBase64: '', mode: 'aes-256-gcm', size: 1, maxPendingBytes: 6 });
    try {
      await expect(pool.encrypt('abc', 'x')).rejects.toBeInstanceOf(CacheCapacityError);
      expect(await pool.encrypt('😀')).toBe('😀');
    } finally { await pool.destroy(); }
  });

  it('retains the byte budget across active and retiring worker generations', async () => {
    const pool = new WorkerPool({ keyBase64: '', mode: 'aes-256-gcm', size: 1, maxPendingBytes: 16 });
    try {
      const first = pool.encrypt('12345678');
      const rotation = pool.drainAndReinit({ keyBase64: '', mode: 'aes-256-gcm', size: 1 });
      await expect(pool.encrypt('x')).rejects.toBeInstanceOf(CacheCapacityError);
      await first;
      await rotation;
      expect(await pool.encrypt('ok')).toBe('ok');
    } finally { await pool.destroy(); }
  });

  it('validates the service byte limit even when worker threads are disabled', () => {
    expect(() => new CacheService({ disableRedis: true, disableDisk: true,
      workerMaxPendingBytes: 0, logger })).toThrow(/positive safe integer/);
  });
});

describe('aggregate Next stream admission', () => {
  it('shares buffered-byte limits across handlers using the same cache singleton and recovers', async () => {
    const namespace = `shared-bytes-${crypto.randomUUID()}`;
    const options = { namespace, maxStreamBytes: 8, maxPendingStreamBytes: 5, maxConcurrentStreams: 2 };
    const first = handler(options);
    const second = handler(options);
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let observed!: () => void;
    const entered = new Promise<void>(resolve => { observed = resolve; });
    const source = new ReadableStream<Uint8Array>({ start(value) {
      controller = value; value.enqueue(new Uint8Array(4));
    }, pull() { observed(); } });
    const pending = first.set('one', Promise.resolve({ value: source, ttl: 60 }));
    await entered;
    let cancelled = false;
    const excess = new ReadableStream<Uint8Array>({ start(value) { value.enqueue(new Uint8Array(4)); },
      cancel() { cancelled = true; } });
    await second.set('two', Promise.resolve({ value: excess, ttl: 60 }));
    expect(cancelled).toBe(true);
    expect(await second.get('two')).toBeUndefined();
    controller.close();
    await pending;
    await second.set('three', Promise.resolve({ value: new ReadableStream<Uint8Array>({
      start(value) { value.enqueue(new Uint8Array(4)); value.close(); },
    }), ttl: 60 }));
    expect(await second.get('three')).toBeDefined();
  });

  it('cancels excess concurrent drains and releases reservations on stream errors', async () => {
    const instance = handler({ maxConcurrentStreams: 1, maxPendingStreamBytes: 16 });
    let fail!: (reason: Error) => void;
    let started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const first = instance.set('broken', Promise.resolve({ value: new ReadableStream<Uint8Array>({
      start(controller) { fail = error => controller.error(error); }, pull() { started(); },
    }) }));
    await entered;
    let cancelled = false;
    await instance.set('excess', Promise.resolve({ value: new ReadableStream<Uint8Array>({
      cancel() { cancelled = true; },
    }) }));
    expect(cancelled).toBe(true);
    fail(new Error('stream failed'));
    await first;
    await instance.set('recovered', Promise.resolve({ value: new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(4)); controller.close(); },
    }) }));
    expect(await instance.get('recovered')).toBeDefined();
  });

  it.each(['maxStreamBytes', 'maxPendingStreamBytes', 'maxConcurrentStreams'])(
    'rejects invalid %s before creating an instance', option => {
      expect(() => handler({ [option]: 0 })).toThrow(/positive safe integer/);
    });
});
