import type { IRedisDriver, IRedisPipeline } from '../types';
import { Cluster } from 'ioredis';
import { redisHashSlot } from '../utils/redis-slot';

const LUA_TIMED_STRING_READ = `-- tricache: atomic timed string read
local value = redis.call('GET', KEYS[1])
return {value, redis.call('PTTL', KEYS[1])}`;

const LUA_TIMED_READ = `-- tricache: atomic typed timed read
local kind = redis.call('TYPE', KEYS[1]).ok
if kind == 'string' then
  return {kind, redis.call('GET', KEYS[1]), redis.call('PTTL', KEYS[1])}
elseif kind == 'hash' then
  return {kind, redis.call('HGETALL', KEYS[1]), redis.call('PTTL', KEYS[1])}
end
return {'none', false, -2}`;

export interface AutoPipelinerOptions {
  /** Maximum number of operations to coalesce before forcing an immediate pipeline dispatch. Default: 100 */
  maxBatchSize?: number;
  /** Whether auto-pipelining is enabled. Default: true */
  enabled?: boolean;
}

interface PendingGetOp {
  type: 'get';
  key: string;
  resolve: (val: string | null) => void;
  reject: (err: Error) => void;
}

interface PendingSetexOp {
  type: 'setex';
  key: string;
  seconds: number;
  value: string;
  resolve: () => void;
  reject: (err: Error) => void;
}

interface PendingSetpxOp {
  type: 'setpx';
  key: string;
  milliseconds: number;
  value: string;
  resolve: () => void;
  reject: (error: Error) => void;
}

interface PendingDelOp {
  type: 'del';
  keys: string[];
  resolve: (deleted: number) => void;
  reject: (err: Error) => void;
}

export interface TimedRedisValue {
  raw: string | Record<string, string> | null;
  ttlMs?: number;
}

interface PendingReadOp {
  type: 'read';
  key: string;
  hash: boolean;
  resolve: (value: TimedRedisValue) => void;
  reject: (err: Error) => void;
}

function parseTimedReadResult(result: unknown): TimedRedisValue {
  if (!Array.isArray(result) || result.length !== 3) throw new Error('Invalid atomic Redis read result');
  const kind = result[0];
  const ttlMs = Number(result[2]);
  if ((kind !== 'string' && kind !== 'hash' && kind !== 'none') || !Number.isFinite(ttlMs)) {
    throw new Error('Invalid atomic Redis read result');
  }
  if (kind === 'none') return { raw: null, ttlMs: -2 };
  if (kind === 'string') {
    const raw = result[1] === false || result[1] === null ? null : String(result[1]);
    return { raw, ttlMs };
  }
  const payload = result[1];
  if (!Array.isArray(payload) || payload.length % 2 !== 0) throw new Error('Invalid atomic Redis hash result');
  return {
    raw: Object.fromEntries(Array.from({ length: payload.length / 2 }, (_, index) => [
      String(payload[index * 2]), String(payload[index * 2 + 1]),
    ])),
    ttlMs,
  };
}

function parseTimedStringReadResult(result: unknown): TimedRedisValue {
  if (!Array.isArray(result) || result.length !== 2 || !Number.isFinite(Number(result[1]))) {
    throw new Error('Invalid atomic Redis string read result');
  }
  return { raw: result[0] === false || result[0] === null ? null : String(result[0]), ttlMs: Number(result[1]) };
}

/** Read value + PTTL in one atomic, single-key Redis operation where supported. */
export async function readRedisValue(client: any, key: string, hash = false): Promise<TimedRedisValue> {
  if (typeof client.pttl === 'function' && typeof client.multi === 'function') {
    const transaction = client.multi();
    if (typeof transaction.pttl === 'function' && (!hash || typeof transaction.hgetall === 'function')) {
      if (hash) transaction.hgetall(key);
      else transaction.get(key);
      transaction.pttl(key);
      const results = await transaction.exec();
      if (!results) throw new Error('Redis read transaction aborted');
      if (results[0]?.[0]) throw results[0][0];
      if (results[1]?.[0]) throw results[1][0];
      return { raw: results[0]?.[1] ?? null, ttlMs: Number(results[1]?.[1]) };
    }
  }
  // Legacy/custom drivers without an atomic TTL read retain the documented L1 fallback TTL.
  return { raw: await (hash ? client.hgetall(key) : client.get(key)) };
}

type PendingOp = PendingGetOp | PendingSetexOp | PendingSetpxOp | PendingDelOp | PendingReadOp;

/**
 * AutoPipeliner — Microtask-coalesced Redis request batching.
 *
 * Automatically combines individual Redis commands dispatched during the same synchronous
 * tick of the Node.js event loop into a single `pipeline()` network round-trip.
 *
 * Uses `queueMicrotask` rather than a batching timer. Scheduling and command
 * execution still have a cost; timed reads remain atomic within each batch.
 */
export class AutoPipeliner {
  public readonly maxBatchSize: number;
  public enabled: boolean;

  private queue: PendingOp[] = [];
  private scheduled = false;
  private inFlight = false;

  private statsInternal = {
    batchesDispatched: 0,
    operationsBatched: 0,
  };

  constructor(
    private readonly client: IRedisDriver | any,
    options?: AutoPipelinerOptions,
  ) {
    this.maxBatchSize = options?.maxBatchSize ?? 100;
    this.enabled = options?.enabled ?? true;
  }

  public get stats() {
    return {
      batchesDispatched: this.statsInternal.batchesDispatched,
      operationsBatched: this.statsInternal.operationsBatched,
      pendingQueueSize: this.queue.length,
    };
  }

