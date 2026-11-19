# TriCache L1 public-trace replay — 2026-11-19

TriCache's W-TinyLFU served objects above 1% of its packed-byte budget. Its window is 1% of the entry ceiling, or 20 entries in this replay. On the previously studied cluster 37 interval at 4 MiB, it hit on 1,384–1,418 of 2,714 reads above that size threshold with zero oversize read rejections. Median byte miss ratios were **58.65%** for TriCache W-TinyLFU and **60.23%** for adaptive. The **96.52%** figure belongs to libCacheSim's W-TinyLFU. [Original simulator report](2026-11-19-public-trace-baseline.md)

**Repeat admission is benchmark-only and no-go.** At the held-out 1 MiB cluster 37 target its median byte miss ratio was 62.65%, 16.92 percentage points above the S3-FIFO reference. It also exceeded the CPU allowance in both 16 MiB cluster 52 projections.

## Why test a repeat rule

At 1 MiB on cluster 37, 76.89% of recorded development read bytes came from objects above 1% of the budget that still fit individually. Both TriCache modes missed at least 69.5% of those bytes across three seeds. The matched SIEVE and S3-FIFO runs could have missed at most 64.3% and 59.7% of that slice respectively, even if all their missed bytes came from those reads. TriCache used far fewer than 2,000 entries in that cell. Only 431 of 28,579 large writes were followed by a positive read before the next removal, replacement or the end of that interval.

The experiment wraps W-TinyLFU in the replay with one admission rule. When a large value would exceed the remaining byte budget, its first attempted insertion is deferred. Another attempt at the same size can insert it. This tests whether avoiding some large inserts during write churn preserves useful resident data. The replay bounds that history to 2,000 keys. [Protocol, thresholds and prior art](../public-trace/L1.md)

## Measurement setup

The Node workers ran the actual `SmartMemoryCache` with its default codec and no spill callback. Every mode used the same normalized operations, synthetic binary payloads and input order. The initial development projections matched the original simulator streams byte for byte. Reads retain the projected misses for zero-size observations. The two cluster 52 projections account for the trace's missing conditional-write outcomes.

TriCache's budgets include MessagePack framing and its 2,000-entry ceiling. SIEVE and S3-FIFO use libCacheSim's byte-only capacities. CPU includes synthetic allocation and serialization during measured events. Sampled peak RSS includes the parsed replay input and Node runtime. These metrics describe the L1 loop, with application p99, cgroup memory, freshness and recovery covered by a later full-service test for a candidate that passes. [Linux comparison methodology](../compare/README.md)

## Development results

The TriCache cells show median **read / byte / large-admissible byte miss percentages** from three paired seeds. The simulator cells show **read / byte miss percentages** from the same normalized stream. A dash marks an empty large-admissible slice.

| Cluster | Projection | Capacity | W-TinyLFU | Adaptive | Repeat admission | SIEVE | S3-FIFO |
|---|---|---|---:|---:|---:|---:|---:|
| 52 | invalidate | 256 KiB | 68.75 / 57.65 / 13.89 | 69.72 / 58.65 / 14.58 | 68.77 / 57.90 / 19.31 | 64.27 / 53.68 | 64.51 / 53.68 |
| 52 | invalidate | 1 MiB | 64.70 / 55.39 / — | 64.16 / 52.78 / — | 64.70 / 55.39 / — | 52.29 / 41.83 | 50.94 / 40.72 |
| 52 | invalidate | 4 MiB | 64.70 / 55.39 / — | 64.16 / 52.78 / — | 64.70 / 55.39 / — | 41.81 / 32.33 | 41.05 / 31.83 |
| 52 | invalidate | 16 MiB | 64.70 / 55.39 / — | 64.16 / 52.78 / — | 64.70 / 55.39 / — | 35.34 / 27.19 | 35.34 / 27.19 |
| 52 | overwrite | 256 KiB | 68.87 / 57.78 / 14.47 | 69.71 / 58.80 / 14.76 | 68.84 / 58.13 / 18.43 | 64.10 / 53.58 | 64.37 / 53.62 |
| 52 | overwrite | 1 MiB | 65.12 / 55.55 / — | 64.18 / 53.01 / — | 65.12 / 55.55 / — | 51.96 / 41.65 | 50.67 / 40.65 |
| 52 | overwrite | 4 MiB | 65.12 / 55.55 / — | 64.18 / 53.01 / — | 65.12 / 55.55 / — | 41.21 / 31.91 | 40.50 / 31.50 |
| 52 | overwrite | 16 MiB | 65.12 / 55.55 / — | 64.18 / 53.01 / — | 65.12 / 55.55 / — | 34.55 / 26.66 | 34.56 / 26.67 |
| 37 | invalidate | 256 KiB | 98.71 / 89.69 / 88.60 | 98.77 / 90.43 / 89.42 | 96.60 / 77.95 / 75.79 | 96.60 / 75.25 | 95.77 / 98.39 |
| 37 | invalidate | 1 MiB | 97.19 / 76.43 / 70.44 | 97.28 / 77.45 / 71.76 | 94.72 / 61.85 / 52.74 | 94.37 / 49.42 | 93.93 / 45.91 |
| 37 | invalidate | 4 MiB | 95.00 / 58.65 / 47.05 | 95.17 / 60.23 / 49.13 | 93.91 / 56.50 / 45.10 | 93.03 / 41.00 | 92.49 / 37.97 |
| 37 | invalidate | 16 MiB | 92.53 / 42.09 / 100.00 | 92.74 / 43.14 / 100.00 | 92.52 / 41.54 / 100.00 | 90.71 / 31.01 | 90.38 / 31.75 |

