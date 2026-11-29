# Local candidate improvement evidence — November 29, 2026

The resource-safety and operating examples passed local and Linux correctness checks. The completed healthy matrices and outage study do **not** establish performance superiority: spill reduced Redis commands with higher median tail latency and CPU in the healthy matrices, while the expanded-RAM control fit the same container/heap ceilings. The outage study returned exit 1, retaining one invalid fault-timing capture and one control request error; spill did not pass its unchanged screen. Independent pilots, live cloud-provider validation and verified physical SSD/NVMe evidence remain absent.

## Identity and scope

The [protocol](../IMPROVEMENT_PROTOCOL.md) was recorded before measurement, with a final-matrix addendum before final-candidate runs. The starting and final candidates are separate frozen directories under `C:\Users\zadka\AppData\Local\Temp\opencode\tricache-improvements-20261129`. Raw artifacts remain there, outside Git; this summary does not replace them. The [validation manifest](./2026-11-29-candidate-validation.json) records their fingerprints/hashes and separates passing checks from failed or unavailable evidence.

| Snapshot/run | Identity | Evidence |
| --- | --- | --- |
| Frozen starting candidate | Fingerprint `6e7bd147a44c28f464308abeebd925d1a14dbcd3161f602c874cf27169d4fae4`; image `sha256:debdc1472beae3019cab9f28fbe1e06d1b0a6c0a6be37faa26617589e5f42ce1` | Run `b5e756e8-868a-4504-b324-8655ad0a0ff5`: 36 measured 2 KiB tmpfs trials, six backends; 30 eligible. |
| Final candidate | Fingerprint `1d16042d42f24c49cfe4db54a8ce0b5987851aa69d8a7dff9264da65ce6d930e`; image `sha256:f03bb8554e1faf74f9e064da002ba8c165fc13dacae298f2768549b33b7e3f64` | Run `3c6cbcf9-5326-4a0c-8cdb-d425791a6197`: 42 measured 2 KiB tmpfs trials, seven backends; 36 eligible. |
| Final candidate, 32 KiB | Same final fingerprint/image | Run `08b27db7-fdff-4049-9312-b8149b9fca51`: 42 measured tmpfs trials, seven backends; 36 eligible. |
| Initial overlay attempt | Same final fingerprint/image | Run `2c501616-b546-418b-95f3-c49809d4ba08`: 18 attempts, six incomplete spill startups; command exited 1. No storage comparison is established by this failed run. |
| Corrected storage harness | Fingerprint `a0c2e9ca3bbfdadc7b6403d07d3ccac16abd0d766b02623f0e39bdda24447b32`; image `sha256:e6c3a0678fe6197700e8a93b6476e6b62bcdee64aa3b5958925cba18c1e310e8` | Only `bench/compare/app.ts` changed to validate the selected storage medium. All 63 compiled artifacts match the original final candidate byte for byte; the outage protocol is unchanged. |
| Corrected overlay measurement | Same corrected-harness fingerprint/image | Run `f6b0a23c-c46c-488a-a6f8-c8ad2a3ba67b`: all 18 trials eligible; no errors/freshness flags or cleanup failures. |
| Final three-replica outage | Original final fingerprint/image `1d16042d…` / `sha256:f03bb855…` | Run `4b3679d8-3301-4e77-8b41-aee3368bc891`: 18 complete trial records; 17 valid captures, one timing-invalid capture; command exited 1. |
| New LRU control smoke | Same final fingerprint; run `bf6ad453-c9c5-4a23-b549-5e3bb0252030` | Pressure/churn wiring and preflights passed. Both trials remain ineligible performance evidence. |

The Windows Node 24.22.1 controller uses an AMD Ryzen 5 5500U and Linux Node 24.22.1 Docker containers. Unrelated host/VM services were not stopped or controlled. Each app has one CPU, 192 MiB container memory, no additional swap and a 96 MiB V8 heap. Redis and the synthetic HTTP origin each have one CPU/128 MiB. The origin delay is 8 ms; this is not a database or production trace.

