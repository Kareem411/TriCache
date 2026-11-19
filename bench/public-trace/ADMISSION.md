# TriCache W-TinyLFU admission diagnostics

The historical cluster 13 projection is diagnostic data. A four-entry fixture and the original 4 MiB and 16 MiB replays isolate the switch from shared eviction to the full-main gate. Bench-only hooks count shared capacity calls, compare candidate and victim estimates, and attribute counter increments to explicit writes, positive read-miss fills, or sampled resident hits. The future-read and never-read labels describe the bounded replay (warmup plus measurement). They are computed offline and cannot influence admission. CPU and memory results from these instrumented probes are excluded.

The diagnostic compares the original gate with three ablations at 16 MiB: accept the candidate against the *same* selected victim; omit explicit-write credits from the gate estimate only; and use exact per-key counts of the same update events at the gate. Shared eviction retains its original sketch in these ablations. Exact counts are only compared before the production sketch has decayed. Source-specific sketches show collision pressure separately; their estimates are minima over four rows and do not add. No storage limits are lifted. `pnpm bench:public-trace:admission` reads the saved cluster 13 S3-FIFO evaluation by default and accepts an alternate path to its `report.json`. It checks the normalized stream hash and reproduces the shipped mode's exact counts before interpreting results.

## One correction to test

Use conservative updates for the existing 4 × 512 sketch: on each unit increment, update only the counters currently tied for the minimum. Keep the hash functions, 16-bit saturation, accumulation by operation type and 100,000-update decay interval. Keep the existing strict comparison, victim choice, priority, entry and byte ceilings and handling of overwrites. The same sketch feeds both the full-main gate and shared eviction, so the correction may change both paths. It is a benchmark-only change to the actual Node cache instance and uses the same storage and codec as the controls.

Conservative update is established [prior art](https://conferences2.sigcomm.org/sigcomm/2002/papers/account.html). The [TinyLFU paper](https://arxiv.org/abs/1512.00727) estimates recent access frequency; [Caffeine](https://github.com/ben-manes/caffeine/wiki/Design/54e86457b3fecc543dc08d58929b5542456b4a15#hashdos-protection) documents how collisions can leave a victim that blocks new arrivals and uses another mitigation. [Size-aware TinyLFU](https://arxiv.org/abs/2105.08770) addresses weighted admission and multi-entry eviction, a separate problem. This experiment neither changes weights by object size nor claims an algorithmic contribution.

## Frozen Node screen

Compare unchanged W-TinyLFU, the existing benchmark-only Node S3-FIFO reference and conservative-update W-TinyLFU. Use the same [Node replay](L1.md), 2,000 entries, no Redis/disk, 4 MiB and 16 MiB packed-byte budgets and the three existing seeds. Retain all read and byte miss counts, rejection counts, packed byte and entry high-water marks, user/system CPU and process memory. The timings come from fresh workers without diagnostic hooks.

Development is the previously seen cluster 13 window. Freeze code, policy, criteria and input digests before running the following new windows from the [Twitter sample collection](https://github.com/twitter/cache-trace/tree/1c503676d6972d4394a360e09162149a6c00f516) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)). Cluster 34 is read-heavy with smaller objects and more reuse. Cluster 49 has larger objects and a substantial write load. The selection uses [published cluster statistics](https://github.com/twitter/cache-trace/blob/1c503676d6972d4394a360e09162149a6c00f516/stat/2020Mar.md). Both use the invalidate projection.

| Cluster | Warmup | Measurement | Sample bytes | Sample SHA-256 |
|---|---|---|---:|---|
| 34 | `[0, 10)` | `[10, 60)` | 50,639,043 | `b55f920f3c3fae0373f2b14e023b8023da3c30533c3f2395511a0e7b88fe69a8` |
| 49 | `[0, 20)` | `[20, 90)` | 69,785,381 | `e2a717e2b99a1adf29c57485ea87af0760b10aec8d7743759e9d094147c188be` |

- At 16 MiB on cluster 49, require the unchanged W-TinyLFU to reach 2,000 entries below its packed-byte ceiling in each seed. Otherwise this primary cell did not exercise the target, and the screen cannot pass. Require at least two percentage points fewer byte misses than unchanged W-TinyLFU in each seed there.
- In every other comparison, allow at most one point of byte-miss regression against either control. In all comparisons allow at most 0.5 points of read-miss regression in any seed. No more than the greater of 10% or 50 ms higher median CPU, or the greater of 10% or 8 MiB higher median sampled peak RSS, versus either control. Each trial must reproduce the read denominators and obey its hard limits.
- Preserve every failure. Do not reuse these windows for final evaluation after any change. An L1 replay pass would justify a separate HTTP/Redis/filesystem screen for p99, cgroup memory, freshness and recovery; it would not justify a production change on its own.

## Reproduction

The next bounded research step is a control-only eligibility calibration on pinned public clusters 12 and 40. It does not replay a candidate or consume the reserved final intervals. See [the entry-pressure calibration protocol](CALIBRATION.md); an unchanged control must reach the entry ceiling, repeatedly exercise the gate and stay below its byte budget before another policy experiment is considered.

Download the published `cluster034` and `cluster049` samples to `bench/results/public-trace/data/twitter-cluster034.csv` and `twitter-cluster049.csv`. The runner verifies the hashes above. Install locked dependencies. Use the development run ID printed by the runner.

```sh
pnpm bench:public-trace:admission
pnpm bench:public-trace:l1 --development --admission
pnpm bench:public-trace:l1 --freeze bench/results/public-trace/l1/<development-id>/report.json
pnpm bench:public-trace:l1 --holdout bench/results/public-trace/l1/<development-id>/freeze.json
```