Cluster 52 reached the entry limit before the byte limit at 1 MiB and above. W-TinyLFU reached 2,000 entries, while adaptive's proactive watermark kept it at 1,800. At 1 MiB on cluster 37 the byte limit bound first. The largest baseline entry counts were 144 for W-TinyLFU and 126 for adaptive, and the minimum large-admissible gap above the stronger comparator upper bound was 5.25 percentage points. At 16 MiB on cluster 37 the large-admissible slice contained nine reads.

Median measured **CPU milliseconds / sampled peak RSS MiB** follow. Bypasses are median first-reference read fill and write counts under the repeat rule.

| Cluster | Projection | Capacity | W-TinyLFU | Adaptive | Repeat admission | Bypassed reads / writes |
|---|---|---|---:|---:|---:|---:|
| 52 | invalidate | 256 KiB | 1702 / 266.6 | 1500 / 285.8 | 1672 / 254.5 | 94 / 0 |
| 52 | invalidate | 1 MiB | 563 / 193.5 | 2453 / 274.2 | 532 / 193.3 | 0 / 0 |
| 52 | invalidate | 4 MiB | 641 / 193.5 | 2953 / 273.8 | 656 / 193.7 | 0 / 0 |
| 52 | invalidate | 16 MiB | 702 / 185.3 | 2844 / 274.3 | 641 / 193.7 | 0 / 0 |
| 52 | overwrite | 256 KiB | 2593 / 253.9 | 2282 / 254.6 | 2438 / 253.9 | 90 / 2 |
| 52 | overwrite | 1 MiB | 579 / 194.5 | 3093 / 291.0 | 609 / 194.1 | 0 / 0 |
| 52 | overwrite | 4 MiB | 501 / 193.8 | 2438 / 291.3 | 547 / 194.4 | 0 / 0 |
| 52 | overwrite | 16 MiB | 547 / 193.9 | 2516 / 291.4 | 516 / 194.4 | 0 / 0 |
| 37 | invalidate | 256 KiB | 3422 / 223.3 | 3125 / 227.0 | 860 / 215.2 | 4321 / 33734 |
| 37 | invalidate | 1 MiB | 3485 / 242.8 | 3250 / 238.3 | 1375 / 248.1 | 945 / 25617 |
| 37 | invalidate | 4 MiB | 3656 / 348.2 | 3421 / 345.1 | 2437 / 354.8 | 575 / 9893 |
| 37 | invalidate | 16 MiB | 4125 / 572.9 | 4266 / 546.1 | 4656 / 528.9 | 3 / 11 |

Every development mode and seed recorded five oversize read fills and five oversize writes at 256 KiB on cluster 37. All other development cells recorded zero. At the 1 MiB target, repeat admission reduced byte misses against both TriCache modes in all three seeds and remained 15.84–16.56 percentage points behind S3-FIFO. At 16 MiB on cluster 37, median CPU rose by 12.9% against W-TinyLFU despite only 14 median bypasses.

## Held-out results

