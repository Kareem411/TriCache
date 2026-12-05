# Matched disk-read decision protocol — November 30, 2026

Recorded before collecting the matched measurements. Starting commit: `4413045776370bb008deca6d11ee2c3d569d5164`. No release, tag, publication, merge, or change to `main` is authorized.

## Counterfactual and identity

- Freeze two detached local snapshots with identical source, dependencies, harness, and resource limits. The only library difference is `CacheService._readDiskEntry()`: synchronous `disk.load(key)` versus awaited `disk.loadAsync(key)`. Both retain size admission, payload validation, freshness and mutation fences. Do not change disk concurrency or watchdog thresholds during the experiment.
- Compile and freeze ESM/CJS runtime bundles for each implementation with identical build flags. Declaration generation is validated separately, outside measured runs. Record source differences, compiled/harness fingerprints, image identities, trace hashes, exact arguments, all failures, and cleanup results. Preserve the snapshots and raw reports locally; commit portable summaries.
- Add benchmark-only watchdog controls and counters, identical in both snapshots. Count actual allowed/diverted decisions and disk-duration buckets. Existing `bypassedTotal` counts stage entries, not individual diverted requests.

## Schedule and controls

- Primary workload: pressure, immutable 2 KiB payloads, 2,000 requests at 500/s, 256 configured L1 entries / 1 MiB packed bytes, 8 MiB disk target, tmpfs, 1 CPU / 192 MiB app limit / 96 MiB V8 heap, four spill writers and four libuv threads. Existing freshness/value/mutation/singleflight and resource gates remain unchanged.
- Six independent seeds, starting at `3735928559`. For each seed, measure sync and async with the watchdog enabled, then both with it disabled; reverse the watchdog order on alternate seeds. Reverse implementation order across seeds and watchdog conditions. This gives six paired observations per condition, 24 measured trials total.
- Run each trial in fresh containers, serially. Do not run local builds, test suites, or other benchmarks concurrently. Retain every trial, including host-stalled and ineligible captures. Do not retry selectively to improve the outcome.
- Watchdog-disabled runs diagnose diversion; they do not justify changing the production watchdog policy. Report service p99, scheduled p99, dispatch backlog, CPU, Redis commands, memory, disk hits, and actual diversion counts separately.
- If the primary result supports retaining async, run three additional matched pairs with 32 KiB payloads and the watchdog enabled as a separate capacity sensitivity check. If async is rejected or inconclusive, retain the established synchronous request path and its correctness fixes.

## Decision rule

Async must preserve every correctness/resource gate, improve service p99 in at least five of six watchdog-enabled pairs, and reduce the median paired service-p99 ratio by at least 10%, without a median CPU regression above 10% or a material memory regression. Report full ranges and paired ratios; this small local experiment is not a universal speed claim or a statistical significance claim.

If those conditions are not met, use synchronous disk reads on the production request path. Keep the pre-read byte limit, correct file/byte accounting, and regression coverage. Explain watchdog-on/off differences without treating disabled protection as an optimization. Do not tune thresholds after seeing the results.

## Review and hosted validation

Update current roadmap/candidate wording while preserving dated historical measurements. Install Git in the slim validation image and include its docs build. Review package, CI, and release gates; run hosted validation on a dedicated `ci/` branch with publishing restricted to explicit version-tag push events. Do not create a version tag, publish a package/release, merge, deploy documentation, or push `main`.
