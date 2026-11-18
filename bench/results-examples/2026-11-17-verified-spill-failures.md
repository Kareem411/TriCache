# Actual skipped saves: Docker failure contract — 2026-11-17

**Outcome: controlled fault contracts pass; keep production admission unchanged.** A real skipped L1 eviction survives a Redis hit, but loses disk's additional outage resilience. This is correctness/failure evidence, not a performance study or a production policy recommendation.

## Contract and reproduction

The [failure contract v1](../../docs/verified-spill-safety.md#failure-contract-v1--frozen-before-the-docker-experiment) was written before running the fault suite.

```sh
pnpm test:spill-failures
```

The runner creates a private, loopback-only Redis container and refuses to borrow the regular integration Redis. Redis is limited to one CPU/128MiB, starts with 48MiB maxmemory and `allkeys-lru`, and has persistence disabled. The application/test controller runs on Windows Node 24.22.1; it is not CPU/memory container-limited. The follow-up suite first checks the explicit `verifiedSpillExperiment` CacheService option on a real L1 eviction; other cases use a controllable hook to place faults precisely before/after proof. The flag requires read-write Redis and enabled disk, rejects encryption, and is not enabled by presets.

Initial passing run: `tricache-spill-failure-d6f627ef-7d7c-428d-be36-56991bc2113b`, image ID `sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe`. All 12 original fault scenarios passed. After adding the explicit option, `tricache-spill-failure-17f48446-8ebc-4921-a22a-ead22ec6a5ad` passed all 13 scenarios including the real CacheService path. Both runners confirmed container removal. Raw `vitest.json`, `evidence.json`, and `manifest.json` remain under ignored `bench/results/verified-spill-failures/`; the follow-up manifest fingerprints relevant sources and lockfile.

## Observed failures and outcomes

| Scenario | Observed result |
|---|---|
| Matching Redis copy after actual skip | No disk file; read returned the original value without an origin call. |
| Redis deleted before proof | Missing-envelope denial; readable physical disk copy retained. |
| Local hard deadline 1ms later than remote | Version mismatch; physical disk copy retained. |
| Real `CLIENT PAUSE 300 ALL` | Caller timed out; physical probe remained reserved until the late reply; disk retained; no skip committed. |
| Redis deleted after permit, before commit | Skip could still commit; `peek` missed and `get` fetched version 2. This intentionally demonstrates that a proof is not a lease. |
| Real Redis memory eviction after skip | Target was absent and Redis reported three evicted keys; eight concurrent reads made one origin call. |
| Hard deadline passed, physical Redis key still present | Old value rejected; origin fetched version 2. |
| Exact, pattern, and full local invalidation during proof | Old authorization fenced; obsolete spill was discarded, not re-saved; next read fetched the new value. |
| Origin error after the skipped copy was removed | Error propagated; no stale value resurrected. |
| Real container stop | Redis ping rejected. Skipped case fetched the origin once; retained-disk control used no origin call. A spill whose proof began after the outage retained a disk copy. |

Probe reservations and physical queues drained. The tests assert that faults occurred, rather than treating a Docker command or a proposed skip as proof.

## Unfavorable evidence and fixture changes

The first two exploratory runs failed the expected-skip assertion because a cold L1 write's packing crossed a millisecond boundary: L1 expiry became later than the Redis envelope. The gate correctly retained the spill. A subsequent run exposed a physical-TTL check rejecting the deliberately mismatched deadline before the version check.

These failures were not resolved by weakening the gate or changing production expiry semantics. Controlled eligible fixtures now cap L1 to its original earlier Redis hard deadline and add one second of **physical** TTL padding; the encoded deadline remains unchanged. The passing run recorded two 3ms local caps; other caps were zero. A dedicated mismatch scenario retains a disk file, and a physical-key-survives-hard-expiry scenario verifies that padding cannot authorize stale reads. Earlier failed artifacts remain alongside the passing run.

## Scope and next gate

This suite tests isolated single-process fault contracts, not remote-writer/backplane linearizability, Redis failover/replication, long workload shifts, or live exploration economics. The explicit flag is an enforcing prototype, not a general policy. It does not establish a production skip rate, bounded origin amplification across processes, p99/CPU improvement, or a universal safe admission policy.

The failure tradeoff is explicit: **a confirmed snapshot can disappear before local commit, and skipped entries may need the origin during an outage where a retained disk copy would still hit.** Applications requiring that extra resilience must retain disk.

Validation also passed 1,164 unit tests across 107 files, source/test typechecks, lint, and ESM/CJS/declaration builds. Default admission remains unchanged.
