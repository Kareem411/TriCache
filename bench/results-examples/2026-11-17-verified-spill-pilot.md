# Verified-spill enforcing pilot — 2026-11-17

**Decision: no-go for a larger performance study of this unchanged candidate. Keep defaults unchanged and do not recommend enabling the experiment.** The frozen exposure gate failed, no profile achieved the required CPU improvement, and pressure exceeded the Redis-traffic budget. Correctness checks passed; that is not evidence of economic benefit or outage equivalence.

## Frozen protocol and provenance

The [v1 protocol](../compare/VERIFIED-SPILL.md) was written before the run. No gate settings, expiry comparisons, or eligibility constraints were relaxed after observing results.

```sh
pnpm build
pnpm bench:compare --verified-spill-study --providers tricache-3tier,tricache-3tier-verified,tricache-2tier,tricache-2tier-expanded --profiles pressure,scan,shift --repetitions 3 --requests 3000 --rate 300 --seed 12648432
```

- Run: `41186125-d9a0-43e3-ad7f-6dd2f59b8470`. The actual command used `--skip-build` to reuse its exact fingerprint-checked image after smoke.
- Compiled/adapter/lockfile fingerprint: `cdab9ac9aa6332d7c54cd690bf671e8de450e885632c57d6761eafbde78bad3d`.
- App image: `sha256:256f44e3c3bf3fa3037adf02e621a66abe0ee27870190d0f7c11687f49fac5f9`.
- Redis pinned digest: `sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe`.
- Windows Node 24.22.1 controller; Linux Docker Node 24.22.1 app, one CPU/192MiB/96MiB heap, Redis one CPU/128MiB, 70% maxmemory, `allkeys-lru`. Host contention is not controlled.
- 36 trials, 108,000 measured requests, 300 requests/s, concurrency 16, roughly ten-second offered-load windows. Seed `12648432` differs from earlier shadow studies.
- Fixed L1 256 entries/1MiB; disk 8MiB on 16MiB tmpfs; expanded two-tier adds disk's byte budget to RAM under the same container ceiling. Target payload 2KiB, TTL 60s, synthetic origin 8ms; immutable payloads, W-TinyLFU, no compression/encryption/SWR/backplanes.
- All four adapters use the **same generational Redis hash format**. Only `tricache-3tier-verified` enables the real experiment. No entry expiry caps, physical TTL padding, test interception, shadow observers, or CPU profiling.
- Smoke run `07db45e2-bf30-4834-8b92-c9c0ffa7185e` passed wiring and recorded 12 measured actual skips; its timings are not performance evidence.

Raw reports, traces, all request samples, before/after measurements, and `verified-spill-N.json` ledgers remain under ignored `bench/results/41186125-d9a0-43e3-ad7f-6dd2f59b8470/`. `verified-screen.json` is a subsequent mechanical assessment of the frozen limits, not a rerun or altered source artifact.

## Acceptance screen

Changes below compare medians of three trials against unchanged three-tier; they are descriptive engineering screening results, not significance tests.

| Profile | Actual skips by repetition | Exposure ≥30 each | CPU change | Total p99 change | Redis command change | Origin attempts |
|---|---|---|---:|---:|---|---|
| pressure | 36 / 36 / 39 | yes | +0.41% | +0.61ms | 8 → 944 median, +936 | unchanged |
| scan | 28 / 10 / 15 | no | +1.68% | +0.30ms | +792, +5.78% | unchanged |
| shift | 25 / 25 / 18 | no | +1.63% | −0.37ms | +816, +6.16% | unchanged |

Required exposure was at least 30 actual skips per repetition in at least two profiles; only pressure qualified. Required median CPU improvement was at least 5%; **none improved**. All median tails met the allowed regression limit (max of 5% or 2ms). Scan/shift met the +10% Redis-command limit but lacked exposure and CPU benefit. Pressure's relative command growth is large because baseline traffic is near zero; retain the absolute counts rather than hiding the low denominator. Origin attempts matched paired controls in every trial.

The generic report's “eligible” designation means complete measurements and passing correctness/resource contracts. It does **not** mean the candidate passed these policy acceptance limits.

## Every measured trial

CPU includes instrumentation and final drain. Total p99 includes dispatch backlog; service p99 is separately retained in raw and generated reports. No repetitions or tail regressions were removed.

