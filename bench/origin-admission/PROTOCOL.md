# Origin admission feasibility screen

## Question and scope

Can an optional application wrapper around `CacheService.get`'s origin callback
protect a finite origin from different-key miss bursts, while preserving warm
hits and existing same-key coalescing? Does a custom implementation add value
over the same policy built on p-limit 7.3.3?

Base: unchanged `release/1.0.3` at
`82ee0d82cfe1fae1f144cd4a48b646b8c0fcb4cc`. All arms use its identical compiled
cache. Runtime cache source and public API stay unchanged. This is a synthetic
technical screen; there is no customer trace, measured database capacity, or
customer demand evidence. An experiment pass supports a recipe/pilot proposal,
not default enablement, a novel algorithm, or general superiority.

## Controls and treatment

1. `none`: ordinary `get(key, origin)` with no origin admission limit.
2. `p-limit`: `get(key, () => boundedPLimit(origin))`, using established p-limit
   plus explicit queue-cap and queue-deadline plumbing.
3. `prototype`: identical placement and policy, implemented as a small FIFO gate.

Admission occurs **inside** the origin callback, after the cache's same-key
coalescing. Per replica: at most 4 active origin operations, 8 queued operations,
120 ms queue wait. Three replicas reserve 12 active operations in aggregate.
These are static per-replica budgets, not distributed admission. Fleet scaling
without re-budgeting is outside the contract. Queued cancellation/expiry must
not execute origin work; errors release permits; running work retains its
permit until its promise settles. No retries or stale fallback are added.

p-limit cannot remove an individual queued callback: the wrapper skips expired
callbacks when dequeued and counts its physical queue toward the cap. This
limitation and its effect must be retained in interpretation.

## Environment and origin

Fresh Linux Node 24.22.1 containers for each trial: three app processes (one CPU,
192 MiB memory, 96 MiB heap, no swap each), one origin (one CPU, 192 MiB), and
one pinned Redis 7 (one CPU, 128 MiB). Native ioredis auto-pipelining is enabled.
Disk, compression, encryption, SWR, backplanes, IPC and OOM timers are disabled.
All cache arms have the same 4096-entry / 8 MiB L1 and 60 s TTL. Payloads are
immutable synthetic 256-byte bodies with key/version checks.

The HTTP origin models an upstream worker pool: 12 workers, FIFO work queue,
80 ms service per job; the slow-origin profile uses 240 ms service during its
stress segment. Actual work uses timers, not database queries or CPU work.
Requests that disconnect do not automatically cancel already queued/running
origin work. A 4096-job upstream queue cap prevents an unbounded harness.
Origin arrivals, starts, completions, active/queued peaks and per-request work
are recorded independently. This deliberately exposes the familiar overload
problem; benefit against `none` alone does not justify a new library feature.

An additional Linux Node load container (three CPUs, 256 MiB, 96 MiB heap per
thread, no swap) uses three worker threads, one per replica, sharing a monotonic
scheduled-start timestamp. It
offers real HTTP requests at fixed scheduled arrivals over the private bridge,
routes them round-robin across replicas, and includes dispatch backlog
in latency. A correct HTTP 200 within **350 ms of scheduled arrival** is useful
work. All late responses, admission rejections, origin errors, transport errors
and 6 s hard timeouts remain in the denominator. Correct late replies are also
reported separately. No retries, dropped samples, or success-only headline p99.
Record load-container CPU, dispatch backlog and peak outstanding requests.
Prime the client connections and request path with 150 requests over one second
before each trial. Priming uses separate keys, is saved separately, and is
excluded from measurements. Reset origin/app counters after priming. Record
load-container CPU throttling counters alongside CPU time.
The Windows process only orchestrates Docker and control endpoints. It brackets
the load-start handshake to record uncertainty in Redis fault timing.

## Traces

Each full trial lasts 8 s: healthy 0–2 s, stress 2–5 s, recovery 5–8 s. Three
repetitions, with rotating/reversed arm order, produce **45 trials**. Smoke uses
one repetition, 1/4 healthy/stress duration, and the full 3 s recovery segment;
its timings never count. Warm each replica with
32 hot keys. Independently seed remote keys in Redis before measurement; those
keys are used once each so L1 promotions cannot change the intended workload.

| Profile | Healthy | Stress | Recovery |
|---|---|---|---|
| healthy-mixed | 180/s; 80% L1 hot, 20% unique | same | same |
| healthy-misses | 90/s; all unique | same | same |
| cold-burst | 180/s; 80% hot | 360/s; all unique | 90/s; 80% hot |
| redis-outage | 180/s; 20% hot, 50% remote, 30% unique | 360/s; same mix, real Redis stopped | 90/s; same mix, empty Redis restart |
| slow-origin | 180/s; 80% hot | 180/s; all unique, service 240 ms | 90/s; 80% hot, service 80 ms |

