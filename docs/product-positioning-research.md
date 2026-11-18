# TriCache Product Positioning Research — 2026-11-17

## Executive decision

**Pause cache-policy feature work and validate one target customer segment.** TriCache has credible integration and operations engineering, but the current evidence does not establish that its local spill tier beats simpler two-tier or larger-L1 designs in the workloads tested. Do not market “more tiers” as inherently faster or cheaper. Keep `verifiedSpillExperiment` and `verifiedSpillCandidate` off. In parallel, keep the tested shutdown, disk-pruning, and Redis-recovery contracts as CI release gates.

This is a repository/product assessment, not a full market-sizing study. Competitor behavior below is based on public documentation available on the research date; product capabilities and versions can change.

## Problem and alternatives

The underlying problem is real: Node services trade per-process memory, shared-cache traffic, origin load, staleness, and resilience. The category is established, however:

- **BentoCache** documents memory + Redis multi-tier caching, optional Redis bus synchronization, multiple drivers, grace periods, timeouts, and stampede protection: [multi-tier docs](https://bentocache.dev/docs/multi-tier), [stampede docs](https://bentocache.dev/docs/stampede-protection), [driver docs](https://bentocache.dev/docs/cache-drivers).
- **Cacheable / Keyv / cache-manager** offer primary/secondary stores, per-store TTL, memory and Redis adapters, and a widely reused abstraction: [Cacheable tiering](https://cacheable.org/docs/cacheable/), [Keyv adapters](https://keyv.org/docs/storage-adapters/overview/), [cache-manager](https://cacheable.org/docs/cache-manager/).
- **`lru-cache`** supplies a bounded in-process cache with TTL, size controls, and async fetch/stale behavior: [API](https://www.npmjs.com/package/lru-cache).
- **Caffeine/W-TinyLFU** is an established reference for admission/eviction rather than a new TriCache algorithm: [TinyLFU paper](https://arxiv.org/abs/1512.00727), [Caffeine efficiency](https://github.com/ben-manes/caffeine/wiki/Efficiency).

TriCache's plausible wedge is the **integrated Node.js package experience**: memory admission + an optional local disk/tmpfs tier + Redis, with explicit resource limits, invalidation contracts, telemetry, and framework adapters in one package. That is an integration proposition. Local spill itself is also available in other cache stacks, and the combination needs a clearly named user segment and measured advantage to be defensible.

## Evidence from this repository

- The initial enforcing pilot completed 36 trials / 108,000 measured requests, but no profile passed the frozen CPU gate. Only pressure met skip exposure across repetitions; it added 936 median Redis commands versus eight for unchanged three-tier, with no meaningful CPU reduction. See repository report `bench/results-examples/2026-11-17-verified-spill-pilot.md`.
- The paired repeat-only successor completed 45 trials / 135,000 measured requests. It reduced proofs by 61–100% in scan/shift, but produced zero actual skips in scan and only 5–9 per shift repetition. Under pressure it filtered 216–221 entries per repetition without reducing probes; CPU, p99, and Redis-traffic gates failed. See `bench/results-examples/2026-11-17-verified-spill-repeat-pilot.md`.
- In both pilots, two-tier alternatives were competitive or used less CPU in the measured traces. These short, synthetic, single-replica runs are screening evidence, not production-trace or statistical claims.
- Docker fault tests showed the key resilience tradeoff: a verified Redis copy can disappear after proof; a skipped entry may then require origin access where retained disk still hits. See `bench/results-examples/2026-11-17-verified-spill-failures.md`.
- Production-readiness work found and fixed a Redis circuit recovery issue: failures rejected by an open breaker could postpone recovery, and a rejected request could interfere with the half-open probe. Successful `ping()` now closes the breaker. A compiled Linux stop/restart probe observed local disk service, one origin call for 32 concurrent same-key misses, breaker recovery, and a fresh client reading Redis. The contract and limitations are in `docs/cloud-degradation-contract.md`; captured evidence is under ignored `bench/results/redis-recovery/`.
- Real Docker permission tests passed for SQLite and file-only pruning under non-root `EACCES`, verifying preserved accounting, bounded termination, and recovery after permissions return. Shutdown probes verify late physical writes do not race index closure. Combined evidence is in `bench/results-examples/2026-11-18-container-resilience.md`.
- The project has strong implementation surface: bounded write queues and disk quotas, invalidation fencing, stream backplanes, batch reads, singleflight, adapters, and diagnostics. Breadth does not by itself show which users value or successfully deploy the package.

## Positioning hypothesis to test

> For Node.js API teams running memory-constrained containers with expensive Redis reads, TriCache offers one integrated way to combine per-process admission, optional local spill, Redis sharing, and framework adapters, with explicit resource and invalidation controls.

This hypothesis makes no claim that local spill is universally faster, cheaper, or more available. The user must have a reason to accept tmpfs/cgroup memory use, local filesystem CPU, a per-process working set, and weaker outage fallback if spills are suppressed.

## Next 30-day action

Use the [customer discovery interview kit](./customer-discovery-kit.md) for recruiting, neutral questions, evidence capture, and the stop/go rules.

**Maintainer execution update — 2026-11-18:** Do not inflate the 4/10 innovation rating based on adding tests. A `container-resilience` GitHub Actions job now runs disposable-Docker shutdown, permission, Redis-recovery, and verified-spill contracts on Ubuntu/Node 24 and uploads artifacts. A real Redis stop/restart probe found and fixed a circuit recovery bug. The local rerun passed all four Docker suites. Current validation: 1,179 unit tests, typechecks, lint, benchmark lint, package build, and docs build. This improves confidence in specific failure handling; it does not establish cloud SLOs, algorithm novelty, or customer fit.

1. **Interview 12 qualified teams.** Target maintainers of Node APIs already using Redis and experiencing a concrete pressure: pod memory ceilings, high Redis command cost, origin stampedes, or implementation fragmentation. Exclude teams without production cache metrics or a named decision-maker.
2. **Ask for recent behavior, not feature preference.** Request their current tier topology, hit/miss rates by tier, Redis commands and cost, p95/p99 service and queue latency, pod memory/CPU/evictions, origin misses during Redis failure, invalidation requirements, deployment model, and the last incident that triggered cache changes.
3. **Test the alternative explicitly.** Compare their current implementation with a simpler bounded L1+Redis design and, only if local storage is viable, TriCache with normal disk spill. Ask what would make them choose no disk tier. Do not lead with the product feature list.
4. **Run one customer-trace evaluation only if multiple interviews reveal the same pain.** Use an anonymized trace or workload generator matching their key skew, object sizes, TTL/write rates, memory budget, Redis topology, and outage requirements. Compare current stack, two-tier, TriCache three-tier, and larger L1 under equal freshness and resource budgets.
5. **Make a product decision from repeated evidence.** Continue the local-spill positioning only if at least three independent teams share the problem, at least two run a pilot, and measured results meet customer-agreed CPU/p99/origin/resilience limits. Otherwise position TriCache around the integration/consistency surface users actually adopt, or narrow/retire unused breadth.

Interview questions:

- “Tell me about the last time Redis cost, cache latency, or pod memory caused a production change.”
- “What metrics or trace did you use to decide what to change?”
- “What happens to origin traffic when Redis is slow, evicts keys, or is unavailable?”
- “Would another 256MiB of pod memory be cheaper and simpler than local spill? What prevents that?”
- “Which cache integrations are you maintaining yourself, and what breaks during invalidation or deploys?”
- “What result would make you reject a local spill tier?”
- “What would you replace to adopt this, and who approves the operational risk?”

## Claims and marketing rules

- Lead with the customer problem and the supported tradeoff, not “three tiers” or algorithm names.
- Link every quantitative performance claim to a reproducible workload, configuration, environment, comparison, and limitations.
- Do not claim “zero latency,” “zero GC,” guaranteed eviction prevention, universal scan resistance, or modeled cloud savings as measured results.
- Describe W-TinyLFU, Bloom filters, stale-while-revalidate, and Redis tiering as implementation choices or established techniques, not novel inventions.
- Keep all enforcement experimental/default-off until a representative customer trace demonstrates net value and the real-option outage behavior is accepted.

## Innovation rating

**4/10 for innovation and demonstrated differentiation.**

- Algorithmic novelty: **2/10**. Most core primitives are established techniques.
- Integration/operational engineering: **6/10**. A coherent package with non-trivial resource, invalidation, and adapter behavior.
- Demonstrated differentiated customer outcome: **2/10**. Current pilots did not establish a general win against two-tier/expanded-memory controls, and no external customer trace is documented here.

This is not a score for engineering quality, maintainability, or effort. The rating should change with customer evidence, not with more feature count.

## Research sources

- BentoCache, [multi-tier cache](https://bentocache.dev/docs/multi-tier), [stampede protection](https://bentocache.dev/docs/stampede-protection), and [drivers](https://bentocache.dev/docs/cache-drivers).
- Cacheable, [primary/secondary tiering and per-store TTL](https://cacheable.org/docs/cacheable/); Keyv, [storage adapters](https://keyv.org/docs/storage-adapters/overview/).
- Caffeine, [Window TinyLFU efficiency](https://github.com/ben-manes/caffeine/wiki/Efficiency); Einziger, Friedman, Manes, [TinyLFU paper](https://arxiv.org/abs/1512.00727).
- `lru-cache`, [bounds, TTL and fetch API](https://www.npmjs.com/package/lru-cache).
- Repository evidence: the three verified-spill result reports cited above and the reproducible comparison protocol in `bench/compare/README.md`.

Competitor documentation establishes category overlap, not feature-by-feature superiority. A follow-up should compare current versions/configurations directly and include adoption, reliability, maintenance, and support criteria—not benchmark throughput alone.
