import type { RemoteSnapshotOptions } from './remote-snapshot';
import type { CrossRegionRelayOptions } from './cross-region';
import type { CompressionAlgorithm, CustomCompressor } from './compression';
import type { VerifiedSpillGateSnapshot } from './verified-spill-gate';

/**
 * tricache — shared types and interfaces
 */

// ─── Logger ─────────────────────────────────────────────────────────────────

// ─── OpenTelemetry tracer interface ──────────────────────────────────────────

/**
 * Minimal span interface — structurally compatible with `@opentelemetry/api` Span.
 * Pass your existing OTEL tracer; no extra package required.
 */
export interface ICacheSpanLink {
  context: {
    traceId: string;
    spanId: string;
    traceFlags?: number;
  };
}

export interface ICacheSpan {
  setAttribute(key: string, value: string | number | boolean): this;
  setStatus(status: { code: 0 | 1 | 2; message?: string }): this;
  recordException?(err: unknown): void;
  end(): void;
}

/**
 * Minimal tracer interface — structurally compatible with `@opentelemetry/api` Tracer.
 */
export interface ICacheTracer {
  startSpan(name: string, options?: { links?: ICacheSpanLink[] }): ICacheSpan;
}

/** Minimal logger interface — plug in any logger (pino, winston, console, etc.) */
export interface ILogger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>, err?: Error): void;
}

/** Default no-op logger — swap out via CacheService options */
export const consoleLogger: ILogger = {
  debug: () => {},
  info:  (msg, meta) => console.info('[tricache]', msg, meta ?? ''),
  warn:  (msg, meta) => console.warn('[tricache]', msg, meta ?? ''),
  error: (msg, meta, err) => console.error('[tricache]', msg, meta ?? '', err ?? ''),
};

// ─── Eviction reason ────────────────────────────────────────────────────────

/**
 * Reason passed to the `onEviction` callback.
 * - `'capacity'`  — L1 over-capacity; evicted during a `set()` call
 * - `'category'`  — Per-category limit exceeded
 * - `'rebalance'` — `cache.rebalance()` was called
 * - `'oom'`       — OOM guard emergency eviction
 * - `'ttl'`       — Entry expired during periodic cleanup
 * - `'manual'`    — Explicit `cache.delete()` call
 */
export type EvictionReason = 'capacity' | 'category' | 'rebalance' | 'oom' | 'ttl' | 'manual';

// ─── Ping result ─────────────────────────────────────────────────────────────

/** Per-tier latency returned by `cache.ping()`. */
export interface CachePingResult {
  /** L1 RAM check latency in milliseconds */
  l1:   number;
  /** L1.5 disk stats access in milliseconds */
  disk: number;
  /** L2 Redis PING round-trip in milliseconds, or `null` when Redis is disabled */
  l2:   number | null;
}

// ─── Cache priorities ────────────────────────────────────────────────────────

/** Priority levels for L1 eviction — higher = less likely to be evicted */
export enum CachePriority {
  LOW      = 1, // Easily regenerated (analytics, reports)
  NORMAL   = 2, // General data
  HIGH     = 3, // Frequently accessed (profiles, config)
  CRITICAL = 4, // Must never be evicted unless expired (auth tokens, active sessions)
}

// ─── Internal L1 entry shape ─────────────────────────────────────────────────

/** Internal representation of a single cache entry in the L1 Map */
export interface SmartCacheEntry {
  /** msgpackr-packed binary payload — used for disk spill and snapshot serialization */
  data: Buffer;
  /**
   * Deserialized JS value, cached at write time so hot reads skip the unpack step entirely.
   * Undefined for entries restored from disk/snapshot (populated lazily on first access).
   * NOTE: returned by reference — callers should treat the value as immutable.
   */
  value?: unknown;
  /** always true for entries written by the current code;
   *  may be false in legacy snapshots/disk files — handled transparently on import */
  isCompressed: boolean;
  /** Hard expiry — entry is deleted after this timestamp */
  expiresAt: number;
  /** SWR soft expiry — serve stale + revalidate in background when past this */
  staleAt?: number;
  /** Exact byte size of the stored value */
  size: number;
  /** Access count (LFU numerator) */
  hits: number;
  /** Last access timestamp (LRU comparator) */
  lastAccess: number;
  /** Eviction priority */
  priority: CachePriority;
  /** Original TTL in ms at write time — used by refresh-ahead to compute the proactive refresh threshold. */
  ttlMs?: number;
  /** Milliseconds taken to fetch/compute this value — used by XFetch probabilistic early expiration. */
  delta?: number;
  /**
   * Unix timestamp (ms) when this entry was written.
   * Stored explicitly so staleness-fence eviction (`evictSetBefore`) is precise
   * instead of approximating via `expiresAt - ttlMs`.
   * Optional for backward compatibility with snapshots written by older versions.
   */
  setAt?: number;
  /** Active tag versions at write time (used when tagStrategy === 'generational') */
  tagVersions?: Record<string, number>;
  /** Set-based tags and dependency patterns preserved through disk/snapshot promotion. */
  tags?: string[];
  dependsOn?: string[];
}

/** Returned by SmartMemoryCache.get() — distinguishes "cached null" from a real miss */
export interface CacheHit {
  value: unknown;
  /** true = past soft TTL (staleAt) but within hard expiry → SWR path */
  isStale: boolean;
  /** Hard expiry timestamp — lets CacheService.get() do refresh-ahead / XFetch math
   *  without a second Map lookup (eliminates the duplicate l1.getEntry() call). */
  expiresAt: number;
  /** Original TTL in ms stored at write time — for refresh-ahead fraction calculation */
  ttlMs?: number;
  /** Fetch duration in ms stored at write time — for XFetch probabilistic threshold */
  delta?: number;
  /** Timestamp (Date.now()) recorded inside SmartMemoryCache.get() — lets CacheService
   *  reuse this value for refresh-ahead/XFetch math instead of making a second syscall. */
  fetchedAt?: number;
  /** Active tag versions at write time (used when tagStrategy === 'generational') */
  tagVersions?: Record<string, number>;
  /** Timestamp (ms) when this entry was written into memory */
  setAt?: number;
  tags?: string[];
  dependsOn?: string[];
}

// ─── Disk tier ───────────────────────────────────────────────────────────────

/** On-disk entry shape (mirrors SmartCacheEntry — Uint8Array accepted for msgpack round-trips;
 *  legacy disk files written by older versions may have a JSON string in data) */
export interface DiskCacheEntry {
  data: string | Buffer | Uint8Array;
  isCompressed: boolean;
  expiresAt: number;
  staleAt?: number;
  size: number;
  hits: number;
  lastAccess: number;
  priority: number;
  /** Active tag versions at write time (used when tagStrategy === 'generational') */
  tagVersions?: Record<string, number>;
  /** Original write time and TTL, preserved on spill and promotion. */
  setAt?: number;
  ttlMs?: number;
  delta?: number;
  tags?: string[];
  dependsOn?: string[];
}

/** Diagnostic only: proposals never change admission, values, TTLs, or writes. */
export interface SpillAdmissionShadowOptions {
  /** Maximum retained fixed-length key digests; integer 1–4096. Default: 1024. */
  maxTrackedEntries?: number;
  /** Observe a stored entry for this long, bounded by its original expiry. Default: 5000ms; range 100–300000ms. */
  observationWindowMs?: number;
  /** Compare an experimental cohort-cost candidate alongside v0; shadow only, no extra probes. Default: false. */
  calibration?: boolean;
  /** Add a diagnostic selected-feedback/exploration candidate; requires calibration. Default: false. */
  exploration?: boolean;
}

