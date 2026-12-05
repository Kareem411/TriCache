# Multi-replica Redis outage comparison — 2026-11-18

**Decision: ordinary spill did not pass the predeclared screen against both two-tier controls.** It materially reduced outage origin traffic compared with the fixed L1 on the warm pressure trace, but expanded RAM did as well, with less healthy-period application CPU. A shift to previously unseen keys still reached the origin. This is useful evidence about a specific tradeoff, not a customer validation or a reason to enable another admission policy.

## Protocol and provenance

The [protocol](../compare/OUTAGE.md) and numerical checks were fixed before measured trials. The two workloads, three controls and three repetitions produced **18 trials and 129,600 measured requests**. No trial was excluded and no acceptance threshold was adjusted after seeing measured results.

```sh
pnpm build
pnpm bench:outage --replicas=3 --repetitions=3 --rate=300 --seed=3735928559
```

- Run: `b1642a99-f9c4-454e-bb6d-a98be4dbcd5a`.
- Compiled/adapter/lockfile fingerprint: `1be2ceb36d95dfc1fc6c5294f72b4d8e9762a8960c2527e056c1e00740929e00`.
- App image: `sha256:c8a6b5425205a3f70ba40e86cd55c7f3be3833108a5f7ff1f97e91ec52c98fbc`.
- Frozen protocol SHA-256: `a92a9ac1cb8024002b582680bcbf192c893a10d36050350c9a2256eddf74d429`.
- Windows Node 24.22.1 controller on AMD Ryzen 5 5500U; Linux Node 24.22.1 app containers. Base images and benchmark dependencies are pinned. Host/VM contention and unrelated services were not eliminated.
- Three app replicas per trial, each one CPU, 192MiB container memory including tmpfs, 96MiB V8 heap, no extra swap. A shared Redis and synthetic HTTP origin each have one CPU and 128MiB. This tests multiple app processes, not cross-host failure isolation.
- W-TinyLFU; immutable 2KiB payloads, 60s TTL, 8ms synthetic origin, 300 offered requests/s across replicas and 16 outstanding requests globally. No compression, encryption, SWR, adaptive TTL, backplane, or workload writes.
- Fixed L1: 256 entries/1MiB; ordinary spill: the same L1 plus 8MiB tmpfs; expanded two-tier: the spill byte target added to L1 under the same heap/container ceilings. These are matched TriCache controls, not a supplied customer stack or a fully tuned external implementation.
- Every replica was warmed in the same seeded/shuffled key order. Routing distributes each block of requests across replicas independently of key. Provider order rotates/reverses between trials.
- Redis command timeout 250ms, breaker threshold five failures, cooldown 1500ms are disclosed study overrides, not package defaults. No health ping or proof probe runs during measured traffic or on the eviction path.
- Each trace lasts 24s: healthy 0–5s, stop transition 5–8s, common confirmed-down window 8–14s, recovery 14–24s. Redis restarts **empty**, with persistence disabled. The shift introduces a fresh key bank at 11s.

Raw `report.json`, the generated report, all requests and traces, origin arrivals, per-replica resources, setup/fault/recovery observations, protocol snapshot and controller cleanup state remain under ignored `bench/results/outage/b1642a99-f9c4-454e-bb6d-a98be4dbcd5a/`. Preserve those artifacts with any published summary; this Markdown file is not a replacement for them.

## Descriptive medians

These are medians of three trial-level observations, not pooled request percentiles. CPU is summed application user+system CPU across three replicas during the approximately five-second healthy segment, including sampling overhead. Cgroup memory is the maximum sampled single-replica peak, not a sum of unrelated replica maxima. Request p99 includes dispatch backlog.

| Profile | Configuration | Origin peak reads/s, common down window | Healthy p99 ms | Healthy app CPU ms | Healthy peak MiB | Recovery p99 ms |
|---|---|---:|---:|---:|---:|---:|
| pressure | Fixed two-tier | 98 | 17.43 | 1749.07 | 66.20 | 26.06 |
| pressure | Expanded-RAM two-tier | 0 | 16.80 | 1264.66 | 66.71 | 16.52 |
| pressure | Ordinary spill | 0 | 17.80 | 2524.86 | 75.50 | 16.80 |
| shift | Fixed two-tier | 301 | 28.07 | 3520.98 | 59.47 | 25.33 |
| shift | Expanded-RAM two-tier | 271 | 26.86 | 2985.18 | 59.66 | 25.87 |
| shift | Ordinary spill | 272 | 28.22 | 4178.13 | 61.22 | 25.75 |

