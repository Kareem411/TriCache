# M3 local validation record

**Status: instrumented local acceptance and final frozen-candidate validation passed December 4; deployment qualification remains pending.** This evidence belongs to the frozen candidate labeled `1.0.3`; the current local, uncommitted branch/package is now `2.0.0`. The rename does not revalidate the new source fingerprint. The rating stays **7/10**. Complete M4/M5 acceptance still requires the independent staging/operator evidence.

The workspace user agreed to the [local synthetic protocol](./m3-rehearsal-protocol.md). Its SHA-256 is `3d508239cc9e36abd3bd67436c216d706d840ca93fae7bd45daa4307a71206b1`. The exact input and agreement are retained at `C:/Users/zadka/AppData/Local/Temp/opencode/tricache-m3-local-0fa16e35-ac89-4747-b155-e925b1226194/`.

## Scope

The Windows controller runs three separate Linux application containers, an authoritative HTTP origin and disposable Redis. The five workload containers have configured ceilings totaling 1 GiB and 2 CPUs; the host controller and image build are outside that budget. The retained daemon identity records the actual Docker host resources. This is a local failure rehearsal with absolute operating limits, separate from a matched benchmark or a service-owner deployment result.

Each application shares one four-slot physical origin limiter across its two namespaces, cache loaders and direct fallback. The target is three complete repetitions of nine scenarios. Evidence includes end-to-end request timings, origin attempt/completion timelines, per-container cgroup data and aligned fleet observations with sample skew, exact runtime/compiled hashes, image IDs, termination and cleanup.

## Retained attempts

| Attempt | Outcome | Evidence |
| --- | --- | --- |
| `attempt-01` | Failed after healthy traffic and invalidation loss with working Redis data access passed. During Redis stop, the authoritative write committed but awaited invalidation publication failed; the fixture returned a generic 500. The controller then failed while assuming a successful response. All owned resources were cleaned up. | `attempt-01/report.json` and `trial-0/` under the retained directory above. |
| `attempt-02` | Failed when the first recovery read crossed another invalidation-consumer fence and returned 503. The committed outage write and bounded fallback returned the expected versions. The controller now records transitional freshness rejections and verifies convergence within the original recovery deadline. Full partial request/origin records were retained; cleanup passed. | `attempt-02/report.json` and `trial-0/` under the same retained directory. |
| `attempt-03` | Failed the unchanged ten-second Redis recovery limit. A heartbeat acquired the breaker's half-open probe without settling its result, leaving one consumer stuck in `heartbeat_publish_failed` despite connected Redis. Partial application/origin records and cleanup passed. | `attempt-03/report.json` and `trial-0/` under the same retained directory. |

The fixture now reports that partial write outcome explicitly as `503 invalidation-unacknowledged`, `originCommitted: true`, and the committed version. It performs no mutation retry. The scenario must confirm the committed value through bounded authoritative reads. Failed attempts remain separate from subsequent runs and are never promoted to passing evidence.

The recovery failure also required a library correction: heartbeat and invalidation publication now report success/failure to the Redis breaker, and a cancelled heartbeat releases only the probe it acquired. Ten regressions reproduced the previous failures across Pub/Sub and Streams; the fix plus cancellation ownership passed 110 targeted tests. Four additional live Redis cases cover heartbeat-only consumer/breaker recovery with both ioredis and node-redis. Full candidate validation and the complete local scenario matrix must pass before this correction is accepted. M0/M1/M2 frozen records retain their original scope and hashes.

The failing regression baseline matches `attempt-03`'s `src/cache-service.ts` SHA-256, `a44e8bdc8c5ee6584dc0cb3b70052705819d7c6b3f3257ebbd10d81f26d3bf3e`. The corrected failing regression log is `recovery-regression-red-02.log`, SHA-256 `d2cdd6d2c1d220b3726fe8212e1ccc6ff46fb7fa6c59930d7a09d7d788bbd833`. The complete Windows unit run passed 1,514 tests across 128 files; its retained `windows-unit.log` SHA-256 is `0200eef83a72b017c105b44b3293b7c542818ac10bda646053e3eed34b1b1dea`. The badge now reflects that new run; the M2 record remains historical.

## Startup supervision attempts

`startup-crash-01` and `startup-stall-01` both stopped at origin readiness before the target replica fault could be exercised. Their reports record failure and clean removal of owned resources. They are **not passing startup-supervision evidence**. Repeat these checks serially after the frozen candidate validation completes, retaining the original attempts and limits.

## Frozen candidate attempts

`candidate-01` (ID `10a45621-f5b8-42b2-a446-e9a2e69293d8`, source fingerprint `8a4e1a4383dd747d533ddbf94261c31e064f0da9ce433691a8858904852b02c9`) passed its complete Windows and Linux stages: 1,514 unit tests, 82 required live Redis tests, typechecks, both lint scopes, 23 preflight/supervision regressions, nine M3 fixture/assessment tests, build, origin-capacity stress, package consumers, production-start, spill-crash and docs on each platform. Linux ran with 4 GiB and 2 CPUs.

