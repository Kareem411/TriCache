# Paired spill calibration: held-out findings — 2026-11-16

**Decision: retain reason-level diagnostics and the opt-in candidate, but do not enable enforcement.** `cohort-cost-v1` separated steady scans from reuse-heavy pressure/churn. The traffic-shift traces still produced 178 reused candidate skip proposals, and large latency/resource outliers remain visible. These observations do not establish realized CPU, p99, Redis savings, or adaptation when writes are actually skipped.

## Frozen protocol and provenance

The [protocol](../compare/CALIBRATION.md) was recorded before the experiment. No candidate thresholds were retuned after seeing the results.

```sh
pnpm build
pnpm bench:compare --spill-shadow --spill-shadow-calibration --spill-shadow-max-tracked 4096 --spill-shadow-window-ms 5000 --providers tricache-3tier --profiles pressure,scan,churn,shift --repetitions 3 --requests 10000 --rate 500 --seed 12648430
```

- Artifact run: `78391680-d708-4faf-b3b3-649d0d55bd7e` under ignored `bench/results/`. The captured command used `--skip-build` to reuse its exact fingerprinted image.
- Compiled/adapter/lockfile fingerprint: `a8f6899dac1340084dd54a608d40de3f92f12db8bd110d92172b6e515119333a`.
- Image: `sha256:5765d33ce502183e41f75fa99bf39d35ce143747de9ab219c618bb113790b907`.
- Held-out seed `12648430` (`0xc0ffee`), distinct from the prior `0xdeadbeef` study. Twelve trials, 10,000 scheduled requests each at 500/s, concurrency 16; about 20 seconds per offered-load window.
- Linux Node 24.22.1 / Redis 7.4.12 / SQLite, pinned base images; Windows Node controller on AMD Ryzen 5 5500U. One CPU, 192MiB application ceiling, 96MiB V8 heap, no extra swap allowance; Redis one CPU/128MiB, maxmemory 70%, `allkeys-lru`.
- L1: 256-entry/1MiB targets; spill: 8MiB target on 16MiB tmpfs. Payload target 2KiB, TTL 60s, synthetic HTTP origin delay 8ms. One replica, immutable values, W-TinyLFU, no SWR/compression/encryption/backplanes; no production database is measured.
- Pressure/churn prime 1,024 shuffled keys; scan/shift prime 64 hot keys. Churn writes 5%. Shift first mixes hot reads and unique scans for 70% of requests, then switches to a new-key reuse bank twice the fixed L1 entry target. Workload labels are never candidate inputs.
- Both proposal policies observe the same actual spill episodes with observation version 2. Library admission/writes remain unchanged. All trials are diagnostic and explicitly ineligible policy-performance evidence; there is no separate enforcing backend or isolated observer-overhead control.

## All actual trial measurements

Total latency includes scheduled-arrival backlog; service latency is dispatch-to-response. CPU is application user+system time including final drain, not total origin/Redis/controller CPU. Redis commands include transactions/metadata and exclude measurement INFO. None of these timings is a v0-versus-v1 speed comparison: both execute within one unchanged cache.

| Profile | Run | p99 total ms | p99 service ms | p99 backlog ms | Redis commands | Origin attempts | App CPU ms | Peak cgroup MiB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| pressure | 1 | 19.87 | 8.27 | 14.12 | 16 | 0 | 9388.10 | 86.44 |
| scan | 1 | 56.72 | 45.57 | 16.96 | 24829 | 4965 | 16093.09 | 90.06 |
| churn | 1 | 22.00 | 17.19 | 13.40 | 2774 | 458 | 9825.58 | 87.14 |
| shift | 1 | 61.36 | 53.12 | 24.06 | 21248 | 4016 | 17473.06 | 94.47 |
| pressure | 2 | 4368.53 | 121.18 | 4337.31 | 5496 | 0 | 20098.43 | 88.96 |
| scan | 2 | 4880.49 | 132.45 | 4840.37 | 25024 | 5004 | 23604.87 | 98.30 |
| churn | 2 | 23.20 | 17.58 | 13.81 | 2599 | 420 | 10032.33 | 94.43 |
| shift | 2 | 70.84 | 54.82 | 30.57 | 21040 | 3968 | 17566.63 | 99.12 |
| pressure | 3 | 19.29 | 7.99 | 13.82 | 8 | 0 | 9073.10 | 88.32 |
| scan | 3 | 179.93 | 83.63 | 148.12 | 25329 | 5065 | 18992.92 | 114.84 |
| churn | 3 | 22.87 | 17.89 | 12.66 | 2566 | 418 | 10879.68 | 88.81 |
| shift | 3 | 121.23 | 66.46 | 84.70 | 25763 | 3971 | 17561.36 | 95.67 |