| Cluster | Projection | Capacity | W-TinyLFU | Adaptive | Repeat admission | SIEVE | S3-FIFO |
|---|---|---|---:|---:|---:|---:|---:|
| 52 | invalidate | 256 KiB | 69.85 / 63.67 / 42.92 | 70.71 / 64.80 / 43.81 | 69.88 / 63.94 / 56.11 | 65.40 / 59.67 | 65.61 / 59.74 |
| 52 | invalidate | 1 MiB | 65.75 / 61.45 / — | 64.95 / 58.32 / — | 65.75 / 61.45 / — | 53.15 / 46.68 | 51.78 / 45.38 |
| 52 | invalidate | 4 MiB | 65.75 / 61.45 / — | 64.95 / 58.32 / — | 65.75 / 61.45 / — | 42.79 / 36.21 | 41.63 / 35.12 |
| 52 | invalidate | 16 MiB | 65.75 / 61.45 / — | 64.95 / 58.32 / — | 65.75 / 61.45 / — | 35.53 / 29.59 | 35.53 / 29.58 |
| 52 | overwrite | 256 KiB | 69.68 / 63.79 / 44.41 | 70.69 / 64.87 / 45.27 | 69.74 / 63.91 / 58.59 | 65.18 / 59.88 | 65.39 / 59.62 |
| 52 | overwrite | 1 MiB | 66.37 / 62.54 / — | 64.92 / 58.42 / — | 66.37 / 62.54 / — | 52.83 / 46.56 | 51.44 / 45.20 |
| 52 | overwrite | 4 MiB | 66.37 / 62.54 / — | 64.92 / 58.42 / — | 66.37 / 62.54 / — | 42.20 / 35.83 | 41.05 / 34.75 |
| 52 | overwrite | 16 MiB | 66.37 / 62.54 / — | 64.92 / 58.42 / — | 66.37 / 62.54 / — | 34.71 / 29.04 | 34.74 / 29.07 |
| 37 | invalidate | 256 KiB | 98.73 / 90.62 / 89.54 | 98.79 / 91.25 / 90.27 | 96.46 / 76.61 / 74.05 | 96.41 / 71.94 | 95.89 / 98.49 |
| 37 | invalidate | 1 MiB | 97.23 / 77.21 / 71.06 | 97.35 / 78.44 / 72.62 | 94.69 / 62.65 / 53.28 | 94.21 / 47.09 | 93.98 / 45.73 |
| 37 | invalidate | 4 MiB | 95.01 / 59.52 / 47.41 | 95.21 / 60.91 / 49.22 | 93.93 / 58.28 / 46.81 | 93.00 / 41.46 | 92.37 / 38.93 |
| 37 | invalidate | 16 MiB | 92.51 / 43.28 / 100.00 | 92.69 / 44.38 / 100.00 | 92.48 / 43.30 / 100.00 | 90.49 / 32.01 | 90.33 / 31.07 |

| Cluster | Projection | Capacity | W-TinyLFU CPU / RSS | Adaptive CPU / RSS | Repeat admission CPU / RSS | Bypassed reads / writes |
|---|---|---|---:|---:|---:|---:|
| 52 | invalidate | 256 KiB | 1719 / 288.5 | 1483 / 287.5 | 1641 / 288.3 | 61 / 0 |
| 52 | invalidate | 1 MiB | 688 / 190.0 | 2312 / 281.7 | 531 / 189.0 | 0 / 0 |
| 52 | invalidate | 4 MiB | 656 / 188.9 | 2251 / 281.4 | 563 / 189.0 | 0 / 0 |
| 52 | invalidate | 16 MiB | 594 / 190.6 | 2124 / 281.4 | 718 / 189.2 | 0 / 0 |
| 52 | overwrite | 256 KiB | 1891 / 253.1 | 1719 / 254.8 | 1844 / 254.0 | 64 / 1 |
| 52 | overwrite | 1 MiB | 546 / 196.5 | 2375 / 289.9 | 484 / 197.1 | 0 / 0 |
| 52 | overwrite | 4 MiB | 578 / 196.4 | 2375 / 292.4 | 484 / 196.8 | 0 / 0 |
| 52 | overwrite | 16 MiB | 485 / 196.6 | 2594 / 290.4 | 562 / 197.1 | 0 / 0 |
| 37 | invalidate | 256 KiB | 3297 / 222.7 | 3109 / 223.4 | 985 / 208.4 | 4161 / 33527 |
| 37 | invalidate | 1 MiB | 3437 / 247.0 | 3312 / 238.5 | 1312 / 247.6 | 894 / 25470 |
| 37 | invalidate | 4 MiB | 3688 / 363.6 | 3266 / 370.2 | 2672 / 322.6 | 552 / 9242 |
| 37 | invalidate | 16 MiB | 4907 / 548.0 | 4922 / 548.9 | 4655 / 499.2 | 3 / 11 |

