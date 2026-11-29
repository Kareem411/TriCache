import type { IEdgeRemoteStorage, UpstashRedisOptions } from '../types';

/**
 * High-performance HTTP-based Redis driver for Upstash.
 * Compatible with pure V8 Edge Isolates (Cloudflare Workers, Vercel Edge, Fastly Compute).
 *
 * Communicates over HTTPS REST with zero native socket dependencies.
 */
export class UpstashRedisAdapter implements IEdgeRemoteStorage {
  readonly tagConsistency = 'atomic' as const;
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly customFetch: typeof globalThis.fetch;
  private readonly dangerouslyFlushDatabase: boolean;

  constructor(options: UpstashRedisOptions) {
    if (!options?.url || !options?.token) {
      throw new Error('UpstashRedisAdapter: url and token are required.');
    }
    this.baseUrl = options.url.replace(/\/+$/, '');
    this.token = options.token;
    this.customFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.dangerouslyFlushDatabase = options.dangerouslyFlushDatabase ?? false;
  }

  private async _executeCommand<T = unknown>(command: unknown[]): Promise<T> {
    const res = await this.customFetch(this.baseUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(command),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Upstash HTTP error (${res.status} ${res.statusText}): ${text}`);
    }

    const json = (await res.json()) as { result?: T; error?: string };
    if (json.error) {
      throw new Error(`Upstash Redis command error: ${json.error}`);
    }

    return json.result as T;
  }

  private async _executePipeline<T = unknown>(commands: unknown[][]): Promise<T[]> {
    const res = await this.customFetch(`${this.baseUrl}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(commands),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Upstash Pipeline error (${res.status} ${res.statusText}): ${text}`);
    }

    const json = (await res.json()) as Array<{ result?: T; error?: string }>;
    return json.map(item => {
      if (item.error) {
        throw new Error(`Upstash Redis pipeline item error: ${item.error}`);
      }
      return item.result as T;
    });
  }

  async get(key: string): Promise<string | null> {
    const res = await this._executeCommand<string | null>(['GET', key]);
    return res ?? null;
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    if (typeof ttlSeconds === 'number' && ttlSeconds > 0) {
      await this._executeCommand(['SET', key, value, 'EX', Math.round(ttlSeconds)]);
    } else {
      await this._executeCommand(['SET', key, value]);
    }
  }

  async delete(key: string): Promise<void> {
    await this._executeCommand(['DEL', key]);
  }

  async mget(keys: string[]): Promise<(string | null)[]> {
    if (keys.length === 0) return [];
    const res = await this._executeCommand<(string | null)[]>(['MGET', ...keys]);
    return Array.isArray(res) ? res : [];
  }

  async mset(entries: Record<string, string>, ttlSeconds?: number): Promise<void> {
    const keys = Object.keys(entries);
    if (keys.length === 0) return;

    if (typeof ttlSeconds === 'number' && ttlSeconds > 0) {
      const roundedTtl = Math.round(ttlSeconds);
      const commands = keys.map(k => ['SET', k, entries[k], 'EX', roundedTtl]);
      await this._executePipeline(commands);
    } else {
      const args: string[] = [];
      for (const k of keys) {
        args.push(k, entries[k]);
      }
      await this._executeCommand(['MSET', ...args]);
    }
  }

  async *scanKeys(prefix: string): AsyncIterable<string> {
    const pattern = prefix.replaceAll('\\', '\\\\').replaceAll('*', '\\*')
      .replaceAll('?', '\\?').replaceAll('[', '\\[').replaceAll(']', '\\]') + '*';
    let cursor = '0';
    do {
      const result = await this._executeCommand<[string, string[]]>(['SCAN', cursor, 'MATCH', pattern, 'COUNT', 256]);
      if (!Array.isArray(result) || !Array.isArray(result[1])) throw new Error('Invalid Upstash SCAN response');
      cursor = String(result[0]);
      for (const key of result[1]) if (key.startsWith(prefix)) yield key;
    } while (cursor !== '0');
  }

  async clear(prefix?: string): Promise<void> {
    if (!prefix) {
      if (!this.dangerouslyFlushDatabase) throw new Error('Unscoped Upstash clear requires dangerouslyFlushDatabase: true');
      await this._executeCommand(['FLUSHDB']);
      return;
    }
    let keys: string[] = [];
    for await (const key of this.scanKeys(prefix)) {
      keys.push(key);
      if (keys.length === 256) { await this._executeCommand(['DEL', ...keys]); keys = []; }
    }
    if (keys.length) await this._executeCommand(['DEL', ...keys]);
  }

  async incrementTagVersion(tag: string): Promise<number> {
    const res = await this._executeCommand<number>(['INCR', tag]);
    return typeof res === 'number' ? res : 1;
  }

  async getTagVersion(tag: string): Promise<number> {
    const res = await this._executeCommand<string | null>(['GET', tag]);
    return res ? parseInt(res, 10) || 1 : 1;
  }

  async batchGetTagVersions(tags: string[]): Promise<Record<string, number>> {
    if (tags.length === 0) return {};
    const res = await this.mget(tags);
    const result: Record<string, number> = {};
    for (let i = 0; i < tags.length; i++) {
      const raw = res[i];
      result[tags[i]] = raw ? parseInt(raw, 10) || 1 : 1;
    }
    return result;
  }
}