**Outliers are retained, not rerun or dropped.** Pressure/scan repetition 2 had extreme dispatch backlog as well as increased service latency and application CPU. Their event-loop maxima were 159.91/113.84ms, final drain 80.48/305.86ms, and final rolling preparation-to-task-start means 367.83/475.61ms. Scan repetition 2 completed at 429.76 requests/s over 23.27 seconds, below the offered 500/s. Pressure repetition 2's load-generator CPU also rose to 10,233ms versus 4,797ms in repetition 1. Host/VM contention, scheduling, filesystem/SQLite work, and instrumentation costs were not isolated; no specific cause is asserted or removed as “noise.”

## Every proposed-skip cohort

Counts describe prepared-write episodes, not independent keys or request percentiles. They include priming. A reused proposal is not necessarily economically wrong, and an unobserved reuse within five seconds is not proof that an entry never becomes valuable. Censored/open observations are not counted as successful skips. This table includes safety-driven skip suggestions; the reason summary below separates them.

| Profile | Run | Policy | Prepared | Proposed skip | Reused | No observed reuse in window | Censored | Open |
|---|---:|---|---:|---:|---:|---:|---:|---:|
| pressure | 1 | v0 | 3213 | 1110 | 581 | 472 | 0 | 57 |
| pressure | 1 | v1 | 3213 | 135 | 82 | 53 | 0 | 0 |
| pressure | 2 | v0 | 2610 | 2336 | 264 | 475 | 1098 | 499 |
| pressure | 2 | v1 | 2610 | 1412 | 146 | 107 | 671 | 488 |
| pressure | 3 | v0 | 3216 | 1064 | 525 | 477 | 0 | 62 |
| pressure | 3 | v1 | 3216 | 156 | 93 | 63 | 0 | 0 |
| scan | 1 | v0 | 3999 | 854 | 1 | 850 | 2 | 1 |
| scan | 1 | v1 | 3999 | 2475 | 0 | 1924 | 102 | 449 |
| scan | 2 | v0 | 2372 | 2240 | 1 | 438 | 941 | 860 |
| scan | 2 | v1 | 2372 | 1738 | 0 | 0 | 878 | 860 |
| scan | 3 | v0 | 4804 | 1347 | 0 | 862 | 0 | 485 |
| scan | 3 | v1 | 4804 | 3277 | 0 | 1592 | 14 | 1671 |
| churn | 1 | v0 | 3049 | 2296 | 1083 | 871 | 67 | 275 |
| churn | 1 | v1 | 3049 | 157 | 84 | 66 | 7 | 0 |
| churn | 2 | v0 | 2967 | 2259 | 1031 | 902 | 66 | 260 |
| churn | 2 | v1 | 2967 | 166 | 73 | 88 | 5 | 0 |
| churn | 3 | v0 | 3091 | 2408 | 1166 | 889 | 55 | 298 |
| churn | 3 | v1 | 3091 | 173 | 89 | 82 | 2 | 0 |
| shift | 1 | v0 | 5691 | 913 | 1 | 839 | 12 | 61 |
| shift | 1 | v1 | 5691 | 1962 | 59 | 1758 | 145 | 0 |
| shift | 2 | v0 | 5584 | 1020 | 2 | 860 | 7 | 151 |
| shift | 2 | v1 | 5584 | 1910 | 69 | 1805 | 36 | 0 |
| shift | 3 | v0 | 3999 | 918 | 4 | 869 | 19 | 26 |
| shift | 3 | v1 | 3999 | 1891 | 50 | 1795 | 46 | 0 |

## What the reason matrices establish

- **Pressure:** v0's low-reuse and cost-exceeds-benefit skip rules recorded 696 + 353 = **1,049 reused episodes**. v1 made no cohort-based skip proposals there; its 321 reused skip observations were all the shared write-pressure guard. This is conservative separation of reasons, not proof of a CPU or latency win.
- **Churn:** the same v0 heuristic rules recorded 832 + 2,202 = **3,034 reused episodes**. v1 again retained the cohort-based cases; 246 reused skip observations came from the shared write-pressure guard. Safety tradeoffs must not be mislabeled as reuse-model errors.
- **Steady scan:** v0's low-reuse rule proposed 2,219 skips (2 reused, 2,150 no observed reuse, 65 censored, 2 open). Its insufficient-cost fallback retained 6,734 episodes (1 reused, 4,945 window non-reuse, 154 censored, 1,634 open). v1's cohort-low-reuse rule proposed **5,268 skips**: 0 reused, 3,516 window non-reuse, 116 censored, **1,636 open**. Those open records are not claimed as avoided work. Scan repetition 2 produced no cohort-low-reuse suggestions at all; its 1,738 skips were solely write-pressure guard decisions.
- **Traffic shift:** v1's cohort-low-reuse rule proposed 5,763 skips: **178 reused**, 5,358 window non-reuse, 227 censored, no open records. Among resolved/non-censored episodes, 178/(178+5,358) = **3.22%** were reused, versus the rule's 1% threshold on *past smoothed evidence*. The threshold is not a confidence bound or a guarantee on future reuse. v0's shift skip observations recorded 7 reuses; the more selective scan-oriented candidate is therefore not uniformly better.

