# Async SQLite-indexed disk reads — November 29, 2026

This is a **post-fix local candidate** measurement, separate from the frozen final-candidate matrices in [2026-11-29-candidate-improvements.md](./2026-11-29-candidate-improvements.md). It is not a release result, a universal speed claim, or physical-device evidence.

## Change

`DiskTier.loadAsync()` adds an async path for the SQLite-indexed disk tier. `CacheService._readDiskEntry()` now awaits it. The synchronous `load()` API remains for file-only mode and existing callers.

Before: every three-tier disk hit performed `readdirSync` + `statSync` + `readFileSync` + `unlinkSync` on the request path. The profile showed the three-tier workload serving about 29% of measured reads from disk, with the event loop idle roughly 43% of sampled wall time — a blocking-I/O tail, not a CPU bottleneck.

After: the indexed file is read with `fs.promises.readFile`, the index row is removed only if it still points at that file, and only that file is unlinked. Superseded files remain unreachable through the index and are removed by the existing expiry janitor.

A follow-up ownership guard, `deleteIndexRowIfCurrent()`, closes the read/consume race: only the caller whose row still points at the file it read removes the row, file, and byte accounting. A regression test replaces the spill while `loadAsync()` is reading the old file and verifies the newer entry remains loadable. The guard adds no extra query to the hot path; the previous version already selected the row before deleting it.

A final size guard checks `fs.promises.stat()` before reading the payload, matching the synchronous loader's `entryMaxBytes` admission check. The payload length is checked again after reading. Oversized files are consumed without decoding or payload allocation, and byte/file accounting is updated only by the reader that owns the index row. The file-only fallback also decrements its file count when rejecting an oversized file. Regression coverage verifies both indexed and file-only modes avoid payload reads.

## Identity

- Worktree: `C:\Users\zadka\AppData\Local\Temp\opencode\tricache-103-consolidation`
- Branch: `1.0.3`; HEAD `1d2e869f0ad0adb0913fad9ee344c9ff4f2a174b`
- Final size-guard source/image fingerprint: `7f338f6f477298cde0e71b3f4be0c7527f56c8143a20ca7d203ca86227a313dc`
- Ownership-guard source/image fingerprint (before the size guard): `8bd20d4c9458eb26a12f1898a12312d52c51f501b19760fb969f82082ad94ab6`
- First comparison fingerprint (async path before the guard): `cdea00e3ce0ad6d11419eae79aa467aa25a2dbcf95e48c6ce05687f533d6bf47`
- Current Windows/Linux suites: **1,424 tests across 126 files** passed after the size guard. Final-source Linux live Redis validation passed **72 tests across 11 files**, with Redis required.
- Source/test typechecks, source/test/script and benchmark lint, ESM/CJS/DTS build, and ESM/CommonJS consumers across nine entry points plus the compiled worker passed.
- Final-source Linux production-start smoke and spill rename/index crash checks passed (safe cold miss; no durability guarantee).
- Documentation built on Windows. The Linux docs attempt failed because the slim validation image lacks Git; the preceding correctness checks passed and are retained separately.
- Final-source Linux shutdown (normal/deadline/Redis-down), SQLite/file-only permission recovery, and Redis recovery probes passed, with zero cleanup errors. Exact source hashes and run identities are recorded in [2026-11-30-async-disk-read-validation.json](./2026-11-30-async-disk-read-validation.json).

## Final size-guard measurement — November 30 local time

Run `35d4afd7-3bd4-4cf3-8d33-d6fd480ae1f8` (fingerprint `7f338f6f…`): six eligible trials, no response errors/value/deadline failures, and zero cleanup failures. The pinned image was rebuilt after the final source changes; the successful retry reused that matching image.

| Backend | Median p99 ms (range) | Median CPU ms | Median Redis commands | Median peak MiB |
| --- | --- | ---: | ---: | ---: |
| TriCache two-tier (control) | 25.25 (17.12–199.91) | 2096 | 1908 | 61.0 |
| TriCache three-tier | 48.26 (45.43–66.50) | 3171 | 609 | 80.4 |

The final three-tier candidate is slower and uses more CPU than its in-run two-tier median. The two-tier third trial had 167.97 ms dispatch-backlog p99; three-tier backlog p99 was 12.62–20.75 ms, with service-latency p99 of 40.09–58.25 ms. Three-tier's higher latency cannot be dismissed solely as client dispatch backlog.

Three-tier disk hits were 79/431/499 and L2 hits were 558/203/123. Trial 1 ended at disk watchdog bypass stage 3 with disk p95 90.45 ms; trials 2/3 ended at stage 0 with disk p95 2.45/8.16 ms. This identifies disk-read latency and watchdog diversion as unresolved factors. The run does not isolate the cost of the pre-read `stat()` from host/filesystem variance or watchdog behavior.

These results supersede the earlier provisional improvement interpretation for the current source. The async implementation remains an uncommitted candidate; no final-source speedup is established. A matched synchronous-versus-asynchronous implementation comparison is still required before a performance adoption claim.

