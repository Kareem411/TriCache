# Spill filesystem fast-path experiment — 2026-11-16

**Decision: retain the bounded syscall reduction.** Repeated unprofiled trials show lower median application CPU and tail latency, but not an improvement in every pair. This is an exploratory before/after experiment, not a significance, production ROI, or competitor-superiority claim. The earlier [pressure](2026-11-16-pressure.md) and [write-churn](2026-11-16-churn.md) regressions remain historical evidence.

## Diagnosis and change

Diagnostic run `a9302a41-c0bf-435a-b1c6-c95a18a52cf2` profiled warmed two-/three-tier pressure traffic using a local inspector session, without a debug listener. Samples included spill `load`/`save`, filesystem `readdir`/`mkdir`, and native SQLite work. Sampled GC self time was approximately 53ms and 52ms respectively; these are sampled wall-time diagnostics, not exact CPU attribution. **Both profiled trials are ineligible speed comparisons.**

The small change in `DiskTier.save()`:

- Reuse successful creation of at most 256 hash buckets; coalesce concurrent creation of the same bucket. Failed creation is not cached, and a write encountering `ENOENT` can recreate its bucket and retry once.
- Do not unlink a staging path after successful atomic rename. Failed or invalidated staging cleanup has one owner in the physical task's `finally`.
- Keep file formats, encryption, superseded-version cleanup, invalidation tokens, quotas, and physical-write reservations unchanged. Filesystem reads and SQLite/version maintenance can still block the event loop.

Nine focused tests verify filesystem call counts and concurrent creation, failed `mkdir`, removed buckets, partial-write cleanup, invalidation during writes, no retry of `ENOSPC`, and closing during bucket creation. Existing saturation, accounting, encryption, and late-spill fencing suites also pass.

## Reproduce and identify the builds

On each corresponding build, without `--cpu-profile`:

```sh
pnpm build
pnpm bench:compare --providers tricache-3tier --profiles pressure,churn --repetitions 3 --requests 2000 --rate 500
```

The captured baseline used `--skip-build` to reuse its exact fingerprinted image; the optimized run rebuilt the image. This is the only configuration-field difference. All six paired traces (including priming), backend settings, runtime versions, namespaces, and Docker quotas match exactly.

| Build | Artifact run | Compiled/adapter/lockfile fingerprint |
|---|---|---|
| Before | `7591cd0c-3635-47c1-9ce3-8a354a3ffd55` | `d4ae54d29ad3c9cbffc57598b22db458f875b54b25ed6974ebe02e5bd4bb79d5` |
| After | `c0ecab8e-8570-4bf8-9ce9-bd6da51f357b` | `7a9f34e75fe2881880fb861fc81896c288b84fbc7bf81dcd1b91ed0655e38ce8` |

- Before benchmark image: `sha256:fa153a8924b7ba75cb91588ab2f4465fd92b9f0d441f79d193c649c07cb04dcf`.
- After benchmark image: `sha256:35681b944e03c87e3a77d30b2bd244f802b918397b019540173c700bba7da830`.
- Linux applications/Redis, Node 24.22.1, Redis 7.4.12, SQLite index. Windows Node controller on AMD Ryzen 5 5500U. Base image digests are pinned in the harness.
- Each application: 1 CPU, 192MiB container ceiling, 96MiB V8 heap, no additional swap allowance, `UV_THREADPOOL_SIZE=4`. Fresh Redis: 1 CPU/128MiB, maxmemory 70%, `allkeys-lru`.
- Fixed L1: 256 entries/1MiB packed-byte target; spill: 8MiB target on a real 16MiB tmpfs mount. Logical cache limits are not total heap/container footprints.
- Per trial: 1,024 seeded/shuffled priming requests, 2,000 measured scheduled requests at 500/s, concurrency 16, 2KiB payload target, 60s TTL, synthetic origin with 8ms configured delay. Churn includes 5% writes.
- One replica, immutable payloads, W-TinyLFU admission, no SWR/compression/encryption/adaptive TTL/library backplanes. Memory sampling: 50ms. Version/validity checks allow the disclosed 100ms transport/invalidation slack.

Paired trace SHA-256 values:

| Profile | Run | Trace hash |
|---|---:|---|
| pressure | 1 | `a772eda89378d2f0ec00ed2615100fbb8962a341b15578039fb1b50eba656d74` |
| pressure | 2 | `629068853af03a6ea82f1d10315b644d1c274e6715b372628cda585afdbd91ca` |
| pressure | 3 | `728025999e3a6b1a12c0308d62266771ee5393bda9a1c2eb2d14770688e57f94` |
| churn | 1 | `61a96d2c330d219548d3e0c72df4a2c304f943f2113f65c3d091b2601afaa2a7` |
| churn | 2 | `dfe8cd5cc2bddd7881b5d16796cb8156dd38d3047b7b5e2a780efc31e22fe293` |
| churn | 3 | `3e1abb23f7b56e75cd4c9e6153132c089b65308d632530fa6469a4cdbf5d0a1e` |

## All unprofiled trials

