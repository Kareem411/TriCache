# Verified spill safety primitive

This is an experimental admission switch, disabled by default. `verifiedSpillExperiment: true` enables the verified gate on actual L1 eviction spills and requires enabled disk plus read-write Redis. Normal spills and the opt-in shadow diagnostics continue to write disk copies when the switch is false.

## Proof and fallback

`src/verified-spill-gate.ts` uses one bounded, read-only Redis Lua snapshot of the value, write timestamp, hard expiry, metadata, and physical TTL. Availability and historical write acknowledgements do not authorize a skip.

Only small, conservatively JSON-equivalent, low/normal-priority entries without tags, dependencies, or SWR metadata are eligible. Legacy Redis strings, missing envelopes, encoded/encrypted values that cannot be compared directly, short/missing TTLs, mismatched versions, and uncertain replies retain the existing spill path.

A permit is one-use and short-lived. Ownership and invalidation fences are checked before the probe, after the response, and at commit. The cache-side contract requires a quiescent disk queue, no newer L1 owner, no local metadata or counter ownership, and an unchanged disk revision. Cleanup refuses unverifiable or newer disk versions, removes only the key's owned versions, and denies skipping if cleanup fails. Locked files remain logically masked until an ordinary replacement spill recovers.

Physical Redis reads are limited to two outstanding probes and eight starts per sliding second. A caller timeout does not release a physical probe slot. A late result cannot authorize a skip even if the event loop delayed the timeout callback.

## Controlled tests

- `tests/verified-spill-gate.test.ts`: bounded equivalence, malformed/legacy envelopes, expiry, metadata, fences, one-use permits, delayed callbacks, and physical probe reservations.
- `tests/verified-spill-cache.test.ts`: omitted disk saves, a real L1 eviction intercepted by a test-only hook, fallback reads, owner-scoped cleanup, replacement versions, invalidation, and selected exploration feedback.
- `tests/integration/verified-spill-live-redis.test.ts`: actual Lua execution and Redis TTL/type/metadata behavior.

The selected-feedback test omits an actual disk save and retains an actual exploratory copy. Demand is an uncertainty signal, not a successful disk-reuse label; skipped episodes are excluded from learning.

## Limits

The atomic snapshot proves residency at the instant Redis executes it. It is **not a Redis lease**: another writer, invalidation, eviction, or failure can remove that copy afterward, including before local commit. An absent fallback must remain an ordinary cache miss; retaining disk has stronger outage resilience. These tests do not establish distributed linearizability, future fallback availability, a production loss-rate bound, or performance savings.

The experimental switch is available only for controlled evaluation; it is not enabled by presets. Do not enable it where Redis outage resilience from disk is required. A future general policy still needs benchmarks that include probe overhead, changed residency, Redis eviction/outages, invalidation races, and real selected-feedback costs.

An opt-in candidate filter, `verifiedSpillCandidate: 'repeat-only'`, skips the decode/probe path for spill entries with fewer than two recorded L1 hits and retains their ordinary disk write. It does not alter verification or imply future reuse. The unrestricted verified mode remains `'all'`. This successor requires a separately frozen evaluation; the earlier enforcing pilot is a no-go.

The first 36-trial enforcing pilot did **not** meet its frozen acceptance limits: inadequate actual-skip exposure outside pressure, no required CPU improvement, and excessive Redis traffic in pressure. Keep the switch off; see the repository report `bench/results-examples/2026-11-17-verified-spill-pilot.md`. Correctness/failure-contract results are not a performance recommendation.

The paired repeat-only successor (45 trials, new seed) also failed its frozen gates. It filtered many scan/shift entries and reduced probes, but committed zero scan skips and only 5–9 shift skips per trial; pressure did not reduce probe count and failed CPU/Redis limits. Further tuning of this hit-count family is stopped. See `bench/results-examples/2026-11-17-verified-spill-repeat-pilot.md`.

## Failure contract v1 — frozen before the Docker experiment

Scope: one cache process, private disk directory, isolated Redis, plain bounded JSON, no SWR or cross-process backplane. Only a test hook may suppress saves. This experiment does not enable a user-facing policy.

| Failure point | Required behavior |
|---|---|
| Missing, evicted, expired, mismatched, or unreachable Redis copy before proof | No skip authorization; retain the ordinary disk path if the spill still owns its mutation era. |
| Timeout or exhausted probe budget | Retain; physical network slots stay reserved until their reads settle. |
| Local delete/clear/new write during proof | Reject old authorization. Discard obsolete spill work rather than re-saving the invalidated version on the fallback path. |
| Disk replacement during proof | Do not clear or overwrite the replacement. |
| Redis loss after snapshot, including before local commit | A skip may still commit: the snapshot is not a lease. The next read may miss and call the origin. |
| Redis loss after actual skip | `peek` may return null; `get` must fetch through existing singleflight. It must not fabricate a cached value or extend the old expiry. |
| Origin failure with no remaining copy | Propagate the origin error under the existing no-SWR configuration; do not resurrect the skipped value. |
| Original hard expiry after skip | Never serve the expired value, even if the physical Redis TTL lasts longer. |
| Retained-disk control during Redis outage | A valid retained disk copy should still satisfy the read without an origin call. This stronger availability is explicitly not promised for skipped copies. |

Pass criteria: every injected fault must be observed (not merely requested); actual skip counters and absent disk files must be asserted; normal-path retention must produce a readable physical copy; no obsolete local version may be reintroduced; recovery must preserve original expiry and the existing singleflight/error semantics. The retained control and skipped case must disclose different origin demand under outage.

No latency/CPU improvement or production resilience claim follows from passing. Docker command latency is not an application latency measurement. A lost-copy race is an expected, documented availability tradeoff, not evidence that residency is guaranteed.

### Reproducing the isolated fault suite

Run `pnpm test:spill-failures` with Docker available. The runner creates its own loopback-bound Redis container (one CPU, 128MiB, persistence disabled), records its image ID, runs the suite, and removes only that container. It never uses `TEST_REDIS_URL`. Destructive faults are excluded from the ordinary integration suite. The suite exercises both its injectable test hook and the real `verifiedSpillExperiment: true` CacheService path. JSON results, per-scenario evidence, and cleanup status are saved under ignored `bench/results/verified-spill-failures/`.

Eligible test fixtures cap the L1 deadline to the earlier original Redis envelope deadline before eviction. The current L1 setter can otherwise acquire millisecond drift during packing. This test-only cap never extends lifetime and does not change production code or relax the gate. A separate test requires a 1ms mismatch to retain a physical disk copy. The suite establishes behavior for controlled eligible entries, not a production skip rate.

The eligible fixture also adds one second of physical Redis TTL padding without changing the encoded hard expiry. This avoids transport rounding making the TTL proof conservatively fail; readers must still enforce the original encoded deadline. The hard-expiry test deliberately keeps the physical key even longer and checks that it cannot be served.
