# Multi-replica Redis outage screening protocol

This is a synthetic engineering screen, defined before measurement. It is not a representative customer workload, a fleet consistency test, a production cost claim, or a policy experiment. No admission behavior is changed and no Redis probes are added to eviction.

## Frozen setup

- Three application containers share one Redis and one synthetic HTTP origin. Each app has one CPU, 192MiB cgroup memory including tmpfs, a 96MiB V8 heap, and no extra swap. Redis and origin each have one CPU and 128MiB. Existing pinned Node/Redis images, package versions, compiled-artifact fingerprints, and workload generator apply.
- Controls: ordinary `tricache-2tier` with 256-entry/1MiB L1 and `tricache-2tier-expanded` with the 8MiB spill budget added to its L1 target; treatment: `tricache-3tier` with the fixed L1 and ordinary 8MiB tmpfs spill. These are matched TriCache ablations, not the customer's current stack or a fully tuned external cache. No claim about those missing controls follows.
- Immutable 2KiB payloads, 60s TTL, 8ms synthetic origin, W-TinyLFU, zero jitter; no compression, encryption, SWR, adaptive TTL or backplane. Read-only traffic avoids pretending this tests multi-replica mutation/invalidation during outages. Every replica uses the same namespace, preserving shared Redis behavior; each has its own local tiers. Every replica is warmed with the same seeded/shuffled keys in the same order.
- TriCache's Redis command timeout is explicitly 250ms, breaker threshold five failures, cooldown 1500ms. These study overrides apply to every control. They are not package defaults or universally recommended production settings. The existing connection/retry policy is retained.
- Traces: `pressure` and `shift`, three repetitions, 300 offered requests/s **across all replicas**, 16 global outstanding requests. Routing spreads each consecutive block across replicas, independent of key; load is not sticky by key. Provider order rotates/reverses. Traces, routing seed and request samples are saved. Controlled host/VM contention is not established.
- Every trial lasts 24 seconds: healthy 0–5s; transition 5–8s; confirmed-down measurement 8–14s; recovery 14–24s. Stop begins after healthy-resource capture at 5s and must be confirmed by 8s. Restart is requested at 14s (at most 500ms late) and PONG must be observed at least one second before traffic ends. The restart is **empty Redis**: persistence is disabled. This evaluates outage plus loss of the shared cached working set, not a state-preserving failover.
- The `shift` profile changes to a fresh key bank halfway through the outage (11s), rather than selecting a shift time after looking at outcomes. Retaining old spills cannot serve that unseen bank. The workload generator exposes no phase label to the cache.

## Reproduce

```sh
pnpm build
pnpm bench:outage --quick
pnpm bench:outage --replicas=3 --repetitions=3 --rate=300 --seed=3735928559
```

The outage controller requires Node 24, including native TypeScript stripping. Quick mode runs one 10-second repetition per provider/profile, stopping at 2s, requiring observed stop by 4s, restarting at 6s. It validates wiring and is never performance evidence. The ordinary `bench:compare` remains a healthy, single-replica runner.

## Measurements and predeclared screen

Origin load is counted at the **shared origin**, across all replicas. It records bounded monotonic read-arrival times. Controller/origin round-trip bounds select a conservative origin-clock subinterval of the common 8–14s window; the full timeline and actual fault times are retained. Also report the peak over the full confirmed stopped interval, starting at the origin clock synchronization response after stop, so early transition spikes remain visible. The primary acceptance screen uses the common window. Both peaks are sliding half-open one-second counts, not averages and not sums of independent replica peaks. Counts during preparation and post-workload Redis verification are outside both windows.

Every request stays in the raw data, including errors and late responses. Phase p99 is assigned by **offered arrival**, includes client backlog, and includes error response durations; status/error counts and dispatch/service time are separate. Requests crossing phase boundaries are counted explicitly, not reassigned or dropped. Healthy app CPU is the sum over replicas for the healthy sampling segment; memory peaks include tmpfs and are reported per replica. Memory sampling can miss short peaks. Healthy sampling starts immediately before offered load and ends immediately before stop; per-replica segment durations are retained. Starting stop more than 500ms late invalidates the timing contract rather than quietly extending a healthy segment.

No health ping or cache reset is performed during the measured workload. Afterwards, each replica writes a unique value through its existing backend, and a new independent client/cache must retrieve it via Redis without executing its loader. Record every breaker state **before** that verification. A Redis PONG alone does not prove app recovery. Also retain disk-hit deltas to show spill was exercised; no observed hit is not an advantage.

Acceptance requires every repetition within a profile to meet **all** checks against both matched two-tier controls:

1. At least 20% lower peak origin reads/s during the common stopped interval. A zero control peak cannot demonstrate a relative improvement.
2. Healthy p99 no more than the greater of 5% or 2ms above control.
3. Healthy summed app CPU no more than 10% above control.
4. Recovery p99 no more than the greater of 10% or 5ms above control.
5. Each sampled replica cgroup peak below 90% of its memory ceiling; no OOM or quota mismatch.
6. Zero request errors and zero identity/checksum/version/expiry flags in all phases; successful post-run Redis verification and closed breakers on all replicas for both treatment and control.

These are conservative engineering screen limits, not negotiated customer SLOs or statistical guarantees. The report shows all trials and paired failures even when the screen is no-go. A valid measurement with a failing performance screen is retained; incomplete measurements, timing/resource mismatches or cleanup failures make the command fail. Never loosen thresholds, change the seed, remove outliers, or retune the workload after seeing a result and describe that as the same experiment.

Each UUID under `bench/results/outage/` contains requests, traces, replica settings/probe outcomes, per-phase resources, origin arrival times, fault/recovery observations, quotas, fingerprints and cleanup status. Retain the raw artifacts with any published summary. An interrupt finishes its bounded active trial and cleans only its own UUID-named containers/network before stopping; it never touches another Redis or existing services.

## Decision

First determine whether ordinary spill has any useful outage benefit under acceptable healthy-period cost. If that question fails, a new named admission heuristic is not the next step. If the benefit exists but healthy cost misses budget, separately predeclare an experiment with a small reserved local budget for explicitly prioritized entries, retaining ordinary spill as control. There is no reserved-budget or learned-policy implementation in this study. Representative traces, a real current-stack control, mutating multi-replica traffic, varied payloads/origin capacities, state-preserving Redis recovery and external adoption remain necessary for a customer differentiation claim.
