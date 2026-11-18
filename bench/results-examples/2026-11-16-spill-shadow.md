# Cost-aware spill shadow: first diagnostic experiment — 2026-11-16

**Decision: keep the bounded diagnostic instrument; do not promote `reuse-cost-v0` to an enforcing admission policy.** Scans showed almost no observed reuse, while many proposed skips under pressure/churn were reused. Reuse alone does not establish net benefit, and no hypothetical skipped-write CPU, p99, or Redis savings are claimed.

## Experiment and provenance

```sh
pnpm build
pnpm bench:compare --spill-shadow --spill-shadow-max-tracked 4096 --spill-shadow-window-ms 5000 --providers tricache-2tier,tricache-3tier,tricache-2tier-expanded --profiles pressure,scan,churn --repetitions 3 --requests 10000 --rate 500
```

- Artifact run: `e95917a8-ccc6-4b08-aeaa-35490d6693ad`, under ignored `bench/results/`. The captured command used `--skip-build` to reuse its exact fingerprinted image.
- Compiled/adapter/lockfile fingerprint: `29d8b82844b263758ca10a4e859d8b15f986b69e4b6a600801bece6a12388603`.
- Benchmark image: `sha256:5aeb2c34a00140506113066eab1bf83198cc58e817b41f1b03d59c248d68c249`.
- Linux Docker applications and Redis, Node 24.22.1, Redis 7.4.12, SQLite index. Windows Node controller on AMD Ryzen 5 5500U; base images pinned by digest.
- Each application: 1 CPU, 192MiB container ceiling, 96MiB V8 heap, no extra swap allowance, `UV_THREADPOOL_SIZE=4`. Fresh Redis: 1 CPU/128MiB, `allkeys-lru`, maxmemory 70% of its ceiling.
- Fixed L1: 256-entry/1MiB packed-byte targets. Spill: 8MiB target on a real 16MiB tmpfs mount. Expanded two-tier reallocates the spill target to RAM under the same process/container ceilings.
- Each trial: 10,000 scheduled requests at 500/s (about 20 seconds), concurrency 16, 2KiB payload target, 60s TTL, synthetic origin with 8ms configured delay. Pressure/churn prime 1,024 shuffled keys; scan primes 64 hot keys, then mixes hot reads with unique keys. Churn includes 5% writes.
- One replica, immutable payloads, W-TinyLFU, no SWR/compression/encryption/adaptive TTL/library backplanes. Memory sampling: 50ms. Freshness checks allow the disclosed 100ms transport/invalidation slack.

Only three-tier enables the shadow. **Actual writes remain governed by the existing policy, not the proposed spill/skip decision.** Every row is explicitly ineligible policy-performance evidence. Observer work is included in measured application CPU; there is no separate non-shadow three-tier run isolating its overhead.

The image was frozen before an additional deterministic same-version read-attribution regression was found. Final source now requires the disk read to have started after the tracked physical commit; an older read finishing asynchronous validation cannot credit a newer re-spill. It also preserves the original default disk-helper result shape when shadow is off. These fixes are tested separately and are **not silently folded into the captured totals**. Results below identify their original fingerprint, not the final build or an enforcing policy.

## All actual backend measurements

These are measurements of unchanged cache behavior with diagnostics enabled, not adaptive-policy results. Total p99 includes scheduled-arrival backlog; service p99 is dispatch-to-response. CPU is application user+system time, including final drain but not origin/Redis/load-generator CPU. Redis commands include transactions/metadata and exclude measurement INFO; wire accounting still includes instrumentation.