Total latency is scheduled-arrival-to-response; service latency is dispatch-to-response. CPU is application user+system time, including sampling and final drain, not load-generator/origin/Redis CPU. Redis totals include actual transactions and metadata commands, excluding measurement INFO; wire bytes still include instrumentation.

| Profile | Run | Build | p99 total ms | p99 service ms | Redis commands | Origin attempts | CPU ms | System CPU ms | Peak cgroup MiB |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|
| pressure | 1 | Before | 21.91 | 10.62 | 128 | 0 | 2494.25 | 917.02 | 105.79 |
| pressure | 1 | After | 19.45 | 13.97 | 20 | 0 | 2617.73 | 850.36 | 105.77 |
| pressure | 2 | Before | 56.42 | 47.31 | 160 | 0 | 3142.35 | 920.37 | 81.30 |
| pressure | 2 | After | 20.59 | 10.02 | 12 | 0 | 2164.09 | 779.86 | 81.56 |
| pressure | 3 | Before | 31.52 | 14.42 | 136 | 0 | 2439.97 | 797.88 | 82.97 |
| pressure | 3 | After | 19.72 | 10.06 | 12 | 0 | 2219.32 | 679.68 | 81.10 |
| churn | 1 | Before | 22.44 | 17.97 | 625 | 83 | 2552.24 | 801.19 | 83.65 |
| churn | 1 | After | 24.05 | 20.29 | 518 | 82 | 2453.84 | 807.24 | 81.30 |
| churn | 2 | Before | 25.08 | 19.92 | 682 | 88 | 2660.79 | 839.63 | 90.53 |
| churn | 2 | After | 23.13 | 18.23 | 552 | 88 | 2490.31 | 692.53 | 80.92 |
| churn | 3 | Before | 25.38 | 20.71 | 593 | 79 | 2559.17 | 733.20 | 83.95 |
| churn | 3 | After | 22.24 | 17.99 | 512 | 79 | 2330.43 | 650.94 | 83.97 |

## Interpretation and safety

These are medians of three trial-level observations, not pooled request percentiles:

| Metric | Pressure before → after | Churn before → after |
|---|---|---|
| Application CPU ms | 2494.25 → 2219.32 (−11.0%) | 2559.17 → 2453.84 (−4.1%) |
| p99 total ms | 31.52 → 19.72 (−37.4%) | 25.08 → 23.13 (−7.8%) |
| p99 service ms | 14.42 → 10.06 (−30.3%) | 19.92 → 18.23 (−8.5%) |
| Redis commands | 136 → 12 | 625 → 518 |
| Peak cgroup MiB | 82.97 → 81.56 | 83.95 → 81.30 |
| Peak RSS MiB | 128.37 → 127.32 | 129.44 → 126.29 |
| Peak heap MiB | 28.63 → 28.40 | 29.01 → 28.28 |
| Peak external MiB | 42.48 → 42.20 | 42.53 → 41.47 |
| Peak array-buffer MiB | 16.18 → 15.81 | 16.23 → 15.16 |

- **Regressions are retained:** pressure run 1 used 4.95% more application CPU and its service p99 rose by 3.35ms. Churn run 1 total/service p99 rose by 1.61/2.32ms. The baseline pressure outlier is included, not discarded. Before/after p99 ranges are 21.91–56.42/19.45–20.59ms for pressure and 22.44–25.38/22.24–24.05ms for churn.
- Load-generator CPU is separate and variable: pressure before 1281–1343ms, after 1046–1766ms; churn before 1032–1265ms, after 1234–1438ms. Docker ceilings do not eliminate uncontrolled host/VM contention. Three short sequential-before/after repetitions cannot establish statistical significance or isolate every timing effect.
- All 12 trials were eligible: 24,000 measured requests completed with zero HTTP, identity/checksum, stale-version, or expired-value flags. Original-deadline, singleflight, and mutation preflights passed. Application/cache error deltas were zero; cleanup failures were empty.
- Before/after snapshots show zero dropped spills, zero spill shedding, zero watchdog bypasses, zero OOM evictions, and no active/pending physical writes at measurement boundaries. All disk sizes stayed below the 8MiB target; peak sampled cgroup usage stayed below 106MiB against the 192MiB ceiling. Sampling can miss brief peaks.
- After-run disk files increased from 738–744 to 767–769 under pressure and 712–722 to 744–748 under churn. Faster deferred-work scheduling changes which entries remain available; the observed Redis-command reduction is not a universal or direct protocol-count guarantee. Median final drain increased from 5.74 to 6.30ms under pressure (after range 5.81–7.97ms); churn remained about 5.77–5.78ms. CPU includes this drain.
- The evidence supports retaining the bounded filesystem optimization, **not** claiming spill beats expanded RAM or another cache. No post-change competitor/ablation matrix, physical-NVMe latency, sustained-load capacity, failure-degradation performance, or fleet consistency is established here.

Raw reports, measurements, exact traces, per-request versions/timestamps, and diagnostic profiles remain under the ignored UUID artifact directories. Retain/upload those artifacts when publishing this snapshot; the Markdown summary is not a substitute for them.