Redis stop begins at stress start; confirmation must arrive within 1 s. Restart
begins at recovery start; Redis must become ready within 1 s. Record actual
boundaries. The app breaker uses a disclosed 80 ms command timeout, threshold 3,
300 ms cooldown. After traffic and drain, require an independent cold L2 read
through each original replica after clearing its local copy, with no origin.
This explicit post-measurement verification waits a disclosed breaker cooldown
(310 ms for the 300 ms setting), then at most 15 s for the existing client's
`ready` event if it is reconnecting. It records that wait and connection events,
waits a further 310 ms cooldown after readiness, and makes one cold-read attempt
without retrying failed reads. It is not proof of automatic recovery before that
probe; recovery-segment outcomes and breaker state at traffic end are separate.
Redis PONG is insufficient proof of app recovery. These are restart tests,
not managed Cluster/Sentinel failover certification.

## Frozen gates

Safety applies to every trial: exact scheduled sample count and routing; zero
wrong key/version/body replies; no origin job launched after its queue expiry;
prototype and p-limit active <=4 and queued <=8 per replica; origin active <=12;
full app/origin drain; per-app peak cgroup memory <90% of its limit; no OOM;
verified Redis recovery on all replicas; complete logs, provenance and cleanup.
Rejections and late responses are allowed overload outcomes, not safety passes
disguised as successful requests. Dispatch p99 must be <=20 ms in every trial
or its capture is invalid; invalid trials remain preserved.

Recipe feasibility: for both bounded arms, median stress useful-work fraction
must improve by at least **20 percentage points** against `none` in at least
two of the three overload profiles; each paired repetition in those profiles
must improve. For both healthy profiles, median useful-work fraction may fall
by no more than 1 percentage point; median all-response p99 may rise by at most
max(2 ms, 5%); app CPU may rise by at most max(25 ms, 10%); peak app memory may
rise by at most max(8 MiB, 15%). Recovery useful-work fraction may fall by at most
2 percentage points against control in any overload profile. Compare trial
medians, retain every paired observation, do not pool unrelated percentiles.

Native-feature differentiation: the prototype must pass feasibility/safety and
improve median stress useful-work fraction by >=10 percentage points against
bounded p-limit in at least one overload profile, with improvement in all three
paired repetitions. Otherwise there is no performance case for a custom native
feature. A recipe can still be useful if both bounded arms pass feasibility.
No customer-adoption decision can pass this synthetic screen.

Run smoke before measurement. Archive exact protocol/config/source/lockfile and
compiled bundle hashes, image IDs, traces, every request and origin job, quotas,
resource samples, errors and owned-resource cleanup. Any protocol revision after
measurement creates a new study; retain the old result and explain the change.

## Prior art

- [p-limit](https://github.com/sindresorhus/p-limit): established concurrency
  limiting, active/pending counts; its default queue is not an overload policy.
- [AWS caching challenges](https://aws.amazon.com/builders-library/caching-challenges-and-strategies/):
  cold caches/outages, downstream overload, coalescing and load shedding.
- [AWS load shedding](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/):
  useful work, deadlines and explicit overload outcomes.

## Smoke harness corrections before measurement

Smoke `7e863352-1da7-4bdb-8c6c-e29d38421d69` is retained and invalid. It found
Windows dispatch jitter, Docker startup/port-readiness failures, and a counter
that mislabeled successfully blocked late origin attempts as actual launches.
Move offered traffic to Linux, bound startup checks, preserve container states,
and count blocked late attempts separately. Workload, limits and numerical
acceptance thresholds are unchanged. No smoke timings count as measurements.

The first Linux smoke still found dispatch spikes. Before measured trials, add
the explicit client warmup and two-CPU load-generator budget above; keep app
quotas and the 20 ms dispatch gate unchanged. Its result is retained separately.
It also attempted one post-measurement recovery read while a breaker was still
cooling down in the shortened smoke. The explicit one-cooldown verification
above removes that ambiguity; no measured traffic is retried or omitted.

Smoke `4032a97d-b3eb-4063-8c60-60785e686704` still had dispatch spikes (including
trials without CPU-quota throttling) and a cold recovery read before reconnect
was complete. Split the offered load across three worker event loops and retain
the full recovery duration in smoke. The measured traces and gates are unchanged.

The three-worker smoke `1367e134-a804-4987-a068-0e623730ac90` passed dispatch and
accounting but its immediate Redis verification still failed in all arms. The
separate baseline diagnostic `88ee8d51-e95c-4680-b6f3-9de1f6572066` observed
`connecting`, not a successful write. Diagnostic
`dafc3603-16a3-4b1f-9758-05d07e75ac1a` recorded an approximately four-second
Docker DNS `ENOTFOUND redis` attempt during the stopped period, then readiness
and successful cold L2 reads in all three original replicas after a bounded
readiness wait. The verification procedure above records that delay explicitly;
it does not remove requests from the measured recovery segment or retry reads.
