# Container resilience rerun — 2026-11-18

The complete Docker reliability matrix passed again against the compiled package. All runners own isolated containers/networks, write reports, and remove their resources.

Run from a clean checkout with Docker and dependencies available:

```sh
pnpm build
pnpm test:shutdown-docker
pnpm test:storage-docker
pnpm test:recovery-docker
pnpm test:spill-failures
```

## Results

- **Shutdown:** three SIGTERM modes passed: normal in-flight spill, spill held past the eight-second destroy deadline, and Redis stopped before termination. The deadline case returned while one physical write remained active, deferred index closure, then verified completion and recovery. No staging files remained.
- **Storage permission:** SQLite and file-only modes ran as UID 1000 with read-only root/capabilities dropped. A real `EACCES` preserved byte/file accounting and stopped pruning; restoring permission allowed a later prune to recover.
- **Redis recovery:** a real Redis container was stopped and restarted. A retained spill served locally without origin; 32 concurrent misses for one key coalesced to one origin call; after health probing, the circuit closed and a second cache client read a new Redis value.
- **Verified spill:** all 13 failure-contract cases passed, including actual skip, expiry, command pause, Redis eviction, invalidation, origin failure and retained-disk control.

Every runner report has exit code 0 and empty cleanup errors; the host Docker listing had no leftover `tricache-*` containers. Current build/type/lint/docs checks also pass; the current full unit suite has 1,179 tests.

Raw per-run logs/manifests remain under ignored `bench/results/{shutdown,storage-permissions,redis-recovery,verified-spill-failures}/`. CI runs this same matrix in `container-resilience` and uploads these folders even when a probe fails.

## Interpretation limits

These are deterministic Linux-container lifecycle/permission tests, not an EBS/NFS failure emulator, Kubernetes cluster test, forced-kill durability test, Sentinel/Cluster failover test, or multi-process fleet guarantee. The recovery probe uses one app process and a one-failure/500ms circuit configuration to bound the experiment. A Redis-down health state is degraded while `healthy` remains true by default; callers must opt into readiness failure if that matches their service policy. The tests establish specific behaviors only, not cloud availability SLOs.
