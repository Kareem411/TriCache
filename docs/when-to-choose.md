# When to choose TriCache

TriCache is a Node.js cache library for teams that want bounded process-local caching, Redis/Valkey sharing, and explicit behavior when a cache tier or the process is shutting down. Its case is the integration and tested operating behavior—not a claim that its algorithms are new or that three tiers are always faster.

## A good fit

- Your Node.js service needs a bounded local cache in front of Redis or Valkey.
- You want cache reads, invalidation, framework adapters, metrics, and lifecycle controls in one library.
- A warm local spill copy could help during a Redis outage, and you can budget for its filesystem, CPU, and memory costs.
- You are willing to validate freshness and resource use against your own traffic and deployment limits.

## Start simpler when

- Your working set comfortably fits in V8 heap and Redis traffic is acceptable. Start with two tiers; more local storage is not automatically a win.
- You only need a local in-memory cache or Redis client-side caching. A smaller component may be easier to operate.
- You require local cache data to survive host or container loss. TriCache's spill tier is ephemeral cache storage, not durable data.
- You need fleet-wide origin request coalescing. Singleflight is per process and key, not a distributed lock.

## Competitive assessment (November 30, 2026)

**Overall fit score: 7/10** for a Node.js team that wants a single library to combine bounded local caching, Redis/Valkey, invalidation, lifecycle controls, and framework adapters. This is a reasoned product-fit score for the local `2.0.0` candidate—not a market-share, security-certification, or performance ranking.

| Dimension | Score | Why |
| --- | ---: | --- |
| Integrated Node feature coverage | 8/10 | Broad service, invalidation, lifecycle, observability, and framework surfaces in one package. |
| Correctness evidence | 7/10 | The December 4 frozen candidate, then labeled `1.0.3`, passed 1,515 unit tests and 82 required live Redis tests on each of Windows and isolated Linux. These totals predate the `2.0.0` version/documentation edits and do not qualify the new fingerprint. Linux probes also exercised Redis recovery, shutdown with writes in flight, and a spill crash between rename and index insertion. Independent multi-replica production results and live Edge-provider checks are still missing. |
| Demonstrated performance edge | 5/10 | The current seven-backend 2 KiB comparison establishes no general throughput or latency win. Spill has higher median p99/CPU than the two-tier controls; the simpler LRU/Redis composition is competitive. Synthetic trials show material variation. |
| Operational simplicity | 6/10 | Built-in controls help, but the large option surface, migration/keyspace rules, and optional spill add operating complexity. |

