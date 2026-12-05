# Independent pilot runbook

**Status: preparation only.** No participating teams, approved production traces, independent results or adoption decisions have been supplied. The following three slots are hypotheses for recruiting and scoping, not completed customer work.

| Slot | Problem to investigate with a team | Required comparison |
| --- | --- | --- |
| P01 | Origin load or service tail latency | The team's current stack versus a tuned TriCache two-tier setup. |
| P02 | Invalidation/framework integration maintenance | Current integration versus the same freshness and tenant-isolation contract with TriCache. |
| P03 | Heap constraints or Redis outage recovery | Current stack, fixed-L1 two-tier, optional spill, and equal-budget expanded RAM where feasible. |

## Before running

Complete the [intake sheet](./pilot-intake.md) with the team and decision owner. Record the actual switching problem, baseline, allowed data, primary outcome, numeric pass/stop limits and observation window. Leave unknowns unknown. If the team cannot provide a representative trace, agree on an in-environment replay or measured aggregate workload before writing a new importer. The [trace format](./pilot-trace-format.md) remains a proposal until that agreement exists.

Intake can start while the remaining M3–M5 staging and independent operational gates are open. The M3 local matrix and automated observability checks do not complete those external gates. Pilot execution follows their complete passing evidence and a frozen M1–M4 candidate. Agree request p99/deadlines, origin rate and physical concurrency at the maximum replica count, container/fleet memory, per-data-class freshness, and recovery/rollback times before running. Record the prior compatible application image, keyspace compatibility or isolation, rollback owner, and a second operational reviewer using the [operator handoff](./m4-operator-exercise.md). No participating owner or numeric staging agreement is currently recorded here.

## Run and preserve

1. Freeze exact package/adapter versions, source/build fingerprints, runtime, hardware/container limits and configuration. Start from the [production configuration](./production-start.md).
2. Measure the current stack under the team's agreed traffic. Match deadlines, cloning/value types, singleflight, invalidation and failure semantics in the TriCache comparison.
3. Include ordinary operation, writes and invalidation, large-value pressure, restart and the failure modes relevant to the team. Use approved data and the pre-agreed observation window.
4. Retain raw samples and every repetition privately, including failed and slower trials. Report p99, CPU, total container memory, origin load, Redis commands/bytes, freshness errors and integration/maintenance effort.
5. Stop on the agreed correctness, privacy, resource or freshness violation. Do not retune the acceptance rule after seeing results and call it the same experiment.
6. In staging, exercise the actual switch to the previous compatible application image under representative traffic. Record image/configuration identities, keyspace treatment, cutover and drain times, origin amplification, freshness, and restored readiness against the agreed limits. A direct-origin bypass alone does not complete binary rollback.

The existing `bench:compare`, `bench:outage` and Docker recovery tools are useful synthetic rehearsals; their results do not complete an independent pilot. The benchmark `lru-redis` composition includes its own disclosed coordination wrapper and must not be described as native Redis or lru-cache framework functionality.

Before collecting pilot traffic, retain the [two-process cold rollback rehearsal](./cloud-degradation-contract.md#two-process-cold-rollback-rehearsal) as a diagnostic and complete the [M3 service rehearsal and M4 operator gates](./production-implementation-plan.md#m3-rehearse-service-failures-and-rollback). Wire the service-owned p99, origin traffic and container memory panels in the [monitoring guide](./observability.md). Agree which data classes may serve a local copy during loss of invalidation and who can cut over to the origin. Cache loaders and direct-origin fallback must use the same limiter within each replica; agree fleet rate control and rejection/load shedding before traffic can exceed origin capacity.

## Decision record

Use one private copy of this record for each participating team:

```text
Pilot ID / private team alias:
Decision owner / agreed decision date:
Problem and evidence provenance:
Baseline and candidate fingerprints:
Pre-agreed pass and stop criteria:
Data approval and retention location:
Exact commands and environment:
Measured improvements:
Measured regressions:
Freshness/errors/resource results:
Staging rollback image / procedure / result / elapsed time:
Rollback freshness/resource checks and retained evidence:
Second operator / diagnosis, cutover and recovery times:
Remaining unknowns:
Independent reviewer:
Adopt / reject / further evidence:
Reason and next owner:
```

Publish a case study only with the team's approval. Setup success, an interview, a synthetic rehearsal or feature count alone does not establish an independently repeatable product advantage.

The rating remains **7/10** until M0–M5 pass and the independent service owner confirms the pre-agreed primary benefit, every non-negotiable freshness/isolation/resource limit, and a successful staging rollback. That evidence permits reconsidering 8/10 for the named use case; it does not make the increase automatic.