  public async get(key: string): Promise<string | null> {
    if (!this.enabled || !this.supportsPipelines()) {
      return this.client.get(key);
    }

    return new Promise<string | null>((resolve, reject) => {
      this.enqueue({ type: 'get', key, resolve, reject });
    });
  }

  public async read(key: string, hash = false): Promise<TimedRedisValue> {
    if (!hash && typeof this.client.pttl !== 'function') return { raw: await this.get(key) };
    if (!this.enabled || !this.supportsPipelines() || typeof this.client.pttl !== 'function') {
      return readRedisValue(this.client, key, hash);
    }
    const probe = typeof this.client.pipeline === 'function' ? this.client.pipeline() : this.client.multi();
    if (typeof probe.eval !== 'function') {
      return readRedisValue(this.client, key, hash);
    }
    return new Promise<TimedRedisValue>((resolve, reject) => this.enqueue({ type: 'read', key, hash, resolve, reject }));
  }

  public async setex(key: string, seconds: number, value: string): Promise<void> {
    if (!this.enabled || !this.supportsPipelines()) {
      if (typeof this.client.setex === 'function') {
        await this.client.setex(key, seconds, value);
      } else {
        await this.client.set(key, value, 'EX', seconds);
      }
      return;
    }

    return new Promise<void>((resolve, reject) => {
      this.enqueue({ type: 'setex', key, seconds, value, resolve, reject });
    });
  }

  public async setpx(key: string, milliseconds: number, value: string): Promise<void> {
    if (!this.enabled || !this.supportsPipelines()) {
      await this.client.set(key, value, 'PX', milliseconds);
      return;
    }
    return new Promise<void>((resolve, reject) => this.enqueue({ type: 'setpx', key, milliseconds, value, resolve, reject }));
  }

  public async del(...keys: string[]): Promise<number> {
    if (keys.length === 0) return 0;
    if (this.client instanceof Cluster && keys.length > 1) {
      return (await Promise.all(keys.map(key => this.del(key)))).reduce((sum, value) => sum + value, 0);
    }
    if (!this.enabled || !this.supportsPipelines()) {
      return this.client.del(...keys);
    }

    return new Promise<number>((resolve, reject) => {
      this.enqueue({ type: 'del', keys, resolve, reject });
    });
  }

  private supportsPipelines(): boolean {
    return Boolean(
      typeof this.client?.pipeline === 'function' ||
      typeof this.client?.multi === 'function'
    );
  }

  private enqueue(op: PendingOp): void {
    this.queue.push(op);

    // If batch limit reached, trigger immediate synchronous dispatch to avoid microtask queue starvation
    if (this.queue.length >= this.maxBatchSize) {
      void this.flush();
      return;
    }

    // Schedule flush in the identical execution tick via microtask
    if (!this.scheduled) {
      this.scheduled = true;
      queueMicrotask(() => {
        this.scheduled = false;
        void this.flush();
      });
    }
  }

  public async flush(): Promise<void> {
    if (this.queue.length === 0) return;

    const batch = this.queue;
    this.queue = [];
    this.scheduled = false;

    this.statsInternal.batchesDispatched++;
    this.statsInternal.operationsBatched += batch.length;

    if (this.client instanceof Cluster) {
      const groups = new Map<string, PendingOp[]>();
      for (const operation of batch) {
        const key = operation.type === 'del' ? operation.keys[0] : operation.key;
        const slot = redisHashSlot(key);
        const master = this.client.slots[slot]?.[0] ?? String(slot);
        const members = groups.get(master) ?? [];
        members.push(operation);
        groups.set(master, members);
      }
      await Promise.all([...groups.values()].map(members => this.dispatch(members)));
      return;
    }
    await this.dispatch(batch);
  }

  private async dispatch(batch: PendingOp[]): Promise<void> {
    try {
      const pipe: IRedisPipeline = typeof this.client.pipeline === 'function' ? this.client.pipeline() : this.client.multi();
      const indexes: number[] = [];
      let commandCount = 0;
      for (const op of batch) {
        indexes.push(commandCount++);
        switch (op.type) {
          case 'get': pipe.get(op.key); break;
          case 'setex': pipe.setex(op.key, op.seconds, op.value); break;
          case 'setpx': pipe.set(op.key, op.value, 'PX', op.milliseconds); break;
          case 'del': pipe.del(...op.keys); break;
          case 'read':
            pipe.eval!(op.hash ? LUA_TIMED_READ : LUA_TIMED_STRING_READ, 1, op.key);
            break;
        }
      }
      const results = await pipe.exec();

      if (!results) {
        // Pipeline returned null / aborted
        for (const op of batch) {
          op.reject(new Error('Redis pipeline aborted'));
        }
        return;
      }

      for (let i = 0; i < batch.length; i++) {
        const op = batch[i];
        const resTuple = results[indexes[i]];

        if (!resTuple) {
          op.reject(new Error('Missing Redis pipeline result'));
          continue;
        }

        const [err, val] = resTuple;
        if (err) {
          op.reject(err instanceof Error ? err : new Error(String(err)));
        } else {
          if (op.type === 'read') {
            try {
              op.resolve(op.hash ? parseTimedReadResult(val) : parseTimedStringReadResult(val));
            } catch (error) {
              op.reject(error instanceof Error ? error : new Error(String(error)));
            }
          } else if (op.type === 'get') {
            op.resolve(val != null ? String(val) : null);
          } else if (op.type === 'del') {
            op.resolve(typeof val === 'number' ? val : Number(val) || 0);
          } else {
            op.resolve();
          }
        }
      }
    } catch (err) {
      for (const op of batch) {
        op.reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }
}
