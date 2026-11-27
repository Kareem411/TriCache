import { describe, expect, it } from 'vitest';
import { makeSvc, NS, probe, redisUp, waitFor } from './redis-fixture.js';
import { namespaceKey } from '../../src/utils/namespace-key.js';

const d = redisUp ? describe : describe.skip;

d('LIVE Redis - dependency invalidation', () => {
  it.each([
    { tagStrategy: 'set', autoPipeline: false },
    { tagStrategy: 'set', autoPipeline: true },
    { tagStrategy: 'generational', autoPipeline: false },
    { tagStrategy: 'generational', autoPipeline: true },
  ] as const)('removes transitive $tagStrategy dependents with autoPipeline=$autoPipeline', async options => {
    const namespace = `${NS}:dependencies:${options.tagStrategy}:${options.autoPipeline}`;
    const writer = makeSvc({ namespace, ...options });
    await writer.set('source', 'source', 60);
    await writer.set('derived:a', 'a', 60, undefined, { tags: ['derived'], dependsOn: ['source', 'derived:c'] });
    await writer.set('derived:b', 'b', 60, undefined, { tags: ['derived'], dependsOn: ['derived:a'] });
    await writer.set('derived:c', 'c', 60, undefined, { tags: ['derived'], dependsOn: ['derived:b'] });
    await writer.set('unrelated', 'safe', 60, undefined, { dependsOn: ['other:*'] });
    await writer.delete('source');
    for (const key of ['source', 'derived:a', 'derived:b', 'derived:c']) {
      expect(await probe.exists(namespaceKey(namespace, key))).toBe(0);
    }
    expect(await makeSvc({ namespace, ...options }).mget(['source', 'derived:a', 'derived:b', 'derived:c', 'unrelated']))
      .toEqual([undefined, undefined, undefined, undefined, 'safe']);
  });

  it.each(['pubsub', 'stream'] as const)('removes dependencies known only to the receiving %s peer while preserving a new source value', async backplaneMode => {
    const namespace = `${NS}:dependencies:${backplaneMode}`;
    const options = { namespace, tagStrategy: 'generational' as const, backplaneMode,
      invalidationBackplane: true, awaitInvalidationBackplane: true, backplaneStreamBlockMs: 50 };
    const sourceWriter = makeSvc(options);
    const dependentWriter = makeSvc(options);
    await Promise.all([sourceWriter.ready(), dependentWriter.ready()]);
    await dependentWriter.set('derived:a', 'a', 60, undefined, { dependsOn: ['source'] });
    await dependentWriter.set('derived:b', 'b', 60, undefined, { dependsOn: ['derived:a'] });

    await sourceWriter.set('source', 'new-source', 60);
    await waitFor(async () => await probe.exists(namespaceKey(namespace, 'derived:a')) === 0 &&
      await probe.exists(namespaceKey(namespace, 'derived:b')) === 0);
    expect(dependentWriter.has('derived:a')).toBe(false);
    expect(dependentWriter.has('derived:b')).toBe(false);
    const cold = makeSvc({ namespace, tagStrategy: 'generational' });
    expect(await cold.mget(['source', 'derived:a', 'derived:b'])).toEqual(['new-source', undefined, undefined]);
  });

  it('fences a pending origin fill from committing after a source deletion', async () => {
    const namespace = `${NS}:dependencies:pending`;
    const writer = makeSvc({ namespace, tagStrategy: 'generational' });
    let release!: (value: string) => void;
    let started!: () => void;
    const result = new Promise<string>(resolve => { release = resolve; });
    const beginning = new Promise<void>(resolve => { started = resolve; });
    const fill = writer.get('derived', () => { started(); return result; }, 60, { dependsOn: ['source'] });
    try {
      await beginning;
      await writer.delete('source');
    } finally { release('obsolete'); await fill; }
    expect(writer.has('derived')).toBe(false);
    expect(await probe.exists(namespaceKey(namespace, 'derived'))).toBe(0);
    expect(await makeSvc({ namespace, tagStrategy: 'generational' }).peek('derived')).toBeNull();
  });
});
