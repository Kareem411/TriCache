# Entry-pressure workload calibration

This is a workload-eligibility check using unchanged TriCache W-TinyLFU only. It does not test conservative updates, S3-FIFO, a new policy, or performance. The previous [admission screen](ADMISSION.md) remains no-go: its primary cluster 49 window did not exercise the entry-bound gate, and cluster 34 failed other checks. This calibration does not change that decision.

## Selection fixed before replay

Use the publisher's March 2020 samples at revision `1c503676d6972d4394a360e09162149a6c00f516`, under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). [Published statistics](https://github.com/twitter/cache-trace/blob/1c503676d6972d4394a360e09162149a6c00f516/stat/2020Mar.md) describe cluster 12 as 80% writes with approximately 1 KiB values and cluster 40 as approximately equal reads/writes with smaller values. These are new workloads in this research sequence. Neither is selected using a candidate's results.

| Selection order | Cluster | Sample bytes | Git blob ID |
|---|---|---:|---|
| 1 | 12 | 66,489,984 | `f06b2902042029757bf1e9782ad2ae9497c8efbf` |
| 2 | 40 | 67,430,500 | `4915026f506f9423c2299696508d0041d50f2f77` |

Replay both samples, irrespective of the first one's eligibility. The first eligible cluster in this order is the proposed primary workload for a later experiment. Retain both outcomes, including ineligible samples. Do not change the entry ceiling, byte ceiling, thresholds, windows, key mapping or order after observing calibration.

Calibration warms from cold on `[0, 10)` and observes `[10, 30)`, with the existing invalidate projection, default codec, synthetic Buffers, 2,000 entries, 16 MiB packed-byte budget, and the existing three replay seeds. Count full-main comparisons and capacity calls using instance-local observation hooks. Hooks must not modify admission, counter updates, victims or limits. Instrumented CPU and memory are not comparative performance evidence.

Every seed must satisfy all of these eligibility conditions:

1. At least 1,000 measured reads, including at least 500 positive-value reads.
2. Explicit `set` operations account for at least 30% of measured source rows.
3. Peak occupancy reaches 2,000 entries, with peak packed bytes strictly below 90% of 16 MiB.
4. At least 1,000 measured full-main candidate/victim comparisons.
5. No measured capacity call encounters global byte overflow. No oversize or other rejected read fills/writes occur (window-candidate rejection is counted separately).

Miss ratios, candidate improvements, rejection rates and blocker identities do not determine eligibility. Decay may occur; record its count rather than selecting for an interval without it. Record input hashes, projection hashes, update-source counts, gate outcomes, occupancy, seed and failures. Check the hooks against an uninstrumented unchanged replay's read, miss, byte and capacity counts for each seed. Save the plan and source hashes before any calibration replay, then save every raw result and an explicit eligibility decision.

## Separate final interval

Reserve `[60, 70)` warmup and `[70, 110)` measurement in both samples. Do not project or replay those intervals during calibration. Hashing the complete download verifies provenance; timestamp parsing outside calibration is limited to locating the selected rows and checking the one-million-row sample format. Calibration does not guarantee the later traffic will bind by entries, and the windows are from the same historical samples, not independent services or customer validation.

A later candidate experiment must freeze its implementation, controls and numerical performance criteria before projecting the final interval. Recheck target eligibility in that interval using the unchanged control and report an ineligible result if the regime does not recur; do not keep searching evaluation windows until the candidate passes. Keep unchanged W-TinyLFU and Node S3-FIFO as controls. Conservative update is established prior art, not a new algorithm. A replay pass still needs application p99, CPU, cgroup memory, freshness and recovery validation.

## Reproduce

Install the locked dependencies. First record the plan; the command prints its `plan.json` path. Download only the pinned samples that are missing, using `curl.exe` on PowerShell:

```sh
pnpm bench:public-trace:calibrate-admission --plan
curl -fSL --max-filesize 66489984 https://raw.githubusercontent.com/twitter/cache-trace/1c503676d6972d4394a360e09162149a6c00f516/samples/2020Mar/cluster012 -o bench/results/public-trace/data/twitter-cluster012.csv
curl -fSL --max-filesize 67430500 https://raw.githubusercontent.com/twitter/cache-trace/1c503676d6972d4394a360e09162149a6c00f516/samples/2020Mar/cluster040 -o bench/results/public-trace/data/twitter-cluster040.csv
pnpm bench:public-trace:calibrate-admission --run bench/results/public-trace/calibration-<id>/plan.json
```

No importer, production changes, or candidate replay are part of this command. Raw results and the protocol snapshot are saved under ignored `bench/results/public-trace/calibration-<id>/`. A valid but ineligible sample is recorded; malformed input, hook disagreement, incomplete captures or source changes fail the command.

The checked-in command examples may be simplified after a run; the run's `protocol.md` snapshot and `plan.json` hashes are the authoritative frozen protocol for that calibration. The command alias was changed from the direct Node invocation to the `pnpm` script after the recorded calibration; eligibility criteria, source code and windows were not changed by that documentation-only update.
