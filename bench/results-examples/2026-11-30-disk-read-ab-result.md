# Disk-read decision: retain synchronous spill reads

The async request path failed the [predeclared decision rule](./2026-11-30-disk-read-ab-protocol.md). With the production watchdog enabled, async improved service p99 in **1 of 6** pairs (required: at least 5). The median paired async/sync service-p99 ratio was **1.79** (required: at most 0.90); the median CPU ratio was **1.13** (ceiling: 1.10). The conditional 32 KiB follow-up was therefore unnecessary.

All 24 trials were eligible. Each pair used the same trace, with 2,000 scheduled requests at 500/s, 2 KiB values, and tmpfs spill. The table gives **service p99 in milliseconds**; columns for the two watchdog conditions are separate experiments.

| Seed | Sync, on | Async, on | Async/sync | Sync, off | Async, off | Async/sync |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 3735928559 | 45.85 | 115.06 | 2.51 | 58.07 | 117.76 | 2.03 |
| 3735928560 | 75.16 | 128.91 | 1.72 | 120.80 | 209.43 | 1.73 |
| 3735928561 | 61.18 | 113.78 | 1.86 | 98.14 | 102.00 | 1.04 |
| 3735928562 | 77.50 | 68.34 | 0.88 | 110.87 | 168.45 | 1.52 |
| 3735928563 | 29.39 | 43.46 | 1.48 | 78.39 | 90.28 | 1.15 |
| 3735928564 | 22.87 | 73.15 | 3.20 | 49.09 | 45.44 | 0.93 |

Each cell below is the median **[min–max]** over six trials. Disk hits and diverted checks are after-minus-before counters for the measured interval, excluding warmup.

| Metric | Sync, on | Async, on | Sync, off | Async, off |
| --- | ---: | ---: | ---: | ---: |
| Scheduled p99 (ms) | 83 [26–162] | 121 [50–844] | 185 [70–904] | 260 [50–4522] |
| Dispatch backlog p99 (ms) | 50 [7–118] | 68 [12–769] | 149 [30–864] | 200 [16–4454] |
| App CPU (s) | 3.60 [3.05–4.18] | 3.82 [3.40–4.92] | 3.71 [3.03–5.54] | 4.05 [3.19–8.72] |
| Peak cgroup memory (MiB) | 79.1 [78.7–80.9] | 79.1 [78.6–80.8] | 79.5 [79.0–80.4] | 79.0 [77.6–79.6] |
| Redis commands excluding INFO | 154.5 [72–525] | 553.5 [177–1206] | 331.5 [99–693] | 370.5 [78–459] |
| Disk hits | 571.5 [455–618] | 438.5 [235–509] | 514.5 [376–592] | 484 [458–603] |
| Checks diverted from disk | 0 [0–0] | 142.5 [0–378] | 0 [0–0] | 0 [0–0] |

With the watchdog disabled there were no diversions and async still won only one pair. Diversion alone does not explain the difference. Backlog varied widely; absolute latencies from this host are unsuitable as deployment targets. The result selects a path for this candidate, not a ranking against other libraries or a prediction for physical SSD storage.

Local raw reports, measurements and logs: `bench/results/disk-read-ab-20261130/`. Campaign manifest SHA-256: `e9cd1615f5e90cfb68aa9a844a7cb98207f3ed23fbf1e99523a46242e28055d9`. All 24 report hashes were checked against the manifest. Frozen compiled/adapter fingerprints: sync `c5bf8b58a01b53031fb811d8b624ca77ea4a592c2ed69c550ec8a7452d691b21`, async `595e89363b02b19c4a77e25cc187d66a9c1a7e63f60ac217ec629c0d4e4091a9`. The per-trial reports identify the images, trace hashes and limits.
