import { describe, expect, it } from 'vitest';
import { CacheCodec } from '../../src/codec.js';
import { VerifiedSpillGate, VERIFIED_SPILL_FALLBACK_LUA } from '../../src/verified-spill-gate.js';
import type { DiskCacheEntry } from '../../src/types.js';
import { NS, probe, redisUp } from './redis-fixture.js';

const d = redisUp ? describe : describe.skip;
d('LIVE Redis — verified spill fallback proof', () => {
  it('checks bounded hash fields and TTL atomically, rejecting legacy, metadata, and missing copies', async () => {
    const key = `${NS}:verified-proof`, codec = new CacheCodec(), value = { version: 1 };
    const now = Date.now(), data = codec.encode(value);
    const entry: DiskCacheEntry = { data, size: data.length, isCompressed: true, setAt: now,
      expiresAt: now + 60000, hits: 1, lastAccess: now, priority: 2 };
    const gate = new VerifiedSpillGate({
      read: key => probe.eval(VERIFIED_SPILL_FALLBACK_LUA, { keys: [key], arguments: [] }),
      decode: e => codec.decode(e.data as Buffer),
    });
    let commits = 0;
    const request = { key, entry, redisAvailable: true, canCommit: () => true, commit: () => { commits++; return true; } };
    try {
      await probe.hSet(key, { d: JSON.stringify(value), t: String(now), e: String(entry.expiresAt), tv: '{}' });
      await probe.pExpire(key, 120000);
      const result = await gate.verify(request);
      expect(result.kind === 'permit' && result.commit()).toBe(true);
      await probe.hSet(key, 'tags', '["metadata"]');
      expect(await gate.verify(request)).toEqual({ kind: 'retain', reason: 'metadata-mismatch' });
      await probe.hDel(key, 'tags');
      await probe.hSet(key, 'd', 'x'.repeat(8193));
      expect(await gate.verify(request)).toEqual({ kind: 'retain', reason: 'oversized' });
      await probe.hSet(key, 'd', JSON.stringify(value));
      await probe.persist(key);
      expect(await gate.verify(request)).toEqual({ kind: 'retain', reason: 'missing-expiry' });
      await probe.set(key, JSON.stringify(value), { PX: 120000 });
      expect(await gate.verify(request)).toEqual({ kind: 'retain', reason: 'missing-envelope' });
      await probe.del(key);
      expect(await gate.verify(request)).toEqual({ kind: 'retain', reason: 'missing-envelope' });
      expect(commits).toBe(1);
    } finally { gate.close(); await probe.del(key); }
  });
});
