# Paired spill-shadow calibration protocol

This protocol is recorded **before** the held-out experiment. Both proposal policies observe the same actual prepared/stored episodes. Neither is enforced, and this is not a throughput, CPU-saving, or production-ROI test.

## Frozen candidate

`cohort-cost-v1` is a conservative heuristic, not a statistically calibrated probability model:

- Separate cold (`entry.hits <= 1`) and repeat (`entry.hits > 1`) cohorts. The candidate does not inspect keys, namespaces, benchmark profiles, or Count-Min Sketch frequency. Sketch collisions cannot turn a first-touch entry into repeat-entry evidence.
- At most **one** avoided remote lookup per physical-write episode: successful disk promotion consumes the file. Later RAM hits would also follow a Redis promotion; they are not multiplied into predicted savings.
- Two fixed 256-outcome rings, aged after 30 seconds; require 128 recent resolved observations. Use `(reused + 1) / (resolved + 2)` as a smoothed descriptive fraction, not a confidence bound. Consider a low-reuse skip only at or below 1%.
- Learn only from committed, version/read-start matched outcomes with a complete configured observation opportunity. Exclude censored, incomplete/short-window, and over-4KiB encoded-size episodes. Bulk invalidation retires learning; retired counts remain auditable.
- Restrict the candidate's utility gate to encoded entries of at most 4096 bytes. Preparation/save cost windows include only that size class. Require 16 relevant samples within 2500ms; unavailable or stale costs propose retaining spill.
- Passive single-Redis-read attempts (including misses) supply the maximum recent duration. Compare the smoothed reuse fraction times that observed maximum with mean preparation+physical-save duration. This is a wall-time heuristic, **not** a future-latency bound or exclusive CPU accounting.
- No extra Redis probes, writes, timers, or per-key history. Existing shadow storage supplies full exploration because actual spill still happens even when either policy proposes skipping.
- Preserve the reference no-Redis, critical, memory/write-pressure, and expiring-entry guards. Safety-driven skips are reported separately from reuse/utility decisions.

Fixed settings are emitted in every candidate snapshot. Do not retune them during the run or selectively omit failed/unfavorable trials.

## Held-out experiment

```sh
pnpm build
pnpm bench:compare --spill-shadow --spill-shadow-calibration --spill-shadow-max-tracked 4096 --spill-shadow-window-ms 5000 --providers tricache-3tier --profiles pressure,scan,churn,shift --repetitions 3 --requests 10000 --rate 500 --seed 12648430
```

- Seed `12648430` (`0xc0ffee`) differs from the previous `0xdeadbeef` study.
- Twelve 20-second trials, 120,000 requests; fixed L1 256-entry/1MiB, spill 8MiB on 16MiB tmpfs; one CPU, 192MiB cgroup ceiling, 96MiB heap, pinned Node/Redis, 2KiB payload target, 60s TTL, 8ms synthetic origin, one replica, no SWR/compression/encryption/backplanes.
- `shift`: first 70% mixes hot reads and unique scans; last 30% switches to uniform reuse of a fresh key bank twice the fixed L1 entry target. The phase labels exist only in benchmark artifacts, never in the library's candidate input.
- This is a same-episode proposal comparison on three-tier only. Fixed/expanded-RAM two-tier controls remain in the harness and are required for a later enforcing-policy performance experiment; they are not needed to compare proposed reasons on identical episodes here.

## Questions and interpretation

1. Which v0 reasons account for reused skip proposals under pressure/churn? Reuse alone does not prove net benefit; do not call every reused skip an error.
2. Does v1 retain more reuse-heavy episodes under pressure/churn, excluding safety-driven decisions? Report all completed, open, and censored outcomes separately.
3. Does v1 identify more scan episodes with no observed reuse without needing disk-hit cost samples? These are proposed decisions, not actual avoided writes.
4. What happens at the scan-to-reuse shift? Preserve any reused skip proposals, transient mistakes, and stale/insufficient evidence. Feedback obtained while actually spilling does **not** establish adaptation under enforcing admission.

Record all trial rows, per-reason outcome matrices for both policies, cohort/sample freshness, physical failures/drops/pruning/shedding, request/freshness flags, cgroup/CPU/heap measurements, quotas, trace hashes, and build/image provenance. Observation version 2 is required for current diagnostics; old aggregate artifacts must not acquire invented reason-level data.

Passing accounting or improving a descriptive reuse fraction is not permission to enable the candidate. Enforcement still needs bounded exploration under changed residency, heterogeneous payloads, backend/latency shifts, and measured CPU/service-tail/resource acceptance against existing spill and both two-tier controls.
