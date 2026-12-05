# Cloud degradation: tested behavior and limits

These checks cover specific failure contracts for the compiled Node package. They are not certification for a managed cloud service, multi-region consistency, or durable storage.

| Condition | Tested behavior | Reproduction |
|---|---|---|
| Redis container stops | A retained disk entry serves without origin access; 32 concurrent misses for one key coalesce into one origin call in one process. | `pnpm test:recovery-docker` |
| Redis restarts | After cooldown, allowed health probes recover the breaker; a fresh cache instance reads newly stored data from Redis. | `pnpm test:recovery-docker` |
| Requests rejected by an open breaker | Rejection does not extend its cooldown. A rejected half-open caller cannot release the active probe reservation. | `tests/redis-health-recovery.test.ts` |
| SIGTERM with a physical write pending | Explicit shutdown waits within its budget; index closure is deferred if physical work outlives destroy's wait. | `pnpm test:shutdown-docker` |
| Spill directory permissions removed | Real Linux EACCES leaves accounting intact; pruning stops without progress and recovers when permission is restored. | `pnpm test:storage-docker` |

The Docker probes are configured in the `container-resilience` CI job on Ubuntu/Node 24. CI uploads the owned container logs and reports even on failure. Publishing depends on this job. The job rebuilds the compiled package before invoking the probes. The ordinary unit/live-Redis suites run separately.

Historical logs and image IDs are recorded under `bench/results/`; see also the shutdown and storage-permission summaries in `bench/results-examples/`.

Build first with `pnpm build`. Docker commands create disposable infrastructure and save logs/cleanup records under `bench/results/`. They do not target an existing Redis deployment.

`health()` observes state without performing a Redis operation. Default readiness remains healthy during degradation; use `failReadinessOnDegraded` when the application requires it. `ping()` performs an active check subject to circuit admission. Recovery can also occur through successful admitted cache operations; callers do not have to use `ping()` exclusively. Liveness should track process responsiveness rather than Redis availability.

The stop/restart probe uses a one-failure threshold and 500ms cooldown to bound the experiment; these are not the library defaults. Its second cache instance shares a process but has a distinct client and no local data. Singleflight is per process/key, not a fleet-wide origin cap. Redis persistence and backplanes are disabled in this probe. Partitions, Sentinel/Cluster failover, stale invalidation replay, and sustained multi-process load need separate validation.

## Recorded recovery run

Run `tricache-recovery-f9ce4f97-5c06-41bb-8a37-c88df5e8992f` passed after rebuilding the package. Redis stop and restart PONG were verified by the controller. The app ran as UID 1000 with read-only root and dropped capabilities. Logs and source/image identities are in its `bench/results/redis-recovery/` directory.

Earlier failed runs remain preserved. They revealed breaker recovery failures and a runner error that masked application assertions with JSON parsing errors. Switching from writes to reads or slowing health polling did not establish a passing contract; the breaker changes and subsequent successful run provide the regression evidence.

## Two-process cold rollback rehearsal

Run `pnpm build` then `pnpm test:rollout-docker`. This rehearsal starts two Node processes with separate L1s, shared Redis, Streams invalidation enabled, and spill disabled. A disposable file represents authoritative data. The controller stops Redis, changes the authoritative version, and exercises writer-side invalidation and a peer read. It then drains both processes, starts a direct-origin reader, and restores Redis empty. It never connects to a deployment provided by the operator.

The controller records and pins the disposable Redis container's IP in the application's host table, then verifies the same address after restart. This isolates Redis server loss from Docker's removal of a stopped container's DNS alias. It does not qualify DNS loss, discovery changes or address migration. Replica shutdown logs retain destroy duration and active-resource types when exit is delayed.

In run `tricache-rollout-0c40c3eb-3919-4031-b88a-b9d80ba7245e`, the writer returned version **2** while the other process still returned **1**. The direct-origin reader returned version 2 for all **16** distinct keys and made **16 origin calls**. After empty restart and refill, a fresh process read version 2 with **zero origin calls**. The controller verified stop, restart PONG and successful cleanup. Logs, source hashes and image IDs are under `bench/results/rollout/<run-id>/`.

**Deployment decision:** A local hit during a Redis outage can be stale even with Streams configured. If that violates a data class's freshness contract, route those reads to the authoritative service or reject them when freshness cannot be established. Size that fallback against fleet traffic before enabling it. This rehearsal measures a controlled process cutover; it does not exercise a previous release binary, measure production origin capacity, or establish a bound on stale duration. Rehearse the actual deployment switch, TTLs and rollback time in staging.
