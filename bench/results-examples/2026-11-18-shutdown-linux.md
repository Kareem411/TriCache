# Linux container shutdown validation — 2026-11-18

All three compiled-package shutdown probes passed. These are lifecycle correctness checks, not throughput measurements or cloud durability certification.

Reproduction: `pnpm build`, then `pnpm test:shutdown-docker`.

Run: `tricache-shutdown-a4951fee-c1f9-4b63-b682-27f311e222a5`.
Image: `sha256:7f5637561fa13ae82e0dac2aabad59199bd95dca931c96f23440bea4ca74af36`.
Artifacts: ignored `bench/results/shutdown/tricache-shutdown-a4951fee-c1f9-4b63-b682-27f311e222a5/`.
The harness recorded no container/network/image cleanup errors and exit code zero.

| Scenario | Signal-to-destroy-return elapsed | Physical writes active at return | Result |
|---|---:|---:|---|
| SIGTERM during a controlled pending write | 254.69ms | 0 | Explicit snapshot flush completed; index closed after physical work; value recovered. |
| Write held beyond destroy's budget | 8000.86ms | 1 | Destroy returned with the index still open; closure occurred after release and settlement; value recovered. |
| Dedicated Redis stopped before SIGTERM | 263.05ms | 0 | Failed Redis ping observed; origin fallback worked; explicit snapshot flush and cleanup completed; value recovered. |

Every case asserted zero leftover staging files after settlement and recovered the spilled value through a fresh CacheService instance. The elapsed values include the signal handler's work and, where applicable, snapshot flush and Redis checks; they are not isolated destroy latency or SLO bounds.

The test pauses completion around a real filesystem write. It does not emulate the full behavior of an EBS stall, filesystem corruption, or node loss. The deadline case deliberately waits for the late write and index closure before the application exits. `destroy()` returning after its deadline does not mean the write has finished or can survive immediate process exit. A fresh cache instance reads the same container filesystem; this is not recovery after container destruction or host reboot. tmpfs is ephemeral, and no fsync durability or SIGKILL survival is established.

The probe owns its SIGTERM handler and process exit. Signal receipt alone does not establish that a host application has stopped accepting requests, awaited its requests, or completed its own shutdown work.
