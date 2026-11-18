# Selected-feedback and dispatch-checkpoint protocol

Recorded before the new experiment. `cohort-explore-v2` is opt-in **shadow diagnostics**, not an enforcing admission policy or a performance simulation. All actual spill still happens; v0 and v1 remain reference proposals on the same episodes.

## Frozen guard and exploration limits

- Independent v1-shaped learner, using the same frozen small-entry/reuse/cost settings. It trains only on outcomes from episodes v2 would retain or select for exploration. Unselected actual outcomes remain visible in reason matrices but increment `excludedNotSelected`, never a positive or negative training label.
- At most 32 cohort-based skip suggestions without fresh selected feedback. After that, retain conservatively with `feedback-pending`. This bounds speculative suggestions, not actual writes or a production error rate.
- Every 32nd eligible low-reuse decision can select an `exploration-admit`: at most 8 selections in a sliding 1000ms window and 4 unresolved exploration observations. An unavailable exploration budget retains conservatively. Safety/no-Redis/critical guards keep their precedence.
- A read request for a live tracked cohort-based would-skip key is a **demand risk signal**, not a validated reuse label. Signal at most once per tracked episode, retire that cohort's learning, reset its unconfirmed counter, and retain during a 1000ms demand cooldown. No workload label or key prefix enters the policy model.
- Preparation cost reflects the current prepared-write decision point. Physical-save cost uses only matching tracked v2-would-retain/exploration completions; lost/censored metadata cannot supply a guessed selected cost. Redis costs remain passive actual single-read attempts, including misses. No extra Redis probes or cache writes are added.
- No new key/history map or timer. All policies share the existing capped salted-digest episode map; learning rings, reason counters, the rate ledger, and guard state have fixed sizes. Limits are emitted in snapshots and not retuned during the study.

## Benchmark checkpoints

`--spill-shadow-phase-snapshots` requests `/checkpoint` before dispatching selected operation indices. The server reads current backend metrics **without draining requests, writes, or resetting learning**. Labels stay in client artifacts; the library never receives a phase boundary.

For 10,000-request shift traces, indices are 5000, 7000, 8000, and 9000: mid-workload, before first new-phase dispatch, early new phase, and late new phase. Other profiles capture index 5000. Retain client request/response elapsed times, completed/pending workload counts, application elapsed time, active requests, and all policy snapshots.

Earlier requests and observations may finish after a checkpoint. Deltas are not pure phase cohorts, and client/application monotonic clocks are not synchronized. Snapshot sweeps can resolve expired observations and reporting adds overhead; these runs are diagnostic. Failures/malformed/missing snapshots are retained and fail validation, not omitted. In-flight physical writes are legitimate in checkpoint accounting but must drain at the final snapshot.

## Held-out diagnostic study

```sh
pnpm build
pnpm bench:compare --spill-shadow --spill-shadow-calibration --spill-shadow-exploration --spill-shadow-phase-snapshots --spill-shadow-max-tracked 4096 --spill-shadow-window-ms 5000 --providers tricache-3tier --profiles pressure,scan,churn,shift --repetitions 3 --requests 10000 --rate 500 --seed 12648431
```

New seed `12648431` is distinct from the previous calibration seed. Keep pinned Node/Redis, one CPU, 192MiB application/96MiB heap, 128MiB Redis, L1 256-entry/1MiB, spill 8MiB on 16MiB tmpfs, 2KiB payload target, 60s TTL, 8ms synthetic origin, concurrency 16, one replica, and no compression/encryption/SWR/backplanes. Twelve 20-second offered-load trials, 120,000 requests; no enforcing backend or two-tier performance control is introduced.

Questions:

1. Do checkpoints locate reuse-bearing skip suggestions and demand alarms near the shift, while retaining pending/open ambiguity?
2. Do v2's selected-feedback ledger, rate/pending limits, and unconfirmed-skip bounds hold through failures, expiry, replacement, and invalidation?
3. Does the guard reduce reuse-bearing cohort skips without mislabeling demand as successful reuse? Preserve every retained, skipped, censored, and open episode, including unfavorable results.
4. How much conservative retention/diagnostic overhead remains on steady scans? A safer proposal set is not an achieved CPU, p99, memory, or Redis win.

No real skipping occurs, so changed residency, miss traffic, cost availability, and exploration side effects remain untested. Production enforcement still needs controlled opt-in experiments with existing spill and fixed/expanded-RAM controls, heterogeneous workloads/backends, and explicit CPU/service-tail/resource/freshness budgets. Do not retune or discard outliers to produce a favorable result.
