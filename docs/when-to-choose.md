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

Neither draft represents a customer agreement or a completed pilot. Confirm the fields and privacy constraints with a prospective user before implementing an importer.

## Admission-policy research status

Public-trace tests confirmed that entry-bound W-TinyLFU behavior can differ from byte-bound eviction, but the benchmark-only conservative-update experiment failed its frozen fresh-window screen. S3-FIFO also remains benchmark-only after its comparison failed the predeclared screen. These results do not support a production-policy change or a higher innovation rating. See the [admission diagnosis](https://github.com/Kareem411/TriCache/blob/main/bench/results-examples/2026-11-19-wtinylfu-admission.md), [S3-FIFO result](https://github.com/Kareem411/TriCache/blob/main/bench/results-examples/2026-11-19-public-trace-s3fifo.md), and [entry-bound held-out result](https://github.com/Kareem411/TriCache/blob/main/bench/results-examples/2026-11-19-entry-bound-admission.md).
