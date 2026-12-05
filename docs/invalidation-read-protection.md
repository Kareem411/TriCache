# Opt-in invalidation read protection (M1)

`rejectCachedReadsOnInvalidationLoss: true` makes the Redis invalidation consumer a prerequisite for cache reads. The default remains `false`, including its availability behavior during invalidation loss. A working data connection, `ping()`, or a closed Redis circuit does not establish consumer health.

```typescript
import { CacheService, CacheInvalidationUnavailableError } from 'tricache';

const cache = new CacheService({
  redisHost: '127.0.0.1',
  disableDisk: true,
  rejectCachedReadsOnInvalidationLoss: true,
  backplaneMaxStalenessMs: 5_000,
});
await cache.ready();
// CacheInvalidationUnavailableError is a routing signal for the caller.
// A bounded origin route is supplied separately by the application.
```

| Event / operation | Opt-in behavior | Recovery requirement |
| --- | --- | --- |
| Initial subscription | Reads reject with `CacheInvalidationUnavailableError` until subscription is acknowledged and a fresh challenge sent on the data connection returns through this instance's invalidation consumer. | Pub/Sub subscription acknowledgement plus challenge receipt; Streams initialization/replay plus challenge receipt after earlier entries have been applied. `ready()` completes its bounded initialization attempt; callers check health or handle the error if initialization failed. |
| Subscriber disconnect, reconnecting, end, or consumer error | Close the shared read gate immediately on the observed event. Invalidate pending challenges, fence existing reads/fills, and discard local entries and metadata. | A transport `ready` event alone cannot open the gate. |
| Silent invalidation loss | Close at `backplaneMaxStalenessMs` since the send time of the last acknowledged challenge. Use monotonic elapsed time. Check deadlines at every gate check as well as on the heartbeat timer, including after event-loop pauses. | A new, unexpired challenge must traverse the required consumer. Old, foreign, or delayed challenge messages cannot reopen reads. This is a detection bound after last proven progress, not immediate partition detection. |
| Pub/Sub reconnect | Keep reads closed while resubscribing; discard local entries, including writes made during the outage. | Acknowledged subscription and a new challenge received on that subscription. |
| Streams reconnect / replay | Keep reads closed while replaying from the last cursor. Apply all entries in a response before accepting its challenge. | Fresh challenge receipt after preceding replayed invalidations. Successful empty polls do not establish health. |
| Trimmed, deleted, empty, or reset stream | Fence local entries and reset the cursor when the saved cursor falls outside retained history, including empty history or a latest ID behind the cursor. | Replay from the reset cursor and receive a fresh challenge; no retained local snapshot/spill is trusted. |
| `get`, `wrap`, `peek`, `getIfFresh` | Check the same gate before using any tier and immediately before completion. Reject even a miss while closed; do not start the loader. | A read that spans a gate closure rejects even if recovery completes before that read settles. |
| `mget` / coalesced followers | Whole batch succeeds or rejects; no partial result escapes. Followers have their own gate epoch. | Disconnection during any cached hit, batch fill, or follower wait rejects the whole operation. |
| SWR, refresh-ahead, XFetch, stale-if-error | Stale returns use the same gate. Background results and stale extensions cannot commit across a gate closure. | Fresh work can start after recovery; already running origin work may drain but cannot refill the cache. |
| `values`, `entries`, `scan` | Check before each yield/callback, retaining the operation's starting epoch. | Values already handed to a caller cannot be recalled; no later value is handed out after closure, including closure caused by the callback itself. |
| `has`, `ttl`, `keys`, `touch` | Apply the same gate to cached existence/lifetime information. | Iteration checks each yield. |
| Disk, local/remote snapshots, warming, draining | Strict startup begins cold: skip snapshot hydration and invalidate existing spill. Recovery discards local state before reopening. Warming and draining use read epochs and commit fences. | No disk promotion, snapshot import, or queued spill may revive entries across closure/recovery. Compatibility snapshot/replay behavior is unchanged when the option is off. |
| Racing origin fills and cache writes | Reads/fills that cross closure reject and cannot commit later. Explicit writes retain their existing remote write policy; local writes made while closed are discarded before reopening. | Reuse mutation fences plus a separate read epoch so closing and reopening cannot validate an older operation. Already submitted remote commands cannot be recalled; this policy provides no distributed write ordering guarantee. |
| Shutdown | `destroy()` permanently closes the gate, cancels probes/timers/listeners, and fences pending reads/fills. | Late callbacks cannot reopen or repopulate a destroyed cache. New calls retain the existing destroyed-instance error. |
| Unsupported custom driver / configuration | Reject configuration, rather than disable the guarantee. Require active Redis and invalidation, a finite positive deadline, a distinct subscriber, removable lifecycle listeners, and the selected transport commands. | Custom drivers must forward disconnect/reconnecting/end/error and subscription completion faithfully. Streams require `xread`, `xrange`, `xrevrange`, and `xadd`; Pub/Sub requires subscription and publish support (including sharded commands when selected). |

The gate reports only fixed reason codes, wall-clock transition timestamps, monotonic time in the current state, the configured deadline, and rejection counts. It exposes no keys, values, channels, instance IDs, connection strings, credentials, or driver errors. `health().healthy` keeps its existing readiness semantics; inspect `details.invalidationReadProtection.active` or configure `failReadinessOnDegraded`.

`metrics().backplane` includes `readProtectionEnabled`, `readProtectionActive`, `readProtectionReason`, `readProtectionSince`, `readProtectionDurationMs`, and `readProtectionDeadlineMs`. `metrics().counters.invalidationReadRejections` counts rejected operations. Prometheus exports `backplane_read_protection_enabled`, `backplane_read_protection_active`, `backplane_read_protection_duration_seconds`, `backplane_read_protection_deadline_seconds`, and `invalidation_read_rejections_total` under the configured prefix. OpenTelemetry exports `tricache.invalidation.read.rejections`.

Strict disk reads additionally require a revision spilled by this instance during the current consumer epoch. The revision index retains at most 50,000 keys; forgetting an older revision produces a disk miss. This prevents old files surviving failed deletion or a wall-clock correction from becoming trusted after recovery.

This contract starts at an observed failure or elapsed detection deadline. It does not promise linearizability, immediate partition detection, delivery of every invalidation on a live transport, or fleet-wide ordering. Use an authoritative read route for data that needs those guarantees. [M2 passed local acceptance](./m2-validation.md) for the shared origin budget, and the instrumented [M3 local rehearsal](./m3-validation.md) passed December 4. The HTTP reference and automated telemetry checks are local integration evidence; staging, the independent operator exercise and complete M5/pilot acceptance remain pending. The production-fit rating remains **7/10**.
