import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClient } from 'redis';
import { CacheService } from '../../src/cache-service.js';
import { NodeRedisAdapter } from '../../src/adapters/node-redis.js';
import type { SmartMemoryCache } from '../../src/smart-memory-cache.js';
import { namespaceDomainKey, namespaceKey } from '../../src/utils/namespace-key.js';
import { makeSvc, NS, probe, redisUp, REDIS_URL, waitFor } from './redis-fixture.js';

const d = redisUp ? describe : describe.skip;
const graceMs = 3_600_000;
const registry = (namespace: string) => namespaceDomainKey(namespace, 'tag-set', 'catalog');
const local = (instance: CacheService) => (instance as unknown as { l1: SmartMemoryCache }).l1;
async function deadline(key: string) { return Number(await probe.sendCommand(['PEXPIRETIME', key])); }
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}
afterEach(() => { vi.restoreAllMocks(); });

d('LIVE Redis - set-tag registry lifetime', () => {
  it('initializes a new registry, extends for a long member, and never shortens on a later short write', async () => {
    const namespace = `${NS}:registry:deadlines`;
    const writer = makeSvc({ namespace });
    await writer.set('short', 'short', 1.25, undefined, { tags: ['catalog'] });
    expect(await deadline(registry(namespace))).toBe(local(writer).getEntry(namespaceKey(namespace, 'short'))!.expiresAt + graceMs);
    await writer.set('long', 'long', 10_000, undefined, { tags: ['catalog'] });
    const requiredDeadline = local(writer).getEntry(namespaceKey(namespace, 'long'))!.expiresAt + graceMs;
    expect(await deadline(registry(namespace))).toBe(requiredDeadline);
    await makeSvc({ namespace }).set('later-short', 'short', 1, undefined, { tags: ['catalog'] });
    expect(await deadline(registry(namespace))).toBe(requiredDeadline);
    await makeSvc({ namespace }).invalidateTag('catalog');
    expect(await probe.exists(namespaceKey(namespace, 'long'))).toBe(0);
  });

  it('preserves the maximum deadline when a delayed short registration executes last', async () => {
    const namespace = `${NS}:registry:reordered`;
    const shortWriter = makeSvc({ namespace });
    await shortWriter.ping();
    const client = (shortWriter as unknown as { redis: { eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown> } }).redis;
    const evaluate = client.eval.bind(client);
    const started = deferred(), release = deferred();
    vi.spyOn(client, 'eval').mockImplementationOnce(async (script, numkeys, ...args) => {
      started.resolve(); await release.promise;
      return evaluate(script, numkeys, ...args);
    });
    const short = shortWriter.set('short', 'short', 1, undefined, { tags: ['catalog'] });
    let longest: number | undefined;
    try {
      await started.promise;
      const longWriter = makeSvc({ namespace });
      await longWriter.set('long', 'long', 10_000, undefined, { tags: ['catalog'] });
      longest = local(longWriter).getEntry(namespaceKey(namespace, 'long'))!.expiresAt + graceMs;
    } finally { release.resolve(); await short; }
    expect(await deadline(registry(namespace))).toBe(longest);
    expect((await probe.sMembers(registry(namespace))).sort()).toEqual(['long', 'short'].map(key => namespaceKey(namespace, key)).sort());
  });

  it('preserves an existing persistent registry instead of guessing its member lifetimes', async () => {
    const namespace = `${NS}:registry:persistent`;
    await probe.sAdd(registry(namespace), namespaceKey(namespace, 'old-member'));
    await makeSvc({ namespace }).set('short', 'short', 1, undefined, { tags: ['catalog'] });
    expect(await probe.pTTL(registry(namespace))).toBe(-1);
    expect((await probe.sMembers(registry(namespace))).sort()).toEqual(['old-member', 'short'].map(key => namespaceKey(namespace, key)).sort());
  });

  it.each([
    { operation: 'get', autoPipeline: false }, { operation: 'get', autoPipeline: true },
    { operation: 'peek', autoPipeline: false }, { operation: 'peek', autoPipeline: true },
    { operation: 'mget', autoPipeline: false }, { operation: 'mget', autoPipeline: true },
    { operation: 'warm', autoPipeline: false }, { operation: 'warm', autoPipeline: true },
  ] as const)('preserves tags for a cold $operation and touch with autoPipeline=$autoPipeline', async ({ operation, autoPipeline }) => {
    const namespace = `${NS}:registry:${operation}:${autoPipeline}`;
    const writer = makeSvc({ namespace, autoPipeline });
    await writer.set('item', 'value', 60, undefined, { tags: ['catalog'] });
    expect(await probe.type(namespaceKey(namespace, 'item'))).toBe('hash');
    const peer = makeSvc({ namespace, autoPipeline });
    if (operation === 'get') expect(await peer.get('item', async () => 'unexpected')).toBe('value');
    else if (operation === 'peek') expect(await peer.peek('item')).toBe('value');
    else if (operation === 'mget') expect(await peer.mget(['item'])).toEqual(['value']);
    else expect(await peer.warmFromL2('item')).toBe(1);
    expect(await peer.touch('item', 10_000)).toBe(true);
    expect(await deadline(registry(namespace))).toBe(local(peer).getEntry(namespaceKey(namespace, 'item'))!.expiresAt + graceMs);
    await makeSvc({ namespace }).invalidateTag('catalog');
    expect(await probe.exists(namespaceKey(namespace, 'item'))).toBe(0);
  });

  it('renews registry discovery through a cold SWR refresh and stale-if-error retention', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const namespace = `${NS}:registry:swr`;
    const options = { tags: ['catalog'], swr: 60 };
    await makeSvc({ namespace }).get('item', async () => 'old', 1, options);
    now += 2000;
    const peer = makeSvc({ namespace, staleIfError: 10_000 });
    expect(await peer.get('item', async () => 'refreshed', 1, options)).toBe('old');
    await waitFor(() => (peer as unknown as { revalidating: Set<string> }).revalidating.size === 0);
    expect(await deadline(registry(namespace))).toBe(local(peer).getEntry(namespaceKey(namespace, 'item'))!.expiresAt + graceMs);
    now += 2000;
    expect(await peer.get('item', async () => { throw new Error('origin unavailable'); }, 1, options)).toBe('refreshed');
    await waitFor(() => (peer as unknown as { revalidating: Set<string> }).revalidating.size === 0);
    expect(await deadline(registry(namespace))).toBe(local(peer).getEntry(namespaceKey(namespace, 'item'))!.expiresAt + graceMs);
  });

  it('rebuilds discovery when draining tagged L1 data after remote data loss', async () => {
    const namespace = `${NS}:registry:drain`;
    const writer = makeSvc({ namespace });
    await writer.set('item', 'value', 7200, undefined, { tags: ['catalog'] });
    await probe.del([namespaceKey(namespace, 'item'), registry(namespace)]);
    expect(await writer.drainToL2()).toBe(1);
    expect(await probe.sMembers(registry(namespace))).toEqual([namespaceKey(namespace, 'item')]);
    expect(await deadline(registry(namespace))).toBe(local(writer).getEntry(namespaceKey(namespace, 'item'))!.expiresAt + graceMs);
  });

  it('uses node-redis Lua registration and reads tagged hashes alongside untagged strings', async () => {
    const namespace = `${NS}:registry:node-redis`;
    const client = createClient({ url: REDIS_URL, socket: { connectTimeout: 1500, reconnectStrategy: false } });
    client.on('error', () => {});
    await client.connect();
    const adapter = new NodeRedisAdapter(client);
    const writer = makeSvc({ namespace, redisClient: adapter });
    const peer = makeSvc({ namespace, redisClient: adapter });
    try {
      await writer.set('tagged', 'tagged', 60, undefined, { tags: ['catalog'] });
      await writer.set('plain', 'plain', 60);
      expect(await probe.type(namespaceKey(namespace, 'plain'))).toBe('string');
      expect(await peer.mget(['plain', 'tagged', 'missing'])).toEqual(['plain', 'tagged', undefined]);
      expect(await peer.touch('tagged', 10_000)).toBe(true);
      expect(await deadline(registry(namespace))).toBe(local(peer).getEntry(namespaceKey(namespace, 'tagged'))!.expiresAt + graceMs);
      await makeSvc({ namespace }).invalidateTag('catalog');
      expect(await probe.exists(namespaceKey(namespace, 'tagged'))).toBe(0);
      expect(await probe.exists(namespaceKey(namespace, 'plain'))).toBe(1);
    } finally {
      await Promise.all([writer.destroy(), peer.destroy()]);
      client.destroy();
    }
  });
});
