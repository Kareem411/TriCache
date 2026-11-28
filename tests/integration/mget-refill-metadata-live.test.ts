import { describe, expect, it } from 'vitest';
import { namespaceKey } from '../../src/utils/namespace-key.js';
import { makeSvc, NS, probe, redisUp } from './redis-fixture.js';

const d = redisUp ? describe : describe.skip;

d('LIVE Redis - mget refill metadata', () => {
  it('preserves tags and dependencies across two Redis-backed origin refills', async () => {
    const namespace = `${NS}:mget-refill-metadata`;
    const writer = makeSvc({ namespace, tagStrategy: 'generational', tagVersionTtlMs: 0 });
    const peer = makeSvc({ namespace, tagStrategy: 'generational', tagVersionTtlMs: 0, invalidationBackplane: false });
    const dependentKey = namespaceKey(namespace, 'derived');

    await writer.set('source', 'source-v1', 60);
    await writer.set('derived', 'derived-v1', 60, undefined, { tags: ['items'], dependsOn: ['source'] });
    expect(await peer.mget(['derived'])).toEqual(['derived-v1']);

    let fetchCount = 0;
    const fetchFn = async (missKeys: string[]) => {
      fetchCount++;
      return Object.fromEntries(missKeys.map(key => [key, `derived-v${fetchCount + 1}`]));
    };
    await writer.invalidateTag('items');
    expect(await peer.mget(['derived'], fetchFn)).toEqual(['derived-v2']);
    await writer.invalidateTag('items');
    expect(await peer.mget(['derived'], fetchFn)).toEqual(['derived-v3']);
    expect(fetchCount).toBe(2);

    await peer.delete('source');
    expect(await probe.exists(dependentKey)).toBe(0);
  });
});
