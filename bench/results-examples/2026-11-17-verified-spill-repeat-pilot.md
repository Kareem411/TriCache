# Repeat-only verified-spill successor — 2026-11-17

**Decision: no-go; stop this candidate family here.** The repeat-only filter greatly reduced probes in scan/shift but consequently produced too few actual skips to meet frozen exposure. In pressure it filtered many candidates without reducing probe count and failed CPU, p99, and Redis-traffic screening. Keep default admission and the experiment off.

## Frozen protocol and reproducibility

Successor protocol v1b was written before the new-seed measured run in `bench/compare/VERIFIED-SPILL.md`. Compared on identical traces:

- `tricache-3tier`: unchanged spilling.
- `tricache-3tier-verified`: unrestricted eligible-candidate verifier.
- `tricache-3tier-repeat`: local `hits >= 2` candidate filter, same proof.
- `tricache-2tier`: disk disabled.
- `tricache-2tier-expanded`: disk budget added to L1.

Run: `b39acd8e-39cb-4f00-b700-df9907ece561`; new seed `12648433`; 45 trials / 135,000 measured requests, 3,000 requests per trial at 300/s. App image `sha256:64f055908e437e220cb6db65c8a459808a755cddcab4b701442b6c884aaf1018`; compiled/adapter fingerprint `9866844af37d2d3db0c64fecf8b9d5b775c398c7ede5deb262f45f7c45e50c69`. All paired TriCache providers used generational Redis envelopes. One CPU, app 192MiB/96MiB heap, Redis one CPU/128MiB; payload 2KiB, synthetic origin 8ms, fixed L1 256 entries/1MiB, spill 8MiB tmpfs.

The raw `report.json`, Markdown report, per-trial request samples, traces, measurements, gate ledgers, filter counts, and image/resource data are under ignored `bench/results/b39acd8e-39cb-4f00-b700-df9907ece561/`. No trial was dropped. Cleanup failures were empty. Reports say “eligible” for complete correctness/resource capture; this is not acceptance-screen approval.

## Frozen v1b screen

Acceptance required >=30 actual skips per repetition in >=2 profiles, >=30 filtered entries per repetition, >=30% fewer probes than unrestricted in >=2 profiles, >=5% CPU improvement versus unchanged three-tier, bounded total-p99 change, no origin increase, and Redis commands within +10% versus both unchanged baseline and unrestricted verifier.

| Profile | Repeat-only actual skips/run | Filtered/run | Probe reduction vs unrestricted | Median CPU change vs 3tier | Median total-p99 change | Decision |
|---|---|---|---|---:|---:|---|
| pressure | 40 / 45 / 39 | 221 / 216 / 218 | 0% / 0% / 0% | +3.94% | +0.38ms | Fail: no probe reduction, CPU, Redis traffic |
| scan | 0 / 0 / 0 | 1328 / 1345 / 1313 | 100% / 100% / 100% | +0.43% | +1.47ms | Fail: no actual skips; zero proof probes |
| shift | 5 / 5 / 9 | 1384 / 1335 / 1397 | 75.0% / 61.3% / 66.7% | -0.23% | +3.01ms | Fail: inadequate skips and p99 regression |

Origin attempts matched paired controls. The tail gate passes pressure and scan; shift exceeds the maximum of 5% or 2ms. No profile passes the complete gate. Pressure verified/unrestricted/repeat median Redis commands were 968/960/988 versus 40 unchanged three-tier: ~2,320% growth for repeat-only. In scan, repeat-only stayed close to baseline command volume by doing no probes/skips. In shift, repeat-only reduced probe traffic but still failed skip exposure and p99.

Gate ledgers for repeat-only: pressure 1,131 checks, 240 probes, 124 actual commits, 655 locally filtered; scan zero checks/probes/commits and 3,986 filtered; shift 304 checks, 66 probes, 19 actual commits, 4,116 filtered. The filter does avoid value decoding and proof for filtered entries, but this pilot does not isolate that saving from application CPU/noise and other changed residency. A probe reduction is not itself an economic benefit.

Correctness/resource contracts passed across the run: no request/value/freshness flags, preflights passed, no outstanding probes, no cleanup failures or OOM evictions. Outage amplification under the real repeat-only option remains unmeasured; the separate fault suite covers unrestricted actual skipping plus ordinary fallback.

## Interpretation

The threshold creates a clear tradeoff: it captures a subset of demand-repeated spills in pressure, but cold/scan entries are retained and candidate proof coverage is near zero. The screened CPU/p99/Redis results do not justify keeping this as a candidate-selection rule for general workloads. Do not lower the hit threshold to recover scan/shift skips: that would restore proof traffic and change the tested policy. Do not raise it based on this dataset either.

Recommendation: retain the safety primitive and measurements for audit, but stop pursuing this hit-count candidate filter and do not build a third heuristic from the same pilot. The stronger next product decision is whether removing disk fallback is valuable enough to justify its demonstrated outage-availability loss at all. If yes, define an explicit workload-specific use case and a new cost model before another experiment; if disk outage resilience is required, keep normal spills.