Pressure/churn each use three repetitions, 2,000 offered requests at 500/s, concurrency 16, 60-second TTLs and immutable payloads. Fixed L1 is 256 entries/1 MiB; spill adds an 8 MiB byte target; expanded two-tier reallocates that target to L1. Logical cache budgets do not equate retained heap. Compression, encryption, SWR, adaptive TTL and library backplanes are disabled. The resource changes affect worker, stream and decoder paths that this healthy benchmark does not exercise, so timing differences from the starting candidate do not isolate their cost or establish an optimization.

The final matrix adds pinned `lru-cache@11.5.3` with node-redis and a disclosed benchmark-owned singleflight, deadline and mutation/delete wrapper. It has no retrospective starting-candidate result. The other versions, exact trace hashes, preflight observations, Docker quotas, per-request samples and resource measurements are retained in each raw `report.json` and companion files.

## Completed final-candidate 2 KiB tmpfs comparison

Medians are over three eligible trial-level observations; ranges are trial p99 ranges, not pooled request percentiles. CPU is user+system time over measurement/drain. Cgroup memory includes tmpfs and can miss short peaks. All 42 captures completed and cleanup failures were empty.

| Profile | Backend | Eligible trials | p99 ms: median (range) | CPU ms | Redis commands | Peak cgroup MiB |
| --- | --- | ---: | --- | ---: | ---: | ---: |
| pressure | TriCache fixed two-tier | 3 | 19.20 (18.85–101.31) | 1576.76 | 2520 | 61.55 |
| pressure | TriCache ordinary spill | 3 | 52.79 (19.50–56.45) | 2720.41 | 60 | 80.34 |
| pressure | TriCache expanded two-tier | 3 | 17.08 (17.05–18.46) | 1284.66 | 0 | 64.22 |
| pressure | BentoCache | 3 | 18.83 (18.11–19.22) | 1436.05 | 586 | 61.47 |
| pressure | cache-manager/Keyv | 3 | 22.34 (19.08–23.49) | 1471.10 | 585 | 66.51 |
| pressure | node-redis CSC wrapper | 3 | 18.83 (18.46–19.19) | 1392.65 | 617 | 64.14 |
| pressure | LRU/Redis composition | 3 | 18.13 (17.27–19.06) | 1298.00 | 586 | 61.32 |
| churn | TriCache fixed two-tier | 3 | 27.41 (25.67–82.89) | 2370.25 | 2735 | 62.69 |
| churn | TriCache ordinary spill | 3 | 87.38 (23.34–113.36) | 3491.85 | 589 | 79.58 |
| churn | TriCache expanded two-tier | 3 | 30.69 (20.22–55.42) | 1625.51 | 505 | 65.17 |
| churn | BentoCache | 0 | Ineligible in all repetitions | — | — | — |
| churn | cache-manager/Keyv | 0 | Ineligible in all repetitions | — | — | — |
| churn | node-redis CSC wrapper | 3 | 22.23 (19.50–22.36) | 1747.36 | 899 | 64.07 |
| churn | LRU/Redis composition | 3 | 21.68 (20.82–107.00) | 1415.11 | 808 | 61.36 |

All 84,000 requests completed with zero HTTP errors. TriCache recorded zero response correctness/freshness flags. BentoCache and cache-manager failed the churn mutation-fence preflight in all repetitions; their raw measurements remain retained and ineligible. The 47 response correctness/freshness flags across the matrix occurred in those ineligible churn rows; flags are not necessarily distinct requests. No backend's incompatible result is promoted as an equivalent speed win.

The frozen starting candidate also retained every repetition and six ineligible competitor churn rows. Its median pressure p99 was 19.44 ms fixed two-tier, 107.11 ms spill and 18.90 ms expanded two-tier; churn medians were 28.34, 237.23 and 21.24 ms respectively. Large ranges and uncontrolled host activity prevent interpreting the later medians as an attributed implementation speedup.

## Completed final-candidate 32 KiB tmpfs comparison