export type SpillShadowReason = 'redis-unavailable' | 'critical' | 'memory-pressure' | 'write-pressure'
  | 'expiring' | 'low-reuse' | 'insufficient-cost-samples' | 'cost-exceeds-benefit' | 'positive-benefit';

export type SpillShadowCensorReason = 'capacity' | 'superseded' | 'invalidation' | 'uncommitted' | 'removed'
  | 'version-mismatch' | 'unverifiable-version' | 'shutdown';

export interface SpillShadowReasonOutcome {
  proposal: 'spill' | 'skip';
  prepared: number;
  reused: number;
  noObservedReuseWithinWindow: number;
  censored: number;
  open: number;
}

export type SpillCalibrationReason = 'redis-unavailable' | 'critical' | 'memory-pressure' | 'write-pressure' | 'expiring'
  | 'unmodelled-size' | 'insufficient-reuse-evidence' | 'cohort-has-reuse' | 'insufficient-cost-samples'
  | 'stale-cost-samples' | 'cost-not-justified' | 'cohort-low-reuse';

export interface SpillShadowFreshCost {
  samples: number;
  meanMs: number | null;
  maxMs: number | null;
  lastSampleAgeMs: number | null;
}

export interface SpillShadowCalibrationCosts {
  preparation: SpillShadowFreshCost;
  physicalSave: SpillShadowFreshCost;
  redisSingleRead: SpillShadowFreshCost;
}

/** Two proposed policies observe the same actual stored episodes; neither is enforced. */
export interface SpillShadowCalibrationMetrics {
  mode: 'shadow';
  policyVersion: 'cohort-cost-v1';
  settings: {
    maxEntryBytes: number;
    minReuseObservations: number;
    reuseWindowSamples: number;
    maxReuseAgeMs: number;
    maxSmoothedReuseFraction: number;
    minCostSamples: number;
    maxCostAgeMs: number;
  };
  prepared: number;
  tracked: number;
  trackedByProposal: { spill: number; skip: number };
  proposals: { spill: number; skip: number; spillBytes: number; skipBytes: number; reasons: Record<SpillCalibrationReason, number> };
  observations: {
    spill: { reused: number; noObservedReuseWithinWindow: number; censored: number };
    skip: { reused: number; noObservedReuseWithinWindow: number; censored: number };
  };
  byReason: Record<SpillCalibrationReason, SpillShadowReasonOutcome>;
  learning: {
    cold: { resolvedSamples: number; recentSamples: number; recentReused: number; smoothedReuseFraction: number | null };
    repeat: { resolvedSamples: number; recentSamples: number; recentReused: number; smoothedReuseFraction: number | null };
    excludedCensored: number;
    excludedPartialWindow: number;
    excludedUnmodelledSize: number;
    retiredSamples: number;
  };
  /** Recent passive single-read attempts include misses; not a bound on future Redis latency or exclusive CPU. */
  costs: SpillShadowCalibrationCosts;
}

export type SpillExplorationReason = SpillCalibrationReason | 'exploration-admit' | 'feedback-pending'
  | 'exploration-budget-guard' | 'reuse-demand-guard';

/** Ground-truth outcomes remain visible, but the learner uses only would-retain/exploration feedback. */
export interface SpillShadowExplorationMetrics {
  mode: 'shadow';
  policyVersion: 'cohort-explore-v2';
  calibrationSettings: SpillShadowCalibrationMetrics['settings'];
  settings: { everyEligible: number; maxPerSecond: number; maxPending: number; maxUnconfirmedSkips: number; demandCooldownMs: number };
  prepared: number;
  tracked: number;
  trackedByProposal: { spill: number; skip: number };
  proposals: { spill: number; skip: number; spillBytes: number; skipBytes: number; reasons: Record<SpillExplorationReason, number> };
  observations: SpillShadowCalibrationMetrics['observations'];
  byReason: Record<SpillExplorationReason, SpillShadowReasonOutcome>;
  learning: SpillShadowCalibrationMetrics['learning'] & { excludedNotSelected: number };
  guard: {
    demandSignals: number;
    unconfirmedSkips: { cold: number; repeat: number };
    cooldownRemainingMs: { cold: number; repeat: number };
    explorationAdmits: number;
    explorationFinished: number;
    pendingExplorations: number;
    peakPendingExplorations: number;
    rateWindowAdmits: number;
  };
  costs: SpillShadowCalibrationCosts;
}

/** Bounded, aggregate shadow evidence. No keys, values, or per-entry forecasts are exposed. */
export interface SpillAdmissionShadowMetrics {
  mode: 'shadow';
  policyVersion: 'reuse-cost-v0';
  observationVersion: 2;
  maxTrackedEntries: number;
  observationWindowMs: number;
  prepared: number;
  tracked: number;
  trackedByProposal: { spill: number; skip: number };
  peakTracked: number;
  pending: number;
  proposals: { spill: number; skip: number; spillBytes: number; skipBytes: number; reasons: Record<SpillShadowReason, number> };
  observations: {
    spill: { reused: number; noObservedReuseWithinWindow: number; censored: number };
    skip: { reused: number; noObservedReuseWithinWindow: number; censored: number };
  };
  censored: Record<SpillShadowCensorReason, number>;
  byReason: Record<SpillShadowReason, SpillShadowReasonOutcome>;
  /** Present only when calibration was explicitly requested. */
  calibration?: SpillShadowCalibrationMetrics;
  /** Present only for explicitly requested diagnostic exploration; never controls writes. */
  exploration?: SpillShadowExplorationMetrics;
  writes: { stored: number; obsolete: number; failed: number; dropped: number };
  costs: {
    /** Rolling sampled wall times, not exclusive CPU or hypothetical request savings. */
    preparationMeanMs: number | null;
    physicalSaveMeanMs: number | null;
    queueWaitMeanMs: number | null;
    diskLoadMeanMs: number | null;
    redisSingleReadMeanMs: number | null;
    redisBatchReadMeanMs: number | null;
    samples: { preparation: number; physicalSave: number; diskLoad: number; redisSingleRead: number; redisBatchRead: number };
  };
  resources: {
    source: 'cgroup' | 'rss-estimate' | 'unavailable';
    usedBytes: number | null;
    limitBytes: number | null;
    sampleAgeMs: number | null;
  };
}

// ─── Metrics snapshot ────────────────────────────────────────────────────────

/**
 * Snapshot of runtime metrics for a CacheService instance.
 * Returned by `CacheService.metrics()` and passed to the `onMetrics` callback.
 * Convert to Prometheus text with `CacheService.toPrometheusText(metrics)`.
 */
export interface CacheMetrics {
  /** Configured namespace (empty string = no namespace) */
  namespace: string;
  /** Milliseconds since the CacheService instance was constructed */
  uptimeMs:  number;

