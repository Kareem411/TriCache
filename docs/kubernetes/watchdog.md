# Dynamic Tier Latency Watchdog

In multi-tenant cloud clusters, host disk controllers frequently suffer from "noisy-neighbor" throttling where disk read latency degrades from 0.02ms to 50ms+. Continuing to read from a stalled disk tier degrades application throughput.

---

## Asymmetric Redis Hysteresis

TriCache's `TierLatencyWatchdog` monitors real-time rolling p95 read latencies across both the disk tier and L2 Redis.

![Disk Latency Staging & Asymmetric Redis Hysteresis Flowchart](/docs/Disk_latency_staging_flowchart_20260910220302.jpeg)

::: details Latency Staging Architecture
```
Disk p95 >= 10ms + ratio ──────►  Stage 1 (25% Bypass)
Disk p95 >= 25ms + ratio ──────►  Stage 2 (75% Bypass)
Disk p95 >= 50ms         ──────►  Stage 3 (100% Bypass to Redis)
                                         │
                                         ▼
Redis p95 <= 10ms        ◄──────  Canary Cooldown (30s, jittered)
(Safe Hysteresis Recovery)
```
:::

## Graduated Bypass Stages

Under cloud multi-tenancy, disk latency degrades progressively rather than failing completely. A binary on/off switch causes severe load spikes on Redis. TriCache implements a **4-stage graduated shedding state machine**:

* **Stage 0 (0% Bypass)**: The watchdog permits disk checks. This also applies before enough observations exist, when Redis is disabled, or when Redis dampening prevents added diversion. Stage 0 alone does not prove disk health or a cache hit.
* **Stage 1 (Light Degradation — 25% Bypass)**: With the defaults, disk p95 must be at least $10\text{ms}$ and at least $1.5\times$ Redis p95. The watchdog probabilistically bypasses 25% of otherwise eligible disk checks.
* **Stage 2 (Moderate Degradation — 75% Bypass)**: Disk p95 must be at least $25\text{ms}$ and at least $2.25\times$ Redis p95. It bypasses 75% of otherwise eligible disk checks.
* **Stage 3 (Severe Stall — 100% Bypass)**: Disk p95 at or above $50\text{ms}$ bypasses disk checks until a jittered cooldown permits one canary. Disk I/O errors and slow writes also have a separate disk circuit breaker; an error alone is not a latency-watchdog Stage 3 transition.

The 32-sample ring buffers recalculate p95 every 32 observations; the default minimum is 16 samples per tier before diversion decisions. Redis p95 is floored at 0.1ms for ratio calculations. These are sampled controls, not an immediate per-request latency guarantee. The percentages govern disk permission checks, not a fixed share of all application requests; the normal read order still determines whether Redis was already checked.

```typescript
import { CacheService } from 'tricache';

const cache = new CacheService({
  diskLatencyWatchdog: true,
  diskLatencyBypassMinMs: 10,        // Stage 1 disk p95 floor
  diskLatencyBypassRatio: 1.5,       // Disk/Redis p95 ratio
  diskLatencyBypassCooldownMs: 30_000,
});
```

The standalone `TierLatencyWatchdog` constructor exposes `redisCutoffMs`, `redisRecoveryFloorMs`, and `minSamples`. `CacheService` does not accept a nested `watchdog` option and uses their defaults (15ms, 10ms, and 16).

---

## Anti-Flapping Safeguard

Diverting traffic to Redis increases Redis server load. Without dampening safeguards, this creates an oscillating **control-loop flapping shockwave** where traffic bounces violently between disk and Redis.

### 1. Asymmetric Redis Hysteresis
* **Diversion Cutoff**: When the sampled Redis p95 reaches **15ms**, the next control-loop evaluation latches dampening and disables additional disk bypass.
* **Recovery Floor**: Dampening releases only when sampled Redis p95 is at most **10ms** and at least **16 consecutive Redis observations** are also at most 10ms. This gap reduces flapping; it does not establish fleet-wide recovery or guarantee future latency.

### 2. Anti-Synchronicity Jitter ($\pm 30\%$)
Fixed cooldown timers can synchronize probes across pods. TriCache uses `Math.random()` to apply $\pm 30\%$ cooldown jitter (e.g. 30s becomes approximately 21s–39s), reducing synchronized recovery attempts. This is scheduling jitter, not cryptographic randomness or a fleet coordination protocol.

### 3. Single-Canary Half-Open Probing
In Stage 3, cooldown expiration permits **one trial disk read** while other disk checks remain bypassed. A successful probe faster than `diskLatencyBypassMinMs` restores Stage 0 even when the requested key is absent: a clean, fast miss still demonstrates responsive I/O. Recovery clears the old slow disk samples and seeds the new window with the canary duration, so later Redis observations cannot immediately retrip bypass from stale disk history. A failed or slow probe starts another jittered cooldown.

---

## Real-Time Telemetry & Introspection

Monitor the latency watchdog state machine and rolling p95 latencies:

`bypassedTotal` counts bypass-stage activations and failed/slow canary cooldown extensions; it is not a count of application requests that skipped disk.

```typescript
const stats = cache.getWatchdogStats();

console.log(stats);
// {
//   bypassActive: false,
//   bypassStage: 0,
//   diskP95Ms: 0.04,
//   redisP95Ms: 1.25,
//   redisDampened: false,
//   bypassedTotal: 0
// }
```