Raw results: `bench/results/async-disk-read-limits-final-retry/35d4afd7-3bd4-4cf3-8d33-d6fd480ae1f8/`. The first size-guard attempt, `f9a30ffd-af05-419d-ad51-24142739430a`, was interrupted by an incorrectly configured 60-second shell timeout. Its partial artifacts are retained under `bench/results/async-disk-read-limits-final/`; it has no complete report and is diagnostic only. Its remaining containers/network were explicitly removed.

## 2 KiB pressure comparisons

Run `96387ddd-fdad-4215-999a-f405721bc10b` (fingerprint `cdea00e3…`): six trials, all eligible, zero cleanup failures. Providers ran in one matrix; the unchanged two-tier path is the in-run control.

| Backend | Median p99 ms (range) | Median CPU ms | Median Redis commands | Median peak MiB |
| --- | --- | ---: | ---: | ---: |
| TriCache two-tier (control) | 21.43 (18.13–25.69) | 1490 | 1971 | 61.3 |
| TriCache three-tier | 23.87 (22.60–24.69) | 2743 | 6 | 80.1 |

Prior three-tier observation, run `8a2e0015-53bf-4e8d-b6eb-9b2f9a003270` (same 2 KiB workload, before this change): median p99 **40.44 ms**, range **19.28–107.48 ms**, median CPU 2346 ms, median Redis commands 33. The two-tier control in that matrix was 22.41 ms (18.87–26.40).

### Ownership-guard rerun (before the size guard)

Run `2ad96c67-9b76-45bb-9162-36f721e7d9e9` (fingerprint `8bd20d4c…`): six trials, all eligible, zero cleanup failures. The host was noisier than in the first run; one two-tier trial and one three-tier trial had dispatch-backlog p99 of 149.8 ms and 70.6 ms.

| Backend | Median p99 ms (range) | Median CPU ms | Median Redis commands | Median peak MiB |
| --- | --- | ---: | ---: | ---: |
| TriCache two-tier (control) | 43.16 (28.14–185.54) | 2689 | 1905 | 60.3 |
| TriCache three-tier | 43.58 (33.24–116.12) | 3009 | 213 | 79.0 |

Excluding the two trials with more than 50 ms dispatch backlog, two-tier p99 was 28.14–43.16 ms and three-tier p99 was 33.24–43.58 ms. The three-tier tail is in the same range as its in-run control, unlike the pre-change matrix where it was roughly 80% higher. This is descriptive, not a significance test.

The higher median Redis command count in this rerun (213 vs 6) reflects delayed spill writes while the host was stalled: disk hits were 550–593, L2 hits were 15–90, and disk files stayed at 761–771. It is not evidence that the async read path itself increased Redis traffic.

### Host-contaminated rerun — not evidence

Run `02abac4a-f532-412c-8c73-2d635a0e8db4` (fingerprint `8bd20d4c…`) had two three-tier trials with dispatch-backlog p99 of 805 ms and 1193 ms, CPU of about 5.1–5.5 s, p99 of 880 ms and 1251 ms, and only 355–467 disk hits. Spill writes lagged behind reads during those stalls. It is retained as diagnostic only and does not establish a regression or an improvement.

### Tier mix

Measured window, three-tier trials:

| Trial | L1 hits | Disk hits | L2 hits | Fetches | Disk files | Disk KiB | Index |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | 1358 | 628 | 13 | 0 | 768 | 1957 | sqlite |
| 2 | 1394 | 605 | 0 | 0 | 768 | 1957 | sqlite |
| 3 | 1362 | 631 | 2 | 0 | 770 | 1962 | sqlite |

Disk-hit volume is similar to the pre-change observation (582–633 across three trials), so the tail improvement is not explained by serving fewer disk hits. L2-hit counts were small in both runs (3–73 before, 0–13 after), so they do not explain it either. Median CPU was higher in this comparison (2743 vs 2346 ms); host variance and the small sample do not resolve that into either a cost or an improvement.

## 32 KiB check — not evidence

Run `c84cbddc-1103-48c2-bf8f-c8e3fec5fe88` (two-tier + three-tier, three repetitions) was host-saturated: dispatch-backlog p99 reached 1.16 s, two-tier p99 ranged 224–1295 ms, and three-tier p99 ranged 412–1218 ms. Two follow-up single-provider checks were also unstable (two-tier 30–155 ms; three-tier 297–319 ms). These runs are retained as diagnostic only. They do not establish a 32 KiB three-tier regression or improvement, and the 8 MiB disk target is much smaller than the 32 KiB working set, so that configuration may be capacity-bound.

## Caveats

- Tmpfs is memory-backed; this is not physical SSD/NVMe evidence.
- Single Windows host with Docker Desktop/WSL2; unrelated host activity was not controlled. Cross-run p99/CPU differences are descriptive, not significance-tested.
- The 2 KiB results use six trials per completed matrix, with separate fingerprints before the ownership guard, after that guard, and after the size guard. Earlier timing observations must not be attributed to the final source. No result establishes production ROI or universal superiority.
- No live Upstash/Cloudflare, independent pilot, or fleet-consistency evidence was produced.
- Everything remains uncommitted. No commit, push, tag, publication, release PR, or merge is part of this work.
