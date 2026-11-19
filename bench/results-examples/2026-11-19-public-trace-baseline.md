# Public trace cache policy baseline — 2026-11-19

All 48 libCacheSim policy, capacity and projection combinations completed. A second replay on the same image reproduced the exact read and byte counts in every cell. At 4 MiB on cluster 37, libCacheSim's W-TinyLFU missed slightly fewer reads than LRU but missed **96.52% of recorded bytes versus 55.60% for LRU**. S3-FIFO missed **37.97%** at that capacity. Most of the bytes in this window were in objects above libCacheSim's entrance limit. TriCache's window is sized by entry count. [TriCache L1 replay protocol](../public-trace/L1.md)

## Inputs and replay

The publisher-provided samples contain one million rows each. The evaluation uses the intervals below. Each cell starts cold, warms up on the first interval and scores only the second. Cluster 52 is replayed twice to test two assumptions for writes whose outcomes are missing. [Frozen protocol and reproduction commands](../public-trace/README.md)

| Twitter cluster | Warmup seconds | Measured seconds | Reserved warmup / measurement | Download bytes | Sample SHA-256 |
|---|---|---|---|---:|---|
| 52 | `[0, 5)` | `[5, 15)` | `[40, 45)` / `[45, 55)` | 44,110,178 | `f3f47903f0aad7a83260f5df63910c694da94ec7eee91bbde98cc34d46dabfe6` |
| 37 | `[0, 30)` | `[30, 90)` | `[240, 270)` / `[270, 330)` | 94,140,219 | `bf4723c74e732084a0786c32855047f6a2b3ab2ba284503a993b804a4f7eb1a5` |

