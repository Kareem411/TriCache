import { afterEach, describe, expect, it, vi } from 'vitest';
import { CacheService } from '../src/cache-service.js';
import { createHttpSnapshotAdapter, createMemorySnapshotAdapter, type IRemoteSnapshotAdapter } from '../src/remote-snapshot.js';
import { createSigV4SnapshotAdapter } from '../src/sigv4-snapshot-adapter.js';
import type { SnapshotTransferOptions } from '../src/utils/snapshot-transfer.js';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
const factories = [
  ['HTTP', (options: SnapshotTransferOptions) => createHttpSnapshotAdapter({ getUrl: 'https://snapshot.invalid/cache', ...options })],
  ['SigV4', (options: SnapshotTransferOptions) => createSigV4SnapshotAdapter({ bucket: 'cache', key: 'cache.snap',
    accessKeyId: 'test', secretAccessKey: 'test', ...options })],
] as const;

describe.each(factories)('%s snapshot transfer bounds', (_name, create) => {
  it('cancels an advertised oversized download before reading its body', async () => {
    const cancel = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({ cancel }),
      { headers: { 'content-length': '1024' } })));
    await expect(create({ maxBytes: 8 }).get()).rejects.toThrow('size limit');
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, '1'])('bounds streamed bytes when content-length is %s', async length => {
    const cancel = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(5)); }, cancel,
    }), { headers: length ? { 'content-length': length } : undefined })));
    await expect(create({ maxBytes: 8 }).get()).rejects.toThrow('size limit');
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('times out a stalled response body and cancels the reader', async () => {
    const cancel = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({ cancel }))));
    await expect(create({ timeoutMs: 100 }).get()).rejects.toThrow('timed out');
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('cancels a body that arrives after the deadline', async () => {
    const cancelled = deferred<void>();
    const cancel = vi.fn(() => cancelled.resolve());
    // The response arrives after the deadline, so the body exists but its reader is never taken.
    vi.stubGlobal('fetch', vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 150));
      return new Response(new ReadableStream({ cancel }));
    }));
    await expect(create({ timeoutMs: 50 }).get()).rejects.toThrow('timed out');
    await cancelled.promise;
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each(['get', 'put'] as const)('honors caller cancellation for %s', async method => {
    const started = deferred<AbortSignal>();
    vi.stubGlobal('fetch', vi.fn((_url: unknown, init: RequestInit) => {
      started.resolve(init.signal!);
      return new Promise<Response>(() => {});
    }));
    const controller = new AbortController();
    const adapter = create({});
    const operation = method === 'get' ? adapter.get({ signal: controller.signal })
      : adapter.put(Buffer.from('snapshot'), { signal: controller.signal });
    const signal = await started.promise;
    controller.abort(new Error('destroyed'));
    await expect(operation).rejects.toThrow('destroyed');
    expect(signal.aborted).toBe(true);
  });

  it('discards an unbounded error body without reading it', async () => {
    const cancel = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({ cancel }), { status: 503 })));
    await expect(create({}).get()).rejects.toThrow('503');
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

it('prevents a custom adapter completing after destroy from hydrating the cache', async () => {
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const memory = createMemorySnapshotAdapter();
  const writer = new CacheService({ disableDisk: true, disableRedis: true, logger, remoteSnapshot: { adapter: memory } });
  let reader: CacheService | undefined;
  try {
    await writer.set('one', 'snapshot', 60);
    await writer.writeRemoteSnapshot();
    const get = deferred<Buffer | null>();
    const started = deferred<AbortSignal>();
    const adapter: IRemoteSnapshotAdapter = { put: async () => {}, get: async options => {
      started.resolve(options!.signal!);
      return get.promise;
    } };
    reader = new CacheService({ disableDisk: true, disableRedis: true, logger, remoteSnapshot: { adapter } });
    const signal = await started.promise;
    await reader.destroy();
    expect(signal.aborted).toBe(true);
    get.resolve(memory.getBuffer());
    await reader.ready();
    expect(reader.metrics().l1.entries).toBe(0);
    expect(reader.metrics().remoteSnapshot?.downloads).toBe(0);
  } finally { await writer.destroy(); await reader?.destroy(); }
});
