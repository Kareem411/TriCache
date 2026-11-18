# Benchmarks & Illustrative Cloud ROI

TriCache includes local microbenchmark runners, compression experiments, and a deterministic cost model. These serve different purposes: measured local operations are not production request benchmarks, and modeled financial results are not measured savings.

> The numerical tables below are historical examples, not current guarantees. Re-run the checked-in runners with pinned package versions and record the hardware, Node.js version, configuration, and workload before publishing new results.

---

## In-Memory Warm Read Throughput

```bash
pnpm bench
pnpm bench:compression
```

- `bench/benchmark.ts` measures standalone L1 operations and local `CacheService` paths with Redis disabled. Its main caches explicitly select the adaptive policy; these results must not be relabeled as W-TinyLFU measurements.
- `bench:compression` measures codec costs on specific payloads. Its `CacheService` set/get scenario disables Redis and disk; it is not a remote-storage throughput benchmark.
- Small L1 values can be returned without unpacking or cloning the cached value. `SmartMemoryCache.get()` still returns a fresh metadata object; this is not an allocation-free cache-read guarantee.
- Percentiles in the local runner are distributions of **batch-average operation times**, not individual HTTP-request p95/p99 latency.

The previous competitor throughput table has been withdrawn; its numbers are not baselines for the comparison suite below. See the [historical benchmark archive](https://github.com/Kareem411/TriCache/blob/main/BENCHMARKS.md) for older local results.

## Reproducible Linux Comparisons

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm bench:compare:smoke
pnpm bench:compare
```

Docker must be running. The comparison runs real HTTP/Redis/filesystem operations in fresh Linux containers, with pinned images, identical CPU/container-memory/heap ceilings, seeded request traces, and individual-request timings. The origin is a disclosed synthetic HTTP service, not a database.

Backends include TriCache RAM+Redis, RAM+tmpfs+Redis, and a two-tier control that reallocates the spill target to RAM; Bentocache; cache-manager with official Keyv stores; and node-redis client-side caching with a documented benchmark read-through wrapper. Dependencies live in a private benchmark workspace rather than TriCache's runtime dependencies.

Freshness and singleflight probes, response checksums, actual Redis command counts, process/cgroup memory, CPU, queued/service latency, and disk-drain time are retained. Smoke runs and configurations failing the selected freshness/resource contract are not eligible speed comparisons. The suite is single-replica, with immutable payloads and no SWR, compression, encryption, or library backplanes: it does not evaluate framework/fleet behavior or production ROI.

Read the [methodology and artifact guide](https://github.com/Kareem411/TriCache/blob/main/bench/compare/README.md) before interpreting results. Each run writes a new UUID directory under `bench/results/`, including exact traces, per-request samples, all trial rows, eligibility reasons, and paired differences. Incomplete trials fail the command rather than silently succeeding.

An [exploratory pressure snapshot](https://github.com/Kareem411/TriCache/blob/main/bench/results-examples/2026-11-16-pressure.md) preserves all repetitions, including regressions: spill reduced Redis commands but raised tail latency and CPU, while the expanded-RAM two-tier control made no measured Redis commands. These are historical results for a recorded fingerprint, not a production or universal-performance claim.

The [write-churn regression experiment](https://github.com/Kareem411/TriCache/blob/main/bench/results-examples/2026-11-16-churn.md) records stale-response findings, the resulting per-process invalidation fence, and repeated post-fix checks. The absence of flags in those traces is not an exhaustive correctness proof, and the spill latency/CPU regressions remain visible.

For bottleneck diagnosis, add `--cpu-profile`. This captures the warmed measurement/drain phase in `cpu-N.cpuprofile`, with sampled self/inclusive summaries. A local inspector session is used without opening a debug port. Profiled trials are explicitly excluded from speed comparisons because profiling changes CPU/memory overhead; use a separate unprofiled run to evaluate an optimization.

The [spill filesystem fast-path experiment](https://github.com/Kareem411/TriCache/blob/main/bench/results-examples/2026-11-16-spill-fastpath.md) records a small bucket-creation/staging-cleanup optimization and all unprofiled before/after trials. Median CPU and p99 improved in the tested pressure/churn traces, but individual regressions remain visible. This does not establish superiority over expanded RAM, a competitor, physical NVMe, or a production deployment.

`--spill-shadow` enables bounded cost/reuse diagnostics on the three-tier backend without changing writes. The [methodology](https://github.com/Kareem411/TriCache/blob/main/bench/compare/README.md#diagnostic-spill-admission-shadow) describes longer pressure/scan/churn runs with fixed-L1 and expanded-RAM controls, observed versus censored outcomes, and observer overhead. Shadow proposals are not actual avoided writes; these runs are excluded from adaptive-policy speed/savings comparisons. An enforcing cost-aware policy remains separate work requiring measured acceptance criteria.

The [first shadow findings](https://github.com/Kareem411/TriCache/blob/main/bench/results-examples/2026-11-16-spill-shadow.md) preserve 27 trials and 270,000 requests, including reused skip proposals, open/censored observations, scan overhead, and existing volume-space shedding. They identify a calibration opportunity, not an enforcing-policy win; the recorded prototype fingerprint and later observation-fence fix are distinguished.

Observation version 2 adds per-reason outcome matrices. `--spill-shadow-calibration` compares a bounded, conservative `cohort-cost-v1` candidate with the v0 reference on the same actual spill episodes, without changing writes or adding Redis probes. The [frozen protocol](https://github.com/Kareem411/TriCache/blob/main/bench/compare/CALIBRATION.md) defines a new-seed pressure/scan/churn/scan-to-reuse experiment. Candidate results are descriptive shadow evidence, not achieved CPU/p99/Redis savings or proof of adaptation under enforcement.

The [held-out findings](https://github.com/Kareem411/TriCache/blob/main/bench/results-examples/2026-11-16-spill-calibration.md) retain all 12 trials and 120,000 requests, including large queued/service-latency outliers, censoring, resource failures, and 178 reused candidate skip proposals in shift traces. The candidate remains non-enforcing; steady scan results do not establish workload-shift safety or production gains.

Optional `--spill-shadow-exploration` and `--spill-shadow-phase-snapshots` add selected-feedback guard diagnostics and timed, non-draining checkpoints. The [frozen protocol](https://github.com/Kareem411/TriCache/blob/main/bench/compare/EXPLORATION.md) separates audit-only oracle outcomes from training, specifies exploration/uncertainty caps, and preserves in-flight work across dispatch boundaries. Actual spill still occurs and workload labels never enter the model; these diagnostics are not an enforcing-policy or performance simulation.

The [v2 findings](https://github.com/Kareem411/TriCache/blob/main/bench/results-examples/2026-11-17-spill-exploration.md) retain 120,000 requests, 21 checkpoints, selected-learning exclusions, and conservative retention costs. Lower reuse-bearing cohort-skip counts occurred alongside fewer proposed skips, with residual shift risk; actual enforcement and its performance remain untested.

---

## Tier Latency Hierarchy

The tiers have different cost characteristics, not fixed latency bounds:

```
L1 RAM          → local lookup, admission, and optional read cloning
L1.5 spill      → filesystem lookup, decoding, and optional crypto/compression
L2 Redis        → commands, network latency, and optional crypto/compression
Origin DB/API   → application-specific computation and I/O
```

`/dev/shm` files remain charged to container memory. Disk reads and SQLite operations are synchronous; deferred writes and a latency watchdog do not guarantee an unblocked event loop. Compare total container memory and CPU budgets, not just the L1 packed-byte limit.

---

## Cloud ROI & Adversarial Simulation

`bench/cloud-roi-simulation.ts` is a seeded **Set-based model**, not an execution of TriCache, Redis, or a filesystem. It uses a Zipfian key distribution ($N = 10,000$, skew $s = 0.99$, 100,000 requests, 15% novel cold-tail reads, 5% writes, and assumed 2KB payloads).

The model assumes fixed tier latencies, FIFO-like local eviction, 1,500 L1 entries, and 4,000 spill entries. It does not simulate TTLs, concurrent singleflight, SWR, W-TinyLFU, invalidation traffic, serialization, compression, watchdogs, or additional application CPU/memory costs. A deterministic seed makes the model reproducible; it does not remove these assumptions.

Run the simulation locally:

```bash
pnpm bench:roi
```

### 1. Modeled Tier Distribution & Command Counts

![Illustrative modeled tier distribution](/docs/Redis_performance_metrics_compar…_20260910193847.jpeg)

::: details Throughput & Tier Distribution Data
```
+--------------------------+---------------------+---------------------+
| Metric                   | Single-Tier Model   | Three-Tier Model    |
+--------------------------+---------------------+---------------------+
| L1 RAM Hits              | 0 (0.0%)            | 48,455 (48.5%)      |
| L1.5 /dev/shm Disk Hits  | 0 (0.0%)            | 14,004 (14.0%)      |
| L2 Redis Hits            | 72,901 (72.9%)      | 10,442 (10.4%)      |
| DB Misses (fetchFn)      | 22,082 (22.1%)      | 22,082 (22.1%)      |
| Total Redis Commands     | 122,082             | 59,623              |
| Redis Command Reduction  | Baseline (0.0%)     | -51.2%              |
+--------------------------+---------------------+---------------------+
```
:::

### 2. Assumed Latency Distributions

![Illustrative assumed latency distribution](/docs/Redis_and_TriCache_performance_c…_20260910194005.jpeg)

::: details Percentile Compression Data
```
+--------------------------+---------------------+---------------------+
| Percentile               | Single-Tier Model   | Three-Tier Model    |
+--------------------------+---------------------+---------------------+
| p50 (Median)             | 1.50 ms             | 0.08 ms (18.7x)     |
| p95                      | 51.50 ms            | 50.00 ms            |
| p99                      | 51.50 ms            | 50.00 ms            |
+--------------------------+---------------------+---------------------+
```
:::

### 3. Illustrative AWS Costs (100M req/day)

The calculation **assumes** that three `r6g.xlarge` nodes can be replaced by two `r6g.large` nodes. This downsizing is not derived from a capacity test. The instance rates and transfer charges are illustrative assumptions, not current pricing guidance; added pod RAM/CPU, tmpfs usage, and operational costs are excluded.

![Illustrative costs with assumed Redis downsizing](/docs/Cloud_infrastructure_cost_compar…_20260910194142.jpeg)

::: details Financial Savings Breakdown
```
+-------------------------------------+------------------+------------------+
| Cloud Infrastructure Line Item      | 1-Tier Model     | 3-Tier Model     |
+-------------------------------------+------------------+------------------+
| AWS ElastiCache Cluster Instance    | 3x r6g.xlarge    | 2x r6g.large     |
| ElastiCache Annual Instance Cost    | $10,459.44       | $3,486.48        |
| Monthly VPC Inter-AZ Bandwidth      | 5,722 GB/mo      | 2,148 GB/mo      |
| Annual AWS VPC Data Transfer Cost   | $686.65          | $257.77          |
+-------------------------------------+------------------+------------------+
| TOTAL ANNUAL CLOUD INFRASTRUCTURE   | $11,146.09       | $3,744.25        |
+-------------------------------------+------------------+------------------+
| MODELED ANNUAL SAVINGS (ASSUMED)    | ->               | $7,401.83        |
+-------------------------------------+------------------+------------------+
```
:::

### Model Takeaway
Under the chosen assumptions, local tiers avoid **51.2% of modeled Redis commands** and the assumed cluster downsizing yields **$7,401.83/year** in modeled savings. Database-miss counts are unchanged; modeled p95/p99 change only from 51.5ms to 50ms. These results do not establish production savings, stampede protection, feasible downsizing, or an advantage over an existing two-tier cache.

Before making deployment claims, compare TriCache with and without spill, plus other memory/Redis caches, using equal resource and freshness budgets. Measure individual request latency, container memory, CPU, all Redis commands, and correctness during cold starts, pressure, and failures. Report regressions as well as improvements.

---

## Granular Micro-Benchmarks

The following are historical local samples. They have not been remeasured for the current implementation and do not establish allocation counts or production performance.

### 1. Bloom Filter Probe Cost
The WASM Bloom filter is $O(k=7)$ per probe. Definite misses abort without accessing the V8 Map:

| Operation | Throughput | Latency | Notes |
|:---|:---|:---|:---|
| Definite miss (never set) | **5,360,000 ops/s** | **187 ns** | 7 hash rounds $\rightarrow$ bit check $\rightarrow$ return null |
| Hit path (confirmed present) | **3,220,000 ops/s** | **310 ns** | 7 hash rounds $\rightarrow$ Map.get $\rightarrow$ return cached entry |

### 2. Serialization Throughput (`msgpackr` 2.1.0)

| Payload Size | Throughput | Latency |
|:---|:---|:---|
| 128 B | 827,700 ops/s | 1.21 µs |
| 256 B | 706,200 ops/s | 1.42 µs |
| 512 B | 625,800 ops/s | 1.60 µs |
| 1,024 B (1 KB) | 472,300 ops/s | 2.12 µs |
| 4,096 B (4 KB) | 228,600 ops/s | 4.37 µs |

### 3. Cryptographic Ciphers & Obfuscation (L2 Redis & Disk)

| Mode | Payload Size | Encrypt Latency | Decrypt Latency | Throughput |
|:---|:---|:---|:---|:---|
| **AES-256-GCM** | 64 B | 7.12 µs | 6.43 µs | 155,500 ops/s |
| **AES-256-GCM** | 4 KB | 17.12 µs | 20.84 µs | 58,400 ops/s |
| **AES-128-GCM** | 64 B | 6.72 µs | 5.78 µs | 173,000 ops/s |
| **AES-128-CTR** | 64 B | 5.32 µs | 5.08 µs | 196,900 ops/s |
| **XOR Obfuscation** | 64 B (32-bit CPU path) | 0.41 µs (412 ns) | 0.47 µs (476 ns) | **2,430,000 ops/s** |

### 4. L1 Memory Iteration (500 live entries)

| Method | Throughput | Latency | Notes |
|:---|:---|:---|:---|
| `cache.keys()` | 26,600 ops/s | 37.53 µs | No `[key, entry]` tuple allocation |
| `cache.values()` | 35,500 ops/s | 28.19 µs | Direct `yield*` delegation |
| `cache.entries()` | 24,000 ops/s | 41.73 µs | Stripped namespace keys |
| `cache.scan(fn)` | **210,000 ops/s** | **4.76 µs** | Callback-based L1 scan |

### 5. Transparent Compression Engines (Redis & Disk Tier)

TriCache defaults to WebAssembly Zstandard (`zstd`) for payloads exceeding 1 KB (`compressionThresholdBytes: 1024`), unless a preset overrides it. The historical 102 KB JSON catalog sample below is highly compressible; its reduction ratio and CPU costs must not be generalized to all payloads above the threshold.

| Algorithm | Stored Size | Reduction | Compression Speed | Compression Latency | Decompression Speed |
|:---|:---:|:---:|:---:|:---:|:---:|
| **`zstd` (WASM Default)** | **4,762 B** | **-95.4%** | **5,512 ops/s** | **181.4 µs** | **5,315 ops/s** |
| `lz4` | 10,906 B | -89.6% | 4,247 ops/s | 235.5 µs | 2,704 ops/s |
| `brotli` | 4,471 B | -95.7% | 2,180 ops/s | 458.8 µs | 6,522 ops/s |
| `gzip` | 5,272 B | -95.0% | 1,365 ops/s | 732.8 µs | 6,749 ops/s |