  gets: {
    total:             number;
    l1Hits:            number;
    /** Fraction of gets served from L1 RAM cache (0–1) */
    l1HitRate:         number;
    diskHits:          number;
    /** Fraction of gets served from L1.5 disk tier (0–1) */
    diskHitRate:       number;
    l2Hits:            number;
    /** Fraction of gets served from L2 Redis (0–1) */
    l2HitRate:         number;
    /** fetchFn calls (cache misses that fell through to the DB) */
    fetches:           number;
    /** Fraction of gets that called fetchFn (0–1) */
    fetchRate:         number;
    /** Concurrent get() calls deduplicated by the stampede guard */
    stampedePrevented: number;
  };

  sets:          { total: number };
  deletes:       { total: number };
  revalidations: { total: number };

  /** Rate-limit / singleton diagnostics */
  counters: {
    /** Times `increment()` hit a Redis error (fail-open by default, or fail-closed re-throw). */
    errors: number;
    /** Times a later `create(ns)` call passed options diverging from the live singleton. */
    singletonDivergences: number;
  };

  bloom: {
    /** Total bloom-filter checks (get() calls that passed prefix filter) */
    checksTotal:       number;
    /**
     * Times the filter said "might contain" but the key was absent in L1.
     * A high rate suggests the bloom filter capacity needs increasing.
     */
    falsePositives:    number;
    /** falsePositives / checksTotal (0–1; ideal < 0.01) */
    falsePositiveRate: number;
  };

  compression: {
    entriesCompressed:   number;
    entriesUncompressed: number;
    /** Approximate bytes saved by msgpackr vs raw JSON */
    bytesSaved:          number;
  };

  /** Invalidation backplane statistics */
  backplane: {
    enabled:  boolean;
    mode:     'pubsub' | 'stream';
    /** Invalidation messages published to other instances */
    sent:     number;
    /** Invalidation messages received from other instances */
    received: number;
    /** Own messages silently skipped (prevents double-eviction) */
    skipped:  number;
    /** Stream entries received (when backplaneMode is 'stream') */
    streamEntriesReceived?: number;
    /** Replayed invalidations after network reconnect */
    streamReplays?: number;
    /** Stream trim gaps detected (where consumer fell behind oldest entry) */
    streamGaps?: number;
  };

  /** L2 Redis circuit breaker state */
  l2CircuitBreaker: {
    /** `'closed'` = normal; `'open'` = Redis paused; `'half_open'` = probing recovery */
    state: 'closed' | 'open' | 'half_open';
  };

  /** OOM guard statistics */
  oom: {
    enabled:         boolean;
    /** Number of emergency L1 eviction rounds triggered */
    evictions:       number;
    /** Timestamp of the most recent OOM eviction, or null */
    lastTriggeredAt: number | null;
  };

  /** Remote snapshot statistics — present when remoteSnapshot is configured */
  remoteSnapshot?: {
    enabled: boolean;
    uploads: number;
    downloads: number;
    errors: number;
    lastUploadedAt: number | null;
    lastDownloadedAt: number | null;
  };

  /** Cross-region invalidation relay statistics — present when crossRegion is configured */
  crossRegion?: {
    enabled: boolean;
    currentRegion: string;
    sent: number;
    received: number;
    deduplicated: number;
    errors: number;
  };

  /** Auto-pipelining statistics — present when autoPipeline is enabled */
  pipelining?: {
    batchesDispatched: number;
    operationsBatched: number;
    pendingQueueSize: number;
  };

  l1:   { entries: number; sizeBytes: number; maxBytes: number };
  disk: {
    files: number;
    sizeKB: number;
    maxKB: number;
    disabled: boolean;
    /** Present only for opt-in spill shadow diagnostics; never an enforced policy. */
    admissionShadow?: SpillAdmissionShadowMetrics;
    /** Present only for the explicit verified-spill experiment; default is absent. */
    verifiedSpillExperiment?: VerifiedSpillGateSnapshot & { candidate: 'all' | 'repeat-only'; candidateFiltered: number };
    latencyWatchdog?: {
      bypassActive: boolean;
      bypassStage: 0 | 1 | 2 | 3;
      diskP95Ms: number;
      redisP95Ms: number;
      redisDampened: boolean;
      bypassedTotal: number;
    };
    pruning?: {
      active: boolean;
      pruneRounds: number;
      entriesPruned: number;
      spillsShedTotal: number;
      hostVolumeLowSpacePauses: number;
    };
  };

  /** Adaptive TTL statistics — present only when `adaptiveTtl` is enabled */
  adaptiveTtl?: {
    enabled: true;
    /** Number of unique keys currently tracked in the latency ring buffers */
    trackedKeys: number;
    /**
     * Top-20 slowest keys by p95 fetch latency, sorted descending.
     * Keys are shown without the instance namespace prefix.
     * Only keys with ≥ 5 recorded samples appear here.
     */
    slowestKeys: Array<{ key: string; p95Ms: number; adaptedTtlSec: number }>;
  };
}

/**
 * Result returned by cache.health()
 *
 * NOTE: Intended strictly for Kubernetes Readiness probes (/ready).
 * Do NOT hook into Liveness probes (/healthz), as degraded caches should shed ingress
 * traffic while keeping the container alive to heal local storage and drain in-flight tasks.
 */
export interface CacheHealthStatus {
  healthy: boolean;
  degraded: boolean;
  reasons: string[];
  details?: Record<string, unknown>;
}

// ─── Configuration ───────────────────────────────────────────────────────────

/** Per-category memory limits for L1 */
export interface CategoryLimit {
  maxEntries: number;
  maxSizeBytes: number;
}

/**
 * Supported opinionated pre-configurations for CacheService.preset()
 */
export type CachePresetType = 'nextjs' | 'microservice' | 'serverless' | 'enterprise-hardened';

/**
 * Options accepted by CacheService.create()
 *
 * All fields are optional — sensible defaults are used when omitted.
 */
export interface CacheOptions {
  /**
   * Plug in your own logger (pino, winston, bunyan, …).
   * Defaults to a minimal console logger that only prints warn/error.
   */
  logger?: ILogger;

  // ── L1 (in-memory) ────────────────────────────────────────────────────────
  /** Max total bytes held in L1 RAM cache. Default: 200 MB */
  l1MaxBytes?: number;
  /** Max total entries in L1. Default: 2000 */
  l1MaxEntries?: number;
  /**
   * Fraction of `l1MaxEntries` / `l1MaxBytes` at which proactive eviction fires
   * before the hard limit is reached. Range: 0–1. Default: 0.9.
   * Lower (e.g. 0.8) reduces GC pressure at the cost of slightly more eviction work.
   */
  l1EvictionWatermark?: number;
  /**
   * Per-category limits keyed by the key prefix (e.g. `'org:'`).
   * Merged over the built-in defaults.
   */
  categoryLimits?: Record<string, CategoryLimit>;
  /**
   * Key prefixes that are never written to disk snapshots or the disk tier.
   * Default: ['auth:', 'session:', 'mfa:', 'rate_limit:']
   */
  forbiddenSnapshotPrefixes?: string[];
  /**
   * L1 cache admission and eviction policy:
   *  - `'wtinylfu'`: Window TinyLFU admission policy (popularized by Caffeine) providing
   *                 mathematical scan resistance and burst recency absorption.
   *  - `'adaptive'`: Adaptive LFU x LRU x priority reservoir sampling.
   * Default: `'adaptive'`; all built-in presets explicitly select `'wtinylfu'`.
   */
  l1AdmissionPolicy?: 'wtinylfu' | 'adaptive';

