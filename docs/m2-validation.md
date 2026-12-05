# M2 Local Validation Record

**Status: local M2 acceptance passed; no deployment or production-readiness claim.** This evidence was recorded on branch `1.0.3`, based on `4413045776370bb008deca6d11ee2c3d569d5164`; the current local branch/package is now `2.0.0`. The rename does not revalidate this historical snapshot. The rating remains **7/10**. Benchmarking, the production HTTP example, hosted CI, publication, provider/device qualification, deployment, and an independent pilot remain separate or deferred.

## Checks

| Platform | Result |
| --- | --- |
| Windows | 1,503 unit tests; 78 live Redis integration tests; source/test typechecks, lint, build, package consumers, production-start smoke, docs build, and origin-capacity stress probe passed. |
| Linux x64 | Isolated candidate stage passed under a 4 GiB / 2 CPU container: 1,503 unit tests, 78 live Redis integration tests, typechecks, both lint scopes, rehearsal-runner check, build, stress probe, package consumers, production-start smoke, spill-crash check, and docs build. |

The README test badge is `1503`, matching successful full unit runs on both platforms. The live Redis suite used disposable Redis 7 instances. All containers, networks, and candidate images created by these validation runs were cleaned up.

## Sustained overload probe

[`scripts/check-origin-capacity-stress.mjs`](../scripts/check-origin-capacity-stress.mjs) runs 64 repeated waves of 128 requests against an eight-slot limiter. Each wave starts exactly eight physical operations, rejects the other 120 without queueing, then drains to zero before the next wave. This records memory observations but is not a performance benchmark, and heap/RSS values do not establish an RSS guarantee.

| Observation | Windows | Linux x64 (4 GiB / 2 CPU) |
| --- | ---: | ---: |
| Waves / requests per wave | 64 / 128 | 64 / 128 |
| Physical starts / capacity rejections | 512 / 7,680 | 512 / 7,680 |
| Peak physical work / peak queued callers | 8 / 0 | 8 / 0 |
| Active work after cooldown | 0 | 0 |
| Heap at start / sampled peak | 17,924,552 / 22,820,552 bytes | 17,543,312 / 22,742,000 bytes |
| Heap after cooldown / forced GC | 13,308,576 / 10,800,088 bytes | 12,497,152 / 10,726,680 bytes |

Heap observations are informational only; the probe asserts admission, no-queue, and drain invariants—not a memory ceiling.

## Reproducible Linux evidence

The successful isolated Linux stage is recorded at `C:/Users/zadka/AppData/Local/Temp/opencode/tricache-m2-linux-20261202-02/manifest.json` (candidate `8a738ce6-49bf-427e-8bfa-9f0345e33b27`, source fingerprint `e7157b1213ea96add7a15c367483f84542a5f78b807f5a9916dcf26f60499d50`). Its `linux` stage and `linuxChecks` passed; the runner-level manifest is not an all-stages pass because this run intentionally executed only the Linux stage.

The earlier Linux attempt is retained separately at `C:/Users/zadka/AppData/Local/Temp/opencode/tricache-m2-linux-20261202/`. Its test, Redis, build, package, and docs commands passed, but the run stopped at the stale README badge (1,502 declared vs. 1,503 reported); all resources it owned were cleaned up. It was not overwritten or promoted to passing evidence.

The accepted M0/M1 evidence and frozen M1 validation record were not modified. Their manifest SHA-256 values remain unchanged.
