import { afterEach, describe, expect, it } from 'vitest';
import { makeSvc, NS, probe, redisUp, waitFor } from './redis-fixture.js';
import { namespaceKey, namespaceStreamKey } from '../../src/utils/namespace-key.js';

const d = redisUp ? describe : describe.skip;
const ownedDefaultKey = namespaceKey('', `${NS}:a:b:item`);
afterEach(async () => {
  if (redisUp) await probe.del(ownedDefaultKey);
});

d('LIVE Redis - collision-free namespace isolation', () => {
  it('keeps colliding legacy namespace/key tuples and the default namespace independent', async () => {
    const namespaceA = `${NS}:a`;
    const namespaceB = `${NS}:a:b`;
    const defaultKey = `${namespaceA}:b:item`;
    const writerA = makeSvc({ namespace: namespaceA });
    const writerB = makeSvc({ namespace: namespaceB });
    const defaultWriter = makeSvc({ namespace: '' });

    await writerA.set('b:item', { owner: 'tenant-a' }, 60);
    await writerB.set('item', { owner: 'tenant-a-b' }, 60);
    await defaultWriter.set(defaultKey, { owner: 'default' }, 60);

    expect(namespaceKey(namespaceA, 'b:item')).not.toBe(namespaceKey(namespaceB, 'item'));
    expect(namespaceKey('', defaultKey)).not.toBe(namespaceKey(namespaceA, 'b:item'));
    expect(await probe.exists(namespaceKey(namespaceA, 'b:item'))).toBe(1);
    expect(await probe.exists(namespaceKey(namespaceB, 'item'))).toBe(1);
    expect(await probe.exists(namespaceKey('', defaultKey))).toBe(1);

    const readerA = makeSvc({ namespace: namespaceA });
    const readerB = makeSvc({ namespace: namespaceB });
    const defaultReader = makeSvc({ namespace: '' });
    expect(await readerA.peek('b:item')).toEqual({ owner: 'tenant-a' });
    expect(await readerB.peek('item')).toEqual({ owner: 'tenant-a-b' });
    expect(await defaultReader.peek(defaultKey)).toEqual({ owner: 'default' });

    await writerA.clear();
    expect(await probe.exists(namespaceKey(namespaceA, 'b:item'))).toBe(0);
    expect(await probe.exists(namespaceKey(namespaceB, 'item'))).toBe(1);
    expect(await probe.exists(namespaceKey('', defaultKey))).toBe(1);

    expect(await makeSvc({ namespace: namespaceA }).peek('b:item')).toBeNull();
    expect(await makeSvc({ namespace: namespaceB }).peek('item')).toEqual({ owner: 'tenant-a-b' });
    expect(await makeSvc({ namespace: '' }).peek(defaultKey)).toEqual({ owner: 'default' });
  });

  it('treats glob metacharacters in a namespace literally during SCAN warm and clear', async () => {
    const namespace = `${NS}:a*?[b]`;
    const otherNamespace = `${NS}:ax?b`;
    const writer = makeSvc({ namespace });
    const other = makeSvc({ namespace: otherNamespace });
    await writer.set('item:1', 'owned', 60);
    await other.set('item:1', 'other', 60);
    const reader = makeSvc({ namespace });
    expect(await reader.warmFromL2('item:*')).toBe(1);
    expect([...reader.entries()]).toEqual([['item:1', 'owned']]);
    await writer.clear();
    expect(await makeSvc({ namespace }).peek('item:1')).toBeNull();
    expect(await makeSvc({ namespace: otherNamespace }).peek('item:1')).toBe('other');
  });

  it.each(['pubsub', 'stream'] as const)('isolates %s backplanes and custom stream bases across namespaces', async backplaneMode => {
    const namespace = `${NS}:${backplaneMode}:a`;
    const otherNamespace = `${namespace}:b`;
    const options = { invalidationBackplane: true, awaitInvalidationBackplane: true, backplaneMode,
      backplaneStreamBlockMs: 50, backplaneStreamKey: 'shared-base' };
    const writer = makeSvc({ ...options, namespace });
    const peer = makeSvc({ ...options, namespace });
    const other = makeSvc({ ...options, namespace: otherNamespace });
    await Promise.all([writer, peer, other].map(cache => cache.ready()));
    await writer.set('b:item', 'owned', 60);
    await other.set('item', 'other', 60);
    await waitFor(async () => await peer.peek('b:item') === 'owned');
    await writer.delete('b:*');
    await waitFor(() => peer.getIfFresh('b:item') === null);
    expect(other.getIfFresh('item')).toBe('other');
    if (backplaneMode === 'stream') {
      const ownStream = namespaceStreamKey(namespace, 'shared-base');
      const otherStream = namespaceStreamKey(otherNamespace, 'shared-base');
      expect(ownStream).not.toBe(otherStream);
      expect(await probe.exists(ownStream)).toBe(1);
      expect(await probe.exists(otherStream)).toBe(1);
    }
  });

  it('starts cold rather than reading a real ambiguous legacy Redis entry', async () => {
    const namespace = `${NS}:legacy`;
    const legacyKey = `${namespace}:item`;
    await probe.set(legacyKey, JSON.stringify('legacy-secret'), { EX: 60 });
    try {
      const reader = makeSvc({ namespace });
      expect(await reader.peek('item')).toBeNull();
      expect(await reader.mget(['item'])).toEqual([undefined]);
      expect(await reader.warmFromL2('*')).toBe(0);
      expect(await reader.get('item', async () => 'fresh')).toBe('fresh');
      await reader.clear();
      expect(await probe.get(legacyKey)).toBe(JSON.stringify('legacy-secret'));
    } finally { await probe.del(legacyKey); }
  });
});
