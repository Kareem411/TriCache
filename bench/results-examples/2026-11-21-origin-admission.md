# Origin admission feasibility — 2026-11-21

Status: prototype and harness implemented; corrected smoke validation underway. No measured
decision yet. This file will be updated with every complete/failed study run.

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
