# Selected-feedback exploration and phase snapshots — 2026-11-17

**Decision: retain the opt-in diagnostics and guard, not enable enforcement.** On the same actual shift episodes, v2 recorded 39 reused cohort-skip proposals versus 182 for v1. It also proposed far fewer skips and conservatively retained many scan episodes while waiting for feedback. This is descriptive proposal evidence, not achieved CPU/p99/Redis savings or proof of safety when writes are actually suppressed.

## Frozen protocol and provenance

The [protocol](../compare/EXPLORATION.md) was recorded before the study; no v1 or v2 parameters were retuned after the results.

```sh
pnpm build
pnpm bench:compare --spill-shadow --spill-shadow-calibration --spill-shadow-exploration --spill-shadow-phase-snapshots --spill-shadow-max-tracked 4096 --spill-shadow-window-ms 5000 --providers tricache-3tier --profiles pressure,scan,churn,shift --repetitions 3 --requests 10000 --rate 500 --seed 12648431
```

- Artifact run: `720d2fcf-d086-493e-a27e-2312bd023822`, under ignored `bench/results/`; recorded creation timestamp `2026-11-16T22:54:37.353Z`. The captured command used `--skip-build` to reuse its exact fingerprinted image.
- Compiled/adapter/lockfile fingerprint: `eb8a32d49e17a8b05c424caed96c28e6a337850dd1844b1aff5a597b0ba53d81`.
- Image: `sha256:988a02ba651192cb6865c4d207966aa8699b8b66151ddb785984dcbb0a8447f6`.
- New seed `12648431`, distinct from the earlier calibration study. Twelve trials, 10,000 requests at 500/s each, concurrency 16, about 20 seconds per offered-load window.
- Linux Node 24.22.1 / Redis 7.4.12 / SQLite with pinned images; Windows Node controller on AMD Ryzen 5 5500U. Application one CPU/192MiB container/96MiB heap, no extra swap; Redis one CPU/128MiB with maxmemory 70% and `allkeys-lru`.
- L1 256-entry/1MiB target; spill 8MiB on 16MiB tmpfs. Payload target 2KiB, TTL 60s, 8ms synthetic HTTP origin, one replica, immutable payloads, W-TinyLFU, no SWR/compression/encryption/backplanes. This is not a production trace, database, or near-heap-limit capacity test.
- Pressure/churn prime 1,024 shuffled keys; scan/shift prime 64 hot keys. Shift first mixes hot reads and unique scans, then switches after 70% of requests to a fresh reuse bank twice the fixed L1 entry target. Labels remain benchmark metadata; the policy model never receives them.

All actual spill still occurs. V0/v1/v2 observe the same prepared episodes; v2's learner excludes outcomes it would not retain, although those oracle outcomes remain visible for auditing. Physical-cost calibration likewise uses only matching tracked would-retain/exploration completions. Request intent can retire a cohort and pause speculative skipping but is not credited as successful reuse. Changed cache residency, miss traffic, and cost availability under real skipping remain untested.

## All actual backend measurements

Every row is diagnostic and explicitly ineligible policy-performance evidence. CPU includes running observers and final drain; timings cannot isolate a v2 speed gain because all models run together. Total p99 includes dispatch backlog; service p99 is dispatch-to-response. Redis commands include transactions/metadata, excluding measurement INFO; no extra Redis probes were added.

| Profile | Run | p99 total ms | p99 service ms | Redis commands | Origin attempts | App CPU ms | Peak cgroup MiB |
|---|---:|---:|---:|---:|---:|---:|---:|
| pressure | 1 | 20.90 | 11.22 | 60 | 0 | 10861.47 | 110.14 |
| scan | 1 | 132.28 | 73.41 | 25198 | 5038 | 18785.99 | 97.44 |
| churn | 1 | 25.10 | 19.66 | 2680 | 422 | 11856.21 | 95.29 |
| shift | 1 | 83.72 | 65.58 | 22951 | 4019 | 19197.22 | 99.23 |
| pressure | 2 | 20.25 | 8.94 | 52 | 0 | 10291.60 | 88.29 |
| scan | 2 | 145.22 | 64.15 | 25303 | 5059 | 16396.73 | 90.79 |
| churn | 2 | 23.28 | 17.38 | 2699 | 440 | 9610.19 | 86.47 |
| shift | 2 | 61.18 | 53.65 | 20980 | 4020 | 17006.88 | 97.62 |
| pressure | 3 | 19.81 | 7.77 | 24 | 0 | 8682.99 | 87.16 |
| scan | 3 | 51.09 | 42.76 | 25300 | 5060 | 15664.09 | 94.45 |
| churn | 3 | 21.79 | 16.90 | 2581 | 420 | 9672.40 | 96.11 |
| shift | 3 | 57.58 | 50.23 | 21187 | 4035 | 17057.93 | 94.00 |