| Profile | Backend | Run | Total p99 ms | Redis commands | Origin attempts | CPU ms |
|---|---|---:|---:|---:|---:|---:|
| pressure | 3tier | 1 | 16.39 | 8 | 0 | 2694.52 |
| pressure | verified | 1 | 16.38 | 936 | 0 | 2705.67 |
| pressure | 2tier | 1 | 16.11 | 3492 | 0 | 1827.44 |
| pressure | expanded | 1 | 16.25 | 0 | 0 | 1159.54 |
| scan | verified | 1 | 29.32 | 14364 | 1508 | 5666.15 |
| scan | 2tier | 1 | 26.47 | 13592 | 1508 | 3733.30 |
| scan | expanded | 1 | 26.61 | 13572 | 1508 | 3678.50 |
| scan | 3tier | 1 | 28.35 | 13572 | 1508 | 5489.59 |
| shift | 2tier | 1 | 26.86 | 14624 | 1464 | 3856.05 |
| shift | expanded | 1 | 26.02 | 13176 | 1464 | 3619.44 |
| shift | 3tier | 1 | 55.85 | 13184 | 1464 | 5869.98 |
| shift | verified | 1 | 46.48 | 13992 | 1464 | 6169.07 |
| pressure | 2tier | 2 | 16.13 | 3528 | 0 | 1716.32 |
| pressure | verified | 2 | 18.41 | 944 | 0 | 3148.58 |
| pressure | 3tier | 2 | 18.26 | 0 | 0 | 3269.34 |
| pressure | expanded | 2 | 16.36 | 0 | 0 | 1140.12 |
| scan | verified | 2 | 29.46 | 14499 | 1523 | 5578.32 |
| scan | 3tier | 2 | 29.02 | 13707 | 1523 | 5436.94 |
| scan | expanded | 2 | 27.11 | 13707 | 1523 | 3726.63 |
| scan | 2tier | 2 | 26.60 | 13711 | 1523 | 3767.08 |
| shift | 3tier | 2 | 29.87 | 13243 | 1471 | 5933.34 |
| shift | expanded | 2 | 26.21 | 13239 | 1471 | 3681.24 |
| shift | 2tier | 2 | 26.80 | 14583 | 1471 | 3909.78 |
| shift | verified | 2 | 28.80 | 14059 | 1471 | 5965.65 |
| pressure | 2tier | 3 | 16.27 | 3536 | 0 | 1642.76 |
| pressure | expanded | 3 | 16.07 | 0 | 0 | 1188.10 |
| pressure | 3tier | 3 | 16.40 | 12 | 0 | 2614.22 |
| pressure | verified | 3 | 17.01 | 952 | 0 | 2622.31 |
| scan | expanded | 3 | 25.93 | 13707 | 1523 | 3699.82 |
| scan | 3tier | 3 | 29.32 | 13707 | 1523 | 5581.34 |
| scan | verified | 3 | 29.05 | 14499 | 1523 | 5581.64 |
| scan | 2tier | 3 | 26.67 | 13711 | 1523 | 3736.83 |
| shift | 3tier | 3 | 29.08 | 13287 | 1475 | 5769.81 |
| shift | verified | 3 | 29.50 | 14107 | 1475 | 5941.01 |
| shift | 2tier | 3 | 27.02 | 14871 | 1475 | 3832.48 |
| shift | expanded | 3 | 26.91 | 13275 | 1475 | 3666.61 |

Expanded RAM and fixed two-tier used less median app CPU than either three-tier variant in all three profiles. Expanded RAM's median p99 was lower than verified across all three profiles; fixed two-tier was also lower. These comparisons do not imply universal superiority or equal heap footprint.

## Actual enforcement and safety evidence

Measured deltas across the nine enforcing trials:

- 5,436 gate checks, 672 atomic Redis probes, **232 actual committed skips**, zero commit denials.
- Retain reasons: 4,762 rate-limit, 2 probe-busy, 239 fenced, 186 missing-expiry, 15 version-mismatch. No read-error/timeout/value/metadata failures in this healthy-Redis workload.
- The 8-starts/second cap and quiescent ownership fencing constrain exposure by design. One Lua request can execute multiple Redis commands; the counted Redis overhead includes those operations. No per-probe RTT/CPU attribution was isolated.
- No request/checksum/identity/stale-version/expired-value flags across 108,000 requests. All original-expiry, singleflight, and mutation preflights passed.
- Physical disk queues and gate probes drained, peak probe concurrency was two, no OOM-protection evictions were recorded, peak sampled cgroup use was 107.56MiB against 192MiB, and cleanup failures were empty.

The gate records a committed omitted save, not the number of physical writes that the unchanged path would have completed. Net disk files do not supply that counterfactual: reads consume files, and pruning/obsolete work differ. This pilot lacks complete per-physical-save counts and does not claim “232 physical writes saved.”

## Limits and next decision

The slight median shift-tail improvement cannot outweigh failed exposure/CPU/traffic gates. Individual shift tails ranged from 29.08–55.85ms for baseline and 28.80–46.48ms for verified; host/scheduling variability is not isolated.

Keep the experiment default-off. Do not increase the probe budget or weaken expiry/ownership checks to improve this same dataset. If further research is warranted, first investigate whether a cheaper candidate-selection path can avoid proof work without asserting Redis residency from an old acknowledgement. Define a new candidate and a new held-out protocol before evaluating it.

Real-option workload outages, multi-process origin amplification, recovery phases, live selected-feedback exploration, Redis failover, different payload/backend geometries, and a complete physical-save ledger remain unmeasured. The separate [Docker failure suite](2026-11-17-verified-spill-failures.md) demonstrates correctness and the lost-disk availability tradeoff, not workload-level outage p99 or economic benefit.
