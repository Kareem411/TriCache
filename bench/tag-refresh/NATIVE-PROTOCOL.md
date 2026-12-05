# Native auto-pipelined Redis confirmation

Use the fixed matrix, sample sizes, mode order and acceptance thresholds in [the final injected-driver protocol](PROTOCOL.md). Keep the same compiled control and candidate used in passing run `9e2524e7-6a95-4511-b389-63faffae773c`. The worker now supplies `redisHost` and `redisPort` to CacheService so its built-in ioredis factory enables auto-pipelining. A separate observer connection only primes tag metadata and reads command statistics outside the measurement loop. The two connections and their memory costs are the same for both implementations.

This confirmation checks whether the benefit persists with the library's normal client factory, where baseline network writes are already batched. No cache source, workload, sample size, gate or resource threshold changes. The zero-TTL and distinct-tag modes must still perform 12,800 GETs per trial, and cached-tags must perform none. Shared-refresh must perform 12,800 in the control and 200 in the candidate.

Freeze the driver mode, runner/worker hashes and compiled implementation hashes before workers start. Preserve every mode and trial. Do not pool these with the injected-driver results.

```sh
node bench/tag-refresh/run.mjs --control /path/to/control/dist/index.js --candidate /path/to/candidate/dist/index.js --native-driver
```
