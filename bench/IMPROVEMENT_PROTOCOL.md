# Current-candidate improvement protocol — November 29, 2026

This protocol is recorded before collecting new results. All work stays uncommitted on local branch `1.0.3`; no release action is authorized. Prior reliability fixes and rejected research decisions remain in force.

## Identity and controls

- Freeze the starting compiled candidate and comparison harness outside the working tree. Record source/compiled fingerprints and exact commands with every result.
- Measure the final candidate separately. Never combine measurements from different fingerprints into one current-build result.
- Keep all repetitions, failed preflights, ineligible trials, and cleanup failures. Smoke and CPU-profile runs are diagnostics, never performance evidence.
- Healthy comparison: three repetitions of the pressure and churn profiles, 2,000 requests at 500/s, the existing 1 CPU / 192 MiB container / 96 MiB heap limits, immutable 2 KiB payloads, and existing expiry/mutation checks. Repeat with 32 KiB payloads as a separate workload when feasible.
- Controls: fixed-L1 TriCache two-tier, ordinary spill, expanded-L1 two-tier, BentoCache, cache-manager/Keyv, node-redis CSC with its disclosed wrapper, and a benchmark-owned lru-cache/Redis composition. New controls have no retrospectively invented starting-candidate result.
- Preserve all value/deadline/invalidation checks. A faster incompatible backend is not an equivalent performance win.

## Acceptance

Correctness/resource changes must pass targeted regressions and the full source/test typecheck, lint, unit and live-Redis suites. Run compiled ESM/CJS consumers, documentation build, and the existing Linux shutdown/storage/recovery probes against the final compiled artifacts.

For an elective performance change, require matched unprofiled repetitions on the frozen and changed implementation. Reject any correctness failure; retain the existing outage screen unchanged. A small or noisy timing difference is inconclusive. Do not adopt a speculative algorithm, remove an atomic-read/freshness fence, or change compatibility defaults to obtain a faster result.

The existing outage protocol remains authoritative for outage claims. Tmpfs and container overlay storage must be identified in the report; neither proves a physical SSD/NVMe deployment. A physical-storage result requires an explicitly supplied dedicated path and recorded backing mount/device. Do not label Docker overlay or a Windows bind mount as verified NVMe.

## Resource contracts

Bound worker input bytes across active and retiring workers, and aggregate in-progress Next stream buffering across handlers sharing one cache instance. Release reservations on success, error, cancellation and replacement. These are admission budgets, not complete process-RSS limits: caller-owned values, encoding copies and decoder internals must remain explicit.

For built-in decompression, reject unsupported or oversized frames before allocating their declared output wherever the pinned codec permits it. Custom decompressors receive the output limit and remain responsible for respecting it during allocation.

## External dependencies

Live Cloudflare/Upstash checks require explicitly provided disposable provider resources. Never discover credentials by printing environment values, use production data, or silently skip a requested provider test while claiming a pass.

Independent pilots require actual participating teams, agreed baseline/thresholds and approved data. A local synthetic rehearsal is not a customer pilot. Prepare runnable examples, intake and result templates locally; leave real recruitment, data approval, live-provider access and adoption outcomes explicitly pending until available.

## Final-candidate execution addendum

Recorded after the frozen baseline and before collecting final-candidate measurements. The baseline has six backends and 36 trials; the added `lru-redis` control is present only in subsequent runs. This addendum fixes the remaining matrix without changing correctness gates or the outage screen:

- Healthy tmpfs: all seven backends, pressure/churn, three repetitions, 2,000 requests at 500/s, 2 KiB payloads (42 trials).
- Large payload: the same seven-backend matrix and budgets with 32 KiB payloads (42 trials). This is a different capacity/workload condition, not pooled with the 2 KiB run.
- Storage comparison: the three TriCache configurations, pressure/churn, three repetitions, 2,000 requests at 500/s, 2 KiB payloads on container overlay (18 trials). Compare against their tmpfs rows; the physical device remains unverified.
- Outage: the existing `OUTAGE.md` protocol, three replicas, three repetitions, 300/s, default seed and unchanged phase lengths/thresholds (18 trials).

Run measured stages sequentially after correctness checks to avoid self-induced contention. Preserve any failed capture and its exit status. Unrelated host/VM services remain uncontrolled and must be disclosed. Freeze final compiled artifacts, harness and manifests separately from the starting candidate, with fingerprints covering the measured contents. No new optimization, SSD/NVMe, cloud-provider or pilot claim is authorized by a completed synthetic run alone.

## Execution erratum after the initial overlay attempt

The original protocol and addendum remain frozen with the measured snapshots. This later note records a harness defect after run `2c501616-b546-418b-95f3-c49809d4ba08`: the app startup guard still required tmpfs even when overlay was selected, leaving all six spill trials incomplete. Preserve that failed run. A separate corrected snapshot changes only `bench/compare/app.ts` to check the requested medium; all 63 compiled artifacts are byte-identical. Its fingerprint is `a0c2e9ca3bbfdadc7b6403d07d3ccac16abd0d766b02623f0e39bdda24447b32`, distinct from the original final fingerprint `1d16042d42f24c49cfe4db54a8ce0b5987851aa69d8a7dff9264da65ce6d930e`.

The corrected overlay smoke reached overlay but failed spill's original-expiry preflight. Retain it as failed diagnostic evidence and independently assess every measured repetition. No value, deadline, mutation, memory, fault-timing or outage-screen rule changes. The outage protocol SHA-256 remains `a92a9ac1cb8024002b582680bcbf192c893a10d36050350c9a2256eddf74d429`.

## Exploratory constrained-memory spill follow-up

This separate follow-on is declared before its runs; it was motivated by the earlier memory measurements and is therefore exploratory, **not** independent confirmation of the prior screen. No production memory target has been supplied. Test three matched TriCache configurations only (fixed L1, spill and expanded RAM), at 2 KiB payloads, the same 1 MiB fixed-L1/8 MiB spill-byte budgets, 2,000 offered requests at 500/s, pressure/churn, three repetitions, one CPU, **88 MiB app cgroup limit and 48 MiB V8 old-space limit**. Run the identical matrix first with tmpfs, then container overlay, sequentially. Keep the Redis/origin limits and all original expiry, singleflight, mutation, correctness and eligibility checks unchanged; do not reclassify an OOM/incomplete trial as comparable.

The 88 MiB boundary is a sensitivity point chosen from the already observed 2 KiB expanded-RAM peaks (~64–66 MiB) and spill peaks (~79–86 MiB), not a customer-derived limit. Record actual cgroup peak/limit, OOM, heap, CPU, p99/service/backlog, Redis traffic, disk hits/drain and every failure. Tmpfs is charged to memory; overlay's backing device remains unverified. A pass can show only behavior at this synthetic cap/trace; it cannot establish a general spill-economics win. No performance screen is relaxed, and no score or deployment recommendation changes without a representative workload and full matched costs.
