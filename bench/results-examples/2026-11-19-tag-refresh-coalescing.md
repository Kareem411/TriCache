# Coalescing generational tag refreshes — 2026-11-19

The final candidate reduced duplicate Redis metadata reads in overlapping tagged L1 reads. In the explicit-refresh workload, every pair went from **12,800 GETs to 200**, a **98.44% reduction**. Median loop CPU fell from **562 ms to 140 ms** and median request p99 from **4.85 ms to 2.10 ms**. The values stayed in L1 and no origin callback ran. This compares TriCache with its unchanged release candidate. [Frozen comparison protocol](../tag-refresh/PROTOCOL.md)

The separate built-in client confirmation also passed with ioredis auto-pipelining enabled. Its shared-refresh median CPU fell from **500 ms to 156 ms**, p99 from **4.85 ms to 2.52 ms**, and Redis GETs again from **12,800 to 200**. [Native client protocol](../tag-refresh/NATIVE-PROTOCOL.md)

## Change and correctness

The reproducer started 64 concurrent `getTagVersion` calls and observed 64 driver reads. The candidate shares active reads per tag and cache instance only within a positive `tagVersionTtlMs` window, measured from the observation's start. It retains at most 10,000 active tags and falls back to independent reads beyond that bookkeeping limit. Each tracked operation is removed when finished.

Zero-TTL callers always start independent reads. Explicit refresh starts a new era; clear, backplane reset and destruction fences keep old completions from marking an old result fresh. The returned generation includes any higher local invalidation observed during an awaited Redis generation repair. Twelve new tests cover those races, pending observations that outlive their TTL, failure retry, absent-tag initialization, bounded tracking, payload identity and tag/instance isolation. Two real-Redis integration tests cover metadata sharing across 64 different L1 values and a missed tag invalidation with a shared origin refill.

