import type { ICacheTracer } from '../types';

/**
 * Pluggable asynchronous key-value storage adapter for Edge runtimes (L2 tier).
 */
export interface IEdgeRemoteStorage {
  /** Fetch a stored value by key. Returns null on miss. */
  get(key: string): Promise<string | null>;

  /** Store a value with an optional TTL in seconds. */
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;

  /** Delete a key. */
  delete(key: string): Promise<void>;

  /** Optional batch read. Returns array matching keys order (null for missing). */
  mget?(keys: string[]): Promise<(string | null)[]>;

  /** Optional batch write. */
  mset?(entries: Record<string, string>, ttlSeconds?: number): Promise<void>;

  /** Optional clear by prefix or all keys. */
  clear?(prefix?: string): Promise<void>;

  /** Enumerate complete keys under a literal prefix in bounded pages. Required for remote wildcard tags. */
  scanKeys?(prefix: string): AsyncIterable<string>;

  /** Counter semantics; Workers KV is eventually consistent, not an atomic authority. */
  readonly tagConsistency?: 'atomic' | 'eventual';

  /** Optional atomic or monotonic tag increment. The service supplies the complete typed storage key; adapters must use it unchanged. */
  incrementTagVersion?(tag: string): Promise<number>;

  /** Optional tag version retrieval by complete typed storage key. */
  getTagVersion?(tag: string): Promise<number>;

  /** Optional batch tag retrieval; result keys must match the complete supplied storage keys. */
  batchGetTagVersions?(tags: string[]): Promise<Record<string, number>>;
}

/**
 * Options for cache read operations in Edge environments.
 */
export interface EdgeGetOptions {
  /** Cache tags associated with this entry for bulk invalidation. */
  tags?: string[];

  /**
   * Stale-While-Revalidate window in seconds.
   * If entry is older than TTL but within (TTL + swr), stale data is returned
   * immediately while a background fetcher runs to refresh the cache.
   */
  swr?: number;

  /**
   * Execution context provided by Edge platforms (Cloudflare Workers, Vercel Edge).
   * Critical: In edge isolates, background tasks spawned without ctx.waitUntil()
   * are terminated as soon as the HTTP response terminates.
   */
  ctx?: {
    waitUntil: (promise: Promise<unknown>) => void;
  };
}

/**
 * Options for configuring the EdgeCacheService.
 */
export interface EdgeCacheOptions {
  /**
   * Maximum number of keys held in L1 in-memory LRU. Default: 10,000.
   */
  maxKeys?: number;

  /**
   * Approximate maximum memory in bytes for L1 cache (calculated via UTF-8 length * 2).
   * Default: 32 MB (33,554,432 bytes).
   */
  maxBytes?: number;

  /** Default TTL in seconds when not specified on get/set. Default: 300 (5 min). */
  defaultTtlSeconds?: number;

  /** Optional remote L2 storage adapter (Upstash, Cloudflare KV, Cloudflare DO). */
  remoteStorage?: IEdgeRemoteStorage;

  /** Optional at-rest encryption configuration via Web Crypto (AES-GCM). */
  encryption?: {
    keyBase64: string;
    prevKeyBase64?: string;
    mode?: 'aes-256-gcm' | 'aes-128-gcm';
  };

  /** Namespace encoded into a v3 storage keyspace with disjoint data/tag domains. Upgrades start cold; coordinate writers. Use a separate namespace from Node, whose value format differs. */
  namespace?: string;

  /** OpenTelemetry-compatible tracer for distributed tracing. */
  tracer?: ICacheTracer;

  /**
   * Optional Bloom filter to defend against remote storage penetration on guaranteed misses.
   * - `true`: automatically instantiates a default `WasmBloomFilter` (or `Murmur3BloomFilter` fallback).
   * - `IEdgeBloomFilter`: a custom or configured `WasmBloomFilter` or `Murmur3BloomFilter` instance.
   */
  bloomFilter?: boolean | IEdgeBloomFilter;
  /** Only enable when the filter is an externally maintained, complete remote key set. Default: false. */
  bloomFilterAuthoritative?: boolean;
}

/**
 * Common contract for Edge-compatible Bloom filters (WASM or pure TypeScript Murmur3).
 */
