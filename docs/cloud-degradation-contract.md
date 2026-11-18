# Cloud degradation: tested behavior and limits

These checks cover specific failure contracts for the compiled Node package. They are not certification for a managed cloud service, multi-region consistency, or durable storage.

| Condition | Tested behavior | Reproduction |
|---|---|---|
| Redis container stops | A retained disk entry serves without origin access; 32 concurrent misses for one key coalesce into one origin call in one process. | `pnpm test:recovery-docker` |
| Redis restarts | After cooldown, allowed health probes recover the breaker; a fresh cache instance reads newly stored data from Redis. | `pnpm test:recovery-docker` |
| Requests rejected by an open breaker | Rejection does not extend its cooldown. A rejected half-open caller cannot release the active probe reservation. | `tests/redis-health-recovery.test.ts` |
| SIGTERM with a physical write pending | Explicit shutdown waits within its budget; index closure is deferred if physical work outlives destroy's wait. | `pnpm test:shutdown-docker` |
| Spill directory permissions removed | Real Linux EACCES leaves accounting intact; pruning stops without progress and recovers when permission is restored. | `pnpm test:storage-docker` |

These four isolated Docker contracts run in the `container-resilience` CI job on Ubuntu/Node 24. CI uploads the owned container logs and reports even on failure. The job rebuilds the compiled package before invoking the probes. The ordinary unit/live-Redis suites continue to run separately on their existing Node matrix.

The full matrix was rerun successfully on 2026-11-18; see the repository evidence summary `bench/results-examples/2026-11-18-container-resilience.md` and individual ignored reports for raw logs and image IDs.

Build first with `pnpm build`. Docker commands create disposable infrastructure and save logs/cleanup records under `bench/results/`. They do not target an existing Redis deployment.

`health()` observes state without performing a Redis operation. Default readiness remains healthy during degradation; use `failReadinessOnDegraded` when the application requires it. `ping()` performs an active check subject to circuit admission. Recovery can also occur through successful admitted cache operations; callers do not have to use `ping()` exclusively. Liveness should track process responsiveness rather than Redis availability.

The stop/restart probe uses a one-failure threshold and 500ms cooldown to bound the experiment; these are not the library defaults. Its second cache instance shares a process but has a distinct client and no local data. Singleflight is per process/key, not a fleet-wide origin cap. Redis persistence and backplanes are disabled in this probe. Partitions, Sentinel/Cluster failover, stale invalidation replay, and sustained multi-process load need separate validation.

## Recorded recovery run

Run `tricache-recovery-f9ce4f97-5c06-41bb-8a37-c88df5e8992f` passed after rebuilding the package. Redis stop and restart PONG were verified by the controller. The app ran as UID 1000 with read-only root and dropped capabilities. Logs and source/image identities are in its `bench/results/redis-recovery/` directory.

Earlier failed runs remain preserved. They revealed breaker recovery failures and a runner error that masked application assertions with JSON parsing errors. Switching from writes to reads or slowing health polling did not establish a passing contract; the breaker changes and subsequent successful run provide the regression evidence.