The adapter sorts by timestamp and keeps file order within the same second. There were 37 input-order timestamp regressions in cluster 52's selected window and 20 in cluster 37's. The projection applies observed deletes and known TTL deadlines as explicit removals. It attempts to populate on positive-value read misses and assumed successful writes. A changed read size removes the old copy and discards its expiry. Zero recorded value bytes can also mean an empty value. The replay counts zero-value reads as misses, removes any modeled copy and charges the key bytes. [Twitter cache-trace at the pinned revision](https://github.com/twitter/cache-trace/tree/1c503676d6972d4394a360e09162149a6c00f516) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)

| Cluster | Warmup rows | Measured rows | Measured reads | Recorded read bytes | Zero-value reads | Reads for keys absent from warmup | Positive value bytes p50 / p95 / max |
|---|---:|---:|---:|---:|---:|---:|---:|
| 52 | 73,211 | 172,143 | 159,019 | 44,393,383 | 3,604 (2.27%) | 51.04% | 27 / 967 / 5,313 |
| 37 | 88,232 | 179,686 | 110,078 | 240,821,066 | 79,152 (71.91%) | 61.76% | 1,117 / 61,700 / 333,034 |

- Cluster 52's main projection invalidates on conditional writes. The overwrite projection treats all 11,817 measured `add` and `cas` commands as successful overwrites. Under the overwrite assumption LRU's measured read miss ratio fell by 0.26–0.80 percentage points across capacities. W-TinyLFU's rose at 1 MiB and 4 MiB. At 16 MiB the spread among policies was at most 0.21 percentage points for each metric under either assumption.
- Cluster 37 has 69,608 measured `set` operations with median TTL of 20 seconds and 64,719 projected expiry removals in the measured interval, including writes from warmup. Its 79,152 zero-value reads set a 71.91% floor on the all-read miss ratio. The share of reads for keys absent from warmup reflects both short warmup and changing key demand. Both windows give a view of seconds of traffic to a modeled shared cache, with cold initial state and one-second timestamps.

## Miss ratios

Each cell gives **all-read / byte / positive-value-read miss ratios**, in percent. Lower is better. The byte denominator uses recorded key plus value sizes for every read. Capacity uses the same size fields for resident objects, with simulator metadata outside the budget.

| Cluster | Projection | Capacity | LRU | W-TinyLFU | SIEVE | S3-FIFO |
|---|---|---|---:|---:|---:|---:|
| 52 | invalidate | 256 KiB | 65.43 / 53.54 / 64.63 | 62.03 / 58.33 / 61.15 | 64.27 / 53.68 / 63.44 | 64.51 / 53.68 / 63.68 |
| 52 | invalidate | 1 MiB | 53.20 / 41.90 / 52.12 | 53.47 / 44.23 / 52.39 | 52.29 / 41.83 / 51.18 | 50.94 / 40.72 / 49.80 |
| 52 | invalidate | 4 MiB | 42.64 / 33.15 / 41.31 | 45.20 / 36.87 / 43.93 | 41.81 / 32.33 / 40.46 | 41.05 / 31.83 / 39.68 |
| 52 | invalidate | 16 MiB | 35.34 / 27.19 / 33.84 | 35.38 / 27.23 / 33.88 | 35.34 / 27.19 / 33.84 | 35.34 / 27.19 / 33.84 |
| 52 | overwrite | 256 KiB | 65.17 / 53.48 / 64.36 | 62.02 / 58.26 / 61.14 | 64.10 / 53.58 / 63.26 | 64.37 / 53.62 / 63.54 |
| 52 | overwrite | 1 MiB | 52.85 / 41.72 / 51.75 | 54.20 / 45.14 / 53.13 | 51.96 / 41.65 / 50.84 | 50.67 / 40.65 / 49.53 |
| 52 | overwrite | 4 MiB | 42.21 / 32.91 / 40.86 | 45.60 / 37.44 / 44.34 | 41.21 / 31.91 / 39.84 | 40.50 / 31.50 / 39.12 |
| 52 | overwrite | 16 MiB | 34.55 / 26.66 / 33.03 | 34.71 / 26.86 / 33.20 | 34.55 / 26.66 / 33.03 | 34.56 / 26.67 / 33.04 |
| 37 | invalidate | 256 KiB | 98.81 / 90.64 / 95.77 | 95.21 / 98.63 / 82.95 | 96.60 / 75.25 / 87.89 | 95.77 / 98.39 / 84.94 |
| 37 | invalidate | 1 MiB | 97.28 / 77.69 / 90.33 | 94.29 / 97.28 / 79.67 | 94.37 / 49.42 / 79.97 | 93.93 / 45.91 / 78.40 |
| 37 | invalidate | 4 MiB | 94.58 / 55.60 / 80.71 | 94.05 / 96.52 / 78.81 | 93.03 / 41.00 / 75.19 | 92.49 / 37.97 / 73.26 |
| 37 | invalidate | 16 MiB | 92.15 / 37.74 / 72.07 | 91.49 / 34.09 / 69.70 | 90.71 / 31.01 / 66.92 | 90.38 / 31.75 / 65.77 |

## Tradeoffs and decision

- On cluster 52, S3-FIFO led both miss metrics at 1 MiB and 4 MiB under both write assumptions. At 256 KiB, W-TinyLFU missed 3.15–3.40 percentage points fewer reads than LRU and about 4.79 points more bytes. SIEVE and S3-FIFO also improved the read metric and slightly regressed on bytes at that capacity.
- On cluster 37 at 4 MiB, the 1% W-TinyLFU entrance allows at most 41,943 bytes per object. The 2,714 positive-value reads above that limit account for 178,498,252 bytes, or 74.12% of the recorded read byte denominator. W-TinyLFU missed 0.53 percentage points fewer reads than LRU and 40.92 points more bytes. At 16 MiB only nine positive-value reads exceeded its entrance limit. These results describe the fixed parameters in the pinned simulator build.
- At 256 KiB on cluster 37, S3-FIFO's small-queue limit is also material. The 2,774 positive-value reads at or above the limit account for 74.90% of all recorded read bytes. S3-FIFO missed 98.39% of bytes versus 90.64% for LRU and 75.25% for SIEVE. S3-FIFO led on both metrics at 1 MiB and 4 MiB, and SIEVE led on bytes at 16 MiB.

Keep admission-policy work paused. The size-dependent regressions give any later experiment a specific comparison to make against SIEVE, S3-FIFO and established size-aware admission. AdaptSize is prior art for adapting admission to variable object sizes to maximize object hit ratio. Use the reserved intervals for the final replay after setting numeric acceptance criteria. A candidate that passes that replay would still need CPU, p99, cgroup memory, freshness and recovery checks in the Node.js, Redis and filesystem harness. [AdaptSize, NSDI 2017](https://www.usenix.org/conference/nsdi17/technical-sessions/presentation/berger) · [Runtime comparison guide](../compare/README.md)

## Provenance

- Primary run `e73236b0-31c8-4b72-9979-088cb4df5bee` used `pnpm bench:public-trace`. Repeat `95f759b7-258a-4f17-ad98-7647290b8607` used `pnpm bench:public-trace --skip-build`. Both matched on normalized trace hashes, fixtures and every exact count, with zero errors or leftover containers. The reserved windows received no policy replay.
- libCacheSim `4b66d9779f93ca9a9ead72b484fdaf754cbfd809` plus the local explicit-removal patch. Native TTL is disabled so expiry uses the same projected events for all policies. Native removal checks and the exact-count replay fixture passed. [Local simulator patch](../public-trace/adapter/libcachesim-removals.patch)
- The initial unpatched and removal-patched attempts both timed out in the 16 MiB W-TinyLFU cells with the 512 MiB container limit. A diagnostic replay of the patched cluster 52 cell peaked at 887.84 MiB of cgroup memory. The completed runs used 1536 MiB per simulator container, with the original cache capacities. See diagnostic runs `791ad918-3e17-40dd-8803-4131362e8b8e` and `6d0db6cd-f033-46cb-a04c-0bb5ebec09c7` under `bench/results/public-trace/` for the incomplete results.
- Controller Node `v24.22.1`. Simulator image `linux/amd64`, `sha256:ac7277739452ebcdba2a26d0cb1c2b612d4fa47ba09fc4fc64a0ec54badf4fb8`.
- Build recipe SHA-256 `29efcbbfc9133d91888c9bdb1d63507172b68ab611a59e89c183c6bd28a34212`. Adapter SHA-256 `9d9af09955bf14dd7a298e8ef15c055a389023a8da2a8e5009484f7a190be289`. Protocol SHA-256 `8d887120efe54769f5e72585696e84576566ce07613821d86ae68aed06112d64`.
- `bench/results/public-trace/<run-id>/` contains `report.json`, the protocol snapshot, the three normalized streams, the synthetic fixture stream and raw simulator logs. Source sample downloads live under `bench/results/public-trace/data/`.