The overall score is a qualitative judgment for this use case. The November 30 disk-read comparison resolved one implementation choice: synchronous reads stayed on the request path because async improved service p99 in only one of six matched pairs with the watchdog enabled. That comparison was between two TriCache builds. The seven-backend results below belong to an earlier candidate. A higher production-fit rating would need a team to reproduce a benefit over its existing stack, meet its freshness and resource limits through a failure, and rehearse rollback. See the [production priorities](./improvement-roadmap.md#production-priorities).

### Which alternative is a better fit?

| Option | Prefer it when… | Relative tradeoff |
| --- | --- | --- |
| [BentoCache](https://bentocache.dev/docs/introduction) | You want multi-tier caching with bus synchronization, tagging, grace periods, stampede protection, and observability. It is the closest direct alternative in this repository's comparison harness. | Substantial feature overlap: compare the exact driver, invalidation, freshness, and resource contract you need; no universal winner is established here. |
| [cache-manager + Keyv](https://cacheable.org/docs/cache-manager/) | You prioritize a consistent API and Keyv-compatible storage adapters, with tiered caches and background refresh already available. | A good fit when the store abstraction and existing wrapping/refresh behavior solve your needs; TriCache's particular lifecycle and Redis coordination surfaces must justify extra complexity. |
| [node-redis client-side caching](https://redis.io/docs/latest/develop/clients/nodejs/connect/) | Redis is the system of record for cached values and protocol-level client-side invalidation is sufficient. | Often a simpler choice for Redis read caching; it is not the same contract as application-owned origin fills, disk spill, or framework integrations. |
| [`lru-cache` + Redis](https://github.com/isaacs/node-lru-cache) | You need bounded local caching, TTL, and optional asynchronous `fetchMethod` behavior, and want to compose Redis explicitly. | A focused baseline when your team is comfortable owning cross-process invalidation, tier coordination, and lifecycle composition. |

### What the existing competitor run actually says

The [November 29 final-candidate 2 KiB comparison](https://github.com/Kareem411/TriCache/blob/main/bench/results-examples/2026-11-29-candidate-improvements.md) records 42 trials across seven backends. Under pressure, median p99 was 19.20 ms for fixed-L1 TriCache, 52.79 ms with spill, 17.08 ms for expanded RAM and 18.13 ms for the disclosed LRU/Redis composition. All three BentoCache and cache-manager churn repetitions failed this harness's mutation-fence preflight and remain ineligible comparisons. The separate starting-candidate baseline, profile diagnostics and current validation are retained with their own fingerprints. Three repetitions and workload-specific contracts do not establish a universal ranking.

The November 16 synthetic pressure comparison ran three repetitions under one disclosed, single-replica workload. Median p99 total latency was 18.79 ms for TriCache RAM+Redis, 19.91 ms for BentoCache, 18.06 ms for cache-manager/Keyv, and 18.12 ms for node-redis client-side caching plus its disclosed wrapper. TriCache's median Redis command count was 2,612 versus 586, 586, and 618 respectively; its measured median CPU was also higher than those alternatives in that run. Adding the spill tier raised TriCache's median p99 to 66.11 ms and CPU, while reducing Redis commands. The expanded-RAM TriCache control made zero measured Redis commands.

These figures are historical and tied to the exact setup in the [full report](https://github.com/Kareem411/TriCache/blob/main/bench/results-examples/2026-11-16-pressure.md). The report predates later correctness changes and is not a benchmark of the final `2.0.0` worktree. Three repetitions do not establish statistical significance, production behavior, or a universal ranking. The current score therefore gives TriCache credit for integrated functionality, **not** for a proven speed advantage.

Choose TriCache when its integrated operational contract saves you integration work and you validate it against your workload. Choose a smaller cache or Redis client feature when that simpler surface already solves the problem. Do not enable spill on the assumption it improves performance; measure it against both fixed-L1 and expanded-RAM controls.

## What has been tested

The [Linux Redis recovery probe](./cloud-degradation-contract.md) stops and restarts a real Redis container. In that controlled test, a retained disk entry was served without an origin read; 32 concurrent misses for one key coalesced into one origin call **within one process**; and the breaker recovered after Redis returned. A second cache instance in the same process read a new value from Redis after recovery.

Separate Docker probes exercise shutdown with pending filesystem writes and pruning after a real permission failure. These establish specific correctness contracts, not a service-level objective, durable storage, or behavior after host loss.

The multi-replica outage study exercised three application containers sharing Redis and a synthetic origin through Redis stop and empty restart. All 129,600 measured read-only requests completed without correctness flags or errors, and all 54 independent post-workload Redis recovery reads passed. The repository report is at `bench/results-examples/2026-11-18-multi-replica-outage.md`.

## Spill is a tradeoff to measure

**Ordinary spill did not pass the multi-replica study's predeclared performance screen in either workload.** Median outage-origin peaks were 0/s for both spill and expanded RAM under pressure, and 272/s versus 271/s respectively under the shift workload. Ratios of trial-median healthy CPU put spill 99.6% above expanded RAM under pressure and 40.0% above it under shift. Expanded RAM fit the same heap and container ceilings, so this study did not establish a heap constraint that made the simpler control infeasible. These are exploratory synthetic results, not customer performance guarantees.

In the synthetic single-replica pressure comparison, spill reduced Redis commands by 79.9–95.5% versus the same-sized L1 without spill, while p99 latency and CPU rose in every paired run. The expanded-RAM two-tier control made zero measured Redis commands. The repository report is at `bench/results-examples/2026-11-16-pressure.md`.

`pnpm bench:compare` measures healthy Redis traffic in one application replica. `pnpm bench:outage` measures multiple replicas through Redis stop and empty restart on synthetic read-only workloads. Its controls and screening limits are in `bench/compare/OUTAGE.md`. `pnpm test:recovery-docker` runs the Redis recovery correctness probe.

Compare the fixed-L1 spill ablation **and** the expanded-RAM two-tier control; inspect p99, CPU, container memory (including tmpfs), origin reads, freshness, and Redis commands. The customer-trace replay and write/invalidation checks below remain an evaluation plan, not capabilities demonstrated by the outage study.

## A practical evaluation

1. Begin with the two-tier configuration that matches your current memory limit.
2. Replay a representative trace against that setup, a three-tier setup, and a two-tier setup that reallocates the spill budget to RAM.
3. Include normal reads, scans or churn, writes/invalidation, and Redis loss/recovery. Record tail latency, origin load, CPU, cgroup memory, and stale or incorrect responses.
4. Keep spill only if the outage or memory constraint it addresses is worth its measured normal-operation cost.

See the [getting-started guide](./getting-started.md), [Linux comparison guide](./benchmarks.md#reproducible-linux-comparisons), and [tested degradation contract](./cloud-degradation-contract.md).

## Pilot preparation drafts

- [Pilot intake sheet](./pilot-intake.md) — concrete problem, baseline, constraints, success criteria, and decision record.
- [Minimal pilot trace format](./pilot-trace-format.md) — privacy-safe JSONL proposal for review with a prospective user.
- [Independent pilot runbook](./pilot-runbook.md) — three proposed tracks, execution gates and a result record; participating teams are still required.

Neither draft represents a customer agreement or a completed pilot. Confirm the fields and privacy constraints with a prospective user before implementing an importer.

## Admission-policy research status

Public-trace tests confirmed that entry-bound W-TinyLFU behavior can differ from byte-bound eviction, but the benchmark-only conservative-update experiment failed its frozen fresh-window screen. S3-FIFO also remains benchmark-only after its comparison failed the predeclared screen. These results do not support a production-policy change or a higher innovation rating. See the [admission diagnosis](https://github.com/Kareem411/TriCache/blob/main/bench/results-examples/2026-11-19-wtinylfu-admission.md), [S3-FIFO result](https://github.com/Kareem411/TriCache/blob/main/bench/results-examples/2026-11-19-public-trace-s3fifo.md), and [entry-bound held-out result](https://github.com/Kareem411/TriCache/blob/main/bench/results-examples/2026-11-19-entry-bound-admission.md).
