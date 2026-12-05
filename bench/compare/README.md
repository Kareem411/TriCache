# Reproducible cache comparison

This suite runs **real HTTP requests and real Redis/filesystem operations**. The HTTP origin is synthetic, with a disclosed delay; it is not a database, a production trace, or a financial simulation.

## Run

Docker must be running. Linux containers are required. Build the current library first:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm bench:compare:smoke
pnpm bench:compare
```

Smoke mode validates wiring and saves diagnostics; **its timings are never eligible performance evidence**. A focused measured experiment:

```sh
pnpm bench:compare --providers tricache-2tier,tricache-3tier,tricache-2tier-expanded --profiles pressure --repetitions 3 --requests 3000 --rate 1000
```

The default matrix also measures Bentocache, cache-manager with official Keyv memory/Redis stores, and node-redis client-side caching. Dependencies are pinned in this private workspace, not added to TriCache's runtime package.

The current matrix also includes `lru-redis`: pinned lru-cache 11.5.3 plus node-redis, with a benchmark-owned origin-fill/singleflight wrapper, mutation/delete fences and an absolute deadline envelope. It enforces entry count and serialized-JSON byte budgets, not retained-heap accounting; this is a composed baseline, not a claim that those distributed/framework features come from lru-cache itself.

`--spill-storage=tmpfs` is the default. `--spill-storage=overlay` omits the tmpfs mount and measures the container filesystem. The report records the requested medium and observed filesystem type. Overlay is **not** verified physical SSD/NVMe evidence. All providers in a comparison receive the same mount policy. See `bench/IMPROVEMENT_PROTOCOL.md` for the current candidate's predeclared screen and evidence boundaries.

The [November 29 candidate report](../results-examples/2026-11-29-candidate-improvements.md) retains the starting/final matrices, the initial overlay startup-guard failure and its separate harness correction, a failed overlay smoke, and the final outage study's timing failure and control request error. Completed captures do not imply a passing performance screen.

## Separate multi-replica outage runner

`bench:compare` measures healthy Redis traffic in one application replica. The separate `bench:outage` runner uses three application containers sharing a Redis and an origin, keeps offered requests flowing through a real Redis stop and empty restart, and compares ordinary spill with fixed-L1 and expanded-L1 two-tier controls:

```sh
pnpm build
pnpm bench:outage --quick
pnpm bench:outage --replicas=3 --repetitions=3 --rate=300 --seed=3735928559
```

The outage controller requires Node 24. Quick mode checks wiring, not performance. Read the [frozen setup, screening limits, measurement windows, and exclusions](OUTAGE.md) before running measured trials. Records under `bench/results/outage/` retain every request, phase errors/p99, per-replica CPU/cgroup measurements, aggregate origin arrivals and rolling one-second peaks, observed fault times, independent Redis recovery checks, fingerprints, and cleanup state.

This is a synthetic, read-only workload with matched TriCache controls. It does not supply a customer's current stack, a representative trace, or fleet invalidation guarantees. No new admission policy is implemented. The separate `test:recovery-docker` remains a narrowly scoped correctness contract, rather than a workload performance comparison.

## Diagnostic CPU profiles

```sh
pnpm bench:compare --cpu-profile --providers tricache-2tier,tricache-3tier --profiles pressure --repetitions 1 --requests 2000 --rate 500
```

`--cpu-profile` records only the warmed measurement/drain phase through a local inspector session (no debug port), then copies `cpu-N.cpuprofile` and a self/inclusive sample summary into the run directory. Profiling changes overhead and memory: **profiled trials are always ineligible performance comparisons**. Open the raw profile in a CPU-profile viewer; summaries include idle, GC and native sampled wall time rather than claiming exact exclusive CPU accounting.

## Fairness controls

- Fresh application and Redis containers for every trial. CPU, V8 heap, container memory, swap ceiling, payload, requested TTL and scheduled workload are identical. Node and Redis base images are pinned by digest; the benchmark image, compiled files, adapters and lockfile are hashed.
- The **ablation pair** holds L1 fixed and toggles spill. The **expanded two-tier control** reallocates the spill byte target to RAM. An ablation win alone does not prove spill beats a well-sized two-tier cache.
- The default tmpfs policy mounts tmpfs in every application container; the overlay policy omits it for every provider. Only the spill variant writes cache files there. `memory.current`/v1 usage captures tmpfs and page-cache charges that RSS misses. Logical cache limits are not exact heap footprints. Bento/Keyv/CSC entry limits approximate byte targets with fixed payloads; each adapter's settings are saved.
- W-TinyLFU is explicit on TriCache. All payloads are treated as immutable. Keyv value cloning is disabled; Bento uses its supported default serialized memory mode with both count/byte limits (non-serialized memory failed the cold-L2 preflight in the tested release). Cache-manager uses its documented value-based TTL function to preserve the payload deadline on promotion. These settings are recorded rather than hidden. Compression, encryption, SWR, adaptive TTL and library backplanes are disabled. This is a **single-replica** comparison, not a framework or fleet-consistency test.
- Priming keys are seeded and shuffled so popularity-order priming cannot favor an admission policy. Requests and arrivals are pre-generated and hashed. Paired trials use the same physical namespace to avoid prefix-dependent hashing/size bias; fresh Redis containers provide isolation. Provider order rotates/reverses across repetitions.
- Original-deadline expiry, singleflight and in-flight mutation preflights run before traffic. A backend with different freshness behavior retains its raw measurements but is not presented as an equivalent speed win. Mutation fencing is required for churn comparisons.
- Each HTTP request has its own timing. Scheduled-arrival latency includes dispatch backlog; dispatch-to-response timing and load-generator CPU are separate. There is no averaging of request batches and no silent omission of failed/slow responses.
- Writes update the shared origin and invalidate the key. Response identity/checksum, post-acknowledgment versions and payload validity are checked. The VM-side validity timestamps and acknowledged version checks allow 100ms transport/invalidation slack, disclosed in the implementation.
- Redis `INFO ALL` snapshots on the dedicated backend count GET/PTTL, transactions, writes, metadata and other actual commands. Default INFO omits commandstats; missing accounting fails the trial rather than appearing as zero traffic. Only measurement INFO is separated from the total. Wire-byte deltas include INFO instrumentation, and are not billed-cloud bandwidth predictions.
- The disk queue and deferred spill/deletion work drain before sampling and after requests. Request throughput and post-request drain time are retained separately. CPU/memory sampling includes instrumentation and final drain overhead. The Node event-loop monitor has 20ms resolution and is diagnostic, not HTTP-request latency.

## Artifacts and interpretation

Each run creates a new UUID directory under `bench/results/` (ignored by Git):

- `report.json` and `report.md`: configurations, resolved package/runtime/image versions, quotas, all trials, eligibility reasons and paired differences.
- `trace-N.json`: exact priming/request trace and its SHA-256.
- `requests-N.json`: individual arrivals, dispatches, responses, HTTP statuses and correctness flags.
- Request samples also retain required/observed versions and VM-side validity timestamps so a freshness failure can be investigated, rather than discarded as a fast response.
- `measurement-N.json`: before/after backend and Redis snapshots, sampled process/cgroup memory, CPU, event-loop monitor and drain time.
- `trial-N.json`: per-trial diagnostics, retained even when setup fails.

Use trial-level medians/ranges rather than pooling different trials. Three repetitions are exploratory, not a significance claim. Inspect service latency, queued latency, errors, every freshness probe and memory/CPU cost; do not select only favorable scenarios. `hot`, `pressure`, `scan`, `churn`, `cold`, and scan-to-reuse `shift` profiles are available.

The [spill filesystem fast-path experiment](../results-examples/2026-11-16-spill-fastpath.md) records diagnostic profiles and a separate unprofiled before/after comparison. It preserves all repetitions, including worsened pairs, and does not replace the earlier unfavorable pressure/churn findings or establish superiority over the expanded-RAM control.

The coordinator creates only UUID-named benchmark containers/networks, binds exposed ports to loopback, never flushes an existing Redis database, and removes its own services after each run. `--skip-build` only accepts the exact fingerprinted image; it cannot substitute stale adapters. Interrupted runs retain partial reports. Failed/incomplete trials, smoke-contract failures, and cleanup failures make the command fail rather than silently claiming success.

Unrelated host/VM activity is not stopped or controlled by the harness. Record that context and inspect trial variability; Docker ceilings do not isolate physical-host contention. Setup timing includes preflight probes and is not a cold-start performance measurement.

These measurements cannot prove production savings, feasible Redis downsizing, universal throughput, Kubernetes reliability, or superiority on workloads not tested.
