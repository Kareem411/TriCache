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

### Diagnostic CPU profiles

```sh
pnpm bench:compare --cpu-profile --providers tricache-2tier,tricache-3tier --profiles pressure --repetitions 1 --requests 2000 --rate 500
```

`--cpu-profile` records only the warmed measurement/drain phase through a local inspector session (no debug port), then copies `cpu-N.cpuprofile` and a self/inclusive sample summary into the run directory. Profiling changes overhead and memory: **profiled trials are always ineligible performance comparisons**. Open the raw profile in a CPU-profile viewer; summaries include idle, GC and native sampled wall time rather than claiming exact exclusive CPU accounting.

### Diagnostic spill admission shadow

```sh
pnpm bench:compare --spill-shadow --spill-shadow-max-tracked 4096 --spill-shadow-window-ms 5000 --providers tricache-2tier,tricache-3tier,tricache-2tier-expanded --profiles pressure,scan,churn --repetitions 3 --requests 10000 --rate 500
```

This uses 20-second scheduled windows rather than the earlier 4-second exploratory trials. Only the three-tier backend enables `spillAdmissionShadow`; **all actual spill writes remain unchanged**. The fixed-L1 and expanded-RAM controls retain the same container/heap ceilings. `--spill-shadow` makes the entire run diagnostic and ineligible for policy-performance comparisons; real CPU, request latency, memory, Redis traffic, and correctness checks are still retained. The separate verified-spill prototype below is not an enforcing version of the adaptive shadow learner.

`spill-shadow-N.json` retains before/after aggregate evidence and its interpretation. The `reuse-cost-v0` reference heuristic combines approximate reuse/TTL signals, sampled headroom/write pressure, and measured preparation/physical-save/single-read costs. Cold entries can become hot later: `skip.reused` observations expose assumptions to investigate, not proof that every reused skip is economically wrong. Report costs are rolling wall-time means, not exclusive CPU or predicted request savings; process CPU/cgroup sampling includes the running observer's work.

Observations are cumulative and include priming. Each preparation is credited with at most one accepted version-matched disk reuse, a bounded-window non-reuse observation, censoring, or an open record. Replacement, invalidation, pruning/missing files, unknown versions, failed/dropped writes, and capacity loss cannot silently become wasted-write evidence. Physical writes drain before the final snapshot; missing or inconsistent shadow accounting makes the diagnostic command fail. No future Redis commands, CPU savings, or policy p99 can be inferred from a proposed skip: cache residency/scheduling would change under enforcement.

Tracking defaults are 1024 digests/5000ms; explicit limits are 1–4096 and 100–300000ms. Numeric shadow flags require `--spill-shadow`, and its provider list must include `tricache-3tier`. Library metrics retain no raw keys or payloads; benchmark request/trace artifacts still contain the synthetic keys as documented below.

The [first longer shadow experiment](../results-examples/2026-11-16-spill-shadow.md) preserves all 27 trial rows, proposed-spill and proposed-skip outcomes, resource shedding, and build provenance. It supports further calibration, not enabling the initial heuristic or claiming hypothetical savings.

### Reason matrices and paired calibration

Observation version 2 adds `byReason`: prepared, reused, bounded-window non-reuse, censored, and open counts for every fixed reason. Each row and proposal cohort must balance; current runs fail if the compiled package omits these matrices. Historical aggregate artifacts remain historical and cannot provide missing reason-level evidence.

Add `--spill-shadow-calibration` (requires `--spill-shadow`) to evaluate the opt-in `cohort-cost-v1` candidate alongside v0 on **the same actual episodes**, without changing writes or adding Redis probes. It uses bounded cold/repeat reuse history, at most one avoided lookup per episode, fresh passive costs, conservative unknown/stale-data fallback, and a small-entry size gate. Both reason matrices and every candidate setting are retained. Read the [frozen calibration protocol](CALIBRATION.md) before running or interpreting the held-out pressure/scan/churn/shift study.

The [held-out calibration findings](../results-examples/2026-11-16-spill-calibration.md) preserve every trial, including large latency outliers and reused skip proposals during traffic shifts. Steady-scan separation is not an enforcing-policy win; delayed feedback and exploration remain open engineering work.

### Selected-feedback exploration and phase checkpoints

`--spill-shadow-exploration` requires paired calibration and adds the non-enforcing `cohort-explore-v2` proposal. Its learner excludes unselected oracle outcomes and write costs, limits exploratory retention and unconfirmed skip suggestions, and responds conservatively to read intent without crediting a successful reuse. All actual spill still occurs. Its telemetry therefore stresses limited feedback; it does not simulate changed cache residency or demonstrate enforcement performance.

`--spill-shadow-phase-snapshots` adds non-draining dispatch checkpoints. Shift traces capture the before-change and early/late new-phase state; other profiles capture a midpoint. `checkpoints-N.json` includes client timing, pending/completed workload counts, application active requests, and policy snapshots. Snapshot sweeps/reporting affect timing, and earlier work can span boundaries; do not treat deltas as isolated phase cohorts. See the [frozen exploration/checkpoint protocol](EXPLORATION.md).

