# M5 local comparison record — December 4, 2026

**The local synthetic screen passed: 66 eligible trials and 39,600 measured requests, with zero request, freshness or cleanup errors. Complete M5 acceptance remains pending service-owner staging and the independent M4 operator gate.** The rating remains **7/10**. No elective optimization or performance-superiority claim is accepted by this result.

## Protocol, provenance and scope

The [protocol](./production-benchmark-protocol.md) was recorded before measurement. The controller ran 21 serial comparison invocations: three deterministic seeds, four 2 KiB profiles, separate pressure/churn tests at 32 KiB, and a separate strict-policy matrix. The starting/default, changed/default and LRU/Redis control used counterbalanced candidate order and identical paired trace hashes. Every requested trial was retained and eligible.

The starting library is the accepted M0 snapshot, source fingerprint `cbc9366b7b3d58042a88f20d592c288d7a04d3f1d505342552fc1d1448f87ea0`. The changed library and common harness come from the final validated snapshot, source fingerprint `dcad96e795fa934d72803659b18731d2393a4130dbd3b44aef9701dd7b94dc05`. Original frozen snapshots were read and verified; measurements used isolated copies with independent compiled-library and common-harness identities. Both default configurations disable library backplanes, SWR, compression and encryption for the matched healthy contract. The simpler control is the existing disclosed benchmark-owned `lru-cache`/Redis composition with singleflight, absolute expiry and mutation fences.

Each trial offered 600 requests at 100/s, concurrency eight, a 128 KiB L1 byte target, at most 64 requested entries, 96 MiB V8 old-space and a 192 MiB/one-CPU application container. Redis has 128 MiB/one CPU. Actual effective entry limits, container quotas, Node/package/image versions and all per-request samples are retained. Byte/entry targets are not equal retained-heap footprints. CPU below is application-process CPU over the measured interval; memory is total application-container cgroup usage. Controller CPU/backlog, Redis commands/bytes and physical origin attempts have separate fields in the raw data. Unrelated host services were uncontrolled.

