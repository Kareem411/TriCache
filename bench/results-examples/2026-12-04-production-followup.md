# Production follow-up — December 4, 2026

Work remains local and uncommitted on `1.0.3`, based on `4413045776370bb008deca6d11ee2c3d569d5164`. The rating remains **7/10**. Local results do not complete service-owner staging, an independent operator exercise, previous-image rollback, provider/device qualification or an independent pilot.

## Completed local component evidence

- M3 `attempt-05` passed the nine-scenario matrix three times after the controller was changed to concurrent, fully joined stop/start phases within the original three-replica ceiling. The earlier 15-second cold-recovery failure remains retained; no numeric limit changed.
- Instrumented M3 `attempt-06` also passed all 27 scenario runs. Each repetition retained 875 requests and three protected live scrapes. Service response and physical-origin counters reconciled with application and authoritative-origin observations. Fleet origin concurrency peaked at twelve; the sliding one-second attempt peak was 64. Forbidden, expired and wrong-namespace responses were zero in the tested scenarios.
- Instrumented healthy scheduled p99 was 23.32–37.50 ms; fault scheduled p99 was 566.07–619.59 ms; cold recovery was 3.33–3.98 seconds. Aligned observed fleet cgroup peaks were 203,321,344–205,053,952 bytes. These are fault-rehearsal observations under the original synthetic protocol, not matched performance comparisons.
- The service reference passed its actual five-container Compose check: three independently limited applications, HTTP authority and Redis; peer invalidation, namespaces, role separation, committed outage write, bounded fallback, recovery and metric reconciliation. The first two failed reference attempts remain preserved.
- Prometheus inventory, missing/stale-series, counter-reset, half-open, healthy-peer and recovery fixtures passed. New service and shared-origin metric exposition passes lint without warnings. The combined legacy cache exporter retains exactly two pre-existing abbreviated-unit naming warnings; other warnings fail validation.

Retained component evidence:

| Record | Retained path |
| --- | --- |
| Instrumented M3 | `C:/Users/zadka/AppData/Local/Temp/opencode/tricache-m3-local-0fa16e35-ac89-4747-b155-e925b1226194/attempt-06/report.json` |
| Instrumented M3 SHA-256 | `53e2727ec4b22d58058a5e7b3b4247f45034b3e72c087bfd016063aa78f2362f` |
| Service reference | `C:/Users/zadka/AppData/Local/Temp/opencode/tricache-production-service-20261204-03/report.json` |
| Observability | `C:/Users/zadka/AppData/Local/Temp/opencode/tricache-m4-observability-20261204-03/report.json` |

## First passing assembled snapshot

Candidate `57dc46e8-9741-43dd-8524-ad56a53a29ca`, source fingerprint `16cbc0c2e0179b88e2dff38a00372d5cb3493c8f21d850127b01c0d9125d880b`, passed all Windows, isolated Linux and container stages. Windows and Linux each passed 1,514 unit tests, required live Redis tests, types, both lint scopes, supervision/HTTP regressions, build/package/worker checks, production smoke, spill crash, stress and documentation checks. Each compiled build has 63 hashed files. Shutdown, storage, Redis recovery, the new service reference, normal rollout, all five deliberate fault assertions and Prometheus checks passed; cleanup errors were zero.

The manifest is `C:/Users/zadka/AppData/Local/Temp/opencode/tricache-production-followup-candidate-20261204-01/manifest.json`, SHA-256 `4ca519323da27ee2891cb59070c548fa072a9cfbb4d4e4e3f4fd1a3e6600edaf`. Deliberate crash/stall subprocesses exit unsuccessfully by design; their supervision assertions passed.

Subsequent benchmark-harness review corrected loss of completed samples when final collection fails, separated transport failures from actual timeouts, recorded container ownership before launch and verified cleanup inventory. An actual HTTP regression covers timeout versus connection refusal. The working tree then passed all **1,515** unit tests; the badge was updated from that complete run. These later changes are outside the first snapshot and require their own frozen validation before measurement.

## External acceptance still required