  // ── L1.5 (disk tier) ────────────────────────────────────────────────────
  /** Directory used for L1.5 disk-spill files. Default: os.tmpdir()/tricache-disk */
  diskCacheDir?: string;
  /** Max total bytes for the disk tier. Default: 500 MB */
  diskMaxBytes?: number;
  /** Max bytes for a single disk entry. Default: 10 MB */
  diskEntryMaxBytes?: number;
  /**
   * Maximum concurrent asynchronous filesystem writes permitted in-flight for disk spills.
   * Protects against libuv threadpool (UV_THREADPOOL_SIZE=4) saturation during cloud I/O throttling.
   * Default: Math.min(4, Math.max(1, Math.floor(os.availableParallelism() / 4)))
   */
  diskMaxConcurrentWrites?: number;
  /**
   * Maximum queued spill writes awaiting execution before shedding kicks in.
   * Once pending writes hit this limit, incoming spills are dropped without touching libuv.
   * Default: 512
   */
  diskMaxPendingWrites?: number;
  /**
   * Maximum time permitted for an individual write before timing out and tripping backpressure.
   * Default: 500 ms
   */
  diskWriteTimeoutMs?: number;
  /**
   * Number of consecutive slow or failed disk writes before tripping the disk circuit breaker to OPEN.
   * Default: 5
   */
  diskCircuitBreakerThreshold?: number;
  /**
   * Cooldown time in ms before transitioning the disk circuit breaker from OPEN to HALF-OPEN for canary probing.
   * Default: 5000 ms
   */
  diskCircuitBreakerCooldownMs?: number;
  /**
   * Opt-in cost/reuse diagnostics for spill admission. Default: false.
   * Records bounded proposals and actual validated disk reuse; never skips a write.
   * Adds measurement overhead. Not supported when disk is disabled.
   */
  spillAdmissionShadow?: boolean | SpillAdmissionShadowOptions;
  /**
   * EXPERIMENTAL: verify a live Redis fallback before omitting eligible disk spills.
   * Redis loss after verification can turn an otherwise disk hit into an origin fetch.
   * Default: false. Requires enabled disk and read-write Redis; encryption is unsupported.
   */
  verifiedSpillExperiment?: boolean;
  /** EXPERIMENTAL candidate filter: only probe entries observed at least twice in L1. Default: 'all'. */
  verifiedSpillCandidate?: 'all' | 'repeat-only';
  /**
   * Enable dynamic tier latency watchdog.
   * Compares disk read latency against Redis and automatically sheds traffic to Redis when disk slows down.
   * Default: true
   */
  diskLatencyWatchdog?: boolean;
  /**
   * Ratio of disk p95 latency to Redis p95 latency required to trip bypass.
   * Default: 1.5
   */
  diskLatencyBypassRatio?: number;
  /**
   * Minimum disk p95 latency floor in ms before bypass can be considered.
   * Default: 10 ms
   */
  diskLatencyBypassMinMs?: number;
  /**
   * Cooldown time in ms before probing canary during Stage 3 bypass.
   * Subject to ±30% anti-synchronicity jitter.
   * Default: 30_000 ms
   */
  diskLatencyBypassCooldownMs?: number;
  /**
   * When true, cache.health().healthy returns false when degraded, causing
   * Kubernetes readiness probes to fail and route traffic away from this pod.
   * Default: false (graceful local degradation without failing readiness)
   */
  failReadinessOnDegraded?: boolean;

  // ── L2 (Redis) ────────────────────────────────────────────────────────────
  /**
   * Redis/Valkey hostname (no `redis://` prefix).
   * Falls back to the `REDIS_HOST` environment variable.
   * When neither is provided, L2 is disabled.
   */
  redisHost?: string;
  /** Redis port. Default: 6379 */
  redisPort?: number;
  /**
   * Strict per-command timeout for Redis operations.
   * When expired, triggers connection reset / socket destruction to prevent RESP multiplexing desync.
   * Default: 2500 ms
   */
  redisCommandTimeoutMs?: number;
  /**
   * Coalesce Redis operations executed within the identical synchronous tick into a single pipeline round-trip via queueMicrotask.
   * Eliminates syscall and network overhead under heavy concurrent traffic with 0ms event-loop delay.
   * Default: false
   */
  autoPipeline?: boolean;
  /**
   * Maximum batch size for auto-pipelined Redis requests before forcing an immediate dispatch.
   * Default: 100
   */
  maxPipelineBatchSize?: number;
  /**
   * Clock skew tolerance window in milliseconds across cluster nodes / containers.
   * Allows timestamps within this tolerance ahead of the local clock to prevent premature eviction anomalies.
   * Default: 250 ms
   */
  clockSkewToleranceMs?: number;
  /**
   * Whether to enable TLS for the Redis connection. Default: true in production,
   * false otherwise.
   */
  redisTls?: boolean;
  /**
   * Redis wire protocol version (RESP2 or RESP3).
   * Defaults to 3 in ioredis v6+. Set to 2 for legacy proxies or servers without RESP3 support.
   */
  redisProtocol?: 2 | 3;
  /**
   * Set to `true` to disable L2 Redis entirely (e.g. when running single-process
   * services that don't need distributed caching). Default: false in production,
   * true in development.
   */
  disableRedis?: boolean;

  /**
   * Pre-existing or custom Redis client or driver adapter (e.g. `NodeRedisAdapter` wrapping
   * `@redis/client`, or a pre-configured `ioredis` instance).
   * When supplied, TriCache bypasses internal connection construction and uses this client directly.
   */
  redisClient?: IRedisDriver | any;

  /**
   * Dedicated subscriber client for Redis Pub/Sub invalidation backplane.
   * If omitted and `redisClient` supports `.duplicate()`, TriCache will duplicate `redisClient`.
   */
  redisSubClient?: IRedisDriver | any;

  // ── Encryption ────────────────────────────────────────────────────────────
  /**
   * Base64-encoded 32-byte AES-256-GCM key for encrypting L2 (Redis) values and
   * disk-tier files at rest. Falls back to `CACHE_ENCRYPTION_KEY` env var.
   * If not provided in production, a warning is logged and data is stored plaintext.
   */
  encryptionKey?: string;
  /**
   * Encryption algorithm used for L2 (Redis) values and disk-tier files.
   * - `'aes-256-gcm'` — default. 32-byte key. Authenticated encryption (AEAD).
   * - `'aes-128-gcm'` — 16-byte key. ~10% faster on non-AES-NI hardware. AEAD.
   * - `'xor'`         — XOR obfuscation ONLY. NOT cryptographic security.
   *                     Any key length (minimum 16 bytes recommended).
   *                     Use for dev environments or non-sensitive data only.
   * Default: `'aes-256-gcm'`
   */
  encryptionMode?: 'aes-256-gcm' | 'aes-128-gcm' | 'aes-128-ctr' | 'xor';
  /**
   * Fallback encryption key for zero-downtime key rotation.
   * On every read, tricache tries the current `encryptionKey` first.
   * If decryption fails (wrong key), it retries with `previousEncryptionKey`.
   * All writes always use the current `encryptionKey`.
   * Remove this field once you are confident all data has been re-encrypted.
   */
  previousEncryptionKey?: string;
  /** Encryption mode that was used with `previousEncryptionKey`. Defaults to `encryptionMode`. */
  previousEncryptionMode?: 'aes-256-gcm' | 'aes-128-gcm' | 'aes-128-ctr' | 'xor';
  /**
   * Fail closed when `encryptionKey` is present but INVALID (wrong length for the
   * selected `encryptionMode`, or empty). Default: `false` — tricache logs an error
   * and continues with at-rest encryption DISABLED (fail-open, backward compatible).
   * Set to `true` for deployments where serving plaintext at rest is unacceptable:
   * the constructor then throws instead of silently downgrading security.
   * Has no effect when no key is configured at all (encryption stays off, by design).
   */
  strictKeyValidation?: boolean;