The strict configuration uses the changed library, Streams, a 500 ms consumer-progress deadline and a shared eight-slot physical origin limiter, including direct authoritative writes. Its stronger contract is reported separately. It ran in separate serial windows, so lower observed p99/CPU does not establish a causal policy speedup. Healthy single-replica measurements do not establish fleet failure behavior; the separate frozen-artifact [M3 rehearsal](./m3-validation.md#frozen-artifact-repetition) supplies that local evidence.

## Matched default-availability results

Every cell below is the median of three trials. Scheduled p99 includes dispatch backlog. Origin attempts include physical reads and writes and exclude setup/warm-up. Redis command totals exclude measurement INFO; retained wire-byte totals include instrumentation.

| Payload | Profile | Variant | Scheduled p99 ms | Service p99 ms | Backlog p99 ms | App CPU ms | Peak cgroup MiB | Origin attempts | Redis commands |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 KiB | Hot | Starting | 17.45 | 6.73 | 13.33 | 731.89 | 59.44 | 0 | 0 |
| 2 KiB | Hot | Changed | 17.53 | 6.09 | 13.29 | 882.54 | 59.87 | 0 | 0 |
| 2 KiB | Hot | LRU/Redis | 16.84 | 5.74 | 13.12 | 826.70 | 58.01 | 0 | 0 |
| 2 KiB | Pressure | Starting | 19.86 | 10.42 | 13.72 | 1,019.46 | 61.08 | 0 | 558 |
| 2 KiB | Pressure | Changed | 18.01 | 7.30 | 13.29 | 995.18 | 61.57 | 0 | 558 |
| 2 KiB | Pressure | LRU/Redis | 17.12 | 5.75 | 13.00 | 853.10 | 58.52 | 0 | 209 |
| 2 KiB | Churn | Starting | 24.29 | 14.80 | 14.58 | 951.95 | 61.58 | 53 | 638 |
| 2 KiB | Churn | Changed | 26.28 | 17.41 | 14.83 | 1,130.76 | 60.94 | 53 | 641 |
| 2 KiB | Churn | LRU/Redis | 24.05 | 17.53 | 14.62 | 1,133.46 | 58.00 | 53 | 252 |
| 2 KiB | Cold | Starting | 30.15 | 23.45 | 14.33 | 1,183.49 | 59.59 | 136 | 700 |
| 2 KiB | Cold | Changed | 29.50 | 19.83 | 14.13 | 1,122.37 | 60.47 | 136 | 700 |
| 2 KiB | Cold | LRU/Redis | 32.69 | 24.35 | 14.09 | 1,234.88 | 58.52 | 136 | 361 |
| 32 KiB | Pressure | Starting | 20.09 | 8.14 | 14.62 | 1,271.31 | 62.60 | 0 | 843 |
| 32 KiB | Pressure | Changed | 19.54 | 8.81 | 14.03 | 1,188.17 | 62.87 | 0 | 870 |
| 32 KiB | Pressure | LRU/Redis | 17.30 | 5.51 | 12.68 | 896.36 | 58.50 | 0 | 346 |
| 32 KiB | Churn | Starting | 24.00 | 16.73 | 14.71 | 1,263.72 | 61.75 | 56 | 866 |
| 32 KiB | Churn | Changed | 22.99 | 16.31 | 12.88 | 1,226.88 | 62.38 | 56 | 857 |
| 32 KiB | Churn | LRU/Redis | 23.01 | 16.23 | 13.02 | 977.14 | 58.28 | 56 | 380 |

The result is mixed. The simpler control used fewer Redis commands and less container memory in these conditions. Changed/default regressed median 2 KiB churn p99 and CPU against the starting candidate, while other medians improved or remained close. The starting hot p99 range was 16.89–67.42 ms; that outlier remains in the retained eligible trials. Three repetitions and these ranges do not establish statistical significance, general speed superiority or production ROI. No performance optimization was adopted or gate relaxed.

## Separate strict-policy costs

| 2 KiB profile | Scheduled p99 ms | Service p99 ms | Backlog p99 ms | App CPU ms | Peak cgroup MiB | Origin attempts | Redis commands |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Hot | 16.60 | 4.26 | 13.11 | 791.09 | 60.41 | 0 | 416 |
| Pressure | 17.28 | 5.59 | 13.22 | 958.97 | 61.10 | 0 | 1,051 |
| Churn | 22.39 | 15.00 | 13.44 | 1,148.69 | 62.06 | 53 | 1,293 |
| Cold | 29.26 | 19.63 | 14.10 | 1,376.00 | 60.55 | 136 | 1,227 |

Consumer-progress protection has an observable Redis cost even with all hot reads served locally: 416 median commands versus zero in the compatibility hot run. Median hot Redis wire bytes were 157,620 in strict mode and 6,882 in changed/default. Those figures describe different supported contracts; the simpler control does not implement the strict fleet-consumer policy. Do not pool these rows or infer acceleration from timing differences between their separate execution windows.

Across all 66 trials, request errors, capacity rejections, timeouts, other transport errors, wrong values, stale versions and expired values were all **zero**. Overload rejection, invalidation loss, shutdown and cold recovery are exercised separately in M3 rather than inferred from a healthy workload with no excess requests.

## Retained artifacts and acceptance

Raw JSON, per-request samples, measurement boundaries, Redis counters/bytes, resource samples, image identities, all trials and the generated report are at `C:/Users/zadka/AppData/Local/Temp/opencode/tricache-production-comparison-20261204-01/`. The raw `report.json` SHA-256 is `a3bbc32269a3cc4c8f0e82be13eeb63f4687bec0f815dbc538d095fb55bf82e9`. The controller SHA-256 is `364b367224a7596dd1e8375c77277ba646e8d6eaa37b861b14fdc197a7b2d525`. All owned images/containers/networks were cleaned according to their recorded assertions; pre-existing images were preserved.

The repository summary is `bench/results-examples/2026-12-04-production-followup.json` with its adjacent narrative. It records all candidate identities, median/range/resource figures, the fresh M3 and startup supervision evidence, and the explicitly pending external gates. Working runtime and test assets were hash-checked against the accepted candidate after measurement; reporting-only additions are outside that source fingerprint.

To reproduce, use `scripts/run-production-comparison.mjs` with `--baseline` and `--candidate` pointing to complete passing validation manifests, `--m3` to a passing local rehearsal report, `--observability` to its passing checker report, and `--output` to a fresh external directory. The controller verifies original source/build hashes, makes isolated measurement workspaces, checks paired trace identities and retains failures. It does not invent independent approval.

The local screen is complete. Formal M5 acceptance still requires complete M3/M4 staging and independent operational gates and the real service's absolute budgets. M6 additionally needs the participating owner's baseline, agreed benefit/stop thresholds, approved data, observation window and actual staging rollback. None of those outcomes can be inferred from this synthetic report.