export interface IEdgeBloomFilter {
  add(key: string): void;
  mightContain(key: string): boolean;
  reset(): void;
  rebuild?(keys: Iterable<string>): void;
  readonly insertions?: number;
  readonly maxCapacity?: number;
  readonly stats?: { bitsSet: number; fillFactor: number };
}

/**
 * Configuration for Upstash REST Redis adapter.
 */
export interface UpstashRedisOptions {
  /** Upstash REST URL (e.g. "https://us1-clean-slug-12345.upstash.io"). */
  url: string;

  /** Upstash REST bearer token. */
  token: string;

  /** Optional custom fetch implementation (defaults to globalThis.fetch). */
  fetch?: typeof globalThis.fetch;
  /** Allow an explicit unscoped clear() to execute FLUSHDB. Default: false. */
  dangerouslyFlushDatabase?: boolean;
}

/**
 * Minimal interface representing Cloudflare Workers KVNamespace binding.
 */
export interface CloudflareKVNamespace {
  get(key: string, options?: { type?: 'text' | 'json' | 'arrayBuffer' | 'stream'; cacheTtl?: number }): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number; metadata?: unknown }): Promise<void>;
  delete(key: string): Promise<void>;
  list?(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<{
    keys: Array<{ name: string; expiration?: number; metadata?: unknown }>;
    list_complete: boolean;
    cursor?: string;
  }>;
}

/**
 * Minimal interface representing Cloudflare Durable Objects storage binding (state.storage).
 */
export interface CloudflareDOStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  get<T = unknown>(keys: string[]): Promise<Map<string, T>>;
  put<T = unknown>(key: string, value: T): Promise<void>;
  put<T = unknown>(entries: Record<string, T>): Promise<void>;
  delete(key: string): Promise<boolean>;
  delete(keys: string[]): Promise<number>;
  list?<T = unknown>(options?: { prefix?: string; limit?: number; startAfter?: string }): Promise<Map<string, T>>;
}

/**
 * Minimal interface representing a Cloudflare R2 object returned by R2Bucket.get().
 */
export interface CloudflareR2Object {
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
  json?<T = unknown>(): Promise<T>;
}

/**
 * Minimal interface representing Cloudflare R2 Bucket binding (env.MY_BUCKET).
 */
export interface CloudflareR2Bucket {
  get(key: string): Promise<CloudflareR2Object | null>;
  put(key: string, value: string | ArrayBuffer | ArrayBufferView | Blob | ReadableStream, options?: unknown): Promise<unknown>;
  delete?(key: string | string[]): Promise<void>;
}

/**
 * Generic source for edge snapshot hydration (R2 bucket binding, custom loader object, raw string, or ArrayBuffer).
 */
export type EdgeSnapshotSource =
  | CloudflareR2Bucket
  | { get(key: string): Promise<CloudflareR2Object | string | ArrayBuffer | Uint8Array | null> }
  | string
  | ArrayBuffer
  | Uint8Array;

/**
 * Configuration options for EdgeCacheService.hydrate().
 */
export interface EdgeHydrateOptions {
  /**
   * Object key or filename in the R2 bucket. Default: 'tricache-edge.snap'
   */
  key?: string;

  /**
   * Maximum acceptable age of snapshot in milliseconds before rejecting as stale.
   * Default: 7,200,000 ms (2 hours).
   */
  maxAgeMs?: number;

  /**
   * Acceptable clock skew tolerance in milliseconds for future timestamps.
   * Default: 250 ms.
   */
  clockSkewToleranceMs?: number;
}

/**
 * Configuration options for EdgeCacheService.exportSnapshot().
 */
export interface EdgeExportSnapshotOptions {
  /**
   * Whether to encrypt the exported snapshot using the configured Web Crypto AEAD key.
   * Default: true (when encryption is configured).
   */
  encrypt?: boolean;
}

/**
 * Serialized representation of edge cache snapshot payload.
 */
export interface EdgeSnapshotPayload {
  version: number;
  /** Encoded storage namespace identity, not the raw namespace option. */
  namespace: string;
  writtenAt: number;
  entries: Array<{
    key: string;
    value: unknown;
    expiresAt: number;
    staleUntil: number;
    tags?: string[];
    tagVersions?: Record<string, number>;
  }>;
}