Use `docs/m4-operator-exercise.md` and `docs/pilot-runbook.md` with an actual participating service owner and a second operator. Supply an approved staging service/origin, representative traffic, numeric limits, a previous compatible application image and the agreed observation window. Local automated evidence cannot stand in for those independent results. Optional provider and physical-device qualification applies only when the chosen deployment uses those features.

## Final frozen candidate

Candidate `48a9a2cf-75b1-424b-8081-55fab9e33ce2`, source fingerprint `dcad96e795fa934d72803659b18731d2393a4130dbd3b44aef9701dd7b94dc05`, passed all three validation stages with the corrected benchmark harness. Windows and isolated Linux each passed **1,515 unit tests and 82 required live Redis tests**, plus types, both lint scopes, supervision/HTTP/service regressions, build/package/worker checks, origin-capacity stress, production smoke, spill crash and documentation checks. Linux used a 4 GiB / 2 CPU validation container. Both compiled builds contain 63 hashed files.

All ten container assertions passed: shutdown, storage, Redis recovery, the three-application service reference, normal rollout and the five deliberate crash/stall supervision assertions. Prometheus rules/exporters passed, and every owned cleanup operation passed with zero cleanup errors. No hosted CI or deployment result is claimed.

The manifest is `C:/Users/zadka/AppData/Local/Temp/opencode/tricache-production-followup-candidate-20261204-02/manifest.json`, SHA-256 `284b1abb7c6cd1156d9e9daca5e9cec09d222ea51eab907b089a810280fb7b38`. The immutable snapshot retains source/build hashes, exact commands, image identities, full logs and cleanup outcomes. This reporting section was written after the freeze and is not part of its source fingerprint.

## Frozen-artifact rehearsal and completed local comparison

M3 `attempt-07` ran directly from the accepted candidate and passed all 27 scenarios with 2,625 recorded requests, three reconciled live scrapes per trial, unchanged numeric limits and verified runtime identity. Healthy scheduled p99 was 74.07–142.79 ms; fault p99 was 627.04–670.10 ms; cold recovery was 5.66–5.94 seconds. These slower observations remain separate from attempt 06. Fleet physical origin concurrency peaked at twelve and aligned fleet memory peaked at 205,049,856 bytes. Cleanup passed.

Its report SHA-256 is `27d7dfd496035b05486f5b9817e0b0816ff60ba97ecf72e632e461e41c52556f`, under the original M3 root's `attempt-07/`. Serial `startup-crash-02` and `startup-stall-02` reached their intended replica faults and passed the separate supervision/cleanup assertions. Raw failing workload reports remain failing reports; the assertion summary is `supervision-20261204.json` under that same root.

The local comparison completed **66 eligible trials and 39,600 measured requests** across 21 serial invocations. Request errors, rejections, timeouts, other transport errors, wrong values, stale versions, expired values and cleanup errors were all zero. The default-availability comparisons used the starting candidate, changed candidate and the disclosed LRU/Redis control with matching trace hashes. Strict-policy rows have a separate consumer-progress contract.

The [result tables](../../docs/m5-validation.md) show mixed tradeoffs. The simpler control used fewer Redis commands and less application-container memory in these conditions. Changed/default's median 2 KiB churn p99 and CPU regressed against the starting candidate; other medians improved or stayed close. Strict hot reads still incurred 416 median Redis commands versus zero for the compatibility hot case. All ranges and underlying rows remain visible; no performance optimization or superiority claim follows.

Raw results are retained at `C:/Users/zadka/AppData/Local/Temp/opencode/tricache-production-comparison-20261204-01/`; `report.json` SHA-256 is `a3bbc32269a3cc4c8f0e82be13eeb63f4687bec0f815dbc538d095fb55bf82e9`. The adjacent [machine-readable repository record](./2026-12-04-production-followup.json) contains identities, all aggregate resource/freshness counts, median/range tables, M3 and supervision records, and pending external acceptance. Working runtime and test assets were hash-checked against the validated candidate after measurement. These reporting-only additions are outside its frozen source fingerprint.