Ratios of those CPU medians put spill **44.4% above fixed L1 and 99.6% above expanded RAM** in pressure, and **18.7% and 40.0% above** the same controls in shift. These are descriptive ratios, not statistical significance or the median of per-pair percentage changes. Every paired healthy-CPU comparison exceeded the allowed 10% overhead.

The expanded-RAM control fit this workload under the same container/heap ceilings. This study therefore does not establish a real heap constraint that makes extra L1 infeasible. Ordinary spill's benefit against an artificially fixed small L1 cannot stand in for that missing evidence.

## Every measured trial

Origin peaks are rolling one-second counts at the **shared origin**, not inferred cache misses or per-replica peak sums. The common window uses conservative controller/origin clock bounds. The full-down peak starts after stop confirmation and includes the early transition, so transition bursts remain visible. The maximum memory below is the sampled peak of any replica across healthy/outage/recovery segments.

| Profile | Configuration | Run | Origin peak/s common | Origin peak/s full down | Origin reads common | Healthy CPU ms | Healthy p99 ms | Transition p99 ms | Recovery p99 ms | Max replica MiB |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| pressure | Fixed two-tier | 1 | 104 | 125 | 498 | 1933.30 | 18.86 | 522.27 | 27.10 | 79.15 |
| pressure | Expanded-RAM two-tier | 1 | 0 | 0 | 0 | 1264.66 | 17.06 | 18.18 | 16.52 | 68.32 |
| pressure | Ordinary spill | 1 | 0 | 0 | 0 | 2783.41 | 18.47 | 18.56 | 18.05 | 79.52 |
| shift | Expanded-RAM two-tier | 1 | 271 | 271 | 1115 | 3726.06 | 28.54 | 518.80 | 25.87 | 64.38 |
| shift | Ordinary spill | 1 | 271 | 271 | 1114 | 4454.43 | 29.85 | 515.57 | 25.75 | 78.55 |
| shift | Fixed two-tier | 1 | 303 | 303 | 1311 | 3741.20 | 28.92 | 500.76 | 28.39 | 65.04 |
| pressure | Expanded-RAM two-tier | 2 | 0 | 0 | 0 | 1275.30 | 16.80 | 17.24 | 16.78 | 66.36 |
| pressure | Fixed two-tier | 2 | 88 | 120 | 467 | 1749.07 | 17.43 | 526.88 | 26.06 | 67.64 |
| pressure | Ordinary spill | 2 | 0 | 0 | 0 | 2524.86 | 17.80 | 17.20 | 16.80 | 78.10 |
| shift | Fixed two-tier | 2 | 297 | 297 | 1318 | 3520.98 | 28.07 | 513.83 | 25.33 | 65.42 |
| shift | Ordinary spill | 2 | 272 | 272 | 1121 | 4178.13 | 28.22 | 488.21 | 27.17 | 79.06 |
| shift | Expanded-RAM two-tier | 2 | 270 | 270 | 1121 | 2985.18 | 26.86 | 495.67 | 26.04 | 64.13 |
| pressure | Ordinary spill | 3 | 1 | 1 | 1 | 2503.21 | 17.78 | 16.96 | 16.48 | 78.76 |
| pressure | Fixed two-tier | 3 | 98 | 122 | 509 | 1449.27 | 16.18 | 520.25 | 25.91 | 66.88 |
| pressure | Expanded-RAM two-tier | 3 | 0 | 0 | 0 | 953.31 | 16.23 | 16.17 | 15.97 | 68.00 |
| shift | Fixed two-tier | 3 | 301 | 301 | 1334 | 2855.43 | 25.85 | 513.74 | 23.37 | 66.84 |
| shift | Expanded-RAM two-tier | 3 | 276 | 276 | 1152 | 2816.91 | 25.82 | 507.05 | 24.27 | 64.42 |
| shift | Ordinary spill | 3 | 275 | 275 | 1155 | 3270.10 | 25.92 | 523.63 | 23.91 | 79.70 |

