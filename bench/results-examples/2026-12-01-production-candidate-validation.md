# M0 assembled candidate validation — December 1, 2026

**M0 passed locally. The production-fit rating remains 7/10.** M1–M7 remain the subsequent work in the production implementation plan.

The frozen, uncommitted `1.0.3` candidate has source fingerprint `cbc9366b7b3d58042a88f20d592c288d7a04d3f1d505342552fc1d1448f87ea0` over 574 files, based on commit `4413045776370bb008deca6d11ee2c3d569d5164`. The [machine-readable record](./2026-12-01-production-candidate-validation.json) points to the full external source/build manifest, logs, starting diff, branch/ref identities, and individual reports. Earlier snapshots remain separate evidence.

| Check | Windows / Node 24.22.1 | Linux / Node 24.22.1 |
| --- | --- | --- |
| Full unit suite | 1,426 passed | 1,426 passed |
| Required live Redis integration | 72 passed | 72 passed |
| New rehearsal supervision regressions | 8 passed | 8 passed |
| Source/test types and both lint scopes | Passed | Passed |
| Build, external ESM/CJS consumers, declarations, compiled worker | Passed | Passed |
| Production configuration smoke, SQLite process-crash recovery, docs | Passed | Passed |
| Compiled package files hashed | 63 | 63 |

The container stage passed shutdown in all three existing modes, non-root SQLite/file-only permission failure and recovery, Redis outage/recovery, cold rollout/bypass, and the Prometheus alert-rule fixture. All probes used the recorded compiled build and image. Owned candidate images were removed after their identities were recorded.

The five deliberately failed rehearsals each exited nonzero, preserved the expected replica failure, and completed cleanup. Startup and reply crashes recorded child exit codes 23 and 24. Startup, reply, and shutdown stalls reached their respective deadlines. Reports include the awaited child exits, including SIGKILL escalation when SIGTERM did not finish. No owned containers or networks remained. The command log's `FAIL` for these deliberate nonzero exits is expected; their separate supervision assertions passed.

Two supplemental runner checks passed: a one-second command timeout retained its partial log and terminated its spawned process tree; an in-tree snapshot target was rejected and a modified frozen source file was detected before dependency installation.

The normal rollout still observed the known contract gap: the writer returned version 2 while its warm peer returned version 1 during Redis loss. Bypass served 16 requests with 16 origin calls; a fresh peer read version 2 from recovered Redis. This preserves the evidence motivating M1. It does not establish the proposed degraded-read policy, an HTTP service contract, staging rollback, physical-device qualification, or independent production value.

Validation used fresh dependencies in task-owned snapshots and left the shared dependency junction and working-tree build alone. These are local results; hosted CI and the external pilot remain unrun. This report, its JSON record, and reporting-only updates to the validation documentation and plan were generated after validation and are not part of the candidate fingerprint.
