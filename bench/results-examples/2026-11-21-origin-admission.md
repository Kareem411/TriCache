# Origin admission feasibility — 2026-11-21

## Decision

**Do not integrate this custom gate into TriCache.** The current prototype did
not demonstrate an advantage over the established application-level p-limit
control, and was worse in all three slow-origin comparisons. Bounded origin
admission remains a useful policy to investigate with an existing limiter for
a service with a measured overload problem. It does not need a new cache API on
the evidence collected here.

The frozen 45-trial screen's formal result is **inconclusive-invalid-capture**:
six trials missed predeclared dispatch/fault-timing gates. That is not a passing
screen or a demonstrated failure of all performance criteria. Keep those trials
and the original thresholds; do not exclude them or rerun until a headline
passes. The engineering no-go for native integration reflects the lack of a
custom-code benefit, not a claim that origin limiting never helps.

## Measured observations

Run `d32e39ce-0714-452f-9739-3245a3a2e456` completed all 45 trials: three arms,
five profiles and three repetitions. Every request is retained, including late
successes and explicit HTTP 503 rejections. A useful response is a correct HTTP
200 within 350 ms of its scheduled arrival.

The table below reports **medians of all three trial-level percentages**. Cold
burst and Redis outage rows include invalid captures, so they are descriptive
observations and cannot establish a frozen-screen pass. No trial was dropped.

| Stress profile | No admission limit | Bounded p-limit | Custom prototype | Invalid captures |
|---|---:|---:|---:|---|
| Cold burst | 5.46% | 41.30% | 40.74% | Control repetition 2; p-limit repetition 2 |
| Redis outage | 28.80% | 61.57% | 61.94% | All arms, repetition 2 |
| Slow origin | 2.59% | 15.37% | 6.67% | None |

The cold-burst and outage observations support further evaluation of bounding
work rather than allowing an upstream queue to grow. They do not support a
custom native implementation: the two bounded arms are similar there. In the
fully captured slow-origin profile, prototype/p-limit deadline-success pairs
were **6.67/15.37, 7.78/13.89 and 3.70/15.37 percent**. The prototype completes
roughly as many HTTP 200 responses but more arrive after the useful deadline.
Its faster removal of expired queued work changes which callers are admitted;
that is not automatically better deadline performance.

The healthy-miss observations also need attention: median all-response p99 was
103.32 ms for control, 118.50 ms for p-limit, and 114.34 ms for the prototype.
Median app CPU was 5,601.84, 4,762.68 and 6,226.78 ms respectively. The prototype
CPU median is 11.2% above control and both bounded latency medians exceed the
planned allowance; control repetition 2 has invalid dispatch, so these are
warnings to reproduce on a clean host, not valid frozen-gate verdicts.

## Capture failures and safety

Trial numbering below is 1-based. All six affected trials remain in raw data
and descriptive tables:

| Trial | Profile / arm | Failed capture gate |
|---:|---|---|
| 20 | Healthy misses / control | Dispatch p99 52.35 ms, above 20 ms |
| 22 | Cold burst / control | Dispatch p99 25.39 ms, above 20 ms |
| 23 | Cold burst / p-limit | Dispatch p99 22.57 ms, above 20 ms |
| 25 | Redis outage / control | PONG at 6,359.53 ms, after the 6,000 ms boundary |
| 26 | Redis outage / prototype | PONG at 6,208.34 ms, after the 6,000 ms boundary |
| 27 | Redis outage / p-limit | Stop confirmed at 3,757.04 ms, after 3,000 ms; PONG at 6,489.20 ms, after 6,000 ms |

The independent audit verified frozen-file hashes, exact scheduled requests and
routing, recomputed summaries, origin-job/launch correspondence, and cleanup:

- **60,750 scheduled requests**, zero incorrect key/version/body replies.
- 52,178 HTTP 200 responses: 43,694 within deadline and 8,484 late successes.
- **8,572 HTTP 503 rejections**: 3,892 queue-deadline expirations and 4,680 queue
  capacity rejections. No transport/HTTP 502 errors were observed.
- **27,538 independently recorded origin jobs** matched application launches.
  Every job drained; there were no recorded launches after queue deadlines.
- Both bounded arms stayed within four active/eight queued operations per
  replica, and the origin stayed within its 12-worker bound.
- **135/135 post-run independent cold Redis reads passed**. They use the
  separately disclosed readiness/cooldown procedure below, not automatic
  recovery inferred from a PONG.
- Peak sampled replica cgroup memory was 50.67 MiB of the 192 MiB limit. No
  app container was OOM-killed. Sampling cannot exclude brief unobserved peaks.
- All trial resources, containers and the UUID-owned network were cleaned up.

The 21 focused tests passed; the study files pass lint and syntax checks, and
the documentation build passed after the final report/benchmark-guide edits. The
cache baseline built successfully, and runtime source/package/lockfile match
the untouched release base. No new runtime feature was added, so the original
release suite is not relabeled as freshly revalidated by this experiment.