The pressure fixed-L1 control has a 520–527ms transition p99; both expanded RAM and spill avoid that penalty on the warm trace. In shift, all three configurations show roughly 488–524ms transition p99. Those tails are retained alongside the lower steady outage/recovery numbers. Fresh keys cannot be served from a pre-outage local copy that never existed.

## Acceptance screen

Required in every matched repetition against **both** controls: at least 20% lower primary origin peak; healthy p99 within the greater of 5% or 2ms; healthy app CPU within 10%; recovery p99 within the greater of 10% or 5ms; every sampled replica below 90% of its memory ceiling; zero errors/freshness flags; and verified Redis recovery on all replicas.

| Profile | Versus fixed two-tier | Versus expanded-RAM two-tier | Decision |
|---|---|---|---|
| pressure | Outage peak improved; healthy CPU failed in all three pairs | No measurable origin-peak advantage over a zero-peak control; healthy CPU failed in all pairs | No-go |
| shift | Origin-peak reduction below 20%; healthy CPU failed in all pairs | Origin peaks essentially matched; healthy CPU failed in all pairs | No-go |

Healthy/recovery p99, memory, errors/freshness and recovery verification passed their checks in every pair. A valid capture is not a passing performance screen.

## Correctness, timing and resource evidence

- All 129,600 requests completed with zero HTTP errors and zero identity/checksum/version/expiry flags. Original-expiry and singleflight preflights passed on every replica. Workload versions were immutable; this is not a multi-replica mutation or invalidation test.
- All **54** post-workload independent Redis read checks passed; every original replica's breaker was already closed before verification. Redis PONG alone was not counted as app recovery.
- Ordinary spill recorded 2228/2093/2230 measured disk hits under pressure and 1659/1617/1851 under shift, so the treatment was exercised rather than merely configured.
- Observed Redis stop confirmation was 5.50–5.82s; restart PONG was 14.42–14.60s. Healthy sampling segments were 5006–5015ms; conservative common origin windows were 5995.6–5997.6ms. No fault timing or resource capture was invalidated.
- Peak sampled replica cgroup use was **79.70MiB against 192MiB**, including tmpfs. No app container was OOM-killed and quota checks passed. Sampling can miss brief peaks and does not establish total fleet peak memory.
- All 18 trial records were complete. Container/network cleanup errors were empty and the controller's final owned-container list was empty.

## Smoke and controller history

The first `pnpm`/`tsx` smoke controller exited with code 1 after its first complete trial without a final report or automatic cleanup. The cause was not established. Its partial records and a manual-cleanup manifest remain under run `abf9fa54-df0a-4099-9bc8-fd966410751a`; only that run's five containers and network were removed. It was not included in measured comparisons.

Native Node 24 smoke run `d03d132f-7b7b-4427-8b08-513b39598b2b` passed all six cases with no request/freshness flags and clean teardown. The entrypoint now uses native Node, writes an owned-resource journal, and preserves a protocol snapshot. The subsequent complete measured run above used that entrypoint and passed its timing/capture/cleanup contracts. No smoke timings were promoted into performance evidence.

## Next decision

Do not enable spill broadly or implement a learned scorer on the strength of this result. Keep ordinary spill optional for deployments with a demonstrated local-storage or heap constraint and an accepted healthy-period cost. A reserved budget for explicitly prioritized entries is a separate hypothesis, not a demonstrated next win and not implemented here. If pursued, keep ordinary spill as a control and predeclare a fresh evaluation rather than retuning this dataset.

Representative customer traces, an actual current-stack and tuned two-tier comparison, heterogeneous payloads, real origin capacity constraints, state-preserving Redis recovery, mutating multi-replica traffic and external adoption remain unmeasured. The current results improve the evidence for a narrow outage capability; they do not establish stronger general customer differentiation or higher algorithmic novelty.
