# SmartMemoryCache S3-FIFO comparison

This benchmark compares S3-FIFO with TriCache W-TinyLFU and adaptive eviction. Each mode stores payloads in `SmartMemoryCache` using the default MessagePack codec. The workers run in Node.js with disk spill and Redis absent. All modes use the same synthetic Buffers, 2,000-entry ceiling and packed-byte ceilings of 256 KiB, 1 MiB, 4 MiB and 16 MiB. The L1 protocol describes the clock, write projections, TTL handling and measurement loop. [L1 replay protocol](L1.md)

The S3-FIFO wrapper chooses victims before calling `SmartMemoryCache.set` and disables proactive adaptive eviction in its backing store. It uses a small FIFO, a main FIFO and a key-only ghost FIFO with the 10% small target applied to both bytes and entries. New keys enter the small queue once the cache starts evicting. The main queue also takes ghost hits and accepts cold-fill inserts after the small queue reaches either target. Two resident read hits in the small queue qualify a key for promotion when the queue reaches it. The main queue gives an entry a second chance by moving it to the tail and decrementing its two-bit hit counter. Ghost metadata is capped at 90% of the entry ceiling and 90% of the byte budget, with the byte cap weighted by former packed sizes. The ghost weights govern metadata retention.

This variant follows the pinned libCacheSim small-queue size check. A packed object at or above the small byte target is counted as a small-queue rejection. The worker allocates and encodes those values once, as it does for a successful fill. Full-budget oversize values take the regular `SmartMemoryCache` rejection path. The implementation adds entry-count targets and accounts for MessagePack framing. The results describe these choices. [S3-FIFO paper](https://dl.acm.org/doi/10.1145/3600006.3613147) · [Pinned libCacheSim implementation](https://github.com/1a1a11a/libCacheSim/blob/4b66d9779f93ca9a9ead72b484fdaf754cbfd809/libCacheSim/cache/eviction/S3FIFO.c)

## Public workloads

Development uses the original cluster 52 and 37 development projections. The repeat-admission experiment consumed those clusters' previously reserved windows. This evaluation uses fresh Twitter workloads selected using published statistics. Cluster 4 is read-heavy with mixed TTLs. Cluster 13 is write-heavy with larger values. Their samples and Git blob IDs are pinned to Twitter's published commit. [Cluster statistics](https://github.com/twitter/cache-trace/blob/1c503676d6972d4394a360e09162149a6c00f516/stat/2020Mar.md) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)

| Cluster | Warmup seconds | Measured seconds | Write projection | Sample bytes | Git blob ID |
|---|---|---|---|---:|---|
| 4 | `[0, 10)` | `[10, 40)` | Invalidate conditional writes | 82,619,294 | `06b97548fe75570d09ac73ffa55e8161ae0985ce` |
| 13 | `[0, 10)` | `[10, 40)` | Invalidate conditional writes | 67,353,591 | `9a4f027552d4c1d623dff117c970e3266cd73cbf` |

## Evaluation criteria

Run the three existing L1 seeds with fresh processes per policy and the same order reversal on the middle seed. Report exact read and byte misses, the large admissible slice, full-budget and small-queue rejections, user and system CPU, sampled RSS, heap and external memory, and resident entry and packed-byte high-water marks. CPU includes cache calls, payload allocation, serialization and replay instrumentation. All policies charge MessagePack framing and the same hard limits. S3-FIFO's queue metadata counts toward process memory.

- At 1 MiB on cluster 13, require S3-FIFO to improve byte miss ratio by at least 2 percentage points against both controls in all three seeds.
- In every cell, the candidate can add at most 0.5 percentage points to read misses versus either control in any seed. The byte miss allowance outside the primary cell is 1 percentage point.
- In every cell, median CPU can rise by the greater of 10% or 50 ms, and median peak RSS by the greater of 10% or 8 MiB, versus either control. All trials must complete with correct hit sizes, denominators and capacity accounting.

Passing this screen would support evaluating an established policy in the HTTP, Redis and filesystem harness. That comparison needs p99 latency, CPU, cgroup memory, freshness and recovery under matched limits. A novel policy experiment starts with a proposal for protecting reusable bytes under write churn within a CPU budget. Review size-aware admission such as AdaptSize and existing FIFO admission and eviction designs. Use a separate public workload, freeze the design and comparison criteria before evaluation, and retain the current TriCache policy as a control. [AdaptSize](https://www.usenix.org/conference/nsdi17/technical-sessions/presentation/berger) · [Runtime harness](../compare/README.md)

## Reproduce

Install the locked dependencies and download the two original development samples. Add the fresh evaluation samples under the same directory. On PowerShell use `curl.exe`.

```sh
curl -fSL --max-filesize 82619294 https://raw.githubusercontent.com/twitter/cache-trace/1c503676d6972d4394a360e09162149a6c00f516/samples/2020Mar/cluster004 -o bench/results/public-trace/data/twitter-cluster004.csv
curl -fSL --max-filesize 67353591 https://raw.githubusercontent.com/twitter/cache-trace/1c503676d6972d4394a360e09162149a6c00f516/samples/2020Mar/cluster013 -o bench/results/public-trace/data/twitter-cluster013.csv
pnpm bench:public-trace:l1 --development --s3fifo
pnpm bench:public-trace:l1 --freeze bench/results/public-trace/l1/<development-id>/report.json
pnpm bench:public-trace:l1 --holdout bench/results/public-trace/l1/<development-id>/freeze.json
```

The freeze records the source hashes, protocol, Node version and development report. The holdout command checks the freeze before projecting clusters 4 and 13. Run directories retain the inputs' hashes, normalized projections, raw worker results, paired differences and all screen failures. [Original sample downloads](README.md)
