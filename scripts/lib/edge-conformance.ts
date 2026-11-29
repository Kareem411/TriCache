import type { IEdgeRemoteStorage } from '../../src/edge/types';

/** Environment-neutral contract checks; run only against explicitly disposable resources.
 * A pass covers this adapter invocation, not production visibility or fleet consistency.
 */
export async function runEdgeStorageConformance(adapter: IEdgeRemoteStorage, options: { paginationKeys?: number } = {}) {
  const count = options.paginationKeys ?? 260;
  if (!Number.isSafeInteger(count) || count < 2 || count > 1024) throw new Error('paginationKeys must be 2..1024');
  const identity = crypto.randomUUID().replaceAll('-', '');
  const prefix = `tricache-conformance:${identity}:data:`;
  const sibling = `tricache-conformance:${identity}:sibling:retained`;
  const tag = `tricache-conformance:${identity}:tag-version:catalog`;
  const owned = [...Array.from({ length: count }, (_, index) => `${prefix}${String(index).padStart(4, '0')}`), sibling, tag];
  const checks: string[] = [];
  const assert = (condition: unknown, message: string) => { if (!condition) throw new Error(`Edge conformance: ${message}`); };
  const bounded = async (items: string[], fn: (key: string) => Promise<void>) => {
    for (let index = 0; index < items.length; index += 8) {
      // Drain every admitted write before cleanup, even when a peer fails early.
      const results = await Promise.allSettled(items.slice(index, index + 8).map(async key => fn(key)));
      const failure = results.find(result => result.status === 'rejected');
      if (failure?.status === 'rejected') throw failure.reason;
    }
  };
  let failure: unknown;
  try {
    await bounded(owned.slice(0, count), key => adapter.set(key, key, 120));
    await adapter.set(sibling, 'retained', 120);
    assert(await adapter.get(owned[0]) === owned[0], 'set/get round trip'); checks.push('round-trip');
    if (adapter.mget) {
      const values = await adapter.mget([owned[0], `${prefix}missing`, owned[1]]);
      assert(values.length === 3 && values[0] === owned[0] && values[1] === null && values[2] === owned[1], 'ordered batch misses');
      checks.push('ordered-batch-misses');
    }
    if (!adapter.scanKeys) throw new Error('Edge conformance: remote discovery requires scanKeys');
    const found = new Set<string>();
    for await (const key of adapter.scanKeys(prefix)) { assert(key.startsWith(prefix), 'scan escaped literal prefix'); found.add(key); }
    assert(found.size === count && owned.slice(0, count).every(key => found.has(key)), 'complete paginated discovery'); checks.push('paginated-discovery');
    if (adapter.incrementTagVersion && adapter.getTagVersion) {
      await adapter.set(tag, '100');
      const next = await adapter.incrementTagVersion(tag);
      assert(next > 100 && await adapter.getTagVersion(tag) === next, 'complete tag address and monotonic sequential update');
      if (adapter.batchGetTagVersions) assert((await adapter.batchGetTagVersions([tag]))[tag] === next, 'batch result must use supplied tag address');
      checks.push('typed-tag-address');
    }
    if (!adapter.clear) throw new Error('Edge conformance: scoped clear capability missing');
    await adapter.clear(prefix);
    assert(await adapter.get(owned[0]) === null && await adapter.get(sibling) === 'retained', 'scoped clear isolation'); checks.push('scoped-clear');
    for await (const _key of adapter.scanKeys(prefix)) throw new Error('Edge conformance: scoped clear left discoverable data');
  } catch (error) { failure = error; }
  let cleanupFailure = false;
  await bounded(owned, async key => { try { await adapter.delete(key); } catch { cleanupFailure = true; } });
  if (cleanupFailure) throw new Error('Edge conformance cleanup failed for this run-owned prefix');
  if (failure) throw failure;
  return { passed: true, checks, paginationKeys: count, tagConsistency: adapter.tagConsistency ?? 'unspecified',
    scope: 'single adapter run; no concurrent-counter, eventual-visibility deadline, or fleet-linearizability claim' };
}
