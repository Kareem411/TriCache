# TriCache pilot intake sheet

**Status:** proposed draft for review with one prospective user. This is not evidence of a customer, pilot, adoption, or agreement. Keep completed records private unless the team explicitly approves publication.

## First conversation: four required answers

Do not pitch TriCache first. Use the conversation to establish these four answers in the prospective user's own terms:

1. **What specific problem would make this team consider switching?** Capture the recent event, frequency, impact, current workaround, and why a change is under consideration.
2. **What baseline and resource constraints can they demonstrate?** Ask for the current stack, hit/origin rates, p95/p99, CPU, cgroup/heap limits, Redis/origin capacity, and provenance for each number. Separate measured facts, estimates, recollection, and unknowns.
3. **Which proposed fields can they actually provide, including known gaps?** Review the [draft trace format](./pilot-trace-format.md), capture sources, privacy approval, unavailable events/fields, routing, timing precision, and whether a sanitized export or in-environment replay is possible.
4. **What result would justify adoption—and what regression would end the pilot?** Record the primary outcome and numeric threshold, allowed tradeoffs, freshness/outage constraints, decision owner, and stop conditions before replay.

If any answer is unknown, record it as unknown rather than filling it with defaults. Do not claim a completed intake until a real conversation has occurred.

## 1. Team and decision owner

```text
Pilot ID:
Date / interviewer:
Team name or private alias:
Primary contact / role:
Technical owner:
Operational approver:
Security/privacy approver:
Pilot decision date:
```

Use a stable private alias in repository notes. Do not commit names, email addresses, customer identifiers, credentials, raw production keys, payloads, or proprietary traces.

## 2. Service and current stack

```text
Node.js runtime/version:
Framework and deployment:
Replica count and routing model:
Maximum replica count, including rollout overlap:
Current cache library / version:
Current topology: local memory / Redis or Valkey / local disk / other:
Redis or Valkey topology and region:
Invalidation/backplane mechanism:
Origin system and request shape:
```

Record facts separately from estimates. Note whether the current stack uses client-side caching, stale responses, singleflight, distributed locks, tags, batching, or custom fallback logic.

## 3. Concrete problem

```text
Recent incident or cost/latency problem, in the team's words:
When did it occur?
How often does it recur?
User/business impact:
What decision or change did it trigger?
Evidence available: metrics / traces / bill / incident report / estimate:
Evidence provenance and time window:
```

Do not require the problem to be a spill problem. Possible problems include origin overload, Redis cost, container memory pressure, invalidation complexity, outage behavior, framework integration, or maintenance burden.

## 4. Measured baseline

```text
Traffic rate and concurrency:
Key cardinality and reuse/skew:
Read/write/invalidation rates:
Payload-size distribution:
TTL and freshness requirements:
Cache hit/miss by tier:
Redis commands, bytes, latency and cost:
Origin requests, latency and capacity:
Service p50/p95/p99 and queue latency:
Per-replica CPU and cgroup memory:
OOM/eviction/restart history:
Behavior during Redis loss or slowdown:
```

For every number, mark `measured`, `estimated`, or `unknown`, and record the observation window. Do not replace unknown values with benchmark defaults.

## 5. Constraints and non-negotiables

```text
Maximum healthy-period p99:
Maximum fault-period p99 / request deadline:
Maximum healthy-period CPU increase:
Maximum cgroup memory / tmpfs budget:
Maximum total fleet memory:
Maximum origin rate and acceptable outage amplification:
Per-replica and fleet active-origin / connection budgets:
Allowed stale-data window:
Required invalidation/freshness contract:
Maximum invalidation detection / safe-read recovery time:
Redis loss behavior required:
Maximum fallback cutover / shutdown drain / previous-image rollback time:
Writable local filesystem available? Where and with what quota?
Data/security restrictions:
Operational/support restrictions:
```

Explicitly decide whether local cache loss is acceptable and whether an ephemeral spill copy may consume memory-cgroup capacity. A pilot must not silently trade freshness or outage safety for a faster headline number.

## 6. Pilot comparison

Run only the configurations the team agrees are relevant:

1. Current production-equivalent stack.
2. Tuned two-tier local memory + Redis baseline.
3. TriCache with disk disabled.
4. TriCache with ordinary spill, only if local storage is viable.
5. Expanded-L1 control, only if the same memory budget makes it meaningful.

Keep the current stack's semantics visible. If an adapter or wrapper changes freshness, cloning, singleflight, invalidation, or retry behavior, document that difference rather than presenting it as a pure speed comparison.

## 7. Pre-agreed success and stop rules

```text
Primary outcome selected by team: origin protection / latency / resource use / integration effort / other:
Primary success threshold:
Secondary success thresholds:
Allowed regressions:
Required Redis-loss/recovery result:
Required freshness/invalidation result:
Previous compatible application image / isolated keyspace:
Staging rollback owner / procedure / numeric success limit:
Independent operator / diagnosis and recovery time limits:
Minimum observation window / repetitions:
Stop condition:
Who signs the result:
```

Examples of stop conditions: any stale or incorrect response; origin rate above the agreed limit during Redis loss; healthy p99 or CPU regression beyond budget; memory/eviction instability; cleanup or recovery failure; or no evidence that the change addresses the named problem.

## 8. Trace and data approval

```text
Trace source and time window:
Anonymization owner:
Stable key IDs approved? Y/N
Payload values removed? Y/N
Tenant/user identifiers removed? Y/N
Replica IDs generalized? Y/N
Origin latency permitted? Y/N
Retention period:
Transfer method:
Deletion owner/date:
Missing fields and known capture limits:
```

Use the [minimal pilot trace format](./pilot-trace-format.md). A trace must be sanitized before leaving the team's environment. A team may provide aggregate statistics or a replay generator instead of raw event data.

## 9. Decision record

```text
What changed:
What improved:
What regressed:
What remains unknown:
Did the primary outcome pass? Y/N
Did every freshness, isolation and resource limit hold? Y/N
Staging rollback result / elapsed time / evidence location:
Independent reviewer / review date:
Adopt / reject / more evidence:
Reason in the team's words:
Next owner and date:
```

Do not raise TriCache's innovation rating from an interview or a successful setup. A stronger differentiation claim requires an independently repeatable customer outcome with disclosed alternatives and limits.