All repetitions, including the scan/shift tail costs, are retained. The earlier study's multi-second outliers were not erased or treated as corrected by this different-seed run. Host/VM activity, filesystem/SQLite costs, and added snapshot/model overhead are not isolated; no significance claim follows.

## Same-episode cohort decisions

This table isolates the `cohort-low-reuse` rule, excluding shared write-pressure safety suggestions. Counts are episodes, not independent keys or accuracy estimates. No observed reuse within five seconds is not proof of permanent uselessness; open and censored observations are not counted as successful skips.

| Profile | Run | Policy | Cohort skip proposals | Reused | No observed reuse in window | Censored | Open |
|---|---:|---|---:|---:|---:|---:|---:|
| scan | 1 | v1 | 2164 | 0 | 1682 | 61 | 421 |
| scan | 1 | v2 | 924 | 0 | 724 | 21 | 179 |
| scan | 2 | v1 | 2174 | 0 | 1635 | 159 | 380 |
| scan | 2 | v2 | 943 | 0 | 697 | 74 | 172 |
| scan | 3 | v1 | 2473 | 0 | 1868 | 163 | 442 |
| scan | 3 | v2 | 1100 | 0 | 842 | 78 | 180 |
| shift | 1 | v1 | 1922 | 81 | 1703 | 138 | 0 |
| shift | 1 | v2 | 781 | 3 | 731 | 47 | 0 |
| shift | 2 | v1 | 1954 | 61 | 1769 | 124 | 0 |
| shift | 2 | v2 | 853 | 15 | 786 | 52 | 0 |
| shift | 3 | v1 | 1852 | 40 | 1742 | 70 | 0 |
| shift | 3 | v2 | 812 | 21 | 770 | 21 | 0 |

- **Shift:** v1 proposed 5,728 cohort skips (182 reused, 5,214 window non-reuse, 332 censored). V2 proposed 2,446 (39 reused, 2,287 window non-reuse, 120 censored). Among resolved/non-censored proposals, the descriptive reuse fractions were 3.37% and 1.68%. Lower reused counts partly reflect more conservative retention; neither fraction is a confidence bound, a production loss-rate guarantee, or proof of net benefit. Reuse can still fail to repay a spill's costs.
- **Steady scans:** v1 proposed 6,811 cohort skips; v2 only 2,967. Neither recorded cohort-skip reuse. V2's 531 open and 173 censored scan episodes are not counted as avoided work. The selected-feedback guard deliberately gives up selectivity while evidence is pending.
- **Pressure/churn:** neither v1 nor v2 made cohort-based skip proposals. Their shared write-pressure guards recorded 241 and 245 reused skip observations respectively; these resource tradeoffs are not mislabeled as reuse-model errors.

Both spill and skip reason rows for all three policies remain in the raw reports. V2's conservative retention cost is explicit: on scans it retained 3,750 episodes for `feedback-pending` (2,849 with no observed reuse, 206 censored, 695 open), plus 70 for an unavailable exploration budget and 24 exploratory episodes. On shifts it retained 3,011 for pending feedback and 2,289 for the demand guard; the latter recorded 1,325 reuses, 30 window non-reuses, 593 censored, and 341 open observations. Those retained episodes are not asserted to be economically optimal.

## Shift checkpoints: before, early, and late

Checkpoints did not drain requests or reset learning. Client/application clocks are separate; older requests and observation windows can span a dispatch boundary. Reading metrics can sweep expired observations, so snapshot feedback/reporting overhead is part of this diagnostic trajectory. Deltas are not isolated phase cohorts.