The [v2/checkpoint findings](../results-examples/2026-11-17-spill-exploration.md) preserve all trials, conservative retention tradeoffs, sampled guard limits, selected-learning exclusions, and residual reused skip proposals. They are proposal evidence on unchanged actual spill, not gains from enforcement.

## Fairness controls

### Explicit verified-spill enforcing pilot

Read [VERIFIED-SPILL.md](VERIFIED-SPILL.md) for the frozen protocol, exposure requirements, and engineering go/no-go limits. `--verified-spill-study` allows the explicit `tricache-3tier-verified` provider and gives **all selected TriCache controls** the same generational Redis hash format. The six-backend default matrix stays unchanged. This switch rejects shadow/profiling combinations and non-TriCache providers.

```sh
pnpm bench:compare --verified-spill-study --providers tricache-3tier,tricache-3tier-verified,tricache-2tier,tricache-2tier-expanded --profiles pressure,scan,shift --repetitions 3 --requests 3000 --rate 300 --seed 12648432
```

Only `tricache-3tier-verified` enables the library's default-off `verifiedSpillExperiment`. It actually omits eligible eviction saves after bounded atomic Redis proof. Limits and exact expiry matching remain unchanged; no fixture caps, TTL padding, or test hook are used. `verified-spill-N.json` and the report retain cumulative before/after probe reasons, commit denials, and actual committed skips. Use deltas to exclude priming. A zero-skip result is inadequate exposure, not a successful avoided-write claim. File-count changes are not physical save counts.

Redis loss after proof can require origin access where retained disk would still hit. Fault-suite correctness is separate from workload-level outage latency and amplification; those remain a prerequisite for any production recommendation.

The [first enforcing pilot](../results-examples/2026-11-17-verified-spill-pilot.md) failed its frozen go/no-go screen. It retains all 36 trials, including low exposure, CPU regressions, Redis overhead, and stronger two-tier/expanded-RAM controls. Do not treat report eligibility as policy acceptance.

Its only proposed successor is the frozen `repeat-only` local candidate filter (`hits >= 2` before proof), which retains every filtered spill normally. Protocol/acceptance details are in VERIFIED-SPILL.md; run a new seed and preserve this failed pilot unchanged.

The paired 45-trial successor also failed screening; the filter family is not being tuned further. Results and interpretation are retained in [the v1b report](../results-examples/2026-11-17-verified-spill-repeat-pilot.md).

- Fresh application and Redis containers for every trial. CPU, V8 heap, container memory, swap ceiling, payload, requested TTL and scheduled workload are identical. Node and Redis base images are pinned by digest; the benchmark image, compiled files, adapters and lockfile are hashed.
- The **ablation pair** holds L1 fixed and toggles spill. The **expanded two-tier control** reallocates the spill byte target to RAM. An ablation win alone does not prove spill beats a well-sized two-tier cache.
- Tmpfs is mounted in every application container; only the spill variant writes cache files there. `memory.current`/v1 usage captures tmpfs and page-cache charges that RSS misses. Logical cache limits are not exact heap footprints. Bento/Keyv/CSC entry limits approximate byte targets with fixed payloads; each adapter's settings are saved.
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
- `spill-shadow-N.json` (opt-in): cumulative before/after spill proposals, observed reuse/non-reuse, censored/open records, costs, and resource-accounting quality. These are not adaptive-policy results.
- `checkpoints-N.json` (opt-in): timed dispatch-boundary snapshots, including earlier pending work and any capture errors; no drain/reset is imposed.

Use trial-level medians/ranges rather than pooling different trials. Three repetitions are exploratory, not a significance claim. Inspect service latency, queued latency, errors, every freshness probe and memory/CPU cost; do not select only favorable scenarios. `hot`, `pressure`, `scan`, `churn`, `cold`, and scan-to-reuse `shift` profiles are available.

The [spill filesystem fast-path experiment](../results-examples/2026-11-16-spill-fastpath.md) records diagnostic profiles and a separate unprofiled before/after comparison. It preserves all repetitions, including worsened pairs, and does not replace the earlier unfavorable pressure/churn findings or establish superiority over the expanded-RAM control.

The coordinator creates only UUID-named benchmark containers/networks, binds exposed ports to loopback, never flushes an existing Redis database, and removes its own services after each run. `--skip-build` only accepts the exact fingerprinted image; it cannot substitute stale adapters. Interrupted runs retain partial reports. Failed/incomplete trials, smoke-contract failures, and cleanup failures make the command fail rather than silently claiming success.

Unrelated host/VM activity is not stopped or controlled by the harness. Record that context and inspect trial variability; Docker ceilings do not isolate physical-host contention. Setup timing includes preflight probes and is not a cold-start performance measurement.

These measurements cannot prove production savings, feasible Redis downsizing, universal throughput, Kubernetes reliability, or superiority on workloads not tested.
