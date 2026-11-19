# Public trace policy screen

This protocol compares four cache policies on two bounded windows of historical Twitter production traffic. It measures the reads and bytes missed by each policy under the assumptions below.

## Inputs and fixed evaluation matrix

Download the two publisher-provided CSV samples. Each contains one million rows. They total about 138 MB, and the runner verifies their lengths and SHA-256 hashes before replay. See the [Twitter cache-trace dataset](https://github.com/twitter/cache-trace/tree/1c503676d6972d4394a360e09162149a6c00f516), its [CC BY 4.0 license](https://creativecommons.org/licenses/by/4.0/), and the [OSDI 2020 workload analysis](https://www.usenix.org/conference/osdi20/presentation/yang).

| Cluster | Selection rationale | Warmup (seconds) | Measurement (seconds) |
|---|---|---|---|
| 52 | Publisher's admission and miss-ratio example with conditional writes and deletes | `[0, 5)` | `[5, 15)` |
| 37 | Publisher's write-heavy example with short and varied TTLs | `[0, 30)` | `[30, 90)` |

Run LRU, W-TinyLFU, SIEVE and S3-FIFO with upstream policy parameters at 256 KiB, 1 MiB, 4 MiB and 16 MiB. Each cell starts cold and receives the same warmup and measured events for its projection. Cells run serially in network-disabled Linux containers with one CPU, 1536 MiB of memory, no extra swap and a 30-second simulator time limit. Capacity charges recorded key and value sizes. Simulator metadata, ghost queues and admission sketches are outside this budget. The report counts positive-value reads above the total budget and above W-TinyLFU's 1% entrance limit. It also counts those at or above S3-FIFO's 10% small-queue limit, where normal insertion is blocked.

The primary metric is missed reads divided by measured reads. Byte miss ratio weights those same reads by recorded key plus value bytes. Report the miss ratio among positive-value reads as well, to show the effect of zero-size observations. Compare each policy with LRU at the same capacity and projection, including regressions. Report each workload's results and the share of reads for keys absent from its warmup.

Reserve cluster 52's `[40, 45)` warmup and `[45, 55)` measurement and cluster 37's `[240, 270)` warmup and `[270, 330)` measurement for final evaluation. Establish any candidate and its numeric acceptance thresholds on development data before replaying the reserved intervals.

## Replay model

- Read the published CSV columns for timestamp, anonymized key, key bytes, value bytes, anonymized client ID, operation and TTL seconds. Keep equal-second file order and sort by timestamp within each selected window. Record the number of timestamp regressions in the input order for that window. Each window models one shared cache across client IDs.
- Use dense numeric IDs within each window. Positive-value `get` and `gets` look up the object and attempt to populate on a miss through each policy. Treat zero-size reads as observed negative reads that count as misses, remove any modeled copy and bypass insertion and admission updates. Zero can also represent an empty value. The byte denominator still counts each zero-value read's key bytes.
- Treat positive-size `set` as a successful overwrite and apply each observed `delete` to every policy. Overwrites remove any prior copy and attempt insertion via the same policy API as a read miss. Writes affect cache state but are excluded from read metrics. The primary cluster 52 projection invalidates on conditional writes with unknown outcomes. The sensitivity projection assumes positive-size `add`, `replace`, and `cas` succeed as overwrites. Both projections invalidate on append, prepend and counters because final sizes are unknown. Cluster 37 contains `get` and `set`, so the projections coincide there.
- Apply known write deadlines as explicit removals before any request at the same second. A write's zero TTL is treated as having no deadline. A read's zero TTL supplies no new expiry information. Reads with no usable write history can populate with unknown expiry, modeled without a deadline. A changed positive read size removes the old copy and discards the old deadline. Order and expiry have one-second resolution.
- The source provides request metadata. Cold initialization, successful writes and read-miss fills are replay assumptions. The measured windows cover seconds of workload history, so the number of reads absent from warmup reflects both working-set changes and the length of the preceding warmup. Days of expiry history, application costs and cache topology are outside the replay.

## Simulator build

The driver uses libCacheSim's policy APIs for admissions and evictions. The TypeScript projection handles expiry via explicit removals, with native TTL handling disabled so all four policies receive the same expiry events. The build applies a local patch that decrements SLRU segment counts on explicit removal and clears W-TinyLFU's full flag when a removal empties its main cache. The build checks both paths with synthetic requests. Before collecting rates, the runner checks exact hit, miss and byte counts on a synthetic replay under all four policies. [Pinned source](https://github.com/1a1a11a/libCacheSim/commit/4b66d9779f93ca9a9ead72b484fdaf754cbfd809) · [Local patch](adapter/libcachesim-removals.patch)

The 16 MiB W-TinyLFU cells timed out at the initial 512 MiB simulator limit. The pinned implementation sizes its frequency sketch from cache capacity in bytes, allocating roughly 910 MiB of counters at 16 MiB. The simulator limit was raised uniformly to 1536 MiB before rerunning the full matrix with the same windows, capacities, policy parameters and metrics.

## Reproduce

From the repository root, install the locked dependencies and download the samples. On PowerShell, use `New-Item -ItemType Directory -Force bench/results/public-trace/data` for the directory and `curl.exe` for the downloads.

```sh
pnpm install --frozen-lockfile
mkdir -p bench/results/public-trace/data
curl -fSL --max-filesize 44110178 https://raw.githubusercontent.com/twitter/cache-trace/1c503676d6972d4394a360e09162149a6c00f516/samples/2020Mar/cluster052 -o bench/results/public-trace/data/twitter-cluster052.csv
curl -fSL --max-filesize 94140219 https://raw.githubusercontent.com/twitter/cache-trace/1c503676d6972d4394a360e09162149a6c00f516/samples/2020Mar/cluster037 -o bench/results/public-trace/data/twitter-cluster037.csv
pnpm bench:public-trace
```

Use Docker with Linux containers. The base image and libCacheSim revision are pinned. Linux package versions can vary on rebuild. `--skip-build` reuses an image with the same recipe label. Runs retain the protocol snapshot, image ID, normalized CSVs and hashes, exact counts, cell errors and raw simulator outputs under the Git-ignored `bench/results/public-trace/<run-id>/`. The runner works directly from the checkout after installing dependencies.