  // ── Serialization & Codec (msgpackr) ────────────────────────────────────
  /**
   * Whether to call `.toJSON()` when serializing objects into binary cache buffers.
   * - `true` (default): Honors `.toJSON()`, matching standard JSON serialization conventions.
   * - `false`: Preserves the object's own internal properties (msgpackr 2.1.0+ durable state feature),
   *   avoiding accidental API response projections on cached domain entities.
   */
  serializeToJSON?: boolean;

  // ── Compression ──────────────────────────────────────────────────────────
  /**
   * Compression algorithm for L2 (Redis) strings and disk-tier binary blobs.
   * - `'zstd'` (default) — Facebook Zstandard (via WebAssembly) for ultra-high throughput and ~96% ratio.
   * - `'lz4'` — Ultra-fast compression/decompression for high-throughput, latency-critical workloads.
   * - `'brotli'` — High compression ratio for JSON / text payloads.
   * - `'gzip'` — Standard Deflate/Gzip compression.
   * - `'none'` — disable compression.
   * Default: `'zstd'`.
   */
  compression?: CompressionAlgorithm;

  /**
   * Custom compression engine plugin. When provided, overrides the built-in algorithms
   * and delegates compression/decompression to this provider.
   */
  customCompressor?: CustomCompressor;

  /**
   * Minimum payload size in bytes before compression is applied.
   * Payloads smaller than this threshold remain uncompressed to avoid compression overhead.
   * Default: `1024` (1 KB).
   */
  compressionThresholdBytes?: number;

  // ── Snapshot ────────────────────────────────────────────────────────────
  /**
   * Path where the cold-start snapshot is written on SIGTERM/SIGINT and loaded
   * on startup. Default: os.tmpdir()/tricache-snapshot.msgpack
   */
  snapshotPath?: string;
  /**
   * Max age (ms) of a snapshot file before it is rejected. Default: 2 hours
   */
  snapshotMaxAgeMs?: number;
  /**
   * Optional remote blob storage snapshot configuration for stateless containers (S3, GCS, R2, HTTP).
   * Enables persisting and hydrating L1 RAM cache snapshots across Kubernetes / container deployments.
   */
  remoteSnapshot?: RemoteSnapshotOptions;

  /**
   * Optional namespace prefix for all cache keys.
   *
   * When set, every key is transparently stored as `${namespace}:${key}` in
   * L1, L1.5 (disk), and L2 (Redis). This enables:
   *  - **Multi-tenant isolation**: `CacheService.create({ namespace: 'org_abc' })`
   *    — tenants sharing the same Redis instance or disk dir are fully isolated.
   *  - **Environment separation**: `CacheService.create({ namespace: 'staging' })`
   *  - **Service-level scoping**: microservices sharing one Redis without key collisions.
   *
   * Consumers never see the prefix — `get('user:1')` behaves identically
   * whether namespaced or not. Glob deletes (`delete('user:*')`) automatically
   * scope to the namespace.
   *
   * The process-level singleton, disk cache directory, and cold-start snapshot
   * path are all scoped per namespace, so two `CacheService.create()` calls
   * with different namespaces return completely independent instances.
   *
   * Default: `''` (no prefix)
   */
  namespace?: string;

  /**
   * Seconds to extend a stale SWR entry's life when background revalidation fails.
   * Without this, a failed revalidation leaves the entry stale until its hard TTL
   * expires, after which the next caller blocks. With `staleIfError`, tricache bumps
   * the expiry by this many seconds on every failed revalidation, keeping the stale
   * value available while the underlying service is degraded.
   * Default: `0` (disabled — entry expires normally on revalidation failure).
   */
  staleIfError?: number;

  /**
   * Called after every L1 eviction. Receives the raw (namespaced) key and the reason.
   * Useful for diagnosing cache pressure and tuning `categoryLimits`.
   */
  onEviction?: (key: string, reason: EvictionReason) => void;

  /**
   * Human-readable name for this CacheService instance. Added as an `instance` label
   * to all Prometheus metrics emitted by `CacheService.toPrometheusText()`.
   * Required when multiple CacheService instances share a process — without it,
   * metric names from different instances collide.
   * Default: `''` (no label).
   */
  instanceName?: string;

  /**
   * Controls whether writes are propagated to L2 (Redis).
   * - `'read-write'` (default): read from and write to L2.
   * - `'read-only'`:  read from L2 but never write, delete, or expire keys in Redis.
   *   Use for shared read replicas or external Redis clusters you do not own.
   */
  l2WriteMode?: 'read-write' | 'read-only';

  // ── Invalidation backplane (Redis Pub/Sub) ──────────────────────────────
  /**
   * Enable Redis Pub/Sub invalidation backplane so every running instance
   * evicts a key from its L1 when any peer calls `set()` or `delete()`.
   *
   * Gives you sub-microsecond in-process cache speed with cluster-wide
   * consistency across all your app servers.
   *
   * Default: `true` (auto-activates when Redis is available).
   * Set to `false` for single-process services or eventual-consistency scenarios.
   */
  invalidationBackplane?: boolean;

  /**
   * Enable Redis 7+ Sharded Pub/Sub (`SPUBLISH` / `SSUBSCRIBE`) when connected to
   * a Redis Cluster (`redisClusterNodes`). Scopes pub/sub message routing strictly
   * to the cluster shard handling the key slot, reducing inter-node cluster bus gossip.
   *
   * Default: `false` (standard cluster PUBLISH / SUBSCRIBE).
   */
  useShardedPubSub?: boolean;

  /**
   * If true, await backplane invalidation broadcasts during delete(), set(),
   * clear(), and invalidateTag() operations rather than firing them in the background.
   * Guarantees that remote cluster nodes receive the invalidation before the
   * operation resolves to the caller.
   *
   * Default: `false` (asynchronous fire-and-forget for minimal caller latency).
   */
  awaitInvalidationBackplane?: boolean;

  /**
   * If `true`, `cache.lock()` operations fail closed (throw an Error) if Redis
   * encounters a connection or runtime error during lock acquisition, preventing
   * split-brain concurrent execution across multiple cluster nodes.
   *
   * Default: `false` (falls back to local in-process mutex with a debug log).
   */
  lockFailClosed?: boolean;

  // ── Multi-Region / Cross-Cluster Invalidation Relay ─────────────────────
  /**
   * Optional cross-region invalidation relay configuration for geo-distributed deployments.
   * Synchronizes `delete()` and `invalidateTag()` events across separate regional Redis clusters
   * (e.g. `us-east-1` and `eu-central-1`) via HTTP mesh or custom message brokers (SNS, SQS, EventBridge)
   * with automatic origin deduplication to prevent invalidation loops.
   */
  crossRegion?: CrossRegionRelayOptions;