The overall candidate **failed** its container stage. Shutdown, storage recovery, Redis recovery, Prometheus checks and all five deliberate rollout-fault supervision assertions passed; the normal rollout exceeded the existing three-second replica exit limit. A diagnostic rerun showed cache destruction completing in milliseconds while outstanding Docker DNS lookups kept child processes alive after the stopped Redis container lost its alias. The updated recovery controller records/pins Redis's disposable IP and verifies the same address after restart, keeping this probe scoped to server loss. DNS loss and address changes remain unqualified. All resources from the failed candidate and diagnostic rerun were cleaned up; their reports remain unchanged.

The preflight/supervision regressions and M3-specific tests cover changed or absent agreement, insufficient fleet budgets, hidden queues, late deadline success, actual HTTP origin version races, missing scenarios, all-rejection traffic, incomplete healthy load, stale/wrong-namespace responses, missing memory clocks, OOMs, and mismatched replica/generation evidence. Their results do not substitute for the complete Docker scenario matrix.

## Remaining gates

An independent service owner must still agree staging limits and provide representative traffic, the authoritative service and a previous compatible application image. The actual staging rollback, M4 second-operator exercise, complete M5 acceptance and M6 independent benefit decision remain pending. The separate [66-trial local comparison](./m5-validation.md) is complete; it does not supply those external results or raise the rating.

## December 4 local continuation

`attempt-04`, retained separately, reached route cutover/cold recovery after seven passing scenarios but exceeded the unchanged 15-second restart limit. The controller had serialized all three shutdowns and all three startups. It now joins a concurrent stop phase before beginning a concurrent start phase, preserving the maximum of three running application containers. A regression verifies that a failing replica phase waits for the other operations before cleanup; report writes are serialized.

`attempt-05` passed all nine scenarios in each of three repetitions. `attempt-06` repeated the matrix with real request-duration/response counters, physical origin-attempt telemetry, one cgroup-memory series per process, protected live scrapes and count reconciliation. All three instrumented trials passed with 875 recorded requests each, zero unclassified errors or forbidden/expired/wrong-namespace responses, a fleet peak of twelve active origin operations and no queued callers. Each trial retained and reconciled live scrapes from all three replicas.

| Instrumented trial | Healthy scheduled p99 ms | Fault scheduled p99 ms | Cold recovery ms | Aligned fleet peak bytes |
| --- | ---: | ---: | ---: | ---: |
| 1 | 37.50 | 619.59 | 3,332.02 | 204,877,824 |
| 2 | 23.32 | 566.07 | 3,527.21 | 203,321,344 |
| 3 | 25.05 | 571.95 | 3,977.57 | 205,053,952 |

All agreed limits and the protocol hash remain unchanged. Cleanup left no owned containers or networks. The retained report is `C:/Users/zadka/AppData/Local/Temp/opencode/tricache-m3-local-0fa16e35-ac89-4747-b155-e925b1226194/attempt-06/report.json`, SHA-256 `53e2727ec4b22d58058a5e7b3b4247f45034b3e72c087bfd016063aa78f2362f`. Earlier failures remain intact. These are fault-rehearsal observations, not matched performance evidence.

The separate Compose service reference passed local peer invalidation, role separation, two-namespace isolation, authoritative fallback, a committed write with failed invalidation publication, recovery to version 3 and telemetry reconciliation at `C:/Users/zadka/AppData/Local/Temp/opencode/tricache-production-service-20261204-03/report.json`. Its earlier mount-syntax and startup-supervision failures are retained as attempts 01 and 02. Service-owner staging, DNS/address migration and previous-image rollback remain unqualified.

## Frozen-artifact repetition

After the final candidate passed all Windows/Linux/container validation, `attempt-07` repeated the complete matrix directly from its isolated source/build snapshot. All 27 scenarios passed with the unchanged protocol, 875 requests per trial, three reconciled live scrapes per trial, zero forbidden/expired/wrong-namespace values, a fleet peak of twelve physical origin operations, verified runtime identity and clean removal of owned resources.

| Frozen trial | Healthy scheduled p99 ms | Fault scheduled p99 ms | Cold recovery ms | Aligned fleet peak bytes |
| --- | ---: | ---: | ---: | ---: |
| 1 | 74.07 | 670.10 | 5,940.17 | 204,689,408 |
| 2 | 142.79 | 653.08 | 5,656.88 | 205,049,856 |
| 3 | 76.00 | 627.04 | 5,859.84 | 204,857,344 |

These slower observations remain separate from attempt 06; all remain within the original agreed limits. The final report is `C:/Users/zadka/AppData/Local/Temp/opencode/tricache-m3-local-0fa16e35-ac89-4747-b155-e925b1226194/attempt-07/report.json`, SHA-256 `27d7dfd496035b05486f5b9817e0b0816ff60ba97ecf72e632e461e41c52556f`.

Serial startup checks then reached the intended target faults: `startup-crash-02` observed replica exit code 23 before readiness; `startup-stall-02` observed the configured consumer-readiness timeout. Both retained diagnostics and passed owned cleanup. Their failing scenario outcomes are expected supervision inputs, not passing M3 workload trials. The independent supervision assertions passed and are retained at the same root in `supervision-20261204.json`. The earlier origin-startup failures remain unchanged and unqualified.
