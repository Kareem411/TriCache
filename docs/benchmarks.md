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

For a qualitative scorecard and the scope-limited interpretation of the historical competitor run, see [When to choose TriCache — competitive assessment](./when-to-choose.md#competitive-assessment-november-30-2026). The November 16 comparison is not a benchmark of the later `2.0.0` worktree.

## Reproducible Linux Comparisons

The [November 29 candidate report](https://github.com/Kareem411/TriCache/blob/main/bench/results-examples/2026-11-29-candidate-improvements.md) keeps the frozen starting candidate separate from later resource-safety changes and final measurements. The seven-backend 2 KiB and 32 KiB matrices retain 42 trials each, including six ineligible churn comparisons in each matrix. Corrected overlay adds 18 eligible trials, with its failed initial attempt/smoke preserved. The 18-record outage study exited 1 with a timing-invalid capture and one control request error; spill did not pass its screen. Spill's median healthy p99/CPU costs remain material, the larger workload has substantial dispatch backlog, and no superiority claim follows.

`bench/tag-refresh/PROTOCOL.md` defines a separate comparison of concurrent tagged L1 reads through the public cache API. It checks actual Redis metadata commands, request latency and Node CPU/RSS before and after tag-refresh coalescing. Results are in `bench/results-examples/2026-11-19-tag-refresh-coalescing.md`. The script is `pnpm bench:tag-refresh --control <baseline/dist/index.js> --candidate <candidate/dist/index.js>`. Its synthetic bursts characterize a specific metadata path; competitor performance and fleet behavior require separate comparisons.

The repository's `bench/results-examples/2026-11-21-origin-admission.md` records an
origin-admission prototype compared with an application-level p-limit control.
Its frozen 45-trial run was inconclusive because six captures missed timing
gates. The custom wrapper did not justify a native cache feature. The report
retains every request, rejection and failed capture; it does not establish
production performance or customer adoption.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm bench:compare:smoke
pnpm bench:compare
```

Docker must be running. The comparison runs real HTTP/Redis/filesystem operations in fresh Linux containers, with pinned images, identical CPU/container-memory/heap ceilings, seeded request traces, and individual-request timings. The origin is a disclosed synthetic HTTP service, not a database.

Backends include TriCache RAM+Redis, optional spill, and a two-tier control that reallocates the spill target to RAM; BentoCache; cache-manager with official Keyv stores; node-redis client-side caching; and pinned lru-cache plus Redis. The last two use disclosed benchmark-owned coordination wrappers. Dependencies live in a private benchmark workspace rather than TriCache's runtime dependencies. `--spill-storage=tmpfs|overlay` labels storage explicitly; neither proves physical SSD/NVMe performance.

Freshness and singleflight probes, response checksums, actual Redis command counts, process/cgroup memory, CPU, queued/service latency, and disk-drain time are retained. Smoke runs and configurations failing the selected freshness/resource contract are not eligible speed comparisons. The suite is single-replica, with immutable payloads and no SWR, compression, encryption, or library backplanes: it does not evaluate framework/fleet behavior or production ROI.

The methodology and artifact guide is at `bench/compare/README.md`. Each run writes a new UUID directory under `bench/results/` with exact traces, per-request samples, all trial rows, eligibility reasons, and paired differences. The command reports incomplete trials as failures.

In the exploratory pressure snapshot, spill reduced Redis commands and raised tail latency and CPU. The expanded-RAM two-tier control made no measured Redis commands. The repository report includes all repetitions in `bench/results-examples/2026-11-16-pressure.md`.

The write-churn experiment records stale responses, the resulting per-process invalidation fence, post-fix checks, and spill latency and CPU regressions. See `bench/results-examples/2026-11-16-churn.md` in the repository.

For bottleneck diagnosis, add `--cpu-profile`. This captures the warmed measurement/drain phase in `cpu-N.cpuprofile`, with sampled self/inclusive summaries. A local inspector session is used without opening a debug port. Profiled trials are explicitly excluded from speed comparisons because profiling changes CPU/memory overhead; use a separate unprofiled run to evaluate an optimization.

The spill filesystem fast-path experiment improved median CPU and p99 on the tested pressure and churn traces. See all unprofiled before/after trials, including individual regressions, in `bench/results-examples/2026-11-16-spill-fastpath.md`.

## Public production-trace policy screening

`pnpm bench:public-trace` compares LRU, W-TinyLFU, SIEVE, and S3-FIFO at four byte capacities on bounded windows from Twitter clusters 52 and 37. It reports read and byte miss ratios under explicit write and expiry assumptions. The repository includes setup and model details in `bench/public-trace/README.md` and results for all 48 cells in `bench/results-examples/2026-11-19-public-trace-baseline.md`. [Twitter cache-trace](https://github.com/twitter/cache-trace) · [libCacheSim](https://github.com/1a1a11a/libCacheSim)

`pnpm bench:public-trace:l1` runs the projections through TriCache's own `SmartMemoryCache` with disk spill disabled. Its W-TinyLFU window is sized by entry count. The protocol is in `bench/public-trace/L1.md`. The report in `bench/results-examples/2026-11-19-public-trace-l1.md` covers misses, oversize rejections, Node process CPU, and memory.

The benchmark-only S3-FIFO comparison uses the same `SmartMemoryCache` storage, codec, entry ceiling and packed-byte budget for all three Node modes. The protocol is in `bench/public-trace/S3-FIFO.md` and the no-go report is in `bench/results-examples/2026-11-19-public-trace-s3fifo.md`.

`pnpm bench:public-trace:admission` traces the switch between byte-driven eviction and the full-main W-TinyLFU gate. The diagnosis and benchmark-only sketch ablation are in `bench/results-examples/2026-11-19-wtinylfu-admission.md`.

`pnpm bench:public-trace:calibrate-admission` checks, with unchanged W-TinyLFU, whether fresh public traces actually bind at the entry limit and exercise the admission gate while remaining below the byte limit. The predeclared cluster 12/40 calibration selected cluster 12. The subsequent frozen held-out test of conservative sketch updates failed its acceptance screen; see `bench/results-examples/2026-11-19-entry-bound-admission.md`. Both conservative updates and S3-FIFO remain benchmark-only; production cache behavior is unchanged.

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