This applies established [singleflight](https://pkg.go.dev/golang.org/x/sync/singleflight) to tag metadata. [Bentocache](https://bentocache.dev/docs/tagging) also uses local/backend tag invalidation metadata. This work supplies a specific improvement in TriCache; it does not establish novelty or a measured advantage over a competitor.

## Fixed replay and results

Each of 24 fresh Node workers measured 200 bursts of 64 public `cache.get` calls after 20 warmup bursts. The dedicated real Redis container had one CPU and 128 MiB. Workers ran on Windows x64, Node `v24.22.1`, AMD Ryzen 5 5500U, with a 96 MiB heap ceiling. Each used the same 512-entry / 2 MiB L1, synthetic 128-byte payloads, read-only L2 mode and disabled disk, backplane, IPC, compression and OOM timers. Implementation order reversed in the middle of three repetitions.

Commands come from Redis `INFO commandstats`. CPU includes the measured burst loop and request checks. RSS is sampled at burst boundaries and includes Node; it is not cgroup memory. The p99 is a distribution of individual public API request timings. The workload deliberately forces reconciliation to make sharing opportunities repeatable. It does not estimate the frequency of those events in a real service.

| Mode | Redis GETs, unchanged → candidate in each trial | Median CPU ms | Median request p99 ms | Median peak RSS MiB |
|---|---|---|---|---|
| One tag, explicit refresh | 12,800 → 200 | 562 → 140 | 4.85 → 2.10 | 125.34 → 84.45 |
| One tag, zero metadata TTL | 12,800 → 12,800 | 578 → 609 | 4.76 → 4.92 | 124.47 → 126.31 |
| 64 distinct tags, explicit refresh | 12,800 → 12,800 | 656 → 610 | 4.89 → 4.92 | 124.91 → 127.97 |
| One tag, cached metadata | 0 → 0 | 78 → 46 | 0.53 → 0.47 | 86.52 → 87.11 |

All counts and resource guardrails passed. Zero-TTL CPU rose by 31 ms (+5.4%), p99 by 0.16 ms and sampled peak RSS by 1.84 MiB. Distinct-tag peak RSS rose by 3.06 MiB. The warm path's small timing differences are sensitive to JIT, GC and host variation. Three repetitions and synthetic bursts support a component result rather than a production performance promise.

## Built-in auto-pipelined client

The cache uses its normal `redisHost`/`redisPort` factory in this confirmation. Both sides pay the same observer connection cost. The implementation, workload, sample sizes, modes and acceptance thresholds stay fixed. Auto-pipelining can combine network writes but still sends individual Redis commands; coalescing reduces the duplicate commands themselves.

| Mode | Redis GETs, unchanged → candidate | Median CPU ms | Median request p99 ms | Median peak RSS MiB |
|---|---|---|---|---|
| One tag, explicit refresh | 12,800 → 200 | 500 → 156 | 4.85 → 2.52 | 132.04 → 84.08 |
| One tag, zero metadata TTL | 12,800 → 12,800 | 516 → 515 | 4.26 → 4.94 | 131.48 → 131.11 |
| 64 distinct tags, explicit refresh | 12,800 → 12,800 | 562 → 515 | 5.04 → 4.20 | 131.41 → 131.79 |
| One tag, cached metadata | 0 → 0 | 47 → 31 | 0.52 → 0.46 | 87.48 → 86.48 |

All native-client gates passed. The zero-TTL case's 0.68 ms p99 increase is retained and within the predeclared 2 ms allowance. These trials are reported separately from the injected-client trials.

## Earlier versions retained

- Run `50e0e8ff-2008-49b3-bf3e-d7b4962fb6ef` also shared zero-TTL reads. Compatibility review rejected that behavior before promotion: a later zero-TTL caller must get its own observation. Its timings are superseded.
- Run `daccf6a6-f5f6-48ed-8552-0ca7815122d7` preserved independent zero-TTL reads but exceeded that mode's CPU guard, at 812 ms versus 688 ms median. The final implementation returns the existing refresh Promise directly on the zero-TTL bypass path, avoiding the extra wrapper. The modes and thresholds stayed fixed for the final comparison.

Both earlier plans and every trial remain under the local `bench/results/tag-refresh/` directory. The final result reports all modes, including cases with no sharing opportunity. Existing admission-policy no-go decisions and spent public-trace windows were not retuned.

The useful deployment case is overlapping positive-TTL generation checks on the same tag. Full HTTP/fleet, cluster/Sentinel, production p99 and adoption need separate evidence. This is a practical engineering improvement; the innovation assessment remains 4/10.

## Evidence

- Control: `release/1.0.3` at `82ee0d8`, with unchanged compiled artifacts.
- Final run: `9e2524e7-6a95-4511-b389-63faffae773c`; all **307,200** measured requests returned the expected payload and made zero origin calls.
- Plan SHA-256 `0aaf4e113b1aef7346b08c858773913a06fd85994aba6eb44f15689433283303`, written before the first worker. Protocol SHA-256 `68098f9361fd7282f34093d0527caf935d76efbbff31a6cd62b5cc6a70cdf24d`. The plan contains compiled JavaScript hashes for both implementations and hashes of the runner and worker. These matched at completion.
- [Final trials and screen](../results/tag-refresh/9e2524e7-6a95-4511-b389-63faffae773c/report.json) · [Final frozen plan](../results/tag-refresh/9e2524e7-6a95-4511-b389-63faffae773c/plan.json). Raw data stays local and ignored by Git.
- Native-client run `f23ef9e0-d7a7-43cf-93ea-5696b2a6a2f0`: another 24 trials and 307,200 measured requests. Plan SHA-256 `50b21570bee487331dac40fb692f8e1b67a391ffb544a0d5abb09347abdba947`. [Native trials and screen](../results/tag-refresh/f23ef9e0-d7a7-43cf-93ea-5696b2a6a2f0/report.json)

Validation of this implementation passed 1,077 unit tests and 20 live-Redis integration tests, type checks, lint, package consumers across nine entry points, the three Linux resilience suites and a six-backend Linux benchmark smoke. Smoke timings are excluded from performance evidence.
