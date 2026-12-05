# Entry-bound admission calibration and held-out screen — 2026-11-19

**Decision: conservative sketch updates remain benchmark-only and no-go.** A control-only calibration selected cluster 12 under criteria fixed before measurement. On its reserved interval, unchanged W-TinyLFU reached the 2,000-entry ceiling at both byte budgets while using under 3 MiB of packed payload. The full-main gate was exercised more than 187,000 times per replay seed. The frozen conservative-update screen nevertheless failed: byte misses did not improve over W-TinyLFU at the 16 MiB target, and sampled RSS exceeded the allowed increase at both capacities.

## Calibration

The calibration plan and its hashes were saved before running either sample. It used unchanged W-TinyLFU only, 16 MiB packed-byte budget, 2,000-entry ceiling, the `[0,10)` warmup and `[10,30)` observation window, and three seeds. Entry occupancy and byte use were measured in the observation window, not inferred from the entire replay. Instrumented results reproduced plain replay counts and policy counters. The primary target was selected by the predeclared order: cluster 12 was the first eligible sample. No candidate was run and the `[60,70)` warmup / `[70,110)` evaluation interval was not replayed during calibration.

| Cluster | Measured rows | Reads | Sets | Set share | Peak entries, each seed | Peak packed bytes, each seed | Full-main comparisons, each seed | Byte-overflow calls |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 12 | 94,740 | 19,464 | 75,276 | 79.46% | 2,000 | 2,887,471 (2.75 MiB) | 93,868 | 0 |
| 40 | 125,645 | 63,178 | 62,467 | 49.72% | 2,000 | 4,395,512 (4.19 MiB) | 104,371 | 0 |

Both passed every control eligibility check across all three seeds. Separate offline gate diagnostics, run after calibration without changing its criteria, confirmed many candidate/victim losses: 91,712 per seed in cluster 12 and 98,719 in cluster 40. Those are comparison events, not dropped incoming `set` calls. The diagnostic and source records are retained with the raw calibration output.

## Frozen held-out evaluation

The candidate, controls, thresholds, source hashes and freeze were recorded before parsing the reserved interval. The 40-second measured window contains 188,567 source rows: 151,532 `set` operations (80.36%) and 37,035 reads. Every configuration used three paired seeds, the same Node `SmartMemoryCache`, synthetic Buffer payloads, MessagePack codec, entry/byte limits and no spill or Redis.

| Capacity | Policy | Read misses | Byte misses | Median CPU ms | Median sampled peak RSS MiB | Peak entries |
|---:|---|---:|---:|---:|---:|---:|
| 4 MiB | W-TinyLFU | 96.67% | 96.73% | 1,344 | 325.68 | 2,000 |
| 4 MiB | S3-FIFO | 97.37% | 97.94% | 1,313 | 409.96 | 2,000 |
| 4 MiB | Conservative updates | 95.89% | 97.10% | 1,360 | 397.66 | 2,000 |
| 16 MiB | W-TinyLFU | 96.67% | 96.73% | 1,374 | 325.10 | 2,000 |
| 16 MiB | S3-FIFO | 97.37% | 97.94% | 1,469 | 410.17 | 2,000 |
| 16 MiB | Conservative updates | 95.89% | 97.10% | 1,391 | 406.14 | 2,000 |

At 16 MiB, conservative updates were **0.37 percentage points worse** in byte misses than unchanged W-TinyLFU, rather than the required 2-point improvement. CPU was within the frozen allowance, but sampled RSS was **81.04 MiB higher**. Against S3-FIFO, conservative updates improved both miss measures and stayed within resource limits, but the screen requires passing against the unchanged implementation too. At 4 MiB, candidate RSS was **71.98 MiB higher** than W-TinyLFU, exceeding the guardrail. Therefore the combined screen is no-go.

## Interpretation and limits

This confirms a repeatable entry-bound regime in a write-heavy public trace; it does not establish that conservative updates fix the collision-amplified losses diagnosed on cluster 13. The replay uses synthetic payloads and a single L1 process. It does not measure application p99, cgroup memory, Redis, disk spill, freshness under concurrent mutations, or customer benefit. The trace is from the same historical Twitter collection, so this is an independent time window rather than an independent production system. No algorithmic novelty or product-rating change follows.

**Next step:** stop tuning conservative updates against this spent interval. Either pause policy work, or propose a new, literature-reviewed mechanism and calibration/evaluation protocol before opening another untouched workload. Preserve W-TinyLFU and S3-FIFO as controls; any replay pass still needs matched full-service validation.

## Provenance

- Frozen eligibility calibration plan SHA-256: `bc9a1e74c9ea080c91c29159ce63705a3c3593ef00faf8a513a9a030ef1c31f7`.
- Calibration report: ignored `bench/results/public-trace/calibration-bcd5a1ca-8e58-43f7-8bd0-b6ed10223a67/report.json`; its calibration-only source plan and raw gate analysis are preserved in the same directory.
- Evaluation run: `0bba845a-5195-4f83-8b93-ceb78b4cc047`; freeze SHA-256 `4c6fcce85f5d19c79f07608a7be0a73befc6d096598c0272e87ada104a57db2b`.
- Raw evaluation report, original runner output, projection, and all 18 worker records: ignored `bench/results/public-trace/entry-policy/0bba845a-5195-4f83-8b93-ceb78b4cc047/`. The checked-in report adds a metadata correction (`candidateReplayed: true`) while preserving the original JSON output and its SHA-256 beside it; trial rows and the frozen screen are unchanged.
- Twitter cluster 12 blob: `f06b2902042029757bf1e9782ad2ae9497c8efbf`; sample SHA-256 `f4a60e7dd186e12af7b9c82190b94a4cf31d1eb54861579fff1a6798234efef6`; held-out projection SHA-256 `3c8e5535e11985f3ce2c1b2375784a7ef09d666938a4e9b70d4908259b470f84`.
- Protocols: [calibration](../public-trace/CALIBRATION.md) and [frozen entry-bound screen](../public-trace/ENTRY-POLICY.md). Source trace is licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

The calibration protocol's command examples were updated from direct Node invocations to the equivalent `pnpm` alias after that run. The archived `protocol.md` snapshot and its recorded hash are authoritative for the frozen calibration; eligibility rules, source inputs, and windows were unchanged.
