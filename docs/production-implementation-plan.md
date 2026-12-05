# Implementation plan for stronger production fit

**Plan date: December 1, 2026; local execution updated December 4. Status: M0–M2 have local acceptance; the frozen-artifact M3 matrix and automated M4/service-reference checks passed. The final candidate passed Windows, Linux and container validation with 1,515 unit tests and 82 required live Redis tests per platform. All 66 preparatory comparison trials passed eligibility. Staging, the independent operator exercise, complete M5 acceptance and M6–M7 remain pending.** See the [M0 local validation record](./candidate-validation.md#assembled-follow-up-validation-%E2%80%94-december-4-2026), [M1 validation](./m1-validation.md), [M2 validation](./m2-validation.md), [M3 results](./m3-validation.md), [M4 engineering evidence](./m4-validation.md) and [local comparison](./m5-validation.md). The qualitative rating remains **7/10** for the named two-tier use case. An **8/10** reconsideration requires the complete gates below; there is no universal speed-ranking target.

The critical path is: reproduce the assembled candidate, control reads during known invalidation loss, bound origin fallback, rehearse a real service cutover, and validate the result with an independent service owner. More cache policies or adapters are lower priority.

## Starting evidence and boundaries

- The preceding candidate passed 1,426 unit tests and 72 required live Redis tests on each of Windows and Linux. Subsequent monitoring and rollout work has its own local checks; freeze and validate the assembled source again before using those totals as final-candidate evidence.
- M2 subsequently passed 1,503 unit tests and 78 live Redis tests on each of Windows and isolated Linux, with Linux limited to 4 GiB and 2 CPUs. Its repeated-overload probe established bounded physical work, zero queued excess callers, and drain after each wave. Heap observations establish no RSS ceiling. These local results and the separate M0/M1 records do not complete M3–M6.
- The [two-process rehearsal](./cloud-degradation-contract.md#two-process-cold-rollback-rehearsal) reproduced version 1 on a peer after the writer returned version 2 during Redis loss, with Streams configured. Its bypass served 16 distinct keys with 16 origin calls. It uses a file as the origin and process IPC, not a production HTTP service.
- Breaker telemetry, alert-rule tests, dashboard queries, resource admission, and production examples already exist. Extend them instead of rebuilding them.
- The [matched disk-read comparison summary](./when-to-choose.md#competitive-assessment-november-30-2026) rejected the async request path. Full retained record: `bench/results-examples/2026-11-30-disk-read-ab-result.md`. Keep synchronous reads and existing size, mutation, TTL, revision, and wildcard-delete protections.
- Independent participants, provider resources, and an identified physical-storage device are external inputs. An unrun check remains unrun.

Prepare focused commits on `2.0.0`, push that branch, and open a pull request against `main` under the current authorization. Leave the pull request unmerged. Preserve existing changes and historical evidence; publication, deployment, and cloud resource creation remain separate decisions. The active Main ruleset now requires all nine release CI contexts, with its existing review, bypass, and branch policies preserved. Preserve compatibility defaults, including disk behavior and Zstandard; use explicit two-tier configuration for the recommended service example.

The December 4 test totals and matrices above belong to the frozen candidate labeled `1.0.3`. A later [December 5 frozen `2.0.0` candidate](./candidate-validation.md#200-complete-frozen-validation-—-december-5-2026) passed complete Windows, isolated Linux and container validation, including 1,517 unit tests and 82 required live Redis tests per platform. Retain every original fingerprint and failed attempt. Subsequent reporting and package-description edits are outside that freeze; required hosted CI must pass the final pull-request revision and merged commit before release.

## Milestones and owners

Owners are roles to assign when execution begins, not claims that a team has joined. Estimates are engineering effort for one maintainer, excluding external lead time and unattended runs; a failed correctness gate can expand scope.

| Milestone | Priority / owner | Dependency | Effort estimate | Reviewable deliverable |
| --- | --- | --- | --- | --- |
| M0. Reproduce the assembled candidate | P0 / maintainer | None | 1–2 days | Immutable source/build manifest and complete validation report. |
| M1. Define and enforce degraded-read behavior | P0 / runtime maintainer | M0 | 4–6 days | Opt-in behavior contract, implementation, and race regressions. |
| M2. Protect origin capacity on every route | P0 / runtime + service owner | M0; integrate with M1 | 3–4 days | Bounded cache fill and direct-origin fallback with diagnostics. |
| M3. Rehearse service failures and rollback | P0 / integration maintainer + service owner | M1 + M2; agreed numeric limits | 3–5 days | Three-replica fault/cutover report using existing rehearsal fixtures, plus staging rollback evidence. |
| M4. Verify an operator can act | P1 / on-call owner | M2 + M3 | 2–3 days | Working telemetry, missing-data tests, and timed incident exercise. |
| M5. Measure the resulting tradeoffs | P1 / benchmark maintainer | Frozen M1–M4 candidate | 2–3 days | Matched performance and resource report, including failures. |
| M6. Complete an independent pilot | P0 evidence / participating service owner | Intake can start now; execution after M3–M5 | 1–2 days support plus an agreed observation window | Signed adoption or rejection record against the team's existing stack. |
| M7. Qualify optional platforms | Conditional / provider or storage owner | Explicit service need and resources | Scope after access | Provider-specific or physical-storage evidence. |

Allow roughly **four to six engineering weeks** for M0–M5 plus pilot support. Start pilot recruitment/intake immediately because it can become the longest dependency. A calendar completion date needs an assigned maintainer and service owner.

## M0. Reproduce the assembled candidate

**Implementation**

1. Capture the starting diff, branch/ref identities, source hashes, lockfile, configuration, and toolchain outside the working tree. Build a separate candidate snapshot without changing the shared dependency junction or protected worktrees.
2. Produce a machine-readable manifest relating source hashes to compiled package files, container image IDs, exact commands, test outcomes, and cleanup results. Include the new circuit exporter, alert fixture, and rollout harness.
3. Harden the rollout runner before extending it: bound startup, replies, and exit; handle child error/early exit; correlate IPC requests; await owned-child termination; preserve partial reports when a container fails before signaling a phase.
4. Promote only passing checks into the current validation summary. Retain earlier failures under their original fingerprints. Keep the README test badge derived from an actual full run.

**Likely files:** `scripts/run-redis-recovery-probes.mjs`, `bench/compare/rollout-probe.mjs`, `bench/validation/Dockerfile`, `.github/workflows/ci.yml`, and a new validation orchestration script in `scripts/`.

**Acceptance:** Full unit and required live Redis suites, type checks, both lint scopes, build, package consumers/worker, docs, production smoke, crash, shutdown, storage, recovery, rollout, and Prometheus checks pass against the recorded artifacts. A deliberately failed child terminates the rehearsal within its deadline and leaves a failure report and no owned processes/containers. CI configuration alone is not a hosted pass.

**Execution:** See the [candidate validation runner](./candidate-validation.md) for snapshot isolation, commands, timeout behavior, and retained evidence. A runner implementation is not a completed M0 gate until its recorded checks pass.

## M1. Define and enforce degraded-read behavior

**Problem:** `health().healthy` can stay true during degradation; a connected Redis data client or a closed breaker does not establish that the invalidation consumer is ready. The current peer-outage result needs an enforceable application choice.

**Behavior decision:** [M1 state and behavior table](./invalidation-read-protection.md). Implementation and regression evidence must satisfy this contract before a new candidate is frozen; M0 evidence remains historical.

**Implementation**

1. Write a short behavior decision before adding options. Keep compatibility behavior as the default. Add an opt-in choice to reject a cached read when its required invalidation path is known unavailable; the service integration may then use the separately bounded origin route in M2. Prefer one shared gate over a collection of interacting flags. Proposed behavior is not an existing API.
2. Model initial subscription, healthy operation, disconnect, suspected silent loss, replay/gap recovery, and destroy. Specify detection deadlines and the consumer progress needed before clearing degradation. A successful data-channel ping must not clear an invalidation-channel failure.
3. Apply the gate consistently to public value-returning reads: single reads, batch reads, `peek`, coalesced followers, stale/SWR returns, and configured local spill/snapshot restoration. Specify batch all-or-error behavior for the opt-in policy. Do not let a backfill or an in-flight response repopulate or return a disallowed value after the gate changes.
4. Reuse mutation epochs and stream-gap fences for reconnect handling. Entries written during a disconnected interval need a defined recovery treatment too. Use an appropriate monotonic time source for elapsed health deadlines.
5. Expose sanitized invalidation state, reason, and time in that state through the existing health/metrics surfaces. Define how strict behavior works when a custom driver cannot report the necessary connection state; reject unsupported configuration rather than silently weakening it.

**Likely files:** `src/cache-service.ts` (`initBackplane`, `_startStreamConsumer`, read paths, `health`), `src/types.ts`, existing backplane/race tests, `tests/integration/`, and the rollout probe.

**Acceptance:** Deterministic tests cover a broken subscriber with a healthy data connection, Pub/Sub and Streams, silent loss at the configured detection deadline, trimmed/empty streams, disconnect during a read/fill, reconnect, and shutdown. After the policy gate closes, zero forbidden cached values reach callers; a cold peer sees the expected version after recovery. Existing availability behavior remains covered. The documented contract begins at observed or timed-out failure: it does **not** promise linearizable reads, immediate partition detection, or a fleet-wide ordering guarantee. Data requiring those guarantees stays on an authoritative read path.

**Design reference:** Redis's client-side caching reference discusses invalidation loss and racing fills. Use those failure cases as review inputs, not as a claim that TriCache implements Redis protocol tracking.

## M2. Protect origin capacity on every route

**Current implementation state (local acceptance passed):** `OriginCapacityLimiter` is exported for direct-origin calls and can be shared through `CacheOptions.originCapacityLimiter`. Cache misses, owned batch keys, and background revalidation route through the same limiter without a second acquisition for singleflight followers. Loader callbacks may accept an optional `AbortSignal`; cache destruction aborts waiting/cooperative work but leaves both physical reservations held until an ignored origin call settles. There is no queue or retry. `cache.metrics()` exposes per-cache admission and shared physical-budget snapshots; `OriginCapacityLimiter.toPrometheusText()` exports the process-shared series once per limiter. Windows and isolated Linux acceptance is recorded in [M2 validation](./m2-validation.md); routing and fallback are documented in the [API reference](./api-reference.md#work-limits). The December 4 HTTP service reference and instrumented M3 rehearsal exercise the shared budget. Local comparative measurements prepare M5 separately from deployment qualification and its independent operational prerequisites.

**Implementation**

1. Reuse the existing fetch/refresh admission and `CacheCapacityError`. Add bounded, low-cardinality gauges/counters for active work, configured capacity, and rejected work; release accounting on success, synchronous throw, asynchronous rejection, and shutdown.
2. Supply a tested service integration in which cache loaders and direct-origin fallback use the same origin-client capacity control. A bypass must not escape the budget or double-acquire it. No unbounded queue or automatic retry loop.
3. Give the service an explicit response for exhaustion and deadlines. Pass cancellation to a cooperative origin client where supported. Do not release a physical-work reservation merely because the HTTP caller stopped waiting; an origin that ignores cancellation still consumes capacity until it settles.
4. Size the service integration using a declared maximum replica count, per-process concurrency, and origin request/connection budget. Document that concurrency is not requests per second and that per-process singleflight is not a fleet limiter. Use the deployment's existing gateway/origin limiter when a hard fleet rate cap is required.

**Likely files:** `src/utils/work-limits.ts`, `src/cache-service.ts`, `src/types.ts`, `tests/runtime-work-limits.test.ts`, monitoring assets, and the rehearsal integration in M3. Export helpers only if an existing public interface cannot support the integration cleanly.

**Acceptance:** Distinct-key overload, hot-key fan-in, background refresh plus foreground traffic, caller cancellation, and a slow origin preserve the configured active-work bound. No excess origin attempt starts; saturation rejects in bounded time. All reservations return to zero after physical work drains. A sustained overload run stays within its declared container limit and retains memory/queue observations after cooldown. No RSS guarantee is inferred from admission counters.

## M3. Rehearse service failures and rollback

**Scope and sequencing:** Extend the existing `bench/compare/` HTTP app/origin fixtures and recovery/rollout supervision. Keep the file/IPC probe as a fast diagnostic. The December 4 continuation supplies a local HTTP service reference after the instrumented M3 matrix and automated M4 checks; neither claims deployment qualification or replaces the independent operator gate. Fault rehearsals check operating limits. The [local comparison protocol](./production-benchmark-protocol.md) prepares M5 separately; complete milestone acceptance still depends on the external prerequisites.

**Required agreement before implementation:** Record the workload, maximum replica count including rollout overlap, selected read contract, and numeric limits in a dated protocol before extending or running the M3 scenario matrix. The workspace user has agreed to the [local synthetic protocol](./m3-rehearsal-protocol.md); service-owner staging limits remain **unagreed**. A local agreement does not approve staging or establish operating limits for a real service. Keep the two records separate; do not infer either from M2's eight-slot probe or 4 GiB validation container.

**Execution:** The [M3 protocol and preflight checker](./m3-rehearsal-protocol.md) make the local synthetic limits reviewable and reject absent or inconsistent agreement. The dedicated fixtures and controller reuse the existing HTTP, payload, cgroup and Docker harness components. Protocol/unit checks are preparation; only a retained passing run can establish local acceptance. Service-owner agreement remains required for staging.

| Signal | Numeric agreement required | Measurement scope |
| --- | --- | --- |
| Request latency | Healthy and fault-period p99 in ms; request deadline in ms; allowed error/rejection rates | End-to-end requests, including dispatch backlog; retain success, rejection, error, and timeout counts. |
| Origin load | Per-replica and fleet active-operation/connection budgets; peak attempts/s and allowed outage amplification | Every physical origin attempt, including direct fallback and any service-owned retries; declare maximum replicas. |
| Memory | Peak bytes per container and for the fleet; CPU limits for reproducibility | Total cgroup usage, including tmpfs where used; retain heap/RSS observations separately. |
| Freshness and isolation | Maximum stale age and invalidation-detection/recovery deadlines in ms for each data class; zero wrong-namespace values | Compare returned versions and validity deadlines with the authoritative origin and selected M1 contract. |
| Recovery and rollback | Maximum fault-to-safe-read, cutover, SIGTERM drain, and previous-image rollback times in ms | Record fault injection, routing change, physical-work drain, independent recovery checks, and restored readiness. |

One limiter is shared by cache loaders and direct fallback **within each replica**. Per-process concurrency does not enforce a fleet requests-per-second limit; use the service's gateway/origin control when the agreed fleet rate requires one.

**Implementation**

1. Adapt the existing HTTP rehearsal app to the selected M1 read contract and shared M2 limiter. Give the fixture distinct liveness/readiness signals, protected metrics, explicit configuration validation, and logs without secrets or cached values. Liveness tracks the process; readiness and read routing use the selected data contract.
2. Run **three separately limited application containers**, an independent authoritative HTTP origin, and disposable Redis. Record per-replica and aggregate origin activity. Use synthetic authoritative data locally; repeat the agreed scenarios against the service owner's authoritative origin in staging.
3. Test writes/invalidation, hot-key bursts, distinct-key bursts, slow origin, a lost invalidation connection with working Redis reads, Redis stop, empty restart, and SIGTERM with active requests. Include two namespaces with colliding-looking logical keys and verify isolation.
4. Implement a concrete application switch between the candidate and direct-origin fallback, then rehearse it under load. Record cutover delay, draining, origin amplification, p99, errors/rejections, memory, and stale results. Separately rehearse rollback to a supplied previous compatible application image in staging; bypass is not equivalent to binary rollback.
5. On recovery, validate authoritative versions and deadlines from fresh replicas before resuming the selected cache route. Keep old/new storage isolated when their keyspace or revision protocols differ.

**Likely files:** `bench/compare/app.ts`, `bench/compare/origin.ts`, `bench/compare/rollout-probe.mjs`, `bench/compare/probe-replica.mjs`, `scripts/run-redis-recovery-probes.mjs`, the `container-resilience` CI job, and [degradation documentation](./cloud-degradation-contract.md). Keep any additional test fixtures under the rehearsal harness.

**Acceptance:** Three repetitions of the fixed local scenario matrix pass within every agreed limit, with zero wrong-namespace values and zero violations of the selected freshness/deadline contract. Cache fills and direct fallback together preserve each replica's physical-work bound; excess attempts are rejected without queueing, and reservations drain after the origin settles. Declared overload rejections are reported separately from unexpected errors. SIGTERM rejects new work and drains within the configured budget; late callbacks cannot revive a destroyed cache. Every trial retains the protocol, source/image identities, raw observations, and cleanup outcomes. Service-owner p99, origin-load, memory, freshness, recovery, and rollback limits must also be met in staging; a local harness pass alone leaves deployment qualification open.

## M4. Verify an operator can act

**Implementation**

1. Wire the M3 rehearsal app and service-owner staging integration to emit actual end-to-end request duration, every origin attempt including retries/bypass, and total container usage. Keep these distinct from cache fetch counters and accounted L1 bytes. Add invalidation health and capacity rejection metrics from M1–M2 to the existing breaker panel.
2. Reuse the existing dashboard. Add tested rules for unavailable scrape targets and missing required series, with deployment inventory/labels as the reference. An absent metric must not display as healthy zero. Check aggregation so several namespaces do not multiply one container's usage.
3. Extend the existing `promtool` fixture for missing/stale samples, counter resets, half-open recovery, and a peer that stays healthy. Keep bounded label cardinality and default read-only administrative access.
4. Have a second operator diagnose a staged invalidation outage, distinguish freshness failure from capacity exhaustion, and execute the documented fallback and recovery procedure.

**Likely files:** `dashboards/`, `tests/fixtures/prometheus/`, `tests/metrics-recipe.test.ts`, rehearsal/service telemetry, `docs/observability.md`, and `.github/workflows/ci.yml`.

**Acceptance:** The rehearsal's known request and physical origin counts match the recorded metrics; error responses and bypass attempts are included. Alert tests pass for firing, pending, recovery, and missing data. The second operator records diagnosis, cutover, and recovery times against limits agreed before the exercise, together with the procedure followed and result. Merely importing Grafana JSON or running the local service reference does not complete this milestone. Use the [operator exercise and staging handoff](./m4-operator-exercise.md); no independent operator is currently supplied.

## M5. Measure the resulting tradeoffs

**Local execution:** The [predeclared local screen](./production-benchmark-protocol.md) completed 66 eligible trials and 39,600 measured requests with zero request/freshness/cleanup errors. [Results](./m5-validation.md) retain simpler-control wins, candidate regressions, resource costs and the strict policy's separate contract. This is preparation; full M5 acceptance still depends on service-owner staging budgets and the independent M4 exercise.

**Implementation**

1. Freeze a new candidate and protocol after M1–M4. Separate the cost of the availability/default configuration from the opt-in degraded-read policy. Do not pool either with the historical candidate.
2. Run matched two-tier comparisons first: current-stack or disclosed LRU/Redis control, frozen starting candidate, and changed candidate. Match deadlines, value semantics, mutation behavior, heap/container limits, payloads, and trace seeds. Keep CPU profiles out of measured runs.
3. Cover healthy hot/pressure/churn, large values, cold startup, and the service fault scenarios. Use at least six paired seeds with counterbalanced execution for an elective optimization; run trials serially and retain failures and host-stalled captures.
4. Only adopt an elective optimization after its predeclared gate passes. A proposed starting gate is improvement in at least five of six pairs and at least 10% median paired improvement in the chosen primary metric, with no more than 5% median regression in either CPU or service p99 and no correctness/resource failure. Agree the metric and permitted tradeoff before running; inconclusive means retain the current implementation.

**Likely files:** `bench/compare/`, `bench/IMPROVEMENT_PROTOCOL.md`, a new dated protocol/report, and validation manifests in `bench/results-examples/`.

**Acceptance:** Report scheduled and service p99, dispatch backlog, errors/rejections, CPU, total container memory, Redis traffic, origin load, and freshness together. The correctness changes need to meet the service's absolute budgets; they need not pretend to be speedups. A simpler control winning is a valid result and remains visible in the scorecard. No library-wide superiority claim follows from one workload.

## M6. Complete an independent pilot

**Implementation**

1. Assign a real service owner using the existing [intake](./pilot-intake.md). Capture its switching problem, current stack, privacy approval, maximum replica count, and data-class freshness needs. Reuse the [runbook](./pilot-runbook.md); do not build a trace importer until the team confirms the available fields.
2. Before measurement, record the primary benefit, numeric success and stop thresholds, resource limits, observation window, and rollback owner. Agree at least one complete representative peak-traffic cycle plus the staged outage and rollback; define the actual duration from the service's traffic rather than an arbitrary success window.
3. Run a safe read-only shadow or staging comparison, then a service-owner-approved canary when appropriate. Never shadow writes or invalidations into production storage without explicit scope and isolation.
4. Compare with the team's existing cache under equivalent contracts. Capture integration and operating effort as well as latency/cost. Retain independent review and the decision even if TriCache is rejected.

**Acceptance for reconsidering 8/10:** M0–M5 pass, the service owner confirms the primary improvement, every non-negotiable freshness/isolation/resource limit holds, and an actual staging rollback succeeds. A maintainer-only demonstration is not independent evidence. Keep results private unless the team authorizes publication.

**External input:** participating team, approved environment/data, operational reviewer, and observation time. These cannot be completed by changing repository code.

## M7. Qualify optional platforms only when required

For Upstash/Cloudflare, use the existing [provider conformance](./provider-conformance.md) fixtures against explicitly disposable resources. Record runtime/provider identity, test location, propagation behavior, concurrent tag-generation behavior, cleanup, and the supported contract. Do not turn retries or immediate visibility into a stronger consistency claim.

For spill, use an identified deployment device and compare fixed-L1 two-tier, expanded-RAM two-tier, and spill under the same total container limit. Include sustained reads/writes, filesystem errors, restart, and healthy/outage cost. Keep tmpfs and overlay observations distinct from physical-device results. Adopt spill for a measured capacity/outage need, not to raise the feature count.

**Acceptance:** One explicit support/evidence record per platform, with failed and not-run outcomes retained. These are conditional gates for the service using that platform; they do not block a Redis-only pilot or automatically increase the overall rating.

## Rating decision and execution order

| Evidence reached | Rating decision |
| --- | --- |
| Plan accepted or more tests added | Stay at 7/10. Preparation is not deployment evidence. |
| M0–M5 implemented and passing | Stay at 7/10 pending M6; reassess correctness and operational simplicity with independent production fit still unproven. |
| M6 passes with M0–M5 evidence | Reconsider 8/10 for the named two-tier use case; publish the strengths, costs, and remaining limitations together. |
| A second independent workload reproduces value, operators own upgrades/incidents, and sustained use survives the agreed failure/release cycle | Consider 8.5/10 after review. A 9/10 claim needs broader repeatability and operating history, not more APIs. |

The scores remain qualitative rather than an arithmetic feature tally. Do not raise the performance dimension without current matched measurements.

**Local engineering and the preparatory 66-trial screen are complete.** Retain the [M3 frozen-artifact matrix](./m3-validation.md#frozen-artifact-repetition), [automated M4 evidence](./m4-validation.md), [M5 local results](./m5-validation.md) and final candidate identities separately. Obtain service-owner staging evidence plus the independent M4 operator exercise before accepting M5. The service reference lives at `examples/production-service/`; it is not a deployment. M6 execution requires an independent owner, baseline, approved environment/data, numeric benefit/stop limits, observation window and actual previous-image rollback. Provider/storage work applies only when that service needs it. The rating stays **7/10** until complete M0–M5 and independent M6 evidence support reconsideration.

Defer a new eviction algorithm, a new distributed lock/coalescing system, blanket retries, default-on spill promotion, and new adapters unless a measured service problem requires them. Preserve the existing rejected-experiment record.

## Design references

These references inform new work; they are not evidence that it has been implemented:

- [Redis client-side caching reference](https://redis.io/docs/latest/develop/reference/client-side-caching/): invalidation-channel loss and racing cache fills.
- [Prometheus rule testing](https://prometheus.io/docs/prometheus/latest/configuration/unit_testing_rules/): fixture support for missing/stale samples and alert evaluation times.