| Profile | Backend | Run | p99 total ms | p99 service ms | Redis commands | Origin attempts | CPU ms | Peak cgroup MiB |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| pressure | Fixed two-tier | 1 | 17.52 | 5.39 | 9956 | 0 | 4862.31 | 91.54 |
| pressure | Three-tier + shadow | 1 | 18.15 | 6.83 | 28 | 0 | 7703.58 | 89.16 |
| pressure | Expanded two-tier | 1 | 15.51 | 4.18 | 0 | 0 | 3390.59 | 66.66 |
| scan | Three-tier + shadow | 1 | 42.67 | 38.47 | 25390 | 5078 | 14682.58 | 88.35 |
| scan | Expanded two-tier | 1 | 25.39 | 16.30 | 25390 | 5078 | 9685.59 | 85.22 |
| scan | Fixed two-tier | 1 | 24.87 | 16.28 | 25394 | 5078 | 9561.73 | 73.92 |
| churn | Expanded two-tier | 1 | 21.47 | 14.50 | 2736 | 448 | 4714.43 | 74.32 |
| churn | Fixed two-tier | 1 | 20.30 | 14.28 | 11487 | 448 | 5864.99 | 68.14 |
| churn | Three-tier + shadow | 1 | 22.33 | 16.46 | 2737 | 449 | 9003.05 | 90.47 |
| pressure | Three-tier + shadow | 2 | 18.61 | 6.67 | 20 | 0 | 7730.18 | 92.84 |
| pressure | Fixed two-tier | 2 | 16.18 | 5.34 | 9568 | 0 | 4757.96 | 67.33 |
| pressure | Expanded two-tier | 2 | 15.80 | 4.32 | 0 | 0 | 3310.07 | 65.42 |
| scan | Fixed two-tier | 2 | 24.63 | 16.12 | 24774 | 4954 | 9469.85 | 65.95 |
| scan | Expanded two-tier | 2 | 25.43 | 16.40 | 24770 | 4954 | 9605.46 | 84.01 |
| scan | Three-tier + shadow | 2 | 48.17 | 39.01 | 24770 | 4954 | 14932.65 | 89.24 |
| churn | Expanded two-tier | 2 | 21.67 | 14.65 | 2735 | 449 | 4753.87 | 69.46 |
| churn | Three-tier + shadow | 2 | 22.13 | 16.72 | 2766 | 451 | 9153.82 | 86.38 |
| churn | Fixed two-tier | 2 | 20.32 | 14.36 | 11797 | 451 | 5867.94 | 71.55 |
| pressure | Expanded two-tier | 3 | 15.89 | 4.44 | 0 | 0 | 3567.71 | 65.82 |
| pressure | Fixed two-tier | 3 | 17.01 | 6.00 | 9760 | 0 | 6061.01 | 66.73 |
| pressure | Three-tier + shadow | 3 | 18.52 | 7.22 | 24 | 0 | 7924.88 | 92.59 |
| scan | Fixed two-tier | 3 | 25.07 | 16.43 | 25323 | 5063 | 9615.33 | 66.21 |
| scan | Three-tier + shadow | 3 | 45.99 | 40.18 | 25319 | 5063 | 15209.92 | 98.11 |
| scan | Expanded two-tier | 3 | 25.42 | 16.48 | 25315 | 5063 | 9753.89 | 84.38 |
| churn | Three-tier + shadow | 3 | 20.99 | 16.22 | 2435 | 400 | 8867.81 | 88.52 |
| churn | Expanded two-tier | 3 | 20.38 | 14.48 | 2452 | 401 | 4816.61 | 69.46 |
| churn | Fixed two-tier | 3 | 20.11 | 14.22 | 11564 | 400 | 5809.07 | 67.21 |

The scan cost is visible: three-tier+shadow median service p99 was 39.01ms versus 16.28ms for fixed two-tier, with essentially the same Redis/origin traffic. Expanded RAM again made zero measured Redis commands under pressure. These observations motivate further engineering; they neither isolate shadow overhead nor establish an adaptive-policy advantage.

## Shadow observations: every repetition

Counts are **prepared-write episodes**, not distinct-key population statistics or request percentiles. They are cumulative from main-backend creation and include priming. A prepared episode has one observed accepted disk reuse, no observed reuse within its five-second/original-expiry window, a censored result, or an open observation. Skips below were proposals only; the cache still attempted the writes.

| Profile | Run | Prepared | Proposed skip | Skip reused | Skip no observed reuse in window | Skip censored | Skip open | Proposed spill |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| pressure | 1 | 3235 | 1157 | 568 | 529 | 1 | 59 | 2078 |
| pressure | 2 | 3087 | 1197 | 588 | 528 | 0 | 81 | 1890 |
| pressure | 3 | 3192 | 1274 | 635 | 555 | 2 | 82 | 1918 |
| scan | 1 | 3999 | 830 | 1 | 828 | 1 | 0 | 3169 |
| scan | 2 | 3998 | 871 | 1 | 859 | 11 | 0 | 3127 |
| scan | 3 | 3999 | 872 | 1 | 865 | 6 | 0 | 3127 |
| churn | 1 | 3041 | 2267 | 1059 | 876 | 52 | 280 | 774 |
| churn | 2 | 3116 | 2226 | 1065 | 804 | 64 | 293 | 890 |
| churn | 3 | 3073 | 2308 | 1084 | 879 | 62 | 283 | 765 |

The proposed-spill cohort is retained too; it must not be omitted when evaluating the heuristic:

| Profile | Run | Spill reused | Spill no observed reuse in window | Spill censored | Spill open |
|---|---:|---:|---:|---:|---:|
| pressure | 1 | 1170 | 617 | 4 | 287 |
| pressure | 2 | 1000 | 610 | 4 | 276 |
| pressure | 3 | 1072 | 577 | 2 | 267 |
| scan | 1 | 0 | 2624 | 145 | 400 |
| scan | 2 | 0 | 2477 | 168 | 482 |
| scan | 3 | 0 | 2682 | 85 | 360 |
| churn | 1 | 483 | 198 | 25 | 68 |
| churn | 2 | 543 | 259 | 33 | 55 |
| churn | 3 | 466 | 222 | 20 | 57 |

