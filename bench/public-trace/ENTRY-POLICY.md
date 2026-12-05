# Entry-bound admission evaluation

This is a benchmark-only comparison of unchanged W-TinyLFU, the benchmark-only Node S3-FIFO reference, and benchmark-only conservative sketch updates. Production source is not changed by this protocol. The earlier conservative-update evaluation on clusters 34 and 49 remains no-go; this is a new, predeclared window, not a retry or retuning of those cells.

## Calibration and held-out window

The control-only calibration is defined in [CALIBRATION.md](CALIBRATION.md). It compared no candidate and did not read the reserved interval. Both clusters qualified on all three seeds. The frozen selection rule chooses cluster 12, the first eligible source in the fixed order. Calibration and evaluation are adjacent intervals from the same public historical sample, not independent services, and do not prove customer demand.

| Role | Cluster | Warmup | Measurement |
|---|---|---|---|
| Calibration only | 12 | `[0, 10)` | `[10, 30)` |
| Final evaluation | 12 | `[60, 70)` | `[70, 110)` |

The evaluation runner checks the pinned sample's Git blob ID and hashes the projected held-out events. It runs the same invalidate projection, synthetic Buffer payloads, MessagePack codec, 2,000-entry ceiling, 4 MiB and 16 MiB packed-byte ceilings, and three replay seeds used by the prior Node comparison. Disk spill, Redis and network effects are absent. The candidate variant may only be enabled by the runner; it remains benchmark-only.

## Predeclared screen

All rules apply to the three matched seeds. At 16 MiB, unchanged W-TinyLFU must reach 2,000 entries with peak packed bytes below 90% of the configured byte limit in every seed. Otherwise the target regime did not recur and the candidate cannot pass.

- At the 16 MiB target, conservative updates must reduce byte-miss ratio by at least 2 percentage points versus unchanged W-TinyLFU in every seed.
- At the target, candidate read misses may be at most 0.5 points worse than either unchanged W-TinyLFU or Node S3-FIFO; candidate byte misses may be at most 1 point worse than S3-FIFO.
- The instrumented candidate must make at least 1,000 full-main candidate/victim comparisons on the target interval in each seed, and its instrumented run must exactly match the plain candidate run on read/byte counts and occupancy high-water marks.
- At 4 MiB, candidate read misses may be at most 0.5 points worse than either control and candidate byte misses at most 1 point worse than either control in every seed.
- In both capacities, median candidate CPU may exceed either control by no more than the greater of 10% or 50 ms; median sampled peak RSS may exceed either control by no more than the greater of 10% or 8 MiB.
- All seeds must complete with matching read denominators, valid payloads, and both configured L1 limits.

These are engineering thresholds for one trace, not statistical confidence limits or service SLOs. Retain every miss, resource regression and failed gate. A pass would justify a separate full application comparison for p99, cgroup memory, freshness and recovery. It would not authorize enabling the policy by default or establish novelty: conservative updates are established prior art.

## Freeze, then evaluate

After the calibration-only plan and report exist, hash the protocol, calibration result, replay code, implementation sources and lockfile into a freeze record. The evaluation command verifies those hashes before parsing the held-out interval. If code, criteria or calibration changes, create a new calibration and freeze; do not reuse this interval to tune and re-evaluate.

```sh
pnpm bench:public-trace:entry-policy --freeze bench/results/public-trace/calibration-<id>/report.json
pnpm bench:public-trace:entry-policy --evaluate bench/results/public-trace/calibration-<id>/freeze.json
```

Raw projections, all trial records, source fingerprints, the calibration report reference and cleanup-free worker logs are written to a new ignored UUID directory under `bench/results/public-trace/entry-policy/`. Smoke or calibration data never count as held-out candidate results.
