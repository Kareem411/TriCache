# Generational tag refresh comparison

Hypothesis: overlapping reads for the same generational tag duplicate Redis metadata work when the local generation needs refreshing. A per-instance in-flight lookup can share that work while retaining the configured metadata TTL, local monotonic generation floor, explicit refresh/reset fences, failure fallback and shutdown behavior. This is an application of established [singleflight](https://pkg.go.dev/golang.org/x/sync/singleflight), not a new admission algorithm. Bentocache also [checks tag invalidation metadata](https://bentocache.dev/docs/tagging). Its installed implementation sends tag lookups through its get/set handler. This screen compares TriCache before and after; it does not measure competitor performance.

Compare compiled unchanged `release/1.0.3` with the candidate in fresh Node workers against a dedicated real Redis container. Use the same Node executable and locked dependencies. Keep disk, compression, backplane, IPC and OOM timers disabled. Both use the same 512-entry / 2 MiB L1 ceilings and read-only L2 mode. Prime 64 distinct payloads and their tag versions before measuring. Payloads are synthetic 128-byte objects. Cache hits validate key identity and value version; origin callbacks must never run.

## Fixed matrix

Run three repetitions per mode per implementation, serially, reversing implementation order for the middle repetition. Each trial measures 200 bursts of 64 concurrent public `cache.get` calls. Prime and JIT-warm each worker for 20 bursts before measuring. The common namespace and key order depend only on mode and repetition.

| Mode | Tags | Metadata TTL | Action before each burst |
|---|---:|---:|---|
| shared-refresh | 1 | 60 s | `refreshTagVersions()` |
| shared-zero-ttl | 1 | 0 | none |
| distinct-refresh | 64 | 60 s | `refreshTagVersions()` |
| cached-tags | 1 | 60 s | none |

Explicit refresh makes reconciliation demand deterministic. These bursts are a synthetic stress workload, not an estimate of normal application traffic. Zero-TTL callers always start independent observations. Positive-TTL readers share only observations whose start time is still within that TTL. There are no request retries, forced GC or injected Redis latency during measurement. Redis `INFO commandstats` before/after supplies actual `GET` calls. Measure loop user+system CPU, every API request's elapsed time, and RSS/heap/external memory sampled at burst boundaries. Report p99, exact commands and every trial rather than filtering runs. Docker limits Redis to one CPU and 128 MiB; Node runs on the controller host. Report platform, CPU, Node and image IDs. Process RSS is not cgroup memory.

## Acceptance before measurement

- In shared-refresh, require at least 95% fewer Redis GETs in every pair. There must be one generation read per burst in the candidate. In shared-zero-ttl require 12,800 reads for both implementations, preserving independent observations.
- Cached-tags must perform zero metadata GETs for both implementations, and distinct-refresh must perform exactly one read per distinct tag per burst for both. Fail on missing accounting, wrong values or any origin call.
- Per mode, candidate median CPU and peak RSS may rise by at most the greater of 10% or 50 ms, and 10% or 8 MiB respectively. Candidate median p99 may rise by at most the greater of 5% or 2 ms. These bounds apply to all modes, including those with no sharing opportunity.
- Correctness tests must cover concurrent callers, failed-read retry, explicit-refresh isolation, local invalidation during an awaited Redis repair, reset/clear and destruction, tag and instance isolation, independent zero-TTL reads, expiration of a still-pending positive-TTL observation, missing-tag initialization, and bounded in-flight bookkeeping. A completion from an older refresh era must not mark that era's answer fresh for newer readers.

A pass supports a narrowly scoped reliability/performance improvement for services with concurrent tagged reads. Full HTTP/fleet, cluster/Sentinel, p99 under production traffic, and customer value need separate validation. The release candidate stays isolated while this work is reviewed.

The first prototype and run `50e0e8ff-2008-49b3-bf3e-d7b4962fb6ef` also shared zero-TTL observations. Compatibility review rejected that behavior before promotion. Retain that run as superseded evidence. This revision and its code are frozen again before the next run.

The compatible async-wrapper version, run `daccf6a6-f5f6-48ed-8552-0ca7815122d7`, failed the zero-TTL CPU allowance (812 ms versus 688 ms median). The final revision returns the existing refresh Promise directly on the zero-TTL path to avoid introducing a wrapper there. All modes and thresholds are unchanged. Preserve both earlier runs and report every gate from the final comparison.

## Run

Build both checkouts with their locked dependencies, then run:

```sh
node bench/tag-refresh/run.mjs --control /path/to/control/dist/index.js --candidate /path/to/candidate/dist/index.js
```

The run saves the protocol, compiled-file hashes, immutable comparison plan, every worker result and gate outcomes under `bench/results/tag-refresh/<run-id>/`. The plan is written before the first worker starts. Recheck implementation hashes when all workers finish.