Across repetitions, observed reuse among **resolved, non-censored skip episodes** was 1,791/(1,791+1,612) = 52.63% for pressure, 3/(3+2,552) = 0.12% for scan, and 3,208/(3,208+2,559) = 55.63% for churn. These are descriptive counts, not accuracy/significance claims. Reuse can still fail to repay preparation/save cost; absence of reuse within five seconds is not proof that an entry would never be valuable later. Open/censored records are excluded, not counted as successful skips.

In scans, all 2,573 skip proposals used the low-reuse rule, while all 9,423 retain proposals were insufficient-cost-sample fallbacks, not measured positive-utility decisions. The frequency sketch is approximate and a relevant cost window lacked 16 samples. This is evidence to improve calibration and bounded exploration, not a reason to hard-code the synthetic `scan:` prefix into production admission.

## Resource, correctness, and censoring checks

- All 27 trials completed: **270,000 measured requests** with no HTTP, checksum/identity, stale-version, or expired-value flags. Original-expiry, singleflight, and mutation probes passed. Matched provider traces (including priming), runtime versions, Docker CPU/memory/swap quotas, and physical namespaces were checked. Cleanup failures were empty.
- All nine shadow snapshots balance per-proposal outcomes and retain the 4,096-entry cap; peak tracking was only 768–1,382. No capacity-censored episodes occurred in this experiment. Both sampling boundaries had no active/pending physical writes; no failed or fast-dropped prepared writes occurred. Two pressure writes completed as obsolete, explicitly separated from committed writes.
- Scans still exercised existing resource controls: 888/765/874 measured-phase spill-shedding events, 1,379/1,376/1,375 pruned files, and one low-volume-space pause per repetition. Final scan cache data was 6,251–6,260KiB against the 8MiB logical target. That target is not total tmpfs use: SQLite/other files also need headroom. All pruning was idle at the final snapshots; no watchdog bypasses were observed.
- Censoring remained visible: 416 scan removals, 252 churn invalidations, and replacement episodes. None became no-reuse evidence. Original expiry, pending writes, and unknown versions are distinct from hypothetical avoided work.
- Peak sampled cgroup usage across the matrix was 98.11MiB against 192MiB; peak sampled JS heap was 36.01MiB against the 96MiB heap setting. **This did not establish a near-heap-limit workload or the need to move available RAM into spill.** Sampling can miss brief peaks, and packed-byte targets are not complete memory footprints.
- Cost means are rolling wall-time samples, not exclusive CPU. For pressure, only 5–7 Redis read operations occurred during each measured phase, so the single-Redis cost window still contained priming observations. A future controller needs fresh, bounded sampling and must avoid self-reinforcing feedback when its choices suppress observations.
- Host/VM contention is uncontrolled. A small attribution regression/type check ran during the frozen diagnostic matrix; this is another reason not to turn its timings into significance or policy-speed claims.

An earlier six-backend smoke run (`7236d0e2-e602-4bb8-a086-785d19c4cf2d`, same fingerprint) used a 128-entry/500ms tracker and the smaller smoke quotas. It passed the request/freshness/accounting contracts but recorded 94 stored, 9 failed, and 281 dropped prepared writes. Its 292 censored skip episodes were not treated as avoided work. The smoke mount was 2MiB; metadata headroom is a possible explanation, not an established diagnosis from counters alone. Its timings and failure/drop rates are not performance evidence.

## Final source validation

The final source, including read-start attribution fencing, passed **1,093 unit tests across 103 files**, 18 required live-Redis tests across 2 files, source/test type checks, both lint commands, ESM/CJS/declaration builds, outside-workspace consumers for 9 entry points and the compiled worker, and the documentation build. The README badge matches the full suite.

Final six-backend shadow smoke run `4b660332-1c43-4dd2-94ab-6714bc917aa9` used fingerprint `4fd2dfa517df20e0ad62dd99da2eb3f17b127d3497dbda8778747937e70c2a29` and image `sha256:e9dc7ee06bf88ce02f9f968c7232965fa11fe57f4e9e500ce02ac9ca9d135504`. All request/freshness/accounting contracts passed; its small-quota three-tier run still recorded 94 stored, 9 failed, and 282 dropped prepared writes, with 293 censored observations. These counters remain visible, not a policy win. This validates final-build wiring, not a repeat of the longer matrix or a performance claim.

## Next gate

Keep shadow disabled by default and leave actual admission unchanged. Next, add reason-by-outcome evidence and improve cold/reuse and cost-freshness calibration with bounded exploration. Only then test opt-in enforcement against existing spill plus fixed-L1 and expanded-RAM controls, with predeclared CPU/service-tail/resource budgets and freshness checks. A scan-specific opportunity is not proof of a general policy win.

Retain/upload the ignored raw reports, measurements, exact traces, request samples, and shadow before/after snapshots when publishing these findings. Earlier [pressure](2026-11-16-pressure.md), [churn](2026-11-16-churn.md), and [filesystem fast-path](2026-11-16-spill-fastpath.md) evidence remains unchanged.