This is a separate capacity/workload condition with the same CPU, container-memory, byte targets and offered load. `entryLimit()` reduces the effective fixed-L1 limit to 31 entries and expanded two-tier to 283; the generated working set changes with that limit. Do not pool these observations with the 2 KiB matrix or interpret them as only a payload-size change on an identical key trace.

| Profile | Backend | Eligible trials | p99 ms: median (range) | CPU ms | Redis commands | Peak cgroup MiB |
| --- | --- | ---: | --- | ---: | ---: | ---: |
| pressure | TriCache fixed two-tier | 3 | 4399.35 (2735.70–5406.64) | 7687.48 | 2396 | 71.39 |
| pressure | TriCache ordinary spill | 3 | 5143.14 (3473.42–5347.24) | 9433.48 | 1532 | 97.52 |
| pressure | TriCache expanded two-tier | 3 | 51.91 (14.43–339.47) | 3012.78 | 0 | 67.49 |
| pressure | BentoCache | 3 | 471.31 (81.54–2398.68) | 4490.32 | 722 | 72.36 |
| pressure | cache-manager/Keyv | 3 | 350.39 (181.77–883.91) | 4292.49 | 701 | 68.12 |
| pressure | node-redis CSC wrapper | 3 | 1633.90 (584.73–4418.17) | 5531.57 | 756 | 70.70 |
| pressure | LRU/Redis composition | 3 | 2744.93 (1915.38–3990.82) | 6127.63 | 724 | 65.77 |
| churn | TriCache fixed two-tier | 3 | 2650.91 (1781.69–2952.21) | 6368.72 | 2608 | 77.06 |
| churn | TriCache ordinary spill | 3 | 2644.84 (2155.92–6161.76) | 6733.04 | 1745 | 94.00 |
| churn | TriCache expanded two-tier | 3 | 1754.87 (262.92–2282.42) | 5425.81 | 446 | 74.17 |
| churn | BentoCache | 0 | Ineligible in all repetitions | — | — | — |
| churn | cache-manager/Keyv | 0 | Ineligible in all repetitions | — | — | — |
| churn | node-redis CSC wrapper | 3 | 1507.34 (31.52–6225.93) | 5531.51 | 1008 | 65.59 |
| churn | LRU/Redis composition | 3 | 2281.29 (108.17–4379.89) | 6147.92 | 930 | 62.05 |

All 84,000 requests completed with zero HTTP errors. TriCache again recorded zero response correctness/freshness flags. The six BentoCache/cache-manager churn rows failed mutation preflight; all 91 response-check flags occurred in those ineligible rows. Cleanup failures were empty. Several total p99 values include seconds of dispatch backlog; they are not single cache-call latencies. The wide trial ranges and large tails prevent a general performance conclusion or a claim that this offered load meets a production SLO.

## Overlay harness failure and correction

The first overlay run retained twelve complete two-tier trials and six incomplete spill trials. The startup guard still unconditionally required tmpfs for spill, despite the new runner option. This is a harness wiring failure, not measured spill latency. All trial records and the exit-1 result remain in the original snapshot.

The corrected harness requires observed overlay magic `0x794c7630` when overlay is selected and retains the original tmpfs guard otherwise. Its local typecheck and benchmark lint passed. The subsequent three-case overlay smoke `d13290f5-9828-420e-8d8f-a79bc16170c5` reached the real overlay filesystem, but spill failed original-expiry preflight (`promotedBeforeExpiry: false`, post-expiry version 2). That smoke exited 1 and is retained as failed diagnostic evidence. The deadline gate was not relaxed; later measured rows are independently assessed against the same contract.

## Completed corrected 2 KiB overlay comparison

All 18 measured trials passed their unchanged preflights and eligibility gates, with 36,000 requests, zero HTTP/response-check flags and clean teardown. Every observed filesystem type was `2035054128` (`0x794c7630`, Linux overlay). This identifies the container filesystem, not its backing physical device.

