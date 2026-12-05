import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CacheService } from '../src/cache-service';
import { CacheInvalidationUnavailableError } from '../src/errors';
import type { CacheOptions } from '../src/types';
import { namespaceKey, namespaceStreamKey } from '../src/utils/namespace-key';
import { MemoryRedis } from './helpers/memory-redis';
import { makeTestTempDir } from './helpers/temp-dir';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
type StreamEntry = [string, string[]];
type Waiter = { client: ControlledRedis; key: string; id: string; resolve(value: unknown): void; reject(error: Error): void };
type Transport = { entries: StreamEntry[]; sequence: number; waiters: Set<Waiter> };

/** Independently controls data commands, subscription acknowledgement, and consumer delivery. */
class ControlledRedis extends MemoryRedis {
  readonly transport: Transport;
  dropDelivery = false;
  subscription: ReturnType<typeof deferred<void>> | undefined;
  subscriptions = 0;
  heartbeats: string[] = [];
  constructor(data?: ControlledRedis) {
    super(data?.state);
    this.transport = data?.transport ?? { entries: [], sequence: 0, waiters: new Set() };
  }
  override emit(event: string, ...args: any[]): boolean {
    if (event === 'message' && this.dropDelivery) return false;
    return super.emit(event, ...args);
  }
  override async subscribe(...channels: string[]): Promise<void> {
    this.subscriptions++;
    await this.subscription?.promise;
    if (!this.isOpen) throw new Error('subscriber offline');
    await super.subscribe(...channels);
  }
  override async publish(channel: string, message: string): Promise<number> {
    if (JSON.parse(message).op === 'heartbeat') this.heartbeats.push(message);
    return super.publish(channel, message);
  }
  async connect(): Promise<void> { this.isOpen = true; }
  override duplicate(): ControlledRedis { return new ControlledRedis(this); }
  fail(event = 'close'): void {
    this.isOpen = false;
    this.dropDelivery = true;
    for (const waiter of this.transport.waiters) {
      if (waiter.client !== this) continue;
      this.transport.waiters.delete(waiter);
      waiter.reject(new Error('subscriber offline: redis://secret:password@example.test'));
    }
    this.emit(event, ...(event === 'error' ? [new Error('redis://secret:password@example.test')] : []));
  }
  resume(): void { this.isOpen = true; this.dropDelivery = false; this.emit('ready'); this.deliver(); }
  async xadd(_key: string, ...args: (string | number)[]): Promise<string> {
    const star = args.indexOf('*');
    const id = `${1000 + ++this.transport.sequence}-0`;
    this.transport.entries.push([id, args.slice(star + 1).map(String)]);
    this.deliver();
    return id;
  }
  async xrange(): Promise<StreamEntry[]> { return this.transport.entries.slice(0, 1); }
  async xrevrange(): Promise<StreamEntry[]> { return this.transport.entries.slice(-1).reverse(); }
  async xread(...args: (string | number)[]): Promise<any> {
    if (!this.isOpen) throw new Error('subscriber offline');
    const key = String(args.at(-2)), id = String(args.at(-1));
    const entries = this.transport.entries.filter(([entryId]) => BigInt(entryId.split('-')[0]) > BigInt(id.split('-')[0]));
    if (!this.dropDelivery && entries.length) return [[key, entries]];
    if (!args.includes('BLOCK')) return null;
    return new Promise((resolve, reject) => { this.transport.waiters.add({ client: this, key, id, resolve, reject }); });
  }
  deliver(): void {
    for (const waiter of this.transport.waiters) {
      if (waiter.client.dropDelivery || !waiter.client.isOpen) continue;
      const entries = this.transport.entries.filter(([id]) => BigInt(id.split('-')[0]) > BigInt(waiter.id.split('-')[0]));
      if (!entries.length) continue;
      this.transport.waiters.delete(waiter);
      waiter.resolve([[waiter.key, entries]]);
    }
  }
  override disconnect(): void { this.fail('end'); super.disconnect(); }
}

