# M3 rehearsal protocol preparation

**Status: local synthetic limits agreed by the workspace user; the instrumented local matrix passed December 4.** This records the numeric agreement required by the [M3 plan](./production-implementation-plan.md#m3-rehearse-service-failures-and-rollback). Local acceptance does not complete M3's staging gates, qualify a deployment, or change the **7/10** rating. See the retained [validation record](./m3-validation.md); complete M4/M5 acceptance still requires the independent operational evidence.

The separate [M3 validation record](./m3-validation.md) retains failed attempts and the scope of completed checks.

## Proposed local screen

The machine-readable proposal is `bench/compare/m3-local-protocol.proposed.json`. These are proposed synthetic operating limits, separate from the service owner's staging requirements. They were not inferred from M2's limiter or validation-container settings. Changing them after agreement requires a new agreement on the resulting file hash.

| Signal | Proposed local limit |
| --- | --- |
| Replicas | Three separately limited application containers; at most three running, including replacement overlap. |
| Origin capacity | Four active physical operations and four origin connections per replica; twelve fleet-wide. Cache loaders and direct fallback share one limiter within each replica. |
| Origin load | At most 120 physical attempts in any sliding one-second window across the fleet; at most one origin attempt per external read; zero automatic retries. This is a measured acceptance limit. The workload controller bounds offered traffic; the process limiter alone provides no fleet rate guarantee. |
| Application resources | Each app: 256 MiB cgroup memory, 96 MiB V8 heap, 0.5 CPU. Origin and Redis: 128 MiB and 0.25 CPU each. All five containers: at most 1 GiB memory and 2 CPUs in configured ceilings. |
| Memory evidence | Sample cgroup memory every 50 ms; retain RSS/heap observations separately, missing samples, and OOM/exit status. Report simultaneous fleet samples and each container's peak; do not sum unrelated peaks and call that observed fleet peak. |
| Traffic | Three repetitions; 60 scheduled reads/s for ten healthy seconds, 2 KiB values, 30-second TTL, 10 ms ordinary origin delay and 500 ms slow-origin delay. Sixteen distinct keys and sixteen hot-key callers per replica exercise overload and fan-in. |
| Request latency | End-to-end healthy p99 ≤ 500 ms; fault-period p99 ≤ 2,500 ms; request deadline 2,000 ms. Retain dispatch backlog and completion status, including rejections and timeouts. |
| Freshness | Strict invalidation read protection; 500 ms consumer-progress deadline, observed within 1,000 ms. Maximum mutation-to-last-old-version response: 1,000 ms; zero cached responses forbidden by the selected gate, expired responses, or wrong-namespace values. This includes an allowed pre-detection interval. |
| Recovery | Safe authoritative reads within 10 seconds of restored dependencies; fallback cutover and shutdown drain each within five seconds; local cold-restart recovery within fifteen seconds. |
| Errors and admission | Zero unexpected errors or queued origin callers. Expected capacity/freshness rejections must be named by scenario and counted separately. Each scenario must also establish its expected successful reads; rejecting every request cannot satisfy the scenario. |

The local restart is a rehearsal of routing and cold recovery. A previous compatible application image and the service owner's staging rollback time are still external inputs. Local agreement does not establish that binary rollback passed.

The workspace user accepted this complete local proposal. The agreed file SHA-256 is `3d508239cc9e36abd3bd67436c216d706d840ca93fae7bd45daa4307a71206b1`; the exact protocol and agreement are retained outside the source tree under `C:/Users/zadka/AppData/Local/Temp/opencode/tricache-m3-local-0fa16e35-ac89-4747-b155-e925b1226194/`. The repository JSON remains a reusable proposal for other users; this session's agreement does not approve their deployments.

## Scenario matrix

| Scenario | Required observation |
| --- | --- |
| Healthy reads and mutations | All three replicas return expected values within deadlines; origin starts, cache fills and recorded requests reconcile. |
| Invalidation consumer lost while Redis data works | Verify the data channel still works; after the detection gate closes, reads either use the shared bounded authoritative route or explicitly reject. Recover through a fresh consumer challenge. |
| Redis stop and empty restart | Exercise reads/writes during loss, restore disposable Redis empty, and verify authoritative versions through fresh replicas before restoring the cache route. |
| Slow origin with mixed routes | Cache fills and direct fallback compete for one physical budget per process; saturation cannot create a second budget or a queue. Retain physical reservations until work settles. |
| Distinct-key overload | More unique callers than available slots produce bounded starts, explicit excess rejections, and zero reservations after cooldown. |
| Hot-key fan-in | Multiple same-key callers coalesce per process; aggregate fleet work stays within the declared bound. |
| SIGTERM with requests active | Readiness closes, new work rejects, active work drains within budget, and late callbacks cannot restore the destroyed cache. |
| Route cutover and cold recovery | Cut over to the bounded origin route under traffic, then start cold replicas and verify versions before restoring the cache route. Retain timing and origin amplification. |
| Namespace isolation | Use colliding-looking namespace/key combinations; zero values cross namespaces during healthy operation, faults or recovery. |

An authoritative write can commit while its required cache-invalidation publication fails. The fixture reports that case as an explicit `503 invalidation-unacknowledged` with `originCommitted: true` and the committed version. It does not retry the mutation. The Redis-loss scenario must verify that outcome and read the committed version through the shared bounded origin route; it must not treat the response as proof that the mutation never occurred.

During Redis recovery, a read crossing another consumer epoch change may return an expected `503 invalidation`. The controller retains and counts those responses, then makes separate bounded verification reads until every replica returns the authoritative version within the agreed recovery deadline. This is a recovery check; the application does not automatically retry origin work.

## Review and agreement

Review the proposal without creating containers or running scenarios:

```sh
node scripts/check-m3-protocol.mjs --protocol bench/compare/m3-local-protocol.proposed.json --review
```

The report includes the exact SHA-256 and reports `readyForRehearsal: false` until agreement is supplied. The default gate exits with code 2 when agreement is absent, any field is missing or inconsistent, or the protocol bytes differ from those agreed. Unknown fields fail validation so a misspelled limit cannot silently take a default.

After the workspace user explicitly agrees to a local protocol, record the following outside the source tree, substituting the actual SHA-256, agreeing role and UTC agreement time:

```json
{
  "schemaVersion": 1,
  "scope": "local-synthetic",
  "protocolSha256": "<reviewed protocol SHA-256>",
  "agreedByRole": "workspace-user",
  "agreedAt": "<actual UTC timestamp>"
}
```

```sh
node scripts/check-m3-protocol.mjs --protocol bench/compare/m3-local-protocol.proposed.json --agreement /path/to/agreement.json
```

The checker validates the declaration and file hash; it cannot prove that a person agreed. Do not manufacture that record. A matching agreement only makes the local protocol ready for implementation/rehearsal; the preflight report still declares that no scenario, deployment qualification or M3 acceptance occurred. The runner applies this gate before allocating resources and retains the agreed protocol and agreement with its results.

## Run the local rehearsal

The runner requires Node.js 24, a built `dist/`, and Linux Docker. It uses dedicated fixtures under `bench/compare/` with the existing HTTP, payload and cgroup helpers and comparison Dockerfile. It creates three application containers, an authoritative origin and disposable Redis, applies each agreed quota, and runs all nine scenarios three times. It does not invoke a matched benchmark or create a production example.

```sh
node scripts/run-m3-rehearsal.mjs --protocol /path/to/protocol.json --agreement /path/to/agreement.json --output /path/to/new-run-directory
```

The output directory must be new. Agreement validation precedes directory creation and Docker calls. Each run retains exact inputs, source and compiled hashes, image identities, request/physical-origin timelines, individual and aligned fleet cgroup samples with sample skew, scenario results, child exit/drain records, and cleanup. Expected rejections remain separate from unexpected errors. A failure keeps its own attempt directory; changing code requires a fresh run.

The runner records the disposable Redis container's IP and pins `redis` to that address in each application container, verifying it is unchanged on restart. This exercises server loss/recovery without Docker's removal of a stopped container's DNS alias. DNS loss, DNS migration and discovery changes require their own service qualification.

For a deliberate startup supervision check, append `--fault startup-crash` or `--fault startup-stall`. These attempts must fail acceptance, preserve partial diagnostics, terminate within the controller's deadline, and clean every owned container/network/image. They are separate from the passing scenario matrix.

`check:m3-rehearsal` tests the real synthetic HTTP origin, deadline handling, rate-window calculations, memory alignment, and evidence rejection after the package has been built. The candidate runner and Windows/Linux CI definitions include those checks; a configuration entry is not a hosted CI result.

The preflight regressions are part of `check:rehearsal-runner`. Staging still requires an independent service owner, representative traffic, actual origin limits, a previous compatible image, and the M4 second-operator exercise. Complete M0–M5 and the independent M6 benefit/limit/rollback gates before reconsidering 8/10.
