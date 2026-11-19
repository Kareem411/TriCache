# SmartMemoryCache S3-FIFO comparison — 2026-11-19

**S3-FIFO is no-go under the frozen screen.** At 1 MiB on fresh cluster 13, its median byte miss ratio was 71.10%. W-TinyLFU recorded 70.90% and adaptive recorded 72.48%. The screen required a two-point improvement over both controls in each seed. S3-FIFO cleared the target's CPU and RSS limits. On fresh cluster 4 at 1 MiB it reduced read misses, byte misses, CPU and sampled peak RSS against both controls.

S3-FIFO, W-TinyLFU and adaptive ran in Node with the same `SmartMemoryCache` payload storage, MessagePack codec and synthetic Buffers. Every worker had the same 2,000-entry ceiling, with the packed-byte ceiling varied from 256 KiB to 16 MiB. The S3-FIFO wrapper applied its 10% small-queue target to entries and bytes. Disk spill and Redis were absent. CPU covers the measured replay loop. Sampled process RSS includes the parsed input, Node and queue metadata. [Frozen protocol](../public-trace/S3-FIFO.md)

## Development

Each cell shows median **read misses (%) / byte misses (%) / CPU (ms) / sampled peak RSS (MiB)** from three fresh workers. Cluster 52 keeps both write projections from the original development run.

| Cluster | Projection | Capacity | W-TinyLFU | Adaptive | S3-FIFO |
|---|---|---|---:|---:|---:|
| 52 | invalidate | 256 KiB | 68.75 / 57.65 / 2421 / 289.5 | 69.72 / 58.65 / 1984 / 253.8 | 64.57 / 53.75 / 781 / 199.0 |
| 52 | invalidate | 1 MiB | 64.70 / 55.39 / 515 / 191.6 | 64.16 / 52.78 / 2391 / 274.5 | 57.38 / 47.12 / 515 / 200.0 |
| 52 | invalidate | 4 MiB | 64.70 / 55.39 / 469 / 193.4 | 64.16 / 52.78 / 2235 / 273.9 | 57.38 / 47.12 / 501 / 200.2 |
| 52 | invalidate | 16 MiB | 64.70 / 55.39 / 437 / 193.5 | 64.16 / 52.78 / 2374 / 273.4 | 57.38 / 47.12 / 500 / 199.9 |
| 52 | overwrite | 256 KiB | 68.87 / 57.78 / 1890 / 253.0 | 69.71 / 58.80 / 2249 / 254.6 | 64.42 / 53.68 / 828 / 201.2 |
| 52 | overwrite | 1 MiB | 65.12 / 55.55 / 781 / 193.7 | 64.18 / 53.01 / 3281 / 291.0 | 57.44 / 47.22 / 655 / 203.9 |
| 52 | overwrite | 4 MiB | 65.12 / 55.55 / 578 / 193.5 | 64.18 / 53.01 / 2516 / 290.3 | 57.44 / 47.22 / 672 / 203.8 |
| 52 | overwrite | 16 MiB | 65.12 / 55.55 / 469 / 194.1 | 64.18 / 53.01 / 2609 / 290.3 | 57.44 / 47.22 / 641 / 204.2 |
| 37 | invalidate | 256 KiB | 98.71 / 89.69 / 3110 / 223.2 | 98.77 / 90.43 / 2937 / 224.6 | 95.77 / 98.40 / 3329 / 348.0 |
| 37 | invalidate | 1 MiB | 97.19 / 76.43 / 3204 / 241.3 | 97.28 / 77.45 / 2953 / 244.0 | 93.93 / 45.91 / 3109 / 345.9 |
| 37 | invalidate | 4 MiB | 95.00 / 58.65 / 3422 / 356.8 | 95.17 / 60.23 / 3515 / 347.0 | 92.49 / 37.97 / 3016 / 541.0 |
| 37 | invalidate | 16 MiB | 92.53 / 42.09 / 4579 / 571.9 | 92.74 / 43.14 / 4673 / 545.4 | 90.38 / 31.75 / 3313 / 704.0 |

At 1 MiB on cluster 37, Node S3-FIFO reproduced the simulator's 45.91% byte miss ratio to two decimals. Against Node W-TinyLFU, it used 3.0% less measured CPU and 43.4% more sampled peak RSS. Median peak array-buffer use was 202.9 MiB versus 86.2 MiB. The run sampled process memory as a whole. At 256 KiB, the small queue rejected 2,769 read fills and 13,691 writes. S3-FIFO missed 2.94 points fewer reads and 8.71 points more bytes than W-TinyLFU. Each mode recorded five full-budget oversize read fills and five oversize writes there. All other development cells had zero full-budget oversize rejections. [Simulator results](2026-11-19-public-trace-baseline.md)

## Fresh evaluation

Each run warmed on `[0, 10)` and measured `[10, 40)`. Cluster 4 had 45,785 measured reads and 3,945 writes. Cluster 13 had 16,601 measured reads and 28,311 writes. Zero-value observations account for 22,706 and 8,511 forced read misses respectively. The byte ratio weights misses by recorded key plus value bytes. The hard byte ceilings charge MessagePack framing.

