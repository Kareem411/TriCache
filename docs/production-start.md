# A production starting point

Start with the existing `microservice` preset and explicit operating budgets. This example chooses RAM + Redis so spill can be evaluated separately; the package's disk and compression defaults are unchanged.

```typescript
import { CacheService } from 'tricache';

const cache = CacheService.preset('microservice', {
  namespace: 'catalog:node',
  strictSingleton: true,
  disableDisk: true,
  redisHost: process.env.REDIS_HOST,
  redisTls: true,
  encryptionKey: process.env.CACHE_ENCRYPTION_KEY,
  strictKeyValidation: true,
  allowLegacyPlaintextRead: false,
  l1MaxEntries: 10_000,
  l1MaxBytes: 32 * 1024 * 1024,
  categoryLimits: { default: { maxEntries: 10_000, maxSizeBytes: 32 * 1024 * 1024 } },
  maxConcurrentFetches: 64,
  maxBackgroundRefreshes: 8,
  workerMaxPendingTasks: 32,
  workerMaxPendingBytes: 16 * 1024 * 1024,
});
await cache.ready();
```

These budgets are a starting configuration, not sizing guarantees. Packed-byte quotas are not retained-heap accounting. Adjust against measured container memory, payload size, origin capacity, and acceptable freshness. An absent encryption key means encryption is not configured; applications requiring encryption must validate that their secret is present before constructing the cache. Use Redis TLS and authentication appropriate to your deployment. Keep Node and Edge namespaces distinct.

## What happens under pressure or failure?

| Situation | Contract |
| --- | --- |
| Too many distinct origin calls | Existing count admission rejects excess work with `CacheCapacityError`; identical pending keys can still coalesce locally. |
| Background refresh saturation | Excess refresh work is skipped within the configured freshness horizon. |
| Worker task/input saturation | Worker dispatch rejects before posting. The new byte budget spans retiring workers during rotation. Cache operation error handling still follows each operation's existing policy. |
| Redis unavailable | Local cache behavior and circuit-breaker policy apply; publication success and peer delivery are distinct. |
| Strict singleton conflict | Explicit incompatible initialization throws; configure one owner and reuse the instance. |
| Invalid supplied encryption key | Construction throws. A missing key is distinct from an invalid supplied key. |
| `ready()` resolved | Initial setup attempts finished; inspect `health()` when degraded transport must fail readiness. |
| Shutdown | Stop admitting requests, await application work and configured snapshot flush, then await `destroy()`. Forced termination can interrupt I/O. |

For debugging, use the sanitized `cache.options`, `health()`, `metrics()` and tier/watchdog statistics. They are diagnostic views, not a complete secret-bearing reusable configuration. Do not print original options, keys, payloads, or credentials.

## Worker and Next stream byte budgets

`workerMaxPendingBytes` defaults to 64 MiB. It charges input/context buffers by byte length and strings by the larger of UTF-8 bytes and UTF-16 code-unit storage. It is admission accounting, not an RSS ceiling: caller-owned values, intermediate copies, worker outputs and decoder memory are additional.

Next handlers accept `maxStreamBytes` (16 MiB per stream), `maxPendingStreamBytes` (64 MiB aggregate buffered input), and `maxConcurrentStreams` (16). Aggregate admission is shared by handlers using the same `CacheService` instance; their aggregate settings must agree. Overflow cancels that input stream and skips caching. Reservations remain until the set operation finishes, including encoding and cache writes, and release on error. These controls do not cap caller-owned streams, encoded copies, returned response streams, or all process memory.

## Optional spill ownership

Use a private directory for each process **and cache instance**. The executable helper `createOwnedSpillDirectory(baseDirectory)` in `scripts/production-start.mjs` creates a unique directory rather than sharing one namespace path across workers. With spill explicitly enabled, pass its `diskCacheDir` to the cache. Stop admitting work before shutdown and remove the directory only after physical I/O is known to be idle. `destroy()` has a bounded drain and can return while late work is still settling; its completion alone is insufficient permission to delete the directory. When idle state cannot be established, leave it for offline cleanup after the owning process exits. The helper's cleanup is unconditional, so its caller must establish that condition. Never remove a directory that a running instance still owns.

This recipe does not retrofit an interprocess lock or crash-atomic file/index transaction into arbitrary shared directories. Local spill remains expendable cache data. Atomic rename does not promise fsync durability. Tmpfs consumes container memory; container overlay is not evidence of physical NVMe performance.

## Executable checks

After building, run `node scripts/check-production-start.mjs` for a local-mode smoke and wildcard-delete regression, and `node scripts/check-spill-crash.mjs` on a Node runtime with `node:sqlite` for a process-exit fault between rename and index insertion. A safe cold miss is acceptable in the crash probe; it is not a durability test.

The runnable `examples/production-service/` reference starts three separately limited applications, Redis and an authoritative HTTP origin. It uses opt-in [invalidation read protection](./invalidation-read-protection.md), one shared origin budget per process, separate read/control/metrics credentials and actual service telemetry. Run `node scripts/check-production-service.mjs` after the package build for its disposable Compose check, or follow the example's README for manual local use. Its synthetic origin and fixed local budgets are integration evidence, not deployment sizing or a completed pilot. Use the [operator exercise](./m4-operator-exercise.md) and [M3 protocol](./m3-rehearsal-protocol.md) for the remaining operational qualification.

For real remote adapters, see [Edge contracts](./integrations/edge.md) and [provider conformance](./provider-conformance.md). For adoption evaluation, use the [pilot runbook](./pilot-runbook.md).