  // ── OOM protection ──────────────────────────────────────────────────────
  /**
   * Enable the GC-aware OOM guard. When heap utilisation crosses
   * `oomHeapThreshold`, a fraction of the coldest L1 entries are
   * emergency-evicted to L1.5 disk, preventing Node.js OOM crashes inside
   * Docker/Kubernetes containers with tight memory limits.
   *
   * Default: `true`
   */
  oomProtection?: boolean;
  /**
   * Heap-used / heap-total ratio that triggers emergency eviction.
   * Default: `0.85` (85 %)
   */
  oomHeapThreshold?: number;
  /** Milliseconds between heap-pressure checks. Default: 10 000 ms (10 s) */
  oomCheckIntervalMs?: number;
  /** Fraction of L1 entries to evict per OOM round. Default: `0.20` (20 %) */
  oomEvictPercent?: number;

  // ── Metrics / observability ─────────────────────────────────────────────
  /**
   * Callback invoked periodically with a `CacheMetrics` snapshot.
   * Wire up to OpenTelemetry, Prometheus push gateway, Datadog, etc.
   *
   * @example
   * onMetrics: (m) => statsd.gauge('cache.l1_hit_rate', m.gets.l1HitRate)
   */
  onMetrics?: (metrics: CacheMetrics) => void;
  /** How often the `onMetrics` callback fires (ms). Default: 60 000 ms */
  metricsIntervalMs?: number;

  /**
   * Enable local IPC telemetry server (Unix domain socket on POSIX, Windows Named Pipe on win32)
   * allowing external monitors like `tricache top` to inspect this instance.
   * Default: `false`.
   */
  enableIpc?: boolean;
  /**
   * Custom socket path or Windows named pipe path for the IPC telemetry server.
   * Default: `/tmp/tricache-<pid>.sock` (POSIX) or `\\.\pipe\tricache-<pid>` (Windows).
   */
  ipcSocketPath?: string;

  /**
   * OpenTelemetry-compatible tracer. When provided, `get()`, `set()`, and
   * `delete()` are each wrapped in a span with attributes:
   * - `cache.hit`         — `'l1' | 'disk' | 'l2' | 'miss'`
   * - `cache.key_prefix`  — first path segment of the key (e.g. `'user'`)
   *
   * Pass your existing `@opentelemetry/api` Tracer directly — no extra
   * dependency required; the interface is structurally compatible.
   *
   * @example
   * import { trace } from '@opentelemetry/api';
   * tracer: trace.getTracer('tricache')
   */
  tracer?: ICacheTracer;

  // ── TTL jitter ─────────────────────────────────────────────────────────────
  /**
   * Randomise every stored TTL by ± `ttlJitterFactor × ttl` seconds.
   * Prevents thundering-herd cache stampedes when thousands of entries share
   * the same TTL and expire simultaneously.
   *
   * A factor of `0.15` spreads a 300 s TTL uniformly over [255 s, 345 s].
   * Default: `0` (disabled — TTLs are stored exactly as given).
   */
  ttlJitterFactor?: number;

  // ── L2 circuit breaker ─────────────────────────────────────────────────────
  /**
   * Default TTL in seconds for `null` or `undefined` results from `fetchFn`.
   * Caches negative results so a non-existent key (deleted user, bad ID) does not
   * hit the DB on every request. Can be overridden per-call via `get(..., { notFoundTtl }).
   * Default: `0` (disabled — null/undefined uses the normal TTL).
   */
  notFoundTtl?: number;

  /**
   * Number of consecutive Redis errors before the circuit opens (stops
   * attempting Redis until the cooldown elapses).
   * Default: `5`.
   */
  l2CircuitBreakerThreshold?: number;
  /**
   * Milliseconds the circuit stays open before transitioning to half-open
   * (allows a single probe request to test recovery).
   * Default: `30 000` ms (30 s).
   */
  l2CircuitBreakerCooldownMs?: number;
  /**
   * Redis key pattern to automatically warm L1 from at startup (e.g. `'user:*'`).
   * `cache.ready()` returns a Promise that resolves once this warm-up completes.
   * No-op when Redis is disabled or unreachable — safe to set unconditionally.
   */
  warmKeys?: string;

  /**
   * Called on every L1, disk, or L2 cache hit. Receives the caller-facing key (no
   * namespace prefix) and the tier that served it. Useful for per-route hit-rate
   * metrics without waiting for the `onMetrics` interval.
   *
   * @example
   * onHit: (key, tier) => cloudwatch.putMetricData({ key, tier })
   */
  onHit?: (key: string, tier: 'l1' | 'disk' | 'l2') => void;

  /**
   * Called on every cache miss (after L1, disk, and L2 are all exhausted).
   * Receives the caller-facing key (no namespace prefix).
   *
   * @example
   * onMiss: (key) => cloudwatch.putMetricData({ key })
   */
  onMiss?: (key: string) => void;

  /**
   * When `true`, every value returned from an L1 cache hit is recursively
   * frozen with `Object.freeze()` before being handed to the caller.
   * Any attempt to mutate the returned object throws a `TypeError` immediately,
   * catching reference-semantic corruption bugs that would otherwise silently
   * corrupt the cached entry.
   *
   * **Do not enable in production** — use `process.env.NODE_ENV !== 'production'`.
   * Deep-freezing large objects has measurable overhead per hit.
   *
   * @example
   * frozen: process.env.NODE_ENV !== 'production'
   */
  frozen?: boolean;

  // ── Adaptive TTL ──────────────────────────────────────────────────────────

  /**
   * When `true`, tricache tracks per-key fetch latency in a rolling ring buffer
   * and derives a cost-based TTL from the p95 fetch duration:
   *
   * ```
   * adaptedTtlMs = clamp(round(p95LatencyMs × adaptiveTtlMultiplier),
   *                      adaptiveTtlMin × 1000, adaptiveTtlMax × 1000)
   * ```
   *
   * The caller-supplied `ttlSeconds` is used until at least 5 samples are collected
   * for a key, then the library takes over TTL management autonomously.
   *
   * More expensive keys receive longer derived TTLs than cheaper keys, subject
   * to the configured bounds. Fetch latency does not establish data freshness:
   * choose adaptiveTtlMin/Max to match your application's stale-data tolerance.
   *
   * Default: `false`.
   */
  adaptiveTtl?: boolean;

  /**
   * Minimum TTL (seconds) the adaptive tuner will ever assign.
   * Guards against extremely fast fetches producing near-zero TTLs.
   * Default: `10`.
   */
  adaptiveTtlMin?: number;

  /**
   * Maximum TTL (seconds) the adaptive tuner will ever assign.
   * Guards against pathologically slow fetches producing indefinite caching.
   * Default: `86400` (24 hours).
   */
  adaptiveTtlMax?: number;

  /**
   * Dimensionless factor: `p95FetchLatencyMs × adaptiveTtlMultiplier = adaptedTtlMs`
   * before applying the minimum and maximum (configured in seconds).
   *
   * Intuition: a 200 ms p95 fetch with the default multiplier of 20 yields a
   * 4-second derived TTL, raised to 10 seconds by the default minimum.
   * A 2 000 ms fetch yields 40 seconds. Increase the multiplier if you want
   * the cache to absorb more upstream pressure, within your freshness bounds.
   *
   * Default: `20`.
   */
  adaptiveTtlMultiplier?: number;

