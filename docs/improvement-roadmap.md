# Current-candidate improvement work

This page tracks the local, uncommitted `1.0.3` improvement pass started November 29, 2026. It is not a release announcement, a completed pilot, or a performance claim.

| Workstream | Deliverable | Completion evidence |
| --- | --- | --- |
| Current baseline | Frozen starting candidate and separate final-candidate comparisons | Starting candidate: 36 trials. Final 2 KiB and 32 KiB candidates: 42 trials each, 36 eligible each. All exclusions and ranges remain in the [candidate report](https://github.com/Kareem411/TriCache/blob/main/bench/results-examples/2026-11-29-candidate-improvements.md); storage/outage workloads remain separate. |
| Resource safety | Worker byte admission, aggregate Next stream admission and bounded built-in decompression | 1,424 unit tests on Windows/Linux and 72 final-source live Redis tests passed, with type/lint/build/package checks. Budgets remain admission limits, not complete RSS limits. |
| Common-path efficiency | CPU-profile diagnosis, atomic Lua reads, default auto-pipelining, shared MessagePack encoding and async SQLite-indexed disk reads | Post-fix 2 KiB matrix: 15/15 eligible, 1926 median Redis commands vs 2520 historical. Async disk reads: three-tier median p99 23.87 ms (22.60-24.69) vs 40.44 ms (19.28-107.48) prior, with the unchanged two-tier control at 21.43 ms; 3/3 eligible, similar disk-hit volume. A final-source rerun (ownership guard included) measured 43.58 vs 43.16 ms for the in-run two-tier control; a separate rerun was host-saturated (dispatch backlog 0.8-1.2 s) and is diagnostic only. The 32 KiB three-tier check was also host-saturated (dispatch backlog over 1 s) and is not performance evidence. No universal speed-superiority claim. |
| Spill economics | Equal-budget controls, storage identity and crash behavior | Corrected overlay: 18 eligible trials with higher spill median p99/CPU. Outage: 18 records, one invalid timing capture and one control request error; no passing screen. Failed attempts remain retained. Linux correctness probes passed; physical SSD/NVMe remains unverified. |
| Operating simplicity | Executable production starting point and adapter contract checks | Production/package smoke, local adapter models and browser-target fixture bundling passed. Provider writes drain before cleanup after errors. Native Cloudflare and live Upstash checks remain pending access. |
| Independent pilots | Intake, three proposed tracks, runbook and result record | Preparation complete in the [pilot runbook](./pilot-runbook.md). No participating teams, independent results or adoption claims are supplied. |

The frozen [benchmark protocol](https://github.com/Kareem411/TriCache/blob/main/bench/IMPROVEMENT_PROTOCOL.md) defines the local experiment before measurement. See [when to choose TriCache](./when-to-choose.md), [pilot intake](./pilot-intake.md), and [trace preparation](./pilot-trace-format.md).

Compatibility defaults remain `disableDisk: false` outside detected serverless environments and `compression: 'zstd'`. Any future default change needs its own compatibility and rollout decision. No rejected spill-policy APIs are promoted by this work.