| Profile | TriCache configuration | Eligible trials | p99 ms: median (range) | CPU ms | Redis commands | Peak cgroup MiB |
| --- | --- | ---: | --- | ---: | ---: | ---: |
| pressure | Fixed two-tier | 3 | 31.13 (18.42–129.82) | 2413.14 | 2584 | 61.46 |
| pressure | Ordinary spill | 3 | 343.51 (110.52–2852.98) | 4450.79 | 872 | 81.99 |
| pressure | Expanded two-tier | 3 | 24.25 (14.26–638.84) | 2404.93 | 0 | 65.72 |
| churn | Fixed two-tier | 3 | 439.06 (55.11–1910.48) | 4065.90 | 2699 | 63.03 |
| churn | Ordinary spill | 3 | 1476.87 (476.98–5424.72) | 6030.10 | 1128 | 85.61 |
| churn | Expanded two-tier | 3 | 127.68 (122.95–178.54) | 3104.67 | 491 | 65.00 |

In this run spill reduced Redis commands against fixed L1 while increasing median p99 and CPU. Expanded RAM fit the same container/heap limits. Spill medians were also higher than in the separate tmpfs run, but the wide ranges and uncontrolled host/VM activity prevent attributing that difference solely to the medium. These are separate harness fingerprints over byte-identical compiled libraries, not pooled repetitions or physical SSD/NVMe evidence.

## Completed three-replica outage study: failed acceptance

The unchanged [outage protocol](../compare/OUTAGE.md), SHA-256 `a92a9ac1cb8024002b582680bcbf192c893a10d36050350c9a2256eddf74d429`, uses three replicas, three repetitions, pressure/shift, 300/s and 24-second traces. Redis is stopped and restarted empty. The study retained all 18 trial records and 129,600 request timings; its controller journal ended `complete`, with no owned containers or cleanup failures.

**This is not a passing outage validation.** Shift/spill repetition 1 was invalid because the stop command began at 5.653 seconds, beyond the fixed 5.500-second allowed boundary. Pressure/expanded-two-tier repetition 1 had one recovery-phase client request error (status 0); the cause was not established. No response value/version/expiry flags were recorded. All 54 independent Redis recovery reads passed. The maximum sampled replica cgroup was 88.08 MiB against 192 MiB, including the invalid capture.

Every capture remains visible below, including the timing-invalid row. Healthy CPU is summed across the three replicas. Origin peaks use the common confirmed-down window; p99 includes scheduled-arrival backlog.

| Profile | Configuration | Repetition | Origin peak/s | Healthy CPU ms | Healthy p99 ms | Recovery p99 ms | Request errors | Capture |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| pressure | Fixed two-tier | 1 | 102 | 4247.82 | 70.82 | 131.40 | 0 | valid |
| pressure | Expanded two-tier | 1 | 53 | 2780.58 | 56.08 | 201.19 | 1 | valid capture; request error |
| pressure | Ordinary spill | 1 | 1 | 4008.51 | 18.86 | 97.85 | 0 | valid |
| shift | Expanded two-tier | 1 | 273 | 10776.62 | 564.74 | 53.13 | 0 | valid |
| shift | Ordinary spill | 1 | 270 | 12484.26 | 635.35 | 39.37 | 0 | invalid fault timing |
| shift | Fixed two-tier | 1 | 303 | 5089.90 | 39.47 | 111.05 | 0 | valid |
| pressure | Expanded two-tier | 2 | 0 | 1960.64 | 42.55 | 18.62 | 0 | valid |
| pressure | Fixed two-tier | 2 | 92 | 2583.76 | 19.02 | 27.49 | 0 | valid |
| pressure | Ordinary spill | 2 | 0 | 2894.25 | 20.71 | 19.80 | 0 | valid |
| shift | Fixed two-tier | 2 | 300 | 4480.37 | 32.03 | 25.92 | 0 | valid |
| shift | Ordinary spill | 2 | 271 | 4560.03 | 28.47 | 52.29 | 0 | valid |
| shift | Expanded two-tier | 2 | 272 | 3701.70 | 28.26 | 29.77 | 0 | valid |
| pressure | Ordinary spill | 3 | 1 | 3041.25 | 18.04 | 17.58 | 0 | valid |
| pressure | Fixed two-tier | 3 | 99 | 1941.52 | 18.23 | 257.10 | 0 | valid |
| pressure | Expanded two-tier | 3 | 0 | 1417.47 | 17.33 | 71.58 | 0 | valid |
| shift | Fixed two-tier | 3 | 301 | 5366.55 | 35.89 | 25.06 | 0 | valid |
| shift | Expanded two-tier | 3 | 274 | 3414.26 | 26.88 | 26.12 | 0 | valid |
| shift | Ordinary spill | 3 | 278 | 4432.92 | 34.24 | 30.26 | 0 | valid |

