# API Reference

> **Comprehensive TypeScript Reference**: Method signatures, parameter types, configuration schema, and environment variables derived directly from the active engine types.

---

## 1. Lifecycle & Test Helpers

### `CacheService.preset(type, overrides?)`
Creates a pre-configured `CacheService` instance tuned for specific workload profiles (`'nextjs'`, `'microservice'`, `'serverless'`, `'enterprise-hardened'`).

```typescript
static preset(
  type: CachePresetType,
  overrides?: Partial<CacheOptions>
): CacheService
```

### `CacheService.create(options?)`
Returns the process-level singleton for the given namespace. Options are applied only on the first call per namespace. Subsequent explicitly supplied options are compared with a captured configuration baseline: plain configuration compares structurally, while callbacks, adapters, and other opaque resources compare by identity. Omitted options express no preference. A conflict logs a warning and returns the existing instance, or throws if that instance was created with `strictSingleton: true`.

Namespace identifiers are trimmed before deriving the singleton identity and the v3 storage prefix. Data, tag metadata, and locks use disjoint domains within each namespace, including the default (`''`). Public methods continue to accept logical keys; see the [2.0.0 upgrade guide](./upgrade-to-2.0.0.md) and [namespace keyspace upgrades](./clustering-high-availability.md#namespace-keyspace-upgrades) before upgrading from `1.0.x`. Configure separate Node and Edge namespaces because their value formats differ.

```typescript
static create(options?: CacheOptions): CacheService
```

### `CacheService.createAsync(optionsOrPromise)`
Asynchronous factory that awaits a promise resolving `CacheOptions` before returning the singleton. Ideal for initializing from cloud secret managers (AWS Secrets Manager, Vault).

```typescript
static createAsync(
  options: Promise<CacheOptions> | CacheOptions
): Promise<CacheService>
```

### `CacheService.reset(options?)`
Starts teardown of the matching singleton and replaces it synchronously. Use `new CacheService(options)` for independent instances; explicitly `await oldCache.destroy()` when teardown must finish before replacement.

```typescript
static reset(options?: CacheOptions): CacheService
```

### `cache.destroy()` / `cache.close()`
Gracefully terminates Redis sockets, pub/sub listeners, snapshot intervals, and disk-tier file descriptors.

```typescript
destroy(): Promise<void>
```

---

## 2. Ergonomics & Fetching

### Node value types

Node uses the same MessagePack codec for packed RAM entries, disk spill, snapshots, and new Redis values. Redis stores `mpk:v1:` plus base64 MessagePack inside optional compression/encryption. `set`, origin fills, refreshes, draining, and `setIfAbsent` share this representation. Existing JSON Redis entries remain readable; types already lost through JSON cannot be reconstructed.

| Value | Warm RAM | Packed RAM, Redis, disk, snapshots |
| --- | --- | --- |
| Plain objects, arrays, strings, booleans, numbers, null, undefined | Preserved | Preserved; undefined still denotes a missing result in APIs such as `mget` |
| Date, BigInt, Buffer, typed arrays, Map, Set, RegExp | Preserved | Preserved by the Node codec, including nested values |
| Custom classes / `toJSON()` | Small resident values can retain their original references | Prototypes are not restored. `serializeToJSON: true` stores the projection; `false` stores own properties |
| Functions, symbols, weak collections, cyclic graphs, custom host objects | Outside the portable value contract | Project to supported data before caching |

This is a value-type contract, not an ownership guarantee: producers and direct-reference readers must treat cached objects as immutable. Workers process the serialized text for compression/encryption; packing and unpacking remain on the calling thread. Edge uses its separate JSON envelope and does not share this Node value contract.

With `cloneStrategy: 'structuredClone'`, Node clones producer values on `set`, origin fills, refreshes, and `setIfAbsent`, and clones values returned by reads, batches, `values()`, and `entries()`. This isolates supported object graphs from producer and consumer mutation. The default `'none'` retains direct references for small resident values; treat them as immutable. Structured cloning follows JavaScript's type rules and can change custom prototypes or binary view types.

### Work limits

| Option | Default | Behavior at capacity |
| --- | --- | --- |
| `maxConcurrentFetches` | 1024 | Reject a new origin call with `CacheCapacityError`; identical-key callers still coalesce. A batch reserves one slot per unique owned missing key. |
| `maxBackgroundRefreshes` | 64 | Skip excess refresh work and serve the permitted resident value. Refreshes also consume origin capacity. |
| `originCapacityLimiter` | unset | Optional `OriginCapacityLimiter` shared by cache instances and direct-origin fallback for one origin. Cache fills acquire it automatically; fallback code calls `limiter.run()` directly. |
| `maxDependencyEdges` | 100000 | Reject a write/fill needing excess dependency edges; stored and pending registrations share unique key/pattern edges. An untrackable cold promotion is discarded. |
| `workerMaxPendingTasks` | 256 | Reject excess worker tasks; the shared bound includes tasks on workers draining during rotation. |

Limits must be positive safe integers. There is no implicit waiting queue or retry. A running origin retains its local and shared physical-work slots until its underlying promise settles, even if the cache is destroyed or the caller stops waiting. A shared limiter passes an `AbortSignal` to its origin callback; cache `get()`, `wrap()`, and `mget()` loaders receive that optional signal only when `originCapacityLimiter` is configured. Without the shared limiter, loaders keep their existing zero-argument invocation. Cooperative origins may stop early; ignored cancellation does not free physical capacity. Dependency edges release on deletion/expiry or metadata reset. `CacheCapacityError` is exported from `tricache`.

```typescript
import { CacheService, OriginCapacityLimiter } from 'tricache';

const originBudget = new OriginCapacityLimiter({ maxConcurrent: 24 });
const cache = new CacheService({ originCapacityLimiter: originBudget });

const user = await cache.get('user:42', signal =>
  database.loadUser('42', { signal }),
);
// An authoritative bypass must use the same physical-work budget.
const fallback = await originBudget.run(signal =>
  database.loadUser('42', { signal }),
  { timeoutMs: 1500 },
);
```

`cache.metrics().work` reports per-cache origin/background admission. When configured, `cache.metrics().originCapacity` is a sanitized snapshot of the shared budget; export `originBudget.toPrometheusText()` once per shared limiter to avoid duplicate process-wide series. The limiter is caller-owned: destroying a cache neither closes it nor releases work still executing at the origin.

`staleIfError` adds at most one configured grace period beyond an entry's original hard deadline; repeated failed background refreshes cannot extend it indefinitely. Capacity rejection does not extend stale lifetime. Adaptive TTL never exceeds the TTL requested by the caller. Hit, miss, eviction, and metrics observer exceptions/rejections are isolated from cache operations.

### Invalidation read protection

`rejectCachedReadsOnInvalidationLoss: true` rejects cache reads with the exported `CacheInvalidationUnavailableError` until the invalidation consumer has fresh transport proof. `backplaneMaxStalenessMs` must be finite and positive. The shared gate covers all tiers, batches (all or error), followers, SWR, synchronous reads, and racing fills. Strict startup skips local/remote snapshot hydration and starts with untrusted spill discarded. Unsupported custom subscribers/configurations throw `TypeError` at construction. The option defaults to `false`.

The error exposes a fixed `reason` and a wall-clock `detectedAt` timestamp (nullable for an operation whose epoch crossed an already recovered loss). Health and metrics expose the gate state and monotonic elapsed duration. See the [complete behavior table](./invalidation-read-protection.md) for startup, deadlines, reconnect/replay, disk, shutdown, and driver requirements. A data-channel `ping()` cannot open this gate.

`CacheCodec` now defaults to `mapsAsObjects: false`: Maps stay Maps, while its record-encoded plain objects stay objects. Standalone consumers of externally packed generic MessagePack maps can opt into `mapsAsObjects: true`; generic maps do not encode whether they originated as a JavaScript object.

### `cache.wrap<T>(key, fetchFn, options?)`
Ergonomic read-through wrapper combining singleflight thundering-herd deduplication, SWR, probabilistic early expiration, and proactive background refresh.

```typescript
wrap<T>(
  cacheKey: string,
  fetchFn: () => Promise<T>,
  options?: WrapOptions
): Promise<T>
```

**`WrapOptions` Schema:**
```typescript
interface WrapOptions {
  ttl?: number;             // Fresh TTL in seconds (default: 300); hard expiry includes SWR
  swr?: number;             // Stale-While-Revalidate window in seconds
  priority?: CachePriority; // LOW, NORMAL, HIGH, CRITICAL
  tags?: string[];          // Semantic tags for O(1) invalidation
  dependsOn?: string[];     // Key patterns this entry cascades on (e.g. ['user:*'])
  refreshAhead?: number;    // 0-1 fraction of TTL when background refresh triggers
  xfetchBeta?: number;      // XFetch probabilistic early refresh factor (0.5-2.0)
  notFoundTtl?: number;     // Negative caching TTL for null/undefined returns
}
```

### `cache.get<T>(key, fetchFn, ttlSeconds?, opts?)`
Core read-through query executing the L1 RAM $\rightarrow$ L1.5 Disk $\rightarrow$ L2 Redis tier cascade. Misses invoke `fetchFn()` under Singleflight deduplication.

```typescript
async get<T>(
  cacheKey: string,
  fetchFn: () => Promise<T>,
  ttlSeconds = 300,
  opts?: {
    priority?: CachePriority;
    swr?: number;
    refreshAhead?: number;
    xfetchBeta?: number;
    notFoundTtl?: number;
    tags?: string[];
    dependsOn?: string[];
  }
): Promise<T>
```

An explicit TTL of `0` means indefinite for scalar `get()`, `wrap()`, and `set()`; omitted TTLs use each API's documented default. Use a positive TTL for bounded lifetime. This is distinct from the counter API's omitted/zero-TTL contract.

### `cache.set<T>(key, data, ttlSeconds?, priority?, opts?)`
Writes to L1 RAM and writable L2 Redis. Disk is an eviction tier, not an unconditional write-through tier. L1 admission limits can reject a value.

```typescript
async set<T>(
  cacheKey: string,
  data: T,
  ttlSeconds = 300,
  priority?: CachePriority,
  opts?: {
    tags?: string[];
    dependsOn?: string[];
  }
): Promise<void>
```

For an exact `delete(sourceKey)`, `dependsOn` patterns match logical source keys (`*` is the wildcard). Node collects the locally known transitive dependents before removing entries, fences their pending fills and refreshes, cancels stale disk spills, and deletes their writable Redis values before publishing invalidations. Cycles are supported. Incoming exact-key backplane events also cascade; they preserve the source's Redis value because `set()` uses the same event to evict peer copies.

The dependency graph is process local and follows retained entry metadata and active writers. A cold or disconnected replica cannot discover dependencies known only elsewhere. This is not an atomic fleet-wide dependency protocol. Redis deletion remains best effort during outages; `awaitInvalidationBackplane` controls publication error propagation, not guaranteed peer delivery. Pattern deletes do not expand dependency cascades from each matching source.

### `cache.getIfFresh<T>(key)`
Synchronous L1 RAM lookup. Returns the cached JS object if present and fresh, or `null` if absent, expired, or spilled to disk. It does not query disk or Redis; lookup cost depends on the runtime and key path.

```typescript
getIfFresh<T = unknown>(cacheKey: string): T | null
```

### `cache.peek<T>(key)`
Reads through existing L1/disk/Redis entries without invoking a fetcher or storing a dummy miss. Valid lower-tier hits may promote to L1, and reads update cache counters.

```typescript
async peek<T = unknown>(cacheKey: string): Promise<T | null>
```

### `cache.setIfAbsent<T>(key, value, ttlSeconds?, priority?)`
Atomic set-if-not-exists (`NX`) across L1, disk, and L2 Redis. Returns `true` if the key was set, `false` if already occupied.

```typescript
async setIfAbsent<T>(
  cacheKey: string,
  value: T,
  ttlSeconds = 300,
  priority?: CachePriority
): Promise<boolean>
```

### `cache.touch(key, newTtlSeconds)`
Updates an existing L1 entry's hard TTL and attempts a matching Redis TTL/expiry-metadata update. Does not search disk for absent L1 entries. TTL must be finite and positive.

For revision-bearing hashes, the Redis update compares the observed write revision. GCM-protected hash updates re-encrypt the payload with its new authenticated expiry metadata. A peer's newer hash is not extended through an older L1 copy. Returning `true` means L1 was touched; Redis updates remain best effort. Entries already known locally to be tag-invalidated return `false`; `touch()` does not fetch remote tag versions to establish freshness. Stale generational cleanup uses the same write identity across L1, disk, and Redis; timestamps remain time metadata. See the [v3 rollout requirements](./clustering-high-availability.md#namespace-keyspace-upgrades).

With set-based tags, registry expiry only extends: it covers the latest known hard entry expiry plus one hour of cleanup grace. Writes use their actual deadlines, including TTL jitter and SWR retention; `touch()`, background refreshes, stale-if-error extensions, and `drainToL2()` retain discovery metadata for their resulting lifetimes. New registries receive an expiry; existing persistent registries remain persistent because other members' deadlines are unknown.

Built-in Redis drivers store tagged values in the Node hash envelope so cold reads and warming preserve tags for subsequent touches. Custom drivers need hash read/write support for this metadata preservation; string-only drivers cannot recover tags on a cold read. Registration failures remain best effort. This change does not make concurrent tag invalidation and writes atomic across replicas.

```typescript
async touch(cacheKey: string, newTtlSeconds: number): Promise<boolean>
```

---

## 3. Distributed Primitives & Batch Operations

### `cache.lock<T>(resourceKey, fn, options?)`
Single-Redis lease with ownership tokens, bounded retries, and atomic Lua verification on release. It is not Redlock and does not renew the lease: work must finish within `ttl`. Redis-disabled/read-only mode uses a local mutex; configure fail-closed behavior for Redis outages when local fallback would be unsafe.

```typescript
async lock<T>(
  resourceKey: string,
  fn: () => Promise<T>,
  options?: LockOptions
): Promise<T>
```

**`LockOptions` Schema:**
```typescript
interface LockOptions {
  ttl?: number;                     // Lock lease duration in seconds (default: 30)
  acquireTimeout?: number;          // Max wait time in ms before aborting (default: 5000)
  retryInterval?: number;           // Polling interval in ms (default: 100)
  failClosedOnRedisError?: boolean; // Throws immediately on Redis errors instead of in-process fallback (prevents split-brain)
}
```

### `cache.increment(key, ttlSeconds?)`
Atomic distributed counter. Redis increment and expiry run in one single-key script (Redis Cluster compatible).

- A positive TTL starts a **fixed window** when the counter has no expiry, including a previously persistent counter. Later increments preserve the current deadline, even if they request a different TTL; this is not a sliding-window limiter.
- Omitted or zero TTL creates a permanent counter and preserves any existing expiry. Positive fractional seconds round up to milliseconds. Negative, non-finite, or unsafe millisecond deadlines reject before mutation.
- With Redis disabled or `l2WriteMode: 'read-only'`, the bounded in-process fallback follows the same TTL rules but is not fleet-wide.
- Redis errors increment `metrics().counters.errors` and return `0` by default, or throw with `failClosed: true`. The method does not retry an ambiguous script response; the increment and expiry may already have happened. Retrying at the application level can increment again. The script closes the client-side INCR/EXPIRE gap; Redis script errors do not roll back earlier writes.

**Upgrade note:** The local fallback previously used 60 seconds for an omitted TTL and expired a zero-TTL counter immediately. Pass an explicit positive TTL for rate limiting; omitted/zero TTL now matches the existing Redis permanent-counter behavior.

```typescript
async increment(cacheKey: string, ttlSeconds?: number): Promise<number>
```

### `cache.mget<T>(keys, fetchFn?, ttl?, priority?)`
Differential multi-tier batch retrieval. Cascades through L1 RAM, bounded L2 Redis pipelines, and L1.5 disk spill. Lua reads atomically capture each value/type/remaining TTL where supported. Only remaining misses reach `fetchFn`, and concurrent fetches coalesce by key.

```typescript
async mget<T>(
  keys: string[],
  fetchFn?: (missKeys: string[]) => Promise<Record<string, T> | Map<string, T>>,
  ttl?: number | ((key: string) => number),
  priority?: CachePriority
): Promise<(T | undefined)[]>
```

#### Parameters:
* `keys` (`string[]`): Array of keys to retrieve.
* `fetchFn` (`(missKeys: string[]) => Promise<Record<string, T> | Map<string, T>>`, optional): Origin query handler invoked only if there are unresolved misses after scanning L1, L2, and L1.5 disk tiers.
* `ttl` (`number | ((key: string) => number)`, optional, default: `300`): Cache lifetime in seconds for newly fetched values. Accepts a constant number or a per-key function enabling heterogeneous TTLs in a single batch call.
* `priority` (`CachePriority`, optional): Eviction priority (`LOW`, `NORMAL`, `HIGH`, `CRITICAL`) assigned to newly fetched entries during backfill.

#### Return Value:
* `Promise<(T | undefined)[]>`: Deterministic array whose elements correspond 1:1 with the input `keys` array (`results[i]` represents `keys[i]`). Missing keys that are not returned by `fetchFn` are populated as `undefined`.

#### Behavior and operational notes:
* **L1 hits**: Resident values avoid downstream tier I/O and serialization; application cloning and metadata work may still apply.
* **L2 batch**: Unresolved L1 misses are grouped into Redis pipelines according to the configured driver/cluster path; round trips vary by backend and topology.
* **Invalidation fencing**: Disk lookups check active local deletion and pattern tombstones. This is a per-process safeguard, not a guarantee of fleet-wide consistency or successful remote deletion during outages.
* **Backfill**: Newly fetched values are backfilled to configured tiers subject to mutation fences, quotas, and asynchronous disk-write outcomes.

### `cache.mset<T>(entries)`
Batch write across configured tiers. Redis batching depends on the selected driver and topology; disk writes are local queued operations.

```typescript
async mset<T = unknown>(
  entries: Record<string, {
    value: T;
    ttl?: number;
    priority?: CachePriority;
    tags?: string[];
    dependsOn?: string[];
  }>
): Promise<void>
```

### `cache.mdel(keys)`
Pipelined multi-key deletion across L1 RAM, L1.5 disk, and L2 Redis.

```typescript
async mdel(keys: string[]): Promise<void>
```

### `cache.delete(key)`
Deletes a key from all local tiers and broadcasts an invalidation message across the cluster backplane.

```typescript
async delete(cacheKey: string): Promise<void>
```

### `cache.invalidateTag(tag, opts?)` & `cache.invalidateTags(tags, opts?)`
Invalidates all cache entries tagged with the specified identifier(s), glob wildcard pattern(s), or hierarchical namespace(s). Under `tagStrategy: 'generational'`, executes via atomic version increments.

* **Wildcard Tag Matching**: Use `*` (zero or more characters) or `?` (single character) in tag names (e.g. `cache.invalidateTag('org:123:*')` or `cache.invalidateTag('*:comments')`).
* **Parent-Child Tag Cascading**: Pass `{ cascade: true }` to invalidate a tag and all descendant namespaces (e.g. `cache.invalidateTag('org:123', { cascade: true })` invalidates `org:123` and `org:123:dept:456`).
* **Automatic Tag Expansion**: When `hierarchicalTags: true` is configured in `CacheOptions`, tags (e.g. `['org:123:dept:456']`) are automatically expanded into all ancestor namespaces (`['org', 'org:123', 'org:123:dept', 'org:123:dept:456']`).

```typescript
async invalidateTag(tag: string, opts?: InvalidateTagOptions): Promise<void>
async invalidateTags(tags: string[], opts?: InvalidateTagOptions): Promise<void>
```

### `cache.getTagVersion(tag)`
Returns the current generational version integer for a given tag.

```typescript
async getTagVersion(tag: string): Promise<number>
```

---

## 4. Inspection, Iteration & Diagnostics

`has`, `ttl`, `keys`, `values`, `entries`, and `scan` inspect resident L1 state and exclude entries already known locally to be tag-invalidated. They do not query remote tag versions, inspect other tiers, or establish fleet-wide freshness. Use an asynchronous read when the operation must follow the configured tier and tag-validation policy; even that policy remains subject to transport and consistency boundaries.

### `cache.has(key)`
Synchronous check returning `true` when the key exists in L1 RAM, has not expired, and is not known locally to be tag-invalidated. The Bloom filter is an internal negative fast path; a positive filter result alone does not make `has()` return `true`.

```typescript
has(cacheKey: string): boolean
```

### `cache.ttl(key)`
Returns the remaining TTL in seconds for an active L1 entry, or `null` if expired, absent, or known locally to be tag-invalidated.

```typescript
ttl(cacheKey: string): number | null
```

### `cache.keys()`, `cache.values()`, `cache.entries()`
ES6 generator iterators yielding eligible, non-expired L1 entries. `entries()` allocates key/value tuples; value decoding and the configured clone strategy can also allocate.

```typescript
*keys(): Generator<string>
*values<T = unknown>(): Generator<T>
*entries<T = unknown>(): Generator<[string, T]>
```

### `cache.scan<T>(fn)`
Callback scanner over eligible live L1 entries. Passes `rawKey`, `value`, and namespace `offset`, avoiding the public iterator's key/value tuples and allowing callers to skip key slicing. Value decoding, cloning, and callback work can still allocate.

```typescript
scan<T = unknown>(
  fn: (rawKey: string, value: T, offset: number) => void
): void
```

### `cache.hotKeys(n?)`
Returns the top $N$ most frequently accessed keys derived directly from the Count-Min Sketch access history.

```typescript
hotKeys(n = 10): Array<{ key: string; hits: number; sizeBytes: number }>
```

### `cache.getWTinyLfuStats()`
Returns real-time capacity and hit counters for the Window TinyLFU admission policy.

```typescript
getWTinyLfuStats(): WTinyLfuStats | undefined
```

---

## 5. Cache Management, Warmup & Snapshots

### `cache.ready()`
Waits for initial hydration, warming, and the first backplane setup attempt. Optional transport failures may resolve in degraded mode; inspect `cache.health()` when readiness must reflect them.

```typescript
ready(): Promise<void>
```

### `cache.warmFromL2(pattern, opts?)`
Pre-warms L1 RAM by scanning and streaming keys matching a Redis glob pattern (e.g. `'catalog:*'`).

```typescript
async warmFromL2(
  pattern: string,
  opts?: { priority?: CachePriority }
): Promise<number>
```

### `cache.drainToL2()`
Writes eligible live L1 entries to writable Redis, preserving decoded values and expiry/tag metadata. Returns `0` in Redis-disabled or read-only mode.

```typescript
async drainToL2(): Promise<number>
```

### `cache.clear(prefix?)`
Evicts all entries across L1, disk, and L2 matching a prefix pattern (or the entire namespace if omitted).

```typescript
async clear(prefix?: string): Promise<void>
```

### `cache.rebalance()`
Re-evaluates and evicts entries exceeding per-category memory limits (`categoryLimits`).

```typescript
rebalance(): number
```

### `cache.flushSnapshotOnShutdown(timeoutMs?)`
Attempts configured local and remote snapshot writes within the shutdown budget. Encryption depends on the configured key or remote envelope options; cloud upload requires `remoteSnapshot`. Returns `false` on a reported write failure or timeout. Local snapshot replacement stages a complete file and renames it over the destination, preserving the previous file if replacement fails. This does not promise fsync durability or successful completion under forced termination; see [snapshot storage and validation](./cold-start-cloud-hydration.md#local-snapshot-replacement).

```typescript
async flushSnapshotOnShutdown(timeoutMs = 8000): Promise<boolean>
```

---

## 6. Internals, Security & Telemetry

### `cache.rotateEncryptionKey(newKeyBase64, newMode?)`
Rotates the active encryption key in-flight with zero downtime. Subsequent writes use the new key, while reads seamlessly fall back to `previousEncryptionKey`.

```typescript
async rotateEncryptionKey(
  newKeyBase64: string,
  newMode?: EncryptionMode
): Promise<void>
```

### `cache.health()`
Evaluates degradation, circuit breaker status, disk pressure, and Redis connectivity. Designed specifically for Kubernetes `/ready` probes.

```typescript
health(): CacheHealthStatus
```

### `cache.metrics()`
Returns an immutable snapshot of all counters, hit rates, memory sizes, and circuit breaker states.

```typescript
metrics(): CacheMetrics
```

### `cache.ping()`
Measures round-trip latency across all active tiers in milliseconds.

```typescript
async ping(): Promise<{ l1: number; disk: number; l2: number | null }>
```

### `CacheService.toPrometheusText(metrics, prefix?, instanceName?)`
Serializes runtime metrics into standard Prometheus exposition format.

```typescript
static toPrometheusText(
  m: CacheMetrics,
  prefix?: string,
  instanceName?: string
): string
```

### Operational Telemetry Callbacks
`CacheService` exposes direct lifecycle callback hooks in `CacheOptions` instead of a per-operation `EventEmitter`:

* **`onHit: (key: string, tier: 'l1' | 'disk' | 'l2') => void`**: Invoked on every successful cache read.
* **`onMiss: (key: string) => void`**: Invoked when a key is exhausted across all tiers.
* **`onEviction: (key: string, reason: EvictionReason) => void`**: Invoked when an L1 entry is evicted (`'capacity'`, `'category'`, or `'rebalance'`).
* **`onMetrics: (metrics: CacheMetrics) => void`**: Periodic snapshot emission (controlled by `metricsIntervalMs`).

### Failure Handling & Error Modes
TriCache is architected to prioritize service availability through graceful local degradation:

* **Lock Acquisition Failure**: `cache.lock()` throws standard `Error` (`Failed to acquire lock for resource "<key>" within <ms>ms`) if the mutex cannot be acquired within the `acquireTimeout` deadline.
* **L2 Circuit Breaker**: When Redis connectivity fails or commands time out (`redisCommandTimeoutMs`), the circuit breaker transitions from `closed` to `open`. All reads and writes seamlessly degrade to local L1 RAM and L1.5 disk without throwing exceptions to application callers.
* **Rate-Limiter Failure Mode**: If Redis fails during `cache.increment()`, it returns `0` (fail-open) by default to prevent blocking end-users. Set `failClosed: true` to instead re-throw the underlying network error.
* **At-Rest Key Validation**: `CacheService` throws by default when a supplied encryption key is malformed; `strictKeyValidation: false` opts into the older availability-first fallback. A missing key means encryption was not configured.
* **Singleton Conflicts**: If multiple modules call `CacheService.create()` with conflicting explicit options, TriCache logs the conflict and preserves the existing singleton. Set `strictSingleton: true` on its initial creation to make later conflicts throw.

---

## 7. Configuration Schema (`CacheOptions`)

Complete schema of options passed to `CacheService.create(options)`:

| Option | Type | Default | Description |
|:---|:---|:---|:---|
| **L1 (Memory)** | | | |
| `l1MaxBytes` | `number` | `200 MB` | L1 packed-byte budget; retained objects and metadata can use additional heap |
| `l1MaxEntries` | `number` | `2000` | Maximum item count in L1 |
| `l1EvictionWatermark` | `number` | `0.9` (90%) | Proactive eviction threshold fraction |
| `l1AdmissionPolicy` | `'wtinylfu' \| 'adaptive'` | `'adaptive'` | Cache admission algorithm; built-in presets select W-TinyLFU |
| `categoryLimits` | `Record<string, CategoryLimit>` | `{}` | Per-prefix capacity limits |
| `cloneStrategy` | `'none' \| 'structuredClone'` | `'none'` | Read safety: deep-clone values on return |
| `frozen` | `boolean` | `false` | `Object.freeze()` on L1 hit in dev mode |
| **L1.5 (Disk Tier)** | | | |
| `disableDisk` | `boolean` | `false` outside detected serverless runtimes | Omission allows serverless auto-disable; explicit `false` forces disk on and `true` disables it |
| `diskCacheDir` | `string` | `/dev/shm` / tmp + `tricache-disk-v3-<namespace-hex>` | Namespace-scoped default, without an interprocess ownership lock; use a private directory per process/cache instance when enabling spill |
| `diskMaxBytes` | `number` | `500 MB` | Total disk quota before pruning |
| `diskLatencyWatchdog` | `boolean` | `true` | Graduated latency watchdog comparing disk vs Redis |
| `failReadinessOnDegraded` | `boolean` | `false` | Return `healthy: false` when degraded (for `/ready`) |
| **L2 (Redis / Valkey)** | | | |
| `redisHost` | `string` | `'127.0.0.1'` | Redis host (falls back to `REDIS_HOST`) |
| `redisPort` | `number` | `6379` | Redis port |
| `redisTls` | `boolean` | `true` in prod | Enables TLS connection |
| `redisProtocol` | `2 \| 3` | `3` (RESP3) | Redis wire protocol version |
| `redisClusterNodes` | `Array<{host, port}>` | `undefined` | Redis Cluster node endpoints |
| `redisSentinel` | `{name, sentinels}` | `undefined` | Redis Sentinel configuration |
| `useShardedPubSub` | `boolean` | `false` | Redis 7+ shard-bound pub/sub routing |
| `redisClient` | `IRedisDriver` | `undefined` | Pluggable `@redis/client` or custom driver |
| `backplaneMode` | `'pubsub' \| 'stream'` | `'pubsub'` | Cluster invalidation transport |
| `backplaneStreamKey` | `string` | `undefined` | Logical stream base encoded into a namespace-specific key; default derived key: `tricache:v3:stream:{ns-<namespace-hex>}:default` |
| **Security & Workers** | | | |
| `encryptionKey` | `string` | `undefined` | 32-byte base64 AES-256 key |
| `encryptionMode` | `'aes-256-gcm' \| 'aes-128-gcm' \| 'aes-128-ctr' \| 'xor'` | `'aes-256-gcm'` | Cryptographic cipher |
| `previousEncryptionKey` | `string` | `undefined` | Fallback key for zero-downtime key rotation |
| `strictKeyValidation` | `boolean` | `true` | For CacheService, reject a malformed supplied key instead of falling back to unencrypted storage |
| `allowLegacyPlaintextRead` | `boolean` | `false` | For CacheService GCM reads, temporarily allow legacy context-free ciphertext/plaintext during migration; new GCM writes remain context-bound |
| `workerThreads` | `boolean` | `false` | Offloads crypto & compression to worker pool |
| `workerMaxPendingTasks` | `number` | `256` | Outstanding worker task admission across active and retiring worker generations |
| `workerMaxPendingBytes` | `number` | `67108864` (64 MiB) | Outstanding input/context byte admission across rotation; excludes output, intermediate copies and caller-owned values |
| `workerThresholdBytes`| `number` | `131072` (128KB)| Payload size threshold for worker delegation |
| `compression` | `'zstd' \| 'lz4' \| 'brotli' \| 'gzip' \| 'none'`| `'zstd'` | Transparent payload compression (Zstandard via WebAssembly, LZ4, Brotli, Gzip) |
| `compressionThresholdBytes`| `number` | `1024` (1 KB) | Minimum byte size threshold before compression is applied |
| `customCompressor` | `CustomCompressor` | `undefined` | Pluggable custom compressor engine (`{ name, compress, decompress }`) |
| **Fleet Resilience** | | | |
| `namespace` | `string` | `''` | Collision-free v3 storage namespace with typed key domains; no earlier-format fallback; coordinate rollout |
| `tagStrategy` | `'set' \| 'generational'` | `'set'` | Set-based invalidation, or optional concrete generational version bumps |
| `hierarchicalTags` | `boolean` | `false` | Automatically expand tags into ancestor namespaces (e.g. `'org:1:dept:2'` $\rightarrow$ `'org'`, `'org:1'`, `'org:1:dept'`) |
| `tagHierarchyDelimiter` | `string` | `':'` | Separator used for splitting hierarchical tags |
| `ttlJitterFactor` | `number` | `0.0` | Randomize TTL by $\pm \text{factor} \times \text{ttl}$ |
| `adaptiveTtl` | `boolean` | `false` | Cost-based p95 fetch latency TTL tuning after five samples |
| `adaptiveTtlMultiplier` | `number` | `20` | Dimensionless factor: `p95Ms * multiplier` yields TTL milliseconds before clamping |
| `adaptiveTtlMin` | `number` | `10` | Minimum derived TTL, in seconds |
| `adaptiveTtlMax` | `number` | `86400` | Maximum derived TTL, in seconds; configure for acceptable staleness |
| `autoPipeline` | `boolean` | `true` | Microtask Redis command batching without an added timer interval |
| `maxPipelineBatchSize` | `number` | `100` | Immediate flush batch size threshold |
| `awaitInvalidationBackplane` | `boolean` | `false` | Await backplane broadcast on mutations (`set`, `delete`, `clear`, `invalidateTag`) |
| `lockFailClosed` | `boolean` | `false` | Fails closed (throws) on Redis errors during `cache.lock()` (prevents split-brain) |
| `enableIpc` | `boolean` | `false` | Enables local IPC bridge for `tricache top` |
| `ipcSocketPath` | `string` | `undefined` | Custom Unix domain socket or Windows named pipe |
| `crossRegion` | `CrossRegionRelayOptions` | `undefined` | Multi-cluster cross-region invalidation relay |
| `remoteSnapshot` | `RemoteSnapshotOptions` | `undefined` | S3 / Cloudflare R2 snapshot persistence |
| `snapshotPath` | `string` | tmp + `tricache-snapshot-v3-<namespace-hex>.msgpack` | Local snapshot path; payload version 3 binds the encoded namespace identity and data domain |

---

## 8. Environment Variables

The TriCache engine honors the following environment variables across all environments:

| Environment Variable | Target System | Description |
|:---|:---|:---|
| `REDIS_HOST` | Redis L2 Connection | Default Redis server hostname when `redisHost` option is not passed. |
| `CACHE_ENCRYPTION_KEY` | At-Rest Security | Default base64-encoded 32-byte AES-256-GCM encryption key. |
| `NODE_ENV` | Environment Detection | When `!== 'production'`, Redis and TLS default to disabled for zero-config local dev. |
| `AWS_ACCESS_KEY_ID` | Cloud Snapshot | AWS IAM credential for SigV4 S3 snapshot hydration. |
| `AWS_SECRET_ACCESS_KEY` | Cloud Snapshot | AWS IAM secret key for SigV4 S3 snapshot hydration. |
| `AWS_SESSION_TOKEN` | Cloud Snapshot | Optional temporary AWS STS token for IAM role-based authentication. |
| `DASHBOARD_PASSWORD` | Observability Web UI | Basic authentication password for the embedded SSE admin dashboard. |
| `MANAGEMENT_SECRET` | Cluster CLI & RPC | Bearer token authenticating remote CLI management commands. |
| `POD_NAME` / `HOSTNAME` | Fleet Diagnostics | Container identifier tagged in Prometheus metrics and cluster logs. |

---

## 9. HTTP & Framework Middlewares (`tricache/http`, `tricache/hono` & `tricache/edge`)

### `createExpressMiddleware(options?)`
Creates an Express/Connect route middleware with deterministic query sorting, weak ETag calculation, and RFC 7232 `304 Not Modified` short-circuiting.

```typescript
import { createExpressMiddleware } from 'tricache/http';

app.get('/api/users', createExpressMiddleware({
  cache,
  ttl: 300,
  headerWhitelist: ['accept-language'],
}), handler);
```

### `createFastifyPlugin(options?)`
Creates an encapsulation-safe Fastify plugin (`[Symbol.for('skip-override')] = true`) intercepting requests early in `onRequest` and caching responses in `onSend`.

```typescript
import { createFastifyPlugin } from 'tricache/http';

await fastify.register(createFastifyPlugin({ cache, ttl: 120 }));
```

### `cacheMiddleware(options?)` (`tricache/hono`)
Creates Node Hono response caching on `CacheService` with TTL/tags, privacy checks, weak ETags, and conditional `304` responses. Refresh is request-bound; use independent data fetchers for SWR.

```typescript
import { cacheMiddleware } from 'tricache/hono';

app.get('/api/posts', cacheMiddleware({ ttl: 300, tags: ['posts'] }), (c) => {
  return c.json({ data: '...' });
});
```

### `honoEdgeCache(options?)`
Creates a decoupled Hono edge middleware using pure Web Standards (`Request`, `Response`, `crypto.subtle`) with zero Node native dependencies.

```typescript
import { honoEdgeCache } from 'tricache/edge';

app.get('/api/items', honoEdgeCache({ cache: edgeCache, ttl: 180 }), handler);
```

---

## 10. IPC Telemetry Bridge (`tricache`)

### `IpcTelemetryServer`
Lightweight, non-blocking IPC server running on Unix domain sockets or Windows Named Pipes that exposes metrics snapshots to external CLI monitors.

```typescript
import { IpcTelemetryServer } from 'tricache';

const server = new IpcTelemetryServer(cache);
await server.start();
// Automatically binds SIGINT / SIGTERM / exit cleanup hooks
await server.close();
```

### `IpcTelemetryClient`
Connects to a running TriCache process over IPC to retrieve live metrics or measure latency.

```typescript
import { IpcTelemetryClient } from 'tricache';

const client = new IpcTelemetryClient();
const metrics = await client.getMetrics();
const latencyMs = await client.ping();
```

### `resolveIpcSocketPath(id?)`
Resolves platform-agnostic socket/pipe paths:
* POSIX (`linux`, `darwin`): `/tmp/tricache-<id>.sock` (or `$TMPDIR/...`)
* Windows (`win32`): `\\.\pipe\tricache-<id>`
