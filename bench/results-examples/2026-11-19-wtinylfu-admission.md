# TriCache W-TinyLFU admission diagnosis — 2026-11-19

At a 2,000-entry ceiling, raising the packed-byte budget from 4 MiB to 16 MiB increased cluster 13 byte misses from **55.67% to 75.15%**. The replays exercised two different paths. At 4 MiB, every seed applied shared eviction for byte pressure about 3,000 times and never reached the full-main frequency gate. At 16 MiB, every seed reached 2,000 entries below the byte ceiling and applied the frequency gate 32,409 times. It rejected 30,593 candidates. The opt-in diagnostics reproduce the original read counts, byte counts and high-water marks exactly.

**Conservative sketch updates are no-go under the frozen screen.** They improved the diagnostic trace but the primary fresh window did not reach the entry ceiling. The entry-bound comparison on fresh cluster 34 improved on unchanged W-TinyLFU and failed the read-miss guard against S3-FIFO at both capacities.

## Minimal reproducer

The test uses four entries, with a one-entry TinyLFU window, and 40-byte Buffers that pack to 42 bytes. Warmup writes key `1` four times, then writes `2` and `3`. Measurement writes `4` and `5`, then reads `4` four times. Key `1` is never read.

| Packed budget | Peak entries | Byte-pressure calls | Full-main comparisons | Rejections | Read misses |
|---|---:|---:|---:|---:|---:|
| 126 B | 3 | 1 | 0 | 0 | 0 / 4 |
| 504 B | 4 | 0 | 2 | 2 | 1 / 4 |

The extra bytes let main fill by entry count. On arrival of `5`, the gate leaves `5` in the window, compares the displaced window entry `4` with the oldest probation victim `1`, and retains `1`. That leaves a miss on the first read of `4`. In the diagnostic that always admits against the same eligible victim, all four reads hit at 504 bytes. This illustrates one reproducible regime switch rather than a general monotonicity requirement for cache policies.

## Which accesses earn credit

- At 16 MiB the shipped sketch received **28,311 explicit writes, 4,153 read-miss fills and 483 sampled resident hits** during measurement. Explicit writes contributed 85.9% of updates; read-miss fills earn credit because they call `set`. A resident read increments the sketch only when its entry's tenure hit counter reaches a multiple of four. No decay occurred during warmup and measurement.
- Of the 30,593 rejections, **23,035** retained a victim with no positive read anywhere in the window. Those events involved **852** distinct victims. None had received a second write at the time of the comparison, and every estimate exceeded its exact credits. **2,709** of the rejected candidates appeared in a later positive read. These are admission events; a key can occur thousands of times. The fixture establishes that repeat writes can cause this behavior. In cluster 13, the observed incumbents that were never read were held largely by inflated estimates rather than their own repeat writes.
- The estimates frequently reflect other keys. Victim `9595` received one write and zero reads yet reached an estimated frequency of **87** and blocked 2,232 candidates. On the same candidate/victim pairs, the original strict comparison disagreed with collision-free counts **4,965** times. The largest blocker, key `1979`, had one write and one sampled hit at its maximum estimate of 57. It blocked 4,470 candidates. This is evidence of collision-amplified write traffic, not evidence that those two incumbents were frequently overwritten.

| Cluster 13, 16 MiB / 2,000 entries | Read misses | Byte misses | Frequency rejections |
|---|---:|---:|---:|
| Unchanged | 76.28% | 75.15% | 30,593 |
| Admit against the same selected victim | 67.45% | 42.62% | 0 |
| Omit explicit-write credits from the gate estimate | 75.31% | 72.39% | 30,182 |
| Use exact counts of the same update events at the gate | 73.40% | 64.87% | 30,318 |

These ablations kept both ceilings. The same-victim bypass differs from replacing the full gate with shared eviction. Removing write credits alone left most of the byte-miss regression, and eliminating estimation errors alone left a gap versus the bypass. The gates consume different resident histories after decisions diverge, so the ablation effects do not add. The diagnostics test how the cache behaves; their instrumentation is excluded from CPU and memory comparisons.

## Focused correction

Conservative updates increment only the rows tied for the current minimum on a key's existing sketch update. They keep the counters, hashes, aging and update sources, and leave the size and priority limits and gate itself intact. This established change targets the observed collision inflation under write load. The comparison uses unchanged W-TinyLFU and benchmark-only S3-FIFO. [Frozen Node screen and prior art](../public-trace/ADMISSION.md)

In the instrumented 16 MiB replay, conservative updates reduced rejections from 30,593 to 18,500 and byte misses to 50.59%. The instrumentation also confirmed shared eviction responds to the change at 4 MiB, even though the frequency gate never runs there.

## Node comparison