| Run | Next index | Client elapsed ms | Earlier pending | Active app requests | v1 cohort reuse | v2 cohort reuse | Demand signals | Exploration pending |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 5000 | 10011.78 | 7 | 2 | 0 | 0 | 0 | 4 |
| 1 | 7000 | 14007.05 | 5 | 3 | 0 | 0 | 0 | 4 |
| 1 | 8000 | 16005.24 | 4 | 2 | 67 | 3 | 5 | 4 |
| 1 | 9000 | 18006.36 | 2 | 0 | 80 | 3 | 5 | 2 |
| 2 | 5000 | 10009.34 | 8 | 1 | 0 | 0 | 0 | 4 |
| 2 | 7000 | 14005.97 | 3 | 1 | 0 | 0 | 0 | 4 |
| 2 | 8000 | 16005.68 | 2 | 0 | 52 | 12 | 13 | 4 |
| 2 | 9000 | 18004.40 | 0 | 0 | 61 | 15 | 16 | 1 |
| 3 | 5000 | 10006.36 | 2 | 2 | 0 | 0 | 0 | 4 |
| 3 | 7000 | 14005.10 | 3 | 3 | 0 | 0 | 0 | 4 |
| 3 | 8000 | 16009.09 | 7 | 3 | 33 | 16 | 16 | 4 |
| 3 | 9000 | 18003.82 | 0 | 0 | 40 | 21 | 21 | 1 |

No cohort-skip reuse or demand alarms appeared before new-phase dispatch. They appeared in early new-phase snapshots; across final shift snapshots, 42 demand signals were recorded. Intent signals did not themselves increment successful reuse. The observations support the guard's conservative reaction under this diagnostic workload, but residual reused skip proposals remain and the same behavior is not proven under actual missing writes.

## Budget, learning, correctness, and resource checks

- **120,000 requests** completed with no HTTP, checksum/identity, stale-version, or expired-value flags. Original-expiry/singleflight/mutation probes passed. Frozen settings, quotas, runtimes, final and all **21 checkpoint** ledgers were checked; cleanup failures were empty. Freshness checks retain the disclosed 100ms transport/invalidation slack, not an exhaustive consistency proof.
- Eight exploratory retention selections occurred in each scan/shift trial: **48 total**, all ultimately resolved, with zero remaining exploratory observations. Peak unresolved exploration was 4. All sampled rate and unconfirmed-skip guards stayed within the frozen 8-per-sliding-second and 32-suggestion caps; unit tests exercise saturation. These are diagnostic selection limits, not counts of extra actual writes or a global write-concurrency cap.
- V2's learning ledger explicitly excluded **6,091 closed unselected outcomes**, including censored records. Audit-only outcomes were not converted into negative labels. Selected learning/censoring, retired samples, partial/size exclusions, and open observations balance independently from ground-truth proposal totals.
- All final physical queues drained and final pruning was idle. Actual prepared outcomes totaled **47,213 stored and 1,088 obsolete**, with no failed/fast-dropped prepared writes or measured queue-drop deltas. Resource controls were still active: scan shedding 852/871/873, pruning 1,382/1,377/1,377, and one volume pause per repetition; shifts pruned 1,371/1,374/1,377 files and shed 2/2/0. No proposed guard prevented this actual work.
- Tracking remained within the 4,096 cap (observed peaks 743–1,669). No OOM eviction was reported. Peak sampled cgroup use was 110.14MiB against 192MiB; peak sampled JS heap was 32.77MiB against the 96MiB setting. Sampling can miss brief peaks, and packed-byte targets are not total memory bounds.
- The study has no enforcing or two-tier performance control. Passive Redis costs still come from the unchanged actual cache, and selected physical-cost samples can be unavailable when tracking metadata is lost. Real skipping changes residency, fallback traffic, sample availability, timing, and exploration costs; this is not a complete counterfactual simulation.

## Validation and next gate

The implementation passed 1,133 unit tests across 105 files, 18 required live-Redis tests across 2 files, source/test type checks, both lint commands, ESM/CJS/declaration builds, 9 outside-workspace consumer entry points and compiled-worker checks, documentation build, and six-backend checkpoint/exploration smoke contracts. The small smoke still exercised spill failures/drop fallback; its timings and storage counters are not performance evidence. The README badge matches the full suite.

Keep actual admission unchanged. The next step is a narrowly scoped, explicitly opt-in enforcing experiment only after fallback-residency, metadata cleanup, live exploration, and freshness/resource safety contracts are designed and tested. Compare it against existing spill and fixed/expanded-RAM controls with predeclared budgets, varied payloads/backends, and failure/shift scenarios. The current guard's safer-looking proposal counts are not permission to ship a universal adaptive policy.

The previous [v1 held-out findings](2026-11-16-spill-calibration.md) and all earlier unfavorable evidence remain unchanged. Retain/upload the ignored exact traces, request samples, all reason rows, measurements, before/after snapshots, and timed checkpoint artifacts when publishing this summary.