| Cluster | Projection | Capacity | W-TinyLFU | Adaptive | S3-FIFO |
|---|---|---|---:|---:|---:|
| 4 | invalidate | 256 KiB | 79.82 / 59.45 / 188 / 127.1 | 80.17 / 60.15 / 235 / 122.8 | 79.02 / 57.01 / 265 / 123.7 |
| 4 | invalidate | 1 MiB | 75.74 / 51.97 / 360 / 127.6 | 76.07 / 52.58 / 359 / 125.2 | 72.64 / 45.27 / 251 / 120.8 |
| 4 | invalidate | 4 MiB | 69.83 / 41.79 / 219 / 121.9 | 72.72 / 46.40 / 546 / 132.0 | 68.28 / 37.79 / 217 / 121.9 |
| 4 | invalidate | 16 MiB | 69.83 / 41.79 / 250 / 119.6 | 72.72 / 46.40 / 501 / 132.2 | 68.28 / 37.79 / 203 / 120.1 |
| 13 | invalidate | 256 KiB | 82.45 / 84.88 / 672 / 121.0 | 82.82 / 86.39 / 609 / 132.3 | 78.50 / 89.30 / 562 / 136.0 |
| 13 | invalidate | 1 MiB | 77.30 / 70.90 / 657 / 158.3 | 77.34 / 72.48 / 672 / 170.4 | 75.62 / 71.10 / 547 / 154.1 |
| 13 | invalidate | 4 MiB | 72.01 / 55.67 / 797 / 232.7 | 72.34 / 56.52 / 1031 / 230.2 | 72.25 / 58.77 / 547 / 217.3 |
| 13 | invalidate | 16 MiB | 76.28 / 75.15 / 547 / 232.3 | 68.89 / 46.39 / 1281 / 311.8 | 69.47 / 49.59 / 641 / 289.4 |

All policies recorded zero full-budget oversize rejections on the fresh windows. The S3-FIFO small queue rejected 10 read fills and one write at 256 KiB on cluster 4. It rejected 585 fills and 1,594 writes at 256 KiB and 49 fills and 124 writes at 1 MiB on cluster 13. The other fresh cells recorded zero small-queue rejections. Cluster 13's 4 MiB byte miss regression occurred with zero small-queue rejections.

### Failed criteria

| Cluster and capacity | Control | Frozen check | Observed change for S3-FIFO |
|---|---|---|---|
| 4, 256 KiB | W-TinyLFU | CPU | +77 ms, allowance 50 ms |
| 13, 256 KiB | W-TinyLFU | Byte misses, RSS | +3.83 to +4.55 points across seeds and +15.0 MiB median peak RSS |
| 13, 256 KiB | Adaptive | Byte misses | +2.31 to +4.11 points |
| 13, 1 MiB | W-TinyLFU | Target byte misses | −0.33 to +0.54 points, required at least a 2-point reduction |
| 13, 1 MiB | Adaptive | Target byte misses | −1.62 to −0.88 points |
| 13, 4 MiB | W-TinyLFU | Byte misses | +2.74 to +3.85 points |
| 13, 4 MiB | Adaptive | Byte misses | +1.76 to +2.76 points |
| 13, 16 MiB | W-TinyLFU | CPU, RSS | +94 ms and +57.1 MiB median peak RSS |
| 13, 16 MiB | Adaptive | Read and byte misses | +0.54 to +0.73 read points and +1.49 to +3.68 byte points |

Node S3-FIFO provides an established-policy reference for L1 miss, CPU and memory tradeoffs. The innovation and differentiation assessment is **4/10**. A distinct policy experiment needs a proposal reviewed against prior art, fresh public traffic and fixed criteria. A candidate that passes the replay needs matched application tests for p99, CPU, cgroup memory, freshness and recovery. [Repeat-admission no-go](2026-11-19-public-trace-l1.md) · [Application harness](../compare/README.md)

## Reproduction and artifacts

Node `v24.22.1` ran on Windows x64 on an AMD Ryzen 5 5500U. The 108 development trials and 72 evaluation trials completed with matching denominators. S3-FIFO reproduced the miss counts and queue counters across seeds. The 72 W-TinyLFU and adaptive development trials reproduced their earlier read, miss, byte and full-budget rejection counts. The code and criteria were frozen at `2026-11-18T23:39:05.866Z`. Freeze SHA-256 `29fdf55edff6687ea9c080c7a9e0954b11a55b32e349399bbac9d7d9d955f224`.

| Fresh sample | SHA-256 | Projection SHA-256 |
|---|---|---|
| Twitter cluster 4 | `7b27bf8558fa83d50df8905b578031c08ff8a86e7c518001553e324fb03d065d` | `ce7daaa8853233af2c75d156e957e6a37299626743255e170f6f10ad244114a5` |
| Twitter cluster 13 | `135e235f2660cdbbaa3c7183efc6a41a24a7e85a5ae77837423512e80152c5d8` | `eb5114757162c215f12455031136e5967dcce2620bb42ab691c7ee31072c55b1` |

Each local directory contains the normalized input, a protocol snapshot, every worker's raw counts and the aggregated report. The evaluation report includes every paired delta and check result. [Development results](../results/public-trace/l1/36b028ba-5718-488e-87ad-0e9d2c8c1341/report.json) · [Freeze record](../results/public-trace/l1/36b028ba-5718-488e-87ad-0e9d2c8c1341/freeze.json) · [Fresh evaluation results](../results/public-trace/l1/08d85272-deaa-4f79-960e-1dfee70a9518/report.json)

The evaluation windows are now diagnostic data. The local [frozen source archive](../results/public-trace/l1/s3fifo-frozen-sources.tar.gz) preserves the files hashed before that replay. Its SHA-256 is `c7be2eea751a70d76bc07a49df5b2deb8ff7f5c2e1d92be1f265902c7f8ddd3c`.