Each cell shows median **read misses (%) / byte misses (%) / CPU (ms) / sampled peak RSS (MiB)** over three seeds. The three modes use the same payloads, codec and hard capacity limits. CPU measures the replay loop and RSS includes the parsed trace and Node runtime. No full-budget or S3-FIFO small-queue rejections occurred in these 54 trials.

| Cluster and use | Capacity | Unchanged W-TinyLFU | S3-FIFO | Conservative updates |
|---|---|---:|---:|---:|
| 13, diagnostic | 4 MiB | 72.01 / 55.67 / 1095 / 239.2 | 72.25 / 58.77 / 688 / 217.2 | 69.19 / 48.35 / 1188 / 181.0 |
| 13, diagnostic | 16 MiB | 76.28 / 75.15 / 672 / 238.3 | 69.47 / 49.59 / 719 / 294.9 | 69.04 / 50.59 / 938 / 298.1 |
| 34, fresh | 4 MiB | 70.10 / 71.97 / 938 / 198.0 | 68.15 / 70.27 / 829 / 198.7 | 68.78 / 70.78 / 1031 / 209.6 |
| 34, fresh | 16 MiB | 70.10 / 71.97 / 859 / 198.0 | 68.15 / 70.27 / 859 / 203.3 | 68.78 / 70.78 / 813 / 209.0 |
| 49, fresh | 4 MiB | 99.21 / 99.03 / 5890 / 182.2 | 99.55 / 99.46 / 5406 / 193.7 | 99.16 / 98.98 / 5766 / 184.5 |
| 49, fresh, primary | 16 MiB | 94.60 / 93.48 / 5999 / 267.2 | 97.76 / 97.38 / 4704 / 227.8 | 94.48 / 93.48 / 4953 / 220.0 |

- **Diagnostic cluster 13:** At 16 MiB, the correction traded 24.56 fewer byte-miss points for 39.6% more CPU and 59.8 MiB higher sampled peak RSS versus unchanged W-TinyLFU. S3-FIFO missed one percentage point less by bytes. At 4 MiB the correction used 500 ms more CPU than S3-FIFO.
- **Fresh cluster 34:** The stock cache reached 2,000 entries while using less than 0.8 MiB of packed space. At both byte ceilings, conservative updates lowered byte misses by 1.19 points versus unchanged W-TinyLFU, but added 0.62 read-miss points versus S3-FIFO, above the allowed 0.5. At 4 MiB, CPU also rose by 202 ms versus S3-FIFO, above the 82.9 ms allowance. Every fresh RSS check passed.
- **Fresh cluster 49:** At 16 MiB, unchanged W-TinyLFU peaked at 716–721 entries and reached the byte ceiling. There were zero full-main rejections. Conservative updates improved CPU and RSS versus unchanged W-TinyLFU, but byte-miss changes across seeds ranged from −0.07 to +0.13 points, short of the required two-point reduction. This window could not test the targeted entry-bound failure. The correction beat S3-FIFO on misses at that cell while using 249 ms more CPU, within the frozen allowance.

Keep S3-FIFO and the sketch correction benchmark-only. Cluster 13 establishes a mechanism, and the fresh comparison leaves the correction unvalidated for write-heavy traffic where the entry ceiling binds. A later evaluation needs a fresh entry-bound write-heavy workload; check eligibility on a separate calibration interval with the unchanged cache before freezing the final windows. Keep both controls and require a full-service CPU, p99, cgroup memory and correctness screen before any production change.

## Artifacts

Node `v24.22.1` on Windows x64, AMD Ryzen 5 5500U. Eighteen development and 36 fresh trials completed with matched denominators and valid ceilings. The freeze was recorded at `2026-11-19T00:17:55.004Z`, SHA-256 `2062377444b36f730efeeb330b5b59dae7036fb61eade163bd08b56688a42da4`. It records the protocol, code hashes and development report digest. A checkout without the historical run can run development and pass its `report.json` path to `pnpm bench:public-trace:admission`.

- [Raw diagnostic counts](../results/public-trace/admission-probe-ed72b1e9-95e0-4dee-8fa6-b633b525fdf0/report.json)
- [Development trials](../results/public-trace/l1/13d1b0be-1f0d-4b23-a03b-3b6f7f905205/report.json) · [Freeze record](../results/public-trace/l1/13d1b0be-1f0d-4b23-a03b-3b6f7f905205/freeze.json)
- [Fresh trials and every paired delta](../results/public-trace/l1/a671ab42-5b69-4d9c-a4bd-a224926b50c9/report.json)
- [Frozen source archive](../results/public-trace/l1/admission-correction-frozen-sources.tar.gz), SHA-256 `191f135e685b1f3cc12b44206ec8867492acd796c888bc6c53e26cfcf28aceaf`