Pressure did not pass against both controls: healthy CPU failed in multiple pairs, zero-peak expanded-RAM controls offered no measurable relative origin-peak improvement, and the request error failed the zero-error gate in its pair. Shift includes an invalid first pair; the valid later pairs still fail peak-reduction, CPU and/or latency checks. No threshold was retuned and no failed capture was replaced with a favorable repetition. Descriptive medians over only the two valid shift/spill captures must not be presented as a complete three-repetition matched result.

## Diagnosis and correctness validation

The separate starting-candidate CPU-profile run `ef211bcb-a5df-4dd1-bab3-952439280bb2` retained four attempts. Three profiles passed validation; pressure/fixed-two-tier failed with `Invalid CPU profile sample` and remains incomplete. Valid profiles include filesystem load/open/close work, Redis pipeline/reply handling, HTTP serialization, idle and GC samples. These are diagnostic sampled wall times. No profile timing is eligible performance evidence, and no elective optimization or weakened atomic-read/freshness fence was adopted from them.

The current Windows/Linux suites passed **1,424 unit tests across 126 files**, source/test type checks, both lint scopes, package build, and ESM/CommonJS consumers across nine entry points plus the compiled worker after the async disk-read size guard. Final-source Linux validation passed **72 integration tests across 11 files** on Redis 7.4.12, with Redis required and no passing skip, production-start smoke, and the rename/index crash check. The crash check returned a safe cold miss after an injected exit between rename and SQLite insertion. Documentation built successfully on Windows; the Linux docs attempt failed because the slim validation image lacks Git. These validation updates do not change the fingerprints of the frozen measurements in this report.

Linux system probes passed normal, deadline and Redis-down shutdown; actual `EACCES` pruning/recovery in SQLite and file-only modes; and Redis stop/restart with a retained spill hit, 32 misses coalescing into one process-local origin call and an independent post-recovery Redis read. The deadline case returned after about 8 seconds with one physical write still active, then recovered safely. A bounded `destroy()` return therefore does not authorize deleting a still-owned spill directory.

The new provider-conformance failure regression verifies that admitted writes settle before cleanup. Local models cover adapter pagination, exact tag addresses, ordered misses and scoped clear. The Cloudflare fixture bundles for a browser target. Live Upstash was **not run**: dedicated credentials were absent and the command returned exit 2. Native Cloudflare behavior and fleet consistency remain unvalidated.

## Execution record and remaining external scope

All four planned final matrices now have records: 42 + 42 + 18 healthy trials and 18 outage captures. A completed record is distinct from passing eligibility or acceptance. The failed initial overlay matrix and smoke remain additional evidence. The original batch controller exited without a final journal record after recording the failed overlay stage; its first outage log was empty, no outage artifacts had been created and no controller remained running. Its cause is undetermined. Original logs/journal remain unchanged, and the resumed overlay/outage commands have separate logs and process records. The successful Windows/Linux correctness suites must not be described as a pass of the failed outage study.

Tmpfs consumes container memory. Container overlay is not a verified physical SSD/NVMe device. Live cloud checks require disposable provider access; independent pilots require actual participating teams, approved data and pre-agreed acceptance criteria. The [production guide](../../docs/production-start.md), [provider fixtures](../../docs/provider-conformance.md) and [three proposed pilot tracks](../../docs/pilot-runbook.md) are preparation, not deployment/adoption results.

Everything remains uncommitted on `1.0.3`. No commit, push, tag, publication, release PR or merge is part of this work.
