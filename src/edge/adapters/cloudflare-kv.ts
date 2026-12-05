import type { IEdgeRemoteStorage, CloudflareKVNamespace } from '../types';

interface SubMinuteEnvelope {
  exp: number;
  val: string;
}

const MIN_CF_KV_TTL = 60; // Cloudflare KV requires expirationTtl >= 60s

/**
 * Storage adapter for Cloudflare Workers KV.
 *
 * Mitigates Cloudflare KV's strict 60-second TTL floor by wrapping sub-minute
 * TTLs in a lightweight timestamp envelope and validating expiry on read.
 */
export class CloudflareKVAdapter implements IEdgeRemoteStorage {
  readonly tagConsistency = 'eventual' as const;
  private readonly kv: CloudflareKVNamespace;

  constructor(kv: CloudflareKVNamespace) {
    if (!kv) {
      throw new Error('CloudflareKVAdapter: KVNamespace instance is required.');
    }
    this.kv = kv;
  }

  async get(key: string): Promise<string | null> {
    const raw = await this.kv.get(key, { type: 'text' });
    if (raw === null) return null;

    // Check if entry was wrapped in a sub-minute logical envelope
    if (raw.startsWith('{"exp":') && raw.includes('"val":')) {
      try {
        const parsed = JSON.parse(raw) as SubMinuteEnvelope;
        if (typeof parsed.exp === 'number' && typeof parsed.val === 'string') {
          if (Date.now() >= parsed.exp) {
            // Expired logically — eagerly clean up and return null
            void this.kv.delete(key).catch(() => {});
            return null;
          }
          return parsed.val;
        }
      } catch {
        // Fallback to returning raw if parsing fails
      }
    }

    return raw;
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    if (typeof ttlSeconds === 'number' && ttlSeconds > 0) {
      if (ttlSeconds < MIN_CF_KV_TTL) {
        // Sub-minute TTL: store expiration timestamp envelope and clamp KV TTL to minimum 60s
        const envelope: SubMinuteEnvelope = {
          exp: Date.now() + Math.round(ttlSeconds * 1000),
          val: value,
        };
        await this.kv.put(key, JSON.stringify(envelope), { expirationTtl: MIN_CF_KV_TTL });
      } else {
        await this.kv.put(key, value, { expirationTtl: Math.round(ttlSeconds) });
      }
    } else {
      await this.kv.put(key, value);
    }
  }

  async delete(key: string): Promise<void> {
    await this.kv.delete(key);
  }

  async mget(keys: string[]): Promise<(string | null)[]> {
    return Promise.all(keys.map(k => this.get(k)));
  }

  async mset(entries: Record<string, string>, ttlSeconds?: number): Promise<void> {
    const keys = Object.keys(entries);
    await Promise.all(keys.map(k => this.set(k, entries[k], ttlSeconds)));
  }

  async *scanKeys(prefix: string): AsyncIterable<string> {
    if (!this.kv.list) throw new Error('Workers KV binding does not support list');
    let cursor: string | undefined;
    do {
      const res = await this.kv.list({ prefix, cursor, limit: 256 });
      for (const item of res.keys) if (item.name.startsWith(prefix)) yield item.name;
      cursor = res.list_complete ? undefined : res.cursor;
      if (!res.list_complete && !cursor) throw new Error('Workers KV list omitted its continuation cursor');
    } while (cursor);
  }

  async clear(prefix = ''): Promise<void> {
    for await (const key of this.scanKeys(prefix)) await this.kv.delete(key);
  }

  async incrementTagVersion(tag: string): Promise<number> {
    const key = tag;
    const raw = await this.kv.get(key);
    const prev = raw ? parseInt(raw, 10) || 0 : 0;
    const nextVer = Math.max(prev + 1, Date.now());
    await this.kv.put(key, String(nextVer));
    return nextVer;
  }

  async getTagVersion(tag: string): Promise<number> {
    const raw = await this.kv.get(tag);
    return raw ? parseInt(raw, 10) || 1 : 1;
  }

  async batchGetTagVersions(tags: string[]): Promise<Record<string, number>> {
    const vers = await Promise.all(tags.map(t => this.getTagVersion(t)));
    const res: Record<string, number> = {};
    for (let i = 0; i < tags.length; i++) {
      res[tags[i]] = vers[i];
    }
    return res;
  }
}