## Provenance and next decision

- Frozen prototype/harness commit: `8d7a8e7fd411bbd05e73113019ce65277024f0cc`.
- Unchanged cache base: `82ee0d82cfe1fae1f144cd4a48b646b8c0fcb4cc`.
- Compiled/source/runner fingerprint:
  `bc9965e4b70d878010306450e66cd56771db6b84a7e2baa6becbda836ccfbbf1`.
- App/origin/load image:
  `sha256:5e47bc9e05df95e6e8189e26eef45a6c98a1b57d671435fbcb4b0b449ec0cf71`.
- Raw results: ignored `bench/results/origin-admission/d32e39ce-0714-452f-9739-3245a3a2e456/`.
  `report.json` preserves the frozen inconclusive decision; `descriptive.json`
  and `descriptive.md` retain all-trial observations without replacing it.

All services ran on one Docker Desktop host (AMD Ryzen 5 5500U, Linux containers,
Windows orchestrator, Node 24.22.1). Host co-tenancy was not eliminated. The
origin's timer pool has a deliberately known capacity; no real database,
customer trace or adoption outcome was measured. Static per-replica budgeting
was tested with balanced routing and a fixed fleet only.

Stop performance replay for this custom implementation here. A useful next
step requires a service owner with observed distinct-key miss overload, an
origin capacity budget and an acceptable rejection/deadline policy. Evaluate
an existing limiter in that application against its current pool/queue policy,
including skewed routing, fleet scaling and retries, on a host that meets the
capture gates. Do not add a native cache feature or claim production savings
from these results. Nothing has been pushed or published.

## Question

TriCache coalesces simultaneous requests for the same key within a process.
Different missing keys can still generate independent origin work. The proposed
experiment tests an optional bounded admission wrapper **inside** the loader,
so cache hits and same-key coalescing occur before acquiring an origin permit.

The comparison asks two separate questions:

1. Does bounding active/queued origin work improve correct responses completed
   within a deadline when a finite upstream queue is overloaded?
2. Does a custom wrapper improve on an equivalent application policy using an
   established limiter enough to justify new native library code?

An overload benefit against an unprotected control cannot answer the second
question. Customer demand and customer-origin capacity remain unmeasured.

## Prototype and controls

All arms use identical compiled cache source from unchanged `release/1.0.3`,
`82ee0d82cfe1fae1f144cd4a48b646b8c0fcb4cc`. The study is isolated on
`research/origin-admission`. Runtime files, public APIs, package dependencies,
and the separate correctness/performance candidate worktrees are unchanged.

The three arms are ordinary `get`, an application wrapper using p-limit 7.3.3,
and a small FIFO prototype. Both bounded arms use four active operations, eight
queued operations and a 120 ms queue deadline per replica. With three replicas,
the static active budget totals 12. This does not coordinate a dynamic fleet.

The origin is a real HTTP service with a **synthetic timer-based** 12-worker
FIFO pool, normally 80 ms per job and 240 ms during the slow-origin segment.
It is not a measured database implementation. An origin job already accepted
continues after an HTTP disconnect; application cancellation alone does not
establish that downstream work stopped.

## Decision criteria and evidence

From a normal checkout with the root development dependencies installed:

```sh
pnpm build
npm --prefix bench/origin-admission ci --ignore-scripts --no-audit --no-fund
node --test bench/origin-admission/gate.test.mjs tests/origin-admission-study.test.mjs
node bench/origin-admission/run.mjs --quick
node bench/origin-admission/run.mjs --measure
node bench/origin-admission/audit.mjs bench/results/origin-admission/<run-id>
node bench/origin-admission/describe.mjs bench/results/origin-admission/<run-id>
```

The private study manifest and its npm lockfile pin benchmark-only dependencies.
They do not change TriCache's runtime dependency list or root pnpm lockfile.
Each run snapshots the protocol, sources, dependency lockfiles, baseline source
hashes and compiled bundles before launching traffic. A UUID directory under
ignored `bench/results/origin-admission/` retains all requests, origin jobs,
priming samples, container state/logs, resource samples, and cleanup journal.

The [protocol](../origin-admission/PROTOCOL.md) specifies workload mixes,
resources, controls, repetitions and numeric gates before measurement. A useful
response is a correct HTTP 200 within 350 ms of its **scheduled arrival**.
Rejected, late, timed-out and incorrect requests remain in the denominator.
Correct-response latency and all-response latency are both retained.

The comparison uses real HTTP and Redis, real stop/empty-restart, three fresh
Linux application containers per trial and identical CPU/memory limits. The
load container runs on Linux; it records dispatch backlog and invalidates
captures whose dispatch p99 exceeds 20 ms. Windows only orchestrates Docker and
control endpoints. Smoke timings are diagnostic only.