const caches: CacheService[] = [];
const folders: string[] = [];
async function drain() { for (let i = 0; i < 40; i++) await Promise.resolve(); }
function setup(mode: 'pubsub' | 'stream' = 'pubsub', options: CacheOptions = {}) {
  const data = new ControlledRedis(), sub = new ControlledRedis(data);
  const cache = new CacheService({ namespace: `protection-${caches.length}`, disableDisk: true, redisClient: data,
    redisSubClient: sub, compression: 'none', oomProtection: false, logger, autoPipeline: false,
    backplaneMode: mode, backplaneMaxStalenessMs: 300, rejectCachedReadsOnInvalidationLoss: true, ...options });
  caches.push(cache);
  return { cache, data, sub };
}
async function start(mode: 'pubsub' | 'stream' = 'pubsub', options: CacheOptions = {}) {
  const fixture = setup(mode, options);
  await fixture.cache.ready();
  await drain();
  expect(fixture.cache.health().details!.backplaneReady).toBe(true);
  return fixture;
}
async function recover(sub: ControlledRedis) { sub.resume(); await vi.advanceTimersByTimeAsync(201); await drain(); }
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] }); });
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(caches.splice(0).map(cache => cache.destroy()));
  vi.useRealTimers();
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

describe.each(['pubsub', 'stream'] as const)('%s opt-in invalidation read gate', mode => {
  it('recovers a half-open Redis circuit through a heartbeat without foreground reads', async () => {
    const { cache } = await start(mode, { l2CircuitBreakerThreshold: 1, l2CircuitBreakerCooldownMs: 50 });
    (cache as any).cb.onFailure(new Error('Redis outage'));
    expect(cache.metrics().l2CircuitBreaker.state).toBe('open');
    await vi.advanceTimersByTimeAsync(200);
    expect(cache.metrics().l2CircuitBreaker.state).toBe('closed');
    expect(cache.health().details!.backplaneReady).toBe(true);
  });

  it('releases a failed half-open heartbeat and recovers on a later successful challenge', async () => {
    const { cache, data } = await start(mode, { l2CircuitBreakerThreshold: 1, l2CircuitBreakerCooldownMs: 50 });
    vi.spyOn(data, mode === 'stream' ? 'xadd' : 'publish').mockRejectedValueOnce(new Error('Redis still unavailable'));
    (cache as any).cb.onFailure(new Error('Redis outage'));
    await vi.advanceTimersByTimeAsync(100);
    expect(cache.metrics().l2CircuitBreaker.state).toBe('open');
    expect(cache.health().details!.backplaneReady).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(cache.metrics().l2CircuitBreaker.state).toBe('closed');
    expect(cache.health().details!.backplaneReady).toBe(true);
  });

  it('does not strand a half-open probe when its consumer disconnects before heartbeat publication', async () => {
    const { cache, sub } = await start(mode, { l2CircuitBreakerThreshold: 1, l2CircuitBreakerCooldownMs: 50 });
    const runtime = cache as any;
    runtime.cb.onFailure(new Error('Redis outage'));
    runtime.cb.openedAt = performance.now() - 51;
    const getRedis = runtime.getRedis.bind(cache);
    vi.spyOn(runtime, 'getRedis').mockImplementation(async (...args: any[]) => {
      const client = await getRedis(...args);
      sub.fail();
      return client;
    });
    await runtime._publishBackplaneHeartbeat();
    expect(cache.health().details!.backplaneReady).toBe(false);
    expect(runtime.cb.isAllowed()).toBe(true);
    runtime.cb.onSuccess();
  });

  it('settles a half-open invalidation publication on success', async () => {
    const { cache } = await start(mode, { l2CircuitBreakerThreshold: 1, l2CircuitBreakerCooldownMs: 50 });
    const runtime = cache as any;
    runtime.cb.onFailure(new Error('Redis outage'));
    runtime.cb.openedAt = performance.now() - 51;
    await runtime.publishInvalidation('del', namespaceKey(cache.options.namespace ?? '', 'key'));
    expect(cache.metrics().l2CircuitBreaker.state).toBe('closed');
  });

  it('settles a failed half-open invalidation publication instead of blocking later probes', async () => {
    const { cache, data } = await start(mode, { l2CircuitBreakerThreshold: 1, l2CircuitBreakerCooldownMs: 50 });
    const runtime = cache as any;
    runtime.cb.onFailure(new Error('Redis outage'));
    runtime.cb.openedAt = performance.now() - 51;
    vi.spyOn(data, mode === 'stream' ? 'xadd' : 'publish').mockRejectedValueOnce(new Error('Redis unavailable'));
    await runtime.publishInvalidation('del', namespaceKey(cache.options.namespace ?? '', 'key'));
    expect(cache.metrics().l2CircuitBreaker.state).toBe('open');
  });

  it('requires consumer proof initially and keeps a healthy data ping separate', async () => {
    const { cache, data, sub } = setup(mode);
    sub.dropDelivery = true;
    await cache.ready();
    expect(await data.ping()).toBe('PONG');
    await cache.ping();
    const loader = vi.fn(async () => 'origin');
    await expect(cache.get('missing', loader)).rejects.toBeInstanceOf(CacheInvalidationUnavailableError);
    expect(loader).not.toHaveBeenCalled();
    expect(cache.health().details!.backplaneReady).toBe(false);
  });

  for (const event of ['close', 'end', 'reconnecting', 'error']) {
    it(`closes on ${event} with zero forbidden responses from all read surfaces`, async () => {
      const { cache, data, sub } = await start(mode);
      await cache.set('hot', 'old');
      sub.fail(event);
      await cache.ping();
      expect(await data.ping()).toBe('PONG');
      const loader = vi.fn(async () => 'origin');
      const reads = [() => cache.get('hot', loader, 60, { swr: 60 }), () => cache.wrap('hot', loader),
        () => cache.peek('hot'), () => cache.mget(['hot', 'missing'], async () => ({ missing: 'origin' })),
        () => cache.getIfFresh('hot'), () => [...cache.values()], () => [...cache.entries()],
        () => cache.scan(() => { throw new Error('forbidden callback'); }), () => cache.has('hot'),
        () => cache.ttl('hot'), () => [...cache.keys()], () => cache.touch('hot', 60),
        () => cache.warmFromL2('*'), () => cache.drainToL2()];
      const responses = await Promise.allSettled(reads.map(read => Promise.resolve().then(read)));
      expect(responses.filter(result => result.status === 'fulfilled')).toEqual([]);
      for (const response of responses) if (response.status === 'rejected') expect(response.reason).toBeInstanceOf(CacheInvalidationUnavailableError);
      expect(loader).not.toHaveBeenCalled();
      expect(cache.metrics().counters.invalidationReadRejections).toBe(reads.length);
    });
  }

  it('detects silent loss exactly at the deadline even when the timer has not run', async () => {
    const { cache, sub } = await start(mode);
    await cache.set('hot', 'old');
    sub.dropDelivery = true;
    // Simulate a blocked event loop: elapsed monotonic time advances without timer callbacks.
    const now = performance.now();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(now + 299);
    expect(cache.getIfFresh('hot')).toBe('old');
    clock.mockReturnValue(now + 300);
    expect(() => cache.getIfFresh('hot')).toThrow(CacheInvalidationUnavailableError);
    expect(cache.metrics().backplane.readProtectionReason).toBe('heartbeat_timeout');
  });

  it('uses monotonic deadlines despite a wall-clock jump and recovers after silent loss', async () => {
    const { cache, sub } = await start(mode);
    await cache.set('hot', 'old', 172_800);
    vi.setSystemTime(Date.now() + 86_400_000);
    expect(cache.getIfFresh('hot')).toBe('old');
    sub.dropDelivery = true;
    await vi.advanceTimersByTimeAsync(300);
    await expect(cache.peek('hot')).rejects.toBeInstanceOf(CacheInvalidationUnavailableError);
    sub.dropDelivery = false;
    sub.deliver();
    await vi.advanceTimersByTimeAsync(301);
    expect(cache.health().details!.backplaneReady).toBe(true);
    expect(await cache.peek('missing')).toBeNull();
  });

  it('rejects a cached read and its followers if disconnect and recovery occur while reading Redis', async () => {
    const { cache, data, sub } = await start(mode);
    await cache.set('hot', 'old');
    (cache as any).l1.clear();
    const entered = deferred(), release = deferred();
    const read = (cache as any)._readRedisEntry.bind(cache);
    vi.spyOn(cache as any, '_readRedisEntry').mockImplementation(async (...args: any[]) => {
      const value = await read(...args); entered.resolve(); await release.promise; return value;
    });
    const leader = cache.get('hot', async () => 'unexpected');
    const follower = cache.get('hot', async () => 'unexpected');
    const results = Promise.allSettled([leader, follower]);
    await entered.promise;
    sub.fail();
    await data.set(namespaceKey(cache.options.namespace ?? '', 'hot'), '"new"');
    await recover(sub);
    expect(cache.health().details!.backplaneReady).toBe(true);
    release.resolve();
    for (const result of await results) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(CacheInvalidationUnavailableError);
    }
    expect(cache.getIfFresh('hot')).toBeNull();
  });

  it.each(['peek', 'mget', 'warmFromL2'] as const)('fences a racing %s Redis promotion', async reader => {
    const { cache, sub } = await start(mode);
    await cache.set('hot', 'old'); await drain();
    (cache as any).l1.clear();
    const entered = deferred(), release = deferred();
    const method = reader === 'peek' ? '_readRedisEntry' : '_readRedisBatch';
    const read = (cache as any)[method].bind(cache);
    vi.spyOn(cache as any, method).mockImplementation(async (...args: any[]) => {
      const value = await read(...args); entered.resolve(); await release.promise; return value;
    });
    const pending = reader === 'peek' ? cache.peek('hot') : reader === 'mget' ? cache.mget(['hot']) : cache.warmFromL2('*');
    const result = Promise.allSettled([pending]);
    await entered.promise;
    sub.fail(); await recover(sub); release.resolve();
    const [outcome] = await result;
    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') expect(outcome.reason).toBeInstanceOf(CacheInvalidationUnavailableError);
    expect(cache.getIfFresh('hot')).toBeNull();
  });

  it.each(['get', 'mget'] as const)('rejects a racing %s fill and cannot repopulate after recovery', async reader => {
    const { cache, data, sub } = await start(mode);
    const entered = deferred(), release = deferred();
    const loader = async () => { entered.resolve(); await release.promise; return 'old-origin'; };
    const pending = reader === 'get' ? cache.get('cold', loader) : cache.mget(['cold'], async () => ({ cold: await loader() }));
    const result = Promise.allSettled([pending]);
    await entered.promise;
    sub.fail();
    await recover(sub);
    release.resolve();
    const [outcome] = await result;
    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') expect(outcome.reason).toBeInstanceOf(CacheInvalidationUnavailableError);
    expect(cache.getIfFresh('cold')).toBeNull();
    expect(await data.get(namespaceKey(cache.options.namespace ?? '', 'cold'))).toBeNull();
  });

  it('rejects a mixed batch rather than leaking an earlier L1 result', async () => {
    const { cache, sub } = await start(mode);
    await cache.set('hot', 'old');
    const entered = deferred(), release = deferred();
    const pending = cache.mget(['hot', 'cold'], async () => { entered.resolve(); await release.promise; return { cold: 'origin' }; });
    const result = Promise.allSettled([pending]);
    await entered.promise;
    sub.fail(); release.resolve();
    const [outcome] = await result;
    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') expect(outcome.reason).toBeInstanceOf(CacheInvalidationUnavailableError);
  });

  it('fences SWR commits and stale-if-error extensions across disconnect/recovery', async () => {
    const { cache, sub } = await start(mode, { staleIfError: 60 });
    await cache.get('hot', async () => 'old', 0.05, { swr: 60 });
    await vi.advanceTimersByTimeAsync(60);
    const entered = deferred(), release = deferred();
    expect(await cache.get('hot', async () => { entered.resolve(); await release.promise; return 'late-refresh'; }, 60, { swr: 60 })).toBe('old');
    await entered.promise;
    sub.fail(); await recover(sub); release.resolve(); await drain();
    expect(cache.getIfFresh('hot')).toBeNull();
  });

  it('cannot extend stale-if-error or finish a read after shutdown', async () => {
    const { cache, sub } = await start(mode, { staleIfError: 60 });
    await cache.get('hot', async () => 'old', 0.05, { swr: 60 });
    await vi.advanceTimersByTimeAsync(60);
    const release = deferred();
    await cache.get('hot', async () => { await release.promise; throw new Error('origin down'); }, 60, { swr: 60 });
    const entered = deferred(), fill = deferred();
    const pending = cache.get('cold', async () => { entered.resolve(); await fill.promise; return 'late'; });
    const result = Promise.allSettled([pending]);
    await entered.promise;
    await cache.destroy(); sub.resume(); release.resolve(); fill.resolve(); await drain();
    const [outcome] = await result;
    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') expect(outcome.reason).toBeInstanceOf(CacheInvalidationUnavailableError);
    expect((cache as any).l1.get(namespaceKey(cache.options.namespace ?? '', 'hot'))).toBeNull();
    expect((cache as any).l1.get(namespaceKey(cache.options.namespace ?? '', 'cold'))).toBeNull();
    expect(cache.health().details!.backplaneReady).toBe(false);
  });

  it('keeps transport ready/replay insufficient and discards writes made during loss', async () => {
    const { cache, data, sub } = await start(mode);
    await cache.set('hot', 'version-1');
    sub.fail();
    await cache.set('during-outage', 'untrusted-local');
    await data.set(namespaceKey(cache.options.namespace ?? '', 'hot'), '"version-2"');
    sub.isOpen = true; sub.emit('ready');
    await vi.advanceTimersByTimeAsync(201);
    expect(cache.health().details!.backplaneReady).toBe(false);
    sub.dropDelivery = false; sub.deliver();
    await vi.advanceTimersByTimeAsync(401);
    expect(cache.health().details!.backplaneReady).toBe(true);
    expect(cache.getIfFresh('during-outage')).toBeNull();
    expect(await cache.peek('hot')).toBe('version-2');
  });

  it('exposes sanitized state and stops probes/listeners on destroy', async () => {
    const { cache, data, sub } = await start(mode);
    sub.fail('error');
    await vi.advanceTimersByTimeAsync(20);
    const state = cache.health().details!.invalidationReadProtection as { active: boolean; durationMs: number };
    expect(state.active).toBe(true);
    expect(state.durationMs).toBeGreaterThanOrEqual(20);
    const output = JSON.stringify([cache.health(), cache.metrics()]);
    expect(output).not.toMatch(/secret|password|example\.test/);
    expect(CacheService.toPrometheusText(cache.metrics())).toMatch(/tricache_backplane_read_protection_active\{[^\n]*\} 1/);
    await cache.destroy();
    const commands = data.commands.length;
    sub.resume();
    await vi.advanceTimersByTimeAsync(1000);
    expect(data.commands).toHaveLength(commands);
    expect(cache.health().details!.backplaneReady).toBe(false);
    expect(sub.listenerCount('ready')).toBe(0);
    await expect(cache.peek('hot')).rejects.toThrow(/destroyed/);
  });
});