  /**
   * Number of fetch duration samples kept per key in the ring buffer.
   * Larger values smooth out latency spikes but use slightly more memory
   * (~8 bytes × samples per tracked key).
   * Default: `32`.
   */
  adaptiveTtlSamples?: number;

  /**
   * Maximum number of distinct keys tracked by the adaptive TTL system.
   * When the cap is reached, the oldest-tracked key is evicted from the
   * ring-buffer store to make room for the new key.
   * Default: `5000`.
   */
  adaptiveTtlMaxKeys?: number;

  // ── Worker-thread serialization offload ────────────────────────────────────
  /**
   * When `true`, tricache spawns a pool of worker threads and offloads AES-GCM
   * encryption and decryption for large payloads to those threads, keeping the
   * V8 main event loop free for concurrent HTTP requests.
   *
   * Only takes effect when `encryptionKey` is set — plaintext payloads are never
   * serialized off-thread because `JSON.stringify/parse` is already fast.
   *
   * Default: `false`. Enable in long-running servers that write multi-megabyte
   * encrypted payloads and observe event-loop latency spikes.
   */
  workerThreads?: boolean;
  /**
   * Byte threshold above which an L2 payload is offloaded to a worker thread
   * for encryption / decryption. Payloads smaller than this are processed
   * synchronously (IPC overhead would exceed the savings).
   * Default: `131072` (128 KB).
   */
  workerThresholdBytes?: number;
  /**
   * Number of worker threads in the pool.
   * Default: `Math.min(4, os.availableParallelism())`.
   */
  workerPoolSize?: number;

  // ── Backplane staleness fence ───────────────────────────────────────────────
  /**
   * Maximum milliseconds the Redis Pub/Sub subscriber is allowed to be
   * disconnected before tricache considers its L1 entries potentially stale.
   *
   * When the subscriber reconnects after a gap longer than this value, all L1
   * entries that were written *before* the disconnect started are evicted.
   * This prevents the instance from silently serving data that peers may have
   * invalidated while the backplane connection was down.
   *
   * Set to `0` to disable the fence entirely (accept eventual-consistency drift).
   * Default: `5000` (5 seconds).
   */
  backplaneMaxStalenessMs?: number;

  // ── Disk tier ─────────────────────────────────────────────────────────────
  /**
   * Explicitly disable the L1.5 disk spill tier and cold-start snapshots.
   *
   * Tricache auto-detects common serverless / ephemeral-filesystem runtimes
   * (AWS Lambda, Google Cloud Run, Google Cloud Functions, Azure Functions,
   * Fly.io) and disables the disk tier automatically. Set this to `false` to
   * override that detection and force the disk tier on regardless of runtime.
   *
   * When disabled:
   *  - L1 evictions are dropped instead of being spilled to disk.
   *  - Cold-start snapshot persistence is skipped.
   *  - The `disk` metrics field still appears but shows zeroed counters.
   *
   * Default: `undefined` (auto-detect).
   */
  disableDisk?: boolean;

  // ── Redis Cluster / Sentinel ───────────────────────────────────────────────
  /**
   * Redis Cluster node list. When provided, tricache connects using ioredis
   * `Cluster` mode with automatic slot routing and multi-node connection
   * pooling — no external proxy required.
   *
   * Takes precedence over `redisHost`/`redisPort`.
   *
   * @example
   * redisClusterNodes: [
   *   { host: 'redis-1.internal', port: 6379 },
   *   { host: 'redis-2.internal', port: 6379 },
   *   { host: 'redis-3.internal', port: 6379 },
   * ]
   */
  redisClusterNodes?: Array<{ host: string; port: number }>;

  /**
   * Redis Sentinel configuration for high-availability setups.
   * When provided, tricache connects through Sentinel for automatic
   * primary failover — no static `redisHost` / `redisPort` needed.
   *
   * Takes precedence over `redisHost`/`redisPort` (but not over `redisClusterNodes`).
   *
   * @example
   * redisSentinel: {
   *   name: 'mymaster',
   *   sentinels: [
   *     { host: 'sentinel-1.internal', port: 26379 },
   *     { host: 'sentinel-2.internal', port: 26379 },
   *   ],
   * }
   */
  redisSentinel?: {
    /** Logical name of the monitored master. Must match the Sentinel `monitor` config. */
    name:      string;
    sentinels: Array<{ host: string; port: number }>;
  };

  /**
   * When `true`, a second `CacheService.create()` call for an already-existing
   * singleton (same namespace) whose options differ from the first call throws
   * instead of silently returning the existing instance. Use in codebases where
   * multiple init points could pass conflicting configuration (e.g. different
   * Redis credentials or TTLs) and you want that class of bug to fail loudly.
   *
   * Default: `false` (warn once, return existing instance).
   */
  strictSingleton?: boolean;

  /**
   * `cache.increment()` distributed-rate-limit behaviour on a Redis error.
   *
   * Default: `false` (fail-open — on a Redis error the method returns `0`, so a
   * caller's `if (count > LIMIT) reject()` guard never rejects during an outage).
   * Set to `true` to instead re-throw the Redis error, letting the caller's limit
   * guard enforce the limit even when Redis is unavailable.
   */
  failClosed?: boolean;

  /**
   * Strategy used for tag-based cache invalidation:
   * - `'set'` (default): Traditional Redis Set tracking. Members are registered in Redis
   *   sets and deleted individually on `invalidateTag()`. Best for low-to-medium cardinality tags.
   * - `'generational'`: Generational tag versioning ($O(1)$ invalidations). Tag invalidation
   *   increments an atomic integer version counter in Redis and local memory. Entries store their
   *   creation tag versions; stale entries are detected on access and pruned with version-gated
   *   compare-and-delete. Eliminates key scans and Redis bulk deletion stalls on large datasets.
   */
  tagStrategy?: 'set' | 'generational';

  /**
   * Milliseconds before an in-memory generational tag version is re-synced from Redis.
   * Bounds maximum partition/missed-broadcast staleness when using `tagStrategy: 'generational'`.
   * Default: `5000` ms (5 seconds).
   */
  tagVersionTtlMs?: number;

  /**
   * Automatically expand hierarchical tags into their ancestor namespaces.
   * For example, tagging an entry with `'org:123:dept:456'` will also associate
   * it with `'org:123'` and `'org'`, allowing `invalidateTag('org:123')` or
   * `invalidateTag('org')` to automatically cascade down to this entry.
   *
   * Default: `false`.
   */
  hierarchicalTags?: boolean;

  /**
   * The delimiter used for splitting hierarchical tags when `hierarchicalTags` is enabled.
   * Default: `':'`.
   */
  tagHierarchyDelimiter?: string;

  /**
   * Read safety strategy for returned cached objects:
   * - `'none'` (default): Returns raw in-memory references for sub-microsecond performance (~350 ns).
   * - `'structuredClone'`: Clones values via native `structuredClone()` on L1 hits, L2 promotions,
   *   and fetch returns, preventing caller mutations from polluting the cached reference.
   *   Supported types: plain objects, arrays, Dates, Maps, Sets, TypedArrays. Functions and class
   *   prototype chains are not preserved.
   */
  cloneStrategy?: 'none' | 'structuredClone';