The gate tests cover active/queue caps, FIFO, queued expiry/cancellation,
retaining a permit until running work settles, failure/close cleanup, same-key
coalescing before admission, warm hits through a saturated gate, and invalidation
fencing both while queued and running. The bounded p-limit
control has the same queue/expiry policy. Its physical queue retains expired
callbacks until dequeue; those callbacks skip origin work and still count
toward the physical queue cap.

## Retained smoke history

- `7e863352-1da7-4bdb-8c6c-e29d38421d69`: invalid first smoke. Windows offered-load
  dispatch exceeded its 20 ms gate in one trial; Docker startup/port readiness
  failed in three other trials. A loader guard correctly blocked late work, but
  its counter initially called those blocked attempts late launches. Cleanup
  succeeded. No performance conclusion is drawn from this run.
- `7acb7cf1-975d-41b3-b6df-dc1bdb5d90ea`: first Linux-driver smoke, also invalid.
  Several profiles still exceeded the dispatch gate. One shortened Redis-recovery
  verification was attempted before breaker cooldown elapsed. Preserve those
  failures and all raw samples. Before measurement, add an explicit 150-request
  client warmup, two-CPU driver budget, CPU-throttling counters, and one disclosed
  cooldown before the separate verification read. Keep workload, admission
  limits, useful-response deadline and acceptance thresholds fixed.
- `4032a97d-b3eb-4063-8c60-60785e686704`: warm single-event-loop Linux smoke,
  invalid. Two healthy/cold trials had dispatch p99 above 20 ms; later profiles
  also showed scheduling/recovery failures. CPU-quota counters established that
  some delayed trials had no quota throttling. Before measurement, partition
  the load across three worker threads, give the driver three CPUs/256 MiB,
  and retain the full three-second recovery segment in smoke. Application
  budgets, full measured traces, and acceptance thresholds stay fixed.
- `1367e134-a804-4987-a068-0e623730ac90`: three-worker smoke passed dispatch and
  request accounting. Cold Redis verification still failed in all three arms,
  including unchanged control. It remains an invalid smoke, not a performance
  result.
- `88ee8d51-e95c-4680-b6f3-9de1f6572066`: isolated control recovery diagnostic
  reproduced `connecting` at the verification write, with a command timeout.
- `dafc3603-16a3-4b1f-9758-05d07e75ac1a`: diagnostic recorded a roughly four-second
  Docker DNS `ENOTFOUND redis` attempt while the Redis container was stopped,
  then reconnection and successful independent cold L2 reads on all replicas.
  Dispatch p99 was 2.08 ms. This is recovery evidence, not a performance sample.
- `71b90084-ef7f-4263-b089-1470c5710691`: corrected smoke passed all 15 captures,
  recovery reads and cleanup. An independent audit verified frozen hashes,
  8,709 scheduled requests, origin-job correspondence, and final owned-resource
  cleanup. None of its timings count toward the measured decision.

The prototype, protocol, comparison code and focused tests were committed as
`8d7a8e7` before the measured run. Arm order is balanced so each arm occupies
each ordinal position once per profile across the three repetitions. The
runtime source remains byte-for-byte equal to the `82ee0d8` release base.

The post-measurement verification records breaker/client state and connection
events, waits 310 ms for the configured 300 ms cooldown, waits at most 15 s for
the existing client's `ready` event if necessary, then waits another 310 ms
before one cold L2 read per original replica. It never retries failed reads.
This is an explicit recovery probe, not proof that the breaker had already
recovered automatically; the timed recovery segment is evaluated separately
with every request retained. DNS outage/reconnect time is a disclosed host
artifact as well as a recovery cost in the observed workload.

## Prior art and remaining questions

- [p-limit](https://github.com/sindresorhus/p-limit) provides concurrency limits
  and active/pending counts; bounded queues and queue deadlines are additional
  application policy.
- [p-queue](https://github.com/sindresorhus/p-queue) provides queue management,
  cancellation and priorities. Its documented running-task abort/timeout can
  free a concurrency slot while underlying work continues unless cancellation
  is honored. Any recipe must distinguish queued expiry from running work.
- [AWS caching challenges](https://aws.amazon.com/builders-library/caching-challenges-and-strategies/)
  describes downstream overload when caches are cold or unavailable, along
  with coalescing and load shedding.
- [AWS load shedding](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/)
  describes deadline-aware useful work, bounded queues and the pitfalls of
  judging overload behavior from fast rejection latency.

The study cannot establish a safe default limit for unknown origins, dynamic
fleet budgets, tenant fairness, write/transaction admission, `mget` batch-cost
weighting, retry amplification, framework request cancellation, or adoption.
Those would require separate contracts and representative workloads.

Even a measured prototype advantage over p-limit would need comparison with
other established queue/cancellation policies, such as p-queue, before claiming
custom code is needed. An advantage caused by p-limit retaining cancelled queue
placeholders is an implementation-specific result, not a novel cache capability.