describe('protection recovery details', () => {
  it.each(['pubsub', 'stream'] as const)('cannot start a delayed %s consumer after destroy and releases its prepared subscriber', async mode => {
    const data = new ControlledRedis(), owned = new ControlledRedis(data);
    vi.spyOn(data, 'duplicate').mockReturnValue(owned);
    const disconnect = vi.spyOn(owned, 'disconnect');
    const { cache } = setup(mode, { redisClient: data, redisSubClient: undefined,
      remoteSnapshot: { adapter: { get: async () => null, put: async () => {} } } });
    await cache.destroy();
    await cache.ready(); await drain();
    expect(owned.listenerCount('ready')).toBe(0);
    expect(owned.listenerCount('close')).toBe(0);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(data.isOpen).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(cache.health().details!.backplaneReady).toBe(false);
  });

  it('waits for Pub/Sub subscription acknowledgement, including reconnect', async () => {
    const data = new ControlledRedis(), sub = new ControlledRedis(data), subscription = deferred();
    sub.subscription = subscription;
    const { cache } = setup('pubsub', { redisClient: data, redisSubClient: sub });
    sub.emit('ready'); await drain();
    expect(cache.health().details!.backplaneReady).toBe(false);
    subscription.resolve(); await cache.ready(); await drain();
    expect(cache.health().details!.backplaneReady).toBe(true);
    sub.fail(); sub.subscription = deferred(); sub.resume(); await drain();
    expect(cache.health().details!.backplaneReady).toBe(false);
    sub.subscription.resolve(); await drain();
    expect(cache.health().details!.backplaneReady).toBe(true);
    expect(sub.subscriptions).toBeGreaterThanOrEqual(2);
  });

  it('cannot reopen Pub/Sub using a delayed or foreign challenge', async () => {
    const { cache, data, sub } = await start();
    const old = data.heartbeats.at(-1)!;
    sub.dropDelivery = true;
    await vi.advanceTimersByTimeAsync(300);
    cache._handleBackplaneMessage(old);
    cache._handleBackplaneMessage(JSON.stringify({ ...JSON.parse(old), src: 'foreign' }));
    expect(cache.health().details!.backplaneReady).toBe(false);
    sub.dropDelivery = false;
    await vi.advanceTimersByTimeAsync(401);
    expect(cache.health().details!.backplaneReady).toBe(true);
  });

  it.each(['empty', 'trimmed', 'rewound'] as const)('recovers a Streams cursor after %s history', async history => {
    const { cache, data, sub } = await start('stream');
    await cache.set('hot', 'old');
    await drain();
    sub.fail(); await drain();
    data.transport.entries.length = 0;
    if (history === 'trimmed') await data.xadd(namespaceStreamKey(cache.options.namespace ?? ''), '*', 'op', 'del', 'key', namespaceKey(cache.options.namespace ?? '', 'hot'), 'src', 'peer');
    if (history === 'rewound') data.transport.entries.push(['1-0', ['op', 'del', 'key', namespaceKey(cache.options.namespace ?? '', 'hot'), 'src', 'peer']]);
    await recover(sub);
    expect(cache.metrics().backplane.streamGaps).toBeGreaterThanOrEqual(1);
    expect(cache.health().details!.backplaneReady).toBe(true);
    expect(cache.getIfFresh('hot')).toBeNull();
  });

  it('checks iterator epochs and stops scan callbacks when a callback closes the gate', async () => {
    const { cache, sub } = await start();
    await cache.set('a', 1); await cache.set('b', 2);
    const values = cache.values(), entries = cache.entries(), keys = cache.keys();
    expect(values.next().done).toBe(false); entries.next(); keys.next();
    sub.fail(); await recover(sub);
    for (const iterator of [values, entries, keys]) expect(() => iterator.next()).toThrow(CacheInvalidationUnavailableError);
    await cache.set('a', 1); await cache.set('b', 2);
    let calls = 0;
    expect(() => cache.scan(() => { calls++; sub.fail(); })).toThrow(CacheInvalidationUnavailableError);
    expect(calls).toBe(1);
  });

  it('starts cold with configured disk and skips late local/remote snapshot hydration', async () => {
    const folder = makeTestTempDir('tricache-protection-'); folders.push(folder);
    const snapshotPath = path.join(folder, 'snapshot.bin');
    const seed = new CacheService({ namespace: 'snap', disableRedis: true, disableDisk: true, snapshotPath, compression: 'none', logger });
    caches.push(seed);
    await seed.set('old', 'snapshot'); expect(seed.writeSnapshot()).toBe(true);
    const bytes = fs.readFileSync(snapshotPath);
    const remote = deferred<Buffer>();
    const { cache } = setup('pubsub', { namespace: 'snap', disableDisk: false, diskCacheDir: path.join(folder, 'spill'), snapshotPath,
      remoteSnapshot: { adapter: { get: () => remote.promise, put: async () => {} } } });
    expect((cache as any).l1.get(namespaceKey('snap', 'old'))).toBeNull();
    remote.resolve(bytes); await cache.ready(); await drain();
    expect(cache.getIfFresh('old')).toBeNull();
    fs.writeFileSync(snapshotPath, bytes); cache.loadSnapshot();
    expect(cache.getIfFresh('old')).toBeNull();
    expect(await cache.loadRemoteSnapshot()).toBe(0);
  });

  it('serves current spill, fences a racing disk promotion, and rejects old files left after recovery', async () => {
    const folder = makeTestTempDir('tricache-protected-spill-'); folders.push(folder);
    const { cache, data, sub } = await start('pubsub', { disableDisk: false, diskCacheDir: folder,
      snapshotPath: path.join(folder, 'snapshot'), diskLatencyWatchdog: false });
    await vi.advanceTimersByTimeAsync(1);
    await cache.set('disk', 'old-disk');
    const key = namespaceKey(cache.options.namespace ?? '', 'disk');
    const entry = (cache as any).l1.getEntry(key);
    // Use the actual service spill callback and wait for physical storage.
    (cache as any).l1.opts.diskSpill(key, entry);
    await new Promise<void>(resolve => setImmediate(resolve));
    await (cache as any).disk.drain(1000);
    (cache as any).l1.clear();
    expect(await cache.peek('disk')).toBe('old-disk');
    (cache as any).l1.opts.diskSpill(key, entry);
    await new Promise<void>(resolve => setImmediate(resolve));
    await (cache as any).disk.drain(1000);
    (cache as any).l1.clear();
    const entered = deferred(), release = deferred();
    vi.spyOn(cache as any, '_isGenerationalEntryStale').mockImplementationOnce(async () => {
      entered.resolve(); await release.promise; return false;
    });
    const pending = cache.peek('disk');
    const result = Promise.allSettled([pending]);
    await entered.promise;
    // A locked file may survive best-effort deletion; recovery must still distrust it.
    vi.spyOn((cache as any).disk, 'clear').mockReturnValue(0);
    vi.setSystemTime(Date.now() - 60_000);
    sub.fail(); await recover(sub); release.resolve();
    const [outcome] = await result;
    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') expect(outcome.reason).toBeInstanceOf(CacheInvalidationUnavailableError);
    await data.del(key);
    // Reproduce an obsolete disk file independent of successful physical deletion.
    await (cache as any).disk.save(key, entry);
    expect(await cache.peek('disk')).not.toBe('old-disk');
    expect(cache.getIfFresh('disk')).not.toBe('old-disk');
  });

  it.each(['pubsub', 'stream'] as const)('preserves default %s stale-peer availability and adds no heartbeat traffic', async mode => {
    const { cache, data, sub } = await start(mode, { rejectCachedReadsOnInvalidationLoss: false });
    await cache.set('hot', 'old'); sub.fail();
    await data.set(namespaceKey(cache.options.namespace ?? '', 'hot'), '"new"');
    await vi.advanceTimersByTimeAsync(1000);
    expect(await cache.get('hot', async () => 'unexpected')).toBe('old');
    expect(data.heartbeats).toEqual([]);
    expect(cache.metrics().backplane.readProtectionEnabled).toBe(false);
  });

  it('bounds heartbeat publication while a custom data driver is physically stuck', async () => {
    const { cache, data, sub } = await start();
    const release = deferred();
    const publish = data.publish.bind(data);
    const stalled = vi.spyOn(data, 'publish').mockImplementation(async (channel, message) => {
      await release.promise; return publish(channel, message);
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(stalled).toHaveBeenCalledTimes(1);
    expect(cache.health().details!.backplaneReady).toBe(false);
    sub.dropDelivery = true; release.resolve(); await drain();
    sub.dropDelivery = false;
    await vi.advanceTimersByTimeAsync(301);
    expect(cache.health().details!.backplaneReady).toBe(true);
  });

  it.each([0, -1, NaN, Infinity])('rejects unsupported strict deadline %s', backplaneMaxStalenessMs => {
    expect(() => setup('pubsub', { backplaneMaxStalenessMs })).toThrow(/positive.*backplaneMaxStalenessMs|backplaneMaxStalenessMs.*positive/);
  });
  it.each(['production', 'development'])('accepts the existing REDIS_HOST configuration in %s', async environment => {
    vi.stubEnv('NODE_ENV', environment);
    vi.stubEnv('REDIS_HOST', '127.0.0.1');
    const { cache } = setup('pubsub', { redisClient: undefined, redisSubClient: new ControlledRedis(),
      disableRedis: environment === 'production' ? undefined : false });
    expect((cache as any)._redisDisabled).toBe(false);
    await cache.destroy();
  });
  it.each([{ disableRedis: true }, { invalidationBackplane: false }, { redisSubClient: { on() {} } },
    { redisClient: { on() {}, publish() {} }, redisSubClient: undefined }])('rejects unsupported strict configuration %#', options => {
    expect(() => setup('pubsub', options)).toThrow(/rejectCachedReadsOnInvalidationLoss|invalidation.*requires/i);
  });
});
