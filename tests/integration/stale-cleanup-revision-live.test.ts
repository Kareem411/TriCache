import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeSvc, NS, probe, redisUp, waitFor } from './redis-fixture.js';
import { namespaceKey } from '../../src/utils/namespace-key.js';
import { CacheCodec } from '../../src/codec.js';

const d = redisUp ? describe : describe.skip;
interface EvalClient {
  eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown>;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}
afterEach(() => { vi.restoreAllMocks(); });

d('LIVE Redis - revision-based stale cleanup', () => {
  it.each([false, true])('preserves a same-millisecond replacement after delayed Lua cleanup (delete/recreate: %s)', async recreate => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const namespace = `${NS}:revision-race:${recreate}`;
    const key = namespaceKey(namespace, 'item');
    const writer = makeSvc({ namespace, tagStrategy: 'generational' });
    const reader = makeSvc({ namespace, tagStrategy: 'generational' });
    await writer.set('item', 'old', 60, undefined, { tags: ['items'], dependsOn: ['source'] });
    const old = await probe.hGetAll(key);
    await writer.invalidateTag('items');
    await reader.ping();
    const client = (reader as unknown as { redis: EvalClient }).redis;
    const evaluate = client.eval.bind(client);
    const started = deferred(), release = deferred(), finished = deferred();
    let observedRevision: unknown, result: unknown;
    vi.spyOn(client, 'eval').mockImplementation(async (script, numkeys, ...args) => {
      if (script.includes('currentRevision')) {
        observedRevision = args[1];
        started.resolve();
        await release.promise;
        try { result = await evaluate(script, numkeys, ...args); return result; }
        finally { finished.resolve(); }
      }
      return evaluate(script, numkeys, ...args);
    });
    const reading = reader.peek('item');
    try {
      await started.promise;
      expect(observedRevision).toBe(old.r);
      if (recreate) await writer.delete('item');
      await writer.set('item', 'new', 60, undefined, { tags: ['items'], dependsOn: ['source'] });
      const replacement = await probe.hGetAll(key);
      expect(replacement.t).toBe(old.t);
      expect(replacement.r).not.toBe(old.r);
    } finally { release.resolve(); await finished.promise; await reading; }
    expect(result).toBe(0);
    const current = await probe.hGetAll(key);
    expect(new CacheCodec().decode(Buffer.from(current.d.slice('mpk:v1:'.length), 'base64'))).toBe('new');
    expect(JSON.parse(current.tags)).toEqual(['items']);
    expect(JSON.parse(current.deps)).toEqual(['source']);
    expect(await probe.pTTL(key)).toBeGreaterThan(0);
    expect(await makeSvc({ namespace, tagStrategy: 'generational' }).peek('item')).toBe('new');
  });

  it.each(['peek', 'mget', 'warm'] as const)('removes an unchanged stale hash through %s', async operation => {
    const namespace = `${NS}:revision-cleanup:${operation}`;
    const key = namespaceKey(namespace, 'item');
    const writer = makeSvc({ namespace, tagStrategy: 'generational' });
    await writer.set('item', 'old', 60, undefined, { tags: ['items'] });
    await writer.invalidateTag('items');
    const reader = makeSvc({ namespace, tagStrategy: 'generational' });
    if (operation === 'peek') expect(await reader.peek('item')).toBeNull();
    else if (operation === 'mget') expect(await reader.mget(['item'])).toEqual([undefined]);
    else expect(await reader.warmFromL2('item')).toBe(0);
    await waitFor(async () => await probe.exists(key) === 0);
  });

  it('leaves a replacement Redis string intact without a WRONGTYPE cleanup error', async () => {
    const namespace = `${NS}:revision-type-change`;
    const key = namespaceKey(namespace, 'item');
    const writer = makeSvc({ namespace, tagStrategy: 'generational' });
    const reader = makeSvc({ namespace, tagStrategy: 'generational' });
    await writer.set('item', 'old', 60, undefined, { tags: ['items'] });
    await writer.invalidateTag('items');
    await reader.ping();
    const client = (reader as unknown as { redis: EvalClient }).redis;
    const evaluate = client.eval.bind(client);
    const started = deferred(), release = deferred(), finished = deferred();
    let result: unknown;
    vi.spyOn(client, 'eval').mockImplementation(async (script, numkeys, ...args) => {
      if (script.includes('currentRevision')) {
        started.resolve();
        await release.promise;
        try { result = await evaluate(script, numkeys, ...args); return result; }
        finally { finished.resolve(); }
      }
      return evaluate(script, numkeys, ...args);
    });
    const reading = reader.peek('item');
    try {
      await started.promise;
      await probe.del(key);
      await probe.set(key, JSON.stringify('new-string'), { PX: 60000 });
    } finally { release.resolve(); await finished.promise; await reading; }
    expect(result).toBe(0);
    expect(await probe.get(key)).toBe(JSON.stringify('new-string'));
    expect(await makeSvc({ namespace, tagStrategy: 'generational' }).peek('item')).toBe('new-string');
  });

  it('rejects stale revisionless hashes without a timestamp cleanup fallback', async () => {
    const namespace = `${NS}:revisionless`;
    const key = namespaceKey(namespace, 'item');
    const writer = makeSvc({ namespace, tagStrategy: 'generational' });
    await writer.set('item', 'old', 60, undefined, { tags: ['items'] });
    await probe.hDel(key, 'r');
    await writer.invalidateTag('items');
    expect(await makeSvc({ namespace, tagStrategy: 'generational' }).peek('item')).toBeNull();
    expect(await probe.exists(key)).toBe(1);
    expect(await probe.pTTL(key)).toBeGreaterThan(0);
  });
});