  /**
   * Invalidation backplane transport mode:
   * - `'pubsub'` (default): Ephemeral Redis Pub/Sub (at-most-once delivery).
   * - `'stream'`: Durable Redis Streams (XADD/XREAD) with missed-event replay on reconnect.
   */
  backplaneMode?: 'pubsub' | 'stream';

  /**
   * Maximum retained entries in the Redis invalidation stream (`MAXLEN ~ N`).
   * Default: `10000`.
   */
  backplaneStreamMaxLen?: number;

  /**
   * Blocking poll timeout in milliseconds for `XREAD BLOCK`.
   * Default: `2000` ms (2 seconds).
   */
  backplaneStreamBlockMs?: number;

  /**
   * Custom Redis Stream key name.
   * Default: `tricache:stream:{<namespace>}` (hash-tagged for Redis Cluster single-slot routing).
   */
  backplaneStreamKey?: string;

  /**
   * OpenTelemetry Meter instance for native metrics publishing.
   * Compatible with `@opentelemetry/api` Meter.
   */
  meter?: ICacheMeter;
}

/**
 * Options for tag invalidation operations (`cache.invalidateTag()` and `cache.invalidateTags()`).
 */
export interface InvalidateTagOptions {
  /**
   * When true, invalidates both the specified tag and any descendant child tags
   * in the hierarchy (e.g. invalidating 'org:123' also invalidates 'org:123:*').
   * Default: `false`.
   */
  cascade?: boolean;
}

/**
 * Options for the ergonomic `cache.wrap(key, fetchFn, options)` method.
 */
export interface WrapOptions {
  /** TTL in seconds (default: 300 s). */
  ttl?: number;
  /** Stale-While-Revalidate grace period in seconds. */
  swr?: number;
  /** Override the auto-inferred eviction priority. */
  priority?: CachePriority;
  /** Semantic tags for invalidation. */
  tags?: string[];
  /** Dependency cascade patterns (e.g. `['user:*']`). */
  dependsOn?: string[];
  /** 0–1 fraction of TTL elapsed at which a proactive background refresh is scheduled. */
  refreshAhead?: number;
  /** XFetch probabilistic early expiration factor (0.5–2.0). */
  xfetchBeta?: number;
  /** Override TTL in seconds for null/undefined fetch results (negative caching). */
  notFoundTtl?: number;
}

/**
 * Options for distributed and in-process mutual exclusion locks via `cache.lock()`.
 */
export interface LockOptions {
  /**
   * Lock auto-release TTL in seconds (default: 30 s).
   * Prevents deadlocks if the holding node crashes or is terminated.
   */
  ttl?: number;
  /**
   * Maximum time to wait to acquire the lock in milliseconds before throwing a timeout error.
   * Default: `5000` ms.
   */
  acquireTimeout?: number;
  /**
   * Polling retry interval in milliseconds when waiting for lock acquisition.
   * Default: `100` ms.
   */
  retryInterval?: number;
  /**
   * If `true`, lock acquisition will throw an error immediately if Redis encounters a
   * connection or operational error rather than falling back to an in-process mutex.
   * Overrides `CacheOptions.lockFailClosed`.
   */
  failClosedOnRedisError?: boolean;
}

/**
 * Structural typing matching OpenTelemetry Metric interfaces (`@opentelemetry/api`).
 */
export interface ICacheCounter {
  add(value: number, attributes?: Record<string, string | number | boolean>): void;
}

export type ICacheObservableCallback = (result: {
  observe(value: number, attributes?: Record<string, string | number | boolean>): void;
}) => void | Promise<void>;

export interface ICacheObservableGauge {
  addCallback(callback: ICacheObservableCallback): void;
  removeCallback(callback: ICacheObservableCallback): void;
}

export interface ICacheBatchObservableCallback {
  (observableResult: {
    observe: (metric: ICacheObservableGauge, value: number, attributes?: Record<string, string | number | boolean>) => void;
  }): void | Promise<void>;
}

export interface ICacheMeter {
  createCounter(name: string, options?: { description?: string; unit?: string }): ICacheCounter;
  createObservableGauge(name: string, options?: { description?: string; unit?: string }): ICacheObservableGauge;
  addBatchObservableCallback(callback: ICacheBatchObservableCallback, observables: ICacheObservableGauge[]): void;
  removeBatchObservableCallback?(callback: ICacheBatchObservableCallback, observables: ICacheObservableGauge[]): void;
}

/**
 * Common pipeline / transaction interface matching ioredis and adapted drivers.
 */
export interface IRedisPipeline {
  get(key: string): this;
  set(key: string, value: string, ...args: (string | number)[]): this;
  setex(key: string, seconds: number, value: string): this;
  del(...keys: string[]): this;
  expire(key: string, seconds: number): this;
  incr(key: string): this;
  sadd(key: string, ...members: string[]): this;
  smembers(key: string): this;
  hset(key: string, value: Record<string, string>): this;
  hgetall?(key: string): this;
  /** Remaining TTL in milliseconds; enables atomic value + expiry reads. */
  pttl?(key: string): this;
  eval?(script: string, numkeys: number, ...args: (string | number)[]): this;
  exec(): Promise<Array<[Error | null, any]> | null>;
}

/**
 * Pluggable contract for external Redis drivers (e.g. `@redis/client` / `node-redis`,
 * custom connection pools, or pre-configured `ioredis` instances).
 */
export interface IRedisDriver {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: (string | number)[]): Promise<unknown>;
  setex?(key: string, seconds: number, value: string): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  ping(): Promise<string>;
  pttl?(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number | boolean>;
  incr(key: string): Promise<number>;
  eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown>;
  multi(): IRedisPipeline;
  pipeline?(): IRedisPipeline;
  smembers?(key: string): Promise<string[]>;
  sadd?(key: string, ...members: string[]): Promise<number>;
  scan?(cursor: string, ...args: (string | number)[]): Promise<[string, string[]]>;
  scanStream?(options?: { match?: string; count?: number }): any;
  hset?(key: string, value: Record<string, string>): Promise<unknown>;
  hgetall?(key: string): Promise<Record<string, string>>;
  publish?(channel: string, message: string): Promise<number>;
  subscribe?(...channels: string[]): Promise<unknown>;
  unsubscribe?(...channels: string[]): Promise<unknown>;
  removeListener?(event: string, listener: (...args: any[]) => void): this | unknown;
  disconnect(): Promise<void> | void;
  quit?(): Promise<void> | void;
  duplicate?(): IRedisDriver;
  on?(event: string, listener: (...args: any[]) => void): this | unknown;
  once?(event: string, listener: (...args: any[]) => void): this | unknown;
  isOpen?: boolean;
  connect?(): Promise<unknown>;
}

/**
 * Real-time telemetry and state for the disk tier backpressure queue.
 */
export interface DiskBackpressureStats {
  activeWrites: number;
  pendingWrites: number;
  spillsDropped: number;
  circuitState: 'closed' | 'open' | 'half-open';
  lastTripTimestamp: number;
}

/**
 * Telemetry metrics and counters for Window TinyLFU cache admission.
 */
export interface WTinyLfuStats {
  capacity: number;
  size: number;
  windowSize: number;
  probationSize: number;
  protectedSize: number;
  hits: number;
  misses: number;
  hitRate: number;
  admissions: number;
  rejections: number;
  demotions: number;
  promotions: number;
}
