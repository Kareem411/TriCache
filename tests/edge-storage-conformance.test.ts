import { describe, expect, it } from 'vitest';
import { UpstashRedisAdapter } from '../src/edge/adapters/upstash';
import { CloudflareKVAdapter } from '../src/edge/adapters/cloudflare-kv';
import { CloudflareDOStorageAdapter } from '../src/edge/adapters/cloudflare-do';
import type { CloudflareDOStorage, IEdgeRemoteStorage } from '../src/edge/types';
import { runEdgeStorageConformance } from '../scripts/lib/edge-conformance';

/** Immediate-visibility models exercise adapter code and pagination only. They do
 * not model native input gates, KV propagation or live-provider authentication. */
function fixture(kind: 'upstash' | 'kv' | 'do') {
  const data = new Map<string, unknown>();
  const page = (prefix = '', after = '', limit = 256) => [...data.keys()].sort().filter(key => key.startsWith(prefix) && key > after).slice(0, limit);
  let adapter: IEdgeRemoteStorage;
  if (kind === 'kv') {
    adapter = new CloudflareKVAdapter({ get: async key => data.get(key) as string ?? null,
      put: async (key, value) => { data.set(key, value); }, delete: async key => { data.delete(key); },
      list: async options => { const keys = page(options?.prefix, options?.cursor, options?.limit);
        return { keys: keys.map(name => ({ name })), list_complete: keys.length < 256, cursor: keys.at(-1) }; } });
  } else if (kind === 'do') {
    const storage = { get: async (key: string | string[]) => Array.isArray(key)
      ? new Map(key.filter(item => data.has(item)).map(item => [item, data.get(item)])) : data.get(key),
    put: async (key: string, value: unknown) => { data.set(key, value); },
    delete: async (key: string | string[]) => { for (const item of Array.isArray(key) ? key : [key]) data.delete(item); },
    list: async (options: { prefix?: string; startAfter?: string; limit?: number }) => new Map(page(options.prefix, options.startAfter, options.limit).map(key => [key, data.get(key)])),
    } as unknown as CloudflareDOStorage;
    adapter = new CloudflareDOStorageAdapter(storage);
  } else {
    const fetchCommand = async (_url: string | URL | Request, init?: RequestInit) => {
      const [command, ...args] = JSON.parse(String(init?.body)) as [string, ...string[]];
      let result: unknown;
      if (command === 'SET') { data.set(args[0], args[1]); result = 'OK'; }
      else if (command === 'GET') result = data.get(args[0]) ?? null;
      else if (command === 'MGET') result = args.map(key => data.get(key) ?? null);
      else if (command === 'DEL') { for (const key of args) data.delete(key); result = args.length; }
      else if (command === 'INCR') { result = Number(data.get(args[0]) ?? 0) + 1; data.set(args[0], String(result)); }
      else if (command === 'SCAN') {
        const keys = page(args[2].slice(0, -1), args[0] === '0' ? '' : args[0]);
        result = [keys.length < 256 ? '0' : keys.at(-1), keys];
      } else throw new Error(`Unexpected model command: ${command}`);
      return Response.json({ result });
    };
    adapter = new UpstashRedisAdapter({ url: 'https://model.invalid', token: 'local-model', fetch: fetchCommand });
  }
  return { adapter, data };
}

describe('shared edge adapter contract (local models, not live providers)', () => {
  it.each(['upstash', 'kv', 'do'] as const)('exercises %s pagination, tag keys, isolation and exact cleanup', async kind => {
    const { adapter, data } = fixture(kind);
    expect(await runEdgeStorageConformance(adapter)).toMatchObject({ passed: true, paginationKeys: 260 });
    expect(data.size).toBe(0);
  });

  it('reports discovery failure and still removes this run\'s known keys', async () => {
    const { adapter, data } = fixture('kv');
    adapter.scanKeys = undefined;
    await expect(runEdgeStorageConformance(adapter, { paginationKeys: 2 })).rejects.toThrow('scanKeys');
    expect(data.size).toBe(0);
  });

  it('drains admitted writes after a peer failure before cleaning up run-owned keys', async () => {
    const { adapter, data } = fixture('kv');
    const originalSet = adapter.set.bind(adapter);
    let finishLate!: () => void;
    const lateWrite = new Promise<void>(resolve => { finishLate = resolve; });
    adapter.set = async (key, value, ttl) => {
      if (key.endsWith('data:0000')) throw new Error('injected provider write failure');
      if (key.endsWith('data:0001')) {
        await new Promise<void>(resolve => setImmediate(resolve));
        await originalSet(key, value, ttl);
        finishLate();
        return;
      }
      await originalSet(key, value, ttl);
    };
    await expect(runEdgeStorageConformance(adapter, { paginationKeys: 2 })).rejects.toThrow('injected provider write failure');
    await lateWrite;
    expect(data.size).toBe(0);
  });
});