Delayed feedback is a plausible mechanism for the shift problem, not a proven attribution for every one of the 178 episodes. The aggregate snapshots do not identify each decision's exact phase/time. A deterministic regression added after the run demonstrates the limitation: 64 cold skip suggestions can be issued before their reuse labels arrive, after which the model changes its cohort decision. The candidate parameters and source behavior were not changed. An enforcing policy would suppress some of that feedback and needs explicit bounded exploration/change handling.

All nonzero reason rows for **both spill and skip proposals**, learning/freshness snapshots, and before/after measurements remain in the raw `report.json`, `report.md`, and `spill-shadow-N.json` files. No omitted keep cohort is treated as a gain.

## Correctness, resource, and sampling limits

- **120,000 measured requests** completed with no HTTP, identity/checksum, stale-version, or expired-value flags. Original-expiry/singleflight/mutation probes passed. CPU/memory/swap ceilings, runtimes, frozen candidate settings, reason/cohort/learning accounting, and the shift boundary were verified. Freshness checks allow the disclosed 100ms transport/invalidation slack. These traces are not an exhaustive consistency proof.
- Tracking stayed below the 4,096-entry cap (peak 604–1,724). No capacity censoring or OOM eviction was reported. Peak sampled cgroup use was 114.84MiB against 192MiB; peak sampled heap was 31.89MiB against the 96MiB setting. This is not a demonstrated near-heap-limit workload; short peaks can be missed.
- Both physical-write boundaries drained and final pruning was idle. Actual prepared outcomes totaled **43,066 stored, 1,381 obsolete, 8 failed, 140 fast-dropped**. Failure/drop outcomes all occurred in shift repetition 3, which also recorded a low-volume-space pause, an open disk circuit, and 1,593 measured-phase spill-shedding events. Aggregate counters do not identify the exact filesystem/SQLite error cause.
- Other resource controls remained visible: scan repetition 1 shed 776 spills, pruned 1,378 files, and paused once for volume space; scan repetition 3 shed 2 and pruned 2,065; shift repetitions 1/2 pruned 1,374 each. Shadow proposals did not prevent any of that actual work.
- Pressure/scan repetition 2 had **1,202/980 total censored observations**, despite no failed or fast-dropped prepared writes. Replacement and incomplete tracking windows can censor an episode that ultimately stores successfully. Censored episodes are neither failed writes nor hypothetical savings.
- End-of-run passive cost samples are not every decision's history. Pressure repetitions 1/3 had no recent Redis samples within the candidate's 2500ms cost horizon; scan repetition 1 and shift repetition 3 had no recent preparation/save samples after their volume pauses. Freshness gates are conservative, but these aggregate end snapshots do not prove which intermediate decision used which cost.
- No fixed/expanded-RAM two-tier or enforcing-policy performance control was run here: the experiment compares proposals on identical actual three-tier episodes. All rows are explicitly diagnostic; observer overhead is included but not isolated. No universal throughput, fleet consistency, Redis downsizing, or production ROI claim follows.

## Next gate

Keep both shadow and calibration opt-in and non-enforcing. Next work should expose phase-local feedback, protect workload shifts while outcomes are delayed, and design bounded exploration under actual skipping. Only then consider controlled opt-in enforcement with existing spill plus fixed-L1 and expanded-RAM controls, heterogeneous payloads/backends, and predeclared CPU/service-tail/resource/freshness budgets. Do not retune this frozen study into a favorable-only result.

The earlier [shadow findings](2026-11-16-spill-shadow.md), [pressure](2026-11-16-pressure.md), [churn](2026-11-16-churn.md), and [filesystem fast-path](2026-11-16-spill-fastpath.md) snapshots remain unchanged. Retain/upload all ignored raw artifacts when publishing these findings.