Every held-out mode and seed recorded seven oversize read fills and four oversize writes at 256 KiB on cluster 37. All other held-out cells recorded zero. The counts reflect the total packed-byte ceiling. Repeat admission bypasses are distinct from oversize rejections.

## Acceptance checks

- The targeted W-TinyLFU regression against adaptive qualified in zero cases on either split. The shared gap against the established references repeated at 1 MiB on cluster 37. In the reserved window, the largest baseline cache held 146 entries and the smallest large-admissible gap over either comparator's upper bound was 7.50 points.
- At the held-out target, repeat admission improved overall byte misses by at least 12.88 points and large-admissible byte misses by at least 15.60 points against both TriCache modes in every seed. Median measured CPU fell from 3,437 to 1,312 ms versus W-TinyLFU, and sampled peak RSS rose from 247.0 to 247.6 MiB. The candidate finished 16.63–17.54 points behind the best reference across seeds, exceeding the allowed 1-point gap.
- The held-out read, non-target byte-miss and median RSS guardrails passed. Median CPU exceeded the allowance at 16 MiB in both cluster 52 projections. CPU rose from 594 to 718 ms (+20.9%) for invalidate and 485 to 562 ms (+15.9%) for overwrite. Neither case bypassed inserts. These observed changes count against the guard and include bench wrapper costs and host variation.

Deferring large, rarely reused insertions reduced byte misses and CPU in the synthetic-payload L1 replay. The rule's 1 MiB benefit and 16 MiB CPU regressions are the tradeoff a future proposal needs to address. The earlier held-out windows are spent. The innovation and differentiation assessment is **4/10**.

## Reproduction and raw results

The runner froze the candidate, acceptance criteria, source hashes, dependency lock, Node version and Docker image before projecting the reserved intervals. The freeze was written at `2026-11-18T22:56:22.509Z` with SHA-256 `356f67b9267b3fb86113595cb9639724b40e1c02d4d2fd55112941d4e8c522a7`. Both splits completed all 108 Node trials and 24 reference cells. The 72 shipped-mode development results reproduced the original read, miss, byte and oversize counts exactly. The 24 development reference results matched the prior simulator counts.

The local source archive `bench/results/public-trace/l1/repeat-admission-frozen-sources.tar.gz` preserves the bytes hashed by that freeze, plus the package and workspace manifests. Its SHA-256 is `a985b8a1f499b8ef559c2766fe38d686db8a1abf10bd68eafe8f940d6072557f`.

Node `v24.22.1` ran on Windows x64 on an AMD Ryzen 5 5500U. The libCacheSim references used Linux image `sha256:ac7277739452ebcdba2a26d0cb1c2b612d4fa47ba09fc4fc64a0ec54badf4fb8`.

- Initial development `4e2fae85-d6b4-48de-ba2b-f9474898a7c5`. [Local baseline counts](../results/public-trace/l1/4e2fae85-d6b4-48de-ba2b-f9474898a7c5/report.json)
- Frozen development `caea7cb8-8be4-4f07-9e32-d23e7d317381`. [Local development counts](../results/public-trace/l1/caea7cb8-8be4-4f07-9e32-d23e7d317381/report.json) · [Freeze record](../results/public-trace/l1/caea7cb8-8be4-4f07-9e32-d23e7d317381/freeze.json)
- Held-out run `9af7d6ab-71f5-4a04-8aa2-b013a30a1bca`. The comparison CSV retains exact miss and rejection counts, CPU, memory and paired changes for each trial across both splits. The raw reports include the individual resource fields. [Local held-out counts](../results/public-trace/l1/9af7d6ab-71f5-4a04-8aa2-b013a30a1bca/report.json) · [All 264 trials and paired comparisons](../results/public-trace/l1/9af7d6ab-71f5-4a04-8aa2-b013a30a1bca/comparison.csv)
