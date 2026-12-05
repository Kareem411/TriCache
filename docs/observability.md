# Observability & Telemetry

> **Enterprise Monitoring Reference**: Embedded Real-Time SSE Dashboard, Grafana Dashboard, Prometheus Alerts, Terminal CLI, and OpenTelemetry Distributed Tracing.

---

## 1. Visual Single-Page Web Dashboard (`tricache/dashboard`)

TriCache includes a self-contained visual administration dashboard with no external CDN dependencies. Review authentication, network exposure, and deployment policy before enabling administrative access.

![Visual Single-Page Web Dashboard](/docs/Cache_observability_dashboard_di…_20260910213742.jpeg)

::: details Terminal ASCII Representation
```
┌─────────────────────────────────────────────────────────────────────────────┐
│  Δ TriCache Observability       [Pod: worker-pod-42] [Uptime: 4.2h] [SSE]  │
├─────────────────────────────────────────────────────────────────────────────┤
│  🎯 HIT RATIO (98.4%)           🛡️ STAMPEDES PREVENTED                      │
│  [====================  ]       14,290 concurrent requests coalesced        │
│  L1: 82% | Disk: 11% | L2: 5%                                              │
├─────────────────────────────────────────────────────────────────────────────┤
│  🧠 L1 HEAP MEMORY              ⚡ INVALIDATION BACKPLANE                  │
│  42.5 MB / 128 MB threshold     2,450 Sent / 9,812 Received                 │
└─────────────────────────────────────────────────────────────────────────────┘
```
:::

### Express, Fastify & Node.js Middleware

Mount the dashboard inside your existing service with timing-safe authentication and audit logging:

```typescript
import { tricacheDashboard } from 'tricache/dashboard';
import { cache } from './cache';

const password = process.env.DASHBOARD_PASSWORD;
if (!password) throw new Error('DASHBOARD_PASSWORD is required');

// Express / Fastify / Connect
app.use(
  '/admin/cache',
  tricacheDashboard({
    cache,
    basePath: '/admin/cache',
    title: 'Production Cache Fleet',
    // 🔒 Timing-Safe Authentication (SHA-256 constant-time comparison)
    auth: {
      username: 'admin',
      password,
    },
    // 🛡️ Read-Only Mode (disables manual Clear/Invalidate buttons in production)
    readOnly: true, // Default; writes require explicit opt-in on a protected endpoint.
    // 🏷️ Audit logging hook for enterprise compliance
    onAction: (event) => {
      console.log(`[AUDIT] Action: ${event.action}, Target: ${event.target}, User: ${event.user}`);
    },
  })
);
```

### Next.js 16 Cache Components

Mount under the Next.js App Router via dynamic route handlers:

```typescript
// app/admin/cache/[...slug]/route.ts
import { createNextDashboardHandlers } from 'tricache/dashboard';
import { cache } from '@/lib/cache';

export const { GET, POST } = createNextDashboardHandlers({
  cache,
  basePath: '/admin/cache',
  authSecret: process.env.MANAGEMENT_SECRET,
  readOnly: true,
});
```

### Standalone Management Server (Kubectl Port-Forwarding)

For background workers or isolated microservices without a public HTTP listener:

```typescript
import { startDashboardServer } from 'tricache/dashboard';
import { cache } from './cache';

const server = await startDashboardServer({
  cache,
  port: 9090,
  host: '127.0.0.1', // Bound strictly to localhost
  authSecret: process.env.MANAGEMENT_SECRET,
});

console.log(`Management server listening on port ${server.port}`);
```

Access securely via Kubernetes without exposing ingress routes:
```bash
kubectl port-forward pod/my-service-pod 9090:9090
# Open browser: http://localhost:9090?token=<MANAGEMENT_SECRET>
```

---

## 2. Pre-Built Grafana Dashboard & Prometheus Alerts

TriCache ships pre-configured production monitoring assets in the repository:

### Grafana Dashboard JSON (`dashboards/tricache-grafana.json`)
Import directly into Grafana for instant fleet-wide visibility:
* **Selectors**: `$datasource`, `$namespace`, and `$pod` (scrape instance).
* **Visual Panels**:
  - Real-Time Hit Ratio Breakdown (L1 RAM vs. L1.5 Disk vs. L2 Redis vs. DB Misses)
  - Stampedes Prevented & Singleflight Coalesced Requests
   - SWR refresh rate, L1 accounted bytes, and emergency eviction rounds
   - Backplane traffic, cross-region receive rate, and Redis circuit state by instance

The final row puts service request p99, actual origin traffic and container memory on the same timeline as the breaker. Wire three **application/infrastructure** series or edit the panel queries to match your instrumentation:

| Series expected by the panel | Where to measure it |
| --- | --- |
| `tricache_app_request_duration_seconds_bucket` | Classic histogram around the whole request, including error responses and queueing visible to the service. Choose buckets near the service latency objective. |
| `tricache_app_origin_calls_total` | Increment at the origin client for each attempt, including retries, background refreshes and direct reads during cache bypass. The cache miss counter alone misses bypass traffic. |
| `tricache_app_container_memory_bytes` | Map total cgroup usage for the application container from the infrastructure exporter. If multiple cache namespaces share the container, do not sum its usage across namespaces. |

Use the same `instance` and `namespace` identities as the cache scrape; `instance` on an infrastructure exporter may otherwise identify the exporter itself. Do not label metrics by cache key or customer ID. Validate the wiring with a known request, a forced staging miss, and a comparison with the platform's container memory view. Missing series display **no data**; they cannot satisfy a pilot gate.

The M3 HTTP service now emits these service-owned counters and histograms through `bench/compare/service-telemetry.mjs`. Durations cover the data API from request dispatch in the server through response completion, including errors and service-visible waiting. Client dispatch backlog is measured separately by the rehearsal controller. Physical attempts include cache fills, authoritative writes and direct fallback. Total cgroup memory and the shared origin budget are exported once per process; cache metrics retain their namespace labels. Operational endpoints such as `/metrics` are excluded from the data API histogram. The bounded `__other__` namespace accounts for unauthenticated or invalid-namespace data API requests without exposing arbitrary input as labels.

Load the shipped missing-data alerts with an **independent desired-deployment inventory**, adapting `dashboards/tricache-inventory.rules.yml` to the actual scrape labels and cache namespaces. `TriCacheScrapeUnavailable` catches failed scrapes and expected targets removed from discovery; `TriCacheServiceTelemetryMissing` and `TriCacheNamespaceTelemetryMissing` catch incomplete exporters even when scrapes succeed. `TriCacheMonitoringInventoryMissing` detects absent inventory. Do not generate desired inventory solely from the monitored app's own metrics. Invalidation read protection and shared capacity rejections have separate alerts and dashboard panels.

Run `node scripts/check-service-observability.mjs` for the actual combined exporter format, inventory rules and alert fixtures, including missing/stale samples, counter resets, pending/firing/recovery and a healthy peer. Every run retains a fresh report. Only the two existing cache-exporter `_ms` naming warnings are allowed for compatibility; new service metrics must pass without warnings. Follow the [M4 operator exercise](./m4-operator-exercise.md) for the independent incident and staging rollback records.

> 💡 **Looking to expose a `/metrics` scrape endpoint?** See the [Prometheus /metrics Scraping Recipe](./metrics-recipe.md) for Express, Fastify, and Next.js App Router endpoint recipes, scrape configs, and a one-command local Docker dev stack.

### Prometheus Alert Rules (`dashboards/tricache-alerts.yaml`)
The shipped Prometheus Operator manifest includes `TriCacheCircuitBreakerOpen`. It fires when the instance's `tricache_l2_circuit_state` stays above zero for two minutes, including half-open probes. Values are `0` closed, `1` half-open, and `2` open. A closed circuit alone does not prove Redis is reachable. Deploy the updated exporter first; an absent series on an older replica cannot trigger the rule. Check scrape health independently.

**When paged:** Select the affected instance. Compare application request p99 and actual origin calls/s with the service's limits, even if cache readiness is green: local hits can mask a Redis outage. Use application and container instrumentation for request latency and memory headroom; L1 bytes measure only cache entries. If origin load approaches its limit, pause rollout and protect origin capacity before shifting more traffic. Verify recovery with a fresh shared read from a second instance and watch the breaker close. Cross-region relay errors have their own alert; disk watchdog bypass concerns the spill tier.

To rehearse locally, run `pnpm build` then `pnpm test:recovery-docker` for a real Redis stop/restart. To test the two-minute alert rule separately, extract the manifest's `spec` into `rules.yml` alongside a temporary copy of `tests/fixtures/prometheus/redis-circuit.yml`, then run `promtool test rules redis-circuit.yml` there. The fixture checks the pending interval, a failed half-open probe, a healthy busy peer, and recovery. Tune paging severity and duration with the service owner.

---

## 3. OpenTelemetry Distributed Tracing & Metrics

TriCache includes structural compatibility with `@opentelemetry/api` without adding heavy runtime dependencies:

```typescript
import { trace, metrics } from '@opentelemetry/api';
import { CacheService } from 'tricache';

const cache = CacheService.create({
  // 1. Native Distributed Tracing
  tracer: trace.getTracer('my-service'),

  // 2. Native OTel Metrics Exporter
  meter: metrics.getMeter('my-service'),
});
```

### Standardized Semantic Conventions:
* **Spans Emitted**: `tricache.get`, `tricache.set`, `tricache.delete`, `tricache.clear`, `tricache.mget`, `tricache.mset`, `tricache.mdel`, `tricache.invalidate_tag`.
* **Span Attributes**:
  - `cache.hit`: `true` | `false`
  - `cache.namespace`: current namespace prefix
  - `cache.key_prefix`: first segment of the key (e.g. `'user'`)
  - `cache.ttl`: TTL in seconds
  - `cache.l1_hits`, `cache.l2_hits`: tier hits during batch operations
* **W3C Distributed TraceContext Propagation**: Use `parseTraceParent()` and `formatTraceParent()` to propagate trace IDs across cross-region invalidation events.

---

## 4. Live Terminal CLI & Top Monitor (`tricache top`)

TriCache provides a terminal administration and live ASCII top monitor powered by a platform-agnostic IPC bridge:

### Live Process Monitor (`tricache top`)

Inspect any live TriCache host process in real time without HTTP overhead or network latency:

```bash
# Auto-detect and monitor local TriCache process
npx tricache top

# Target specific process by PID or custom socket / pipe
npx tricache top --pid 12345
npx tricache top --socket /tmp/tricache-12345.sock

# Single snapshot output for CI, cron, or piping
npx tricache top --once

# Machine-readable JSON telemetry
npx tricache top --once --json
```

```
╔══════════════════════════════════════════════════════════════════════════════════════╗
║  TriCache Monitor [PID: 4321  ]   Uptime: 2h 15m     Namespace: prod-api             ║
╠══════════════════════════════════════════════════════════════════════════════════════╣
║  Hit Ratios & Tier Breakdown (Total Gets: 1,452,100   )                             ║
║    L1 (RAM):   [████████████░░░░░░]  65.4%   (     950,200 hits)                     ║
║    L1.5(Disk): [████░░░░░░░░░░░░░░]  20.1%   (     291,872 hits)                     ║
║    L2 (Redis): [██░░░░░░░░░░░░░░░░]  10.2%   (     148,114 hits)                     ║
║    Misses:     [█░░░░░░░░░░░░░░░░░]   4.3%   (      61,914 fetches)                  ║
║    Stampedes Saved: 42,100   coalesced concurrent requests                           ║
╠══════════════════════════════════════════════════════════════════════════════════════╣
║  Memory & Storage Headroom                                                           ║
║    L1 Memory:  [███████░░░░░░░░░░░]  42.5 MB / 128 MB   ( 14,250 entries)            ║
║    Disk Spill:   112 MB / 500 MB    (  1,240 files)                                  ║
╠══════════════════════════════════════════════════════════════════════════════════════╣
║  Protection & Health Diagnostics                                                     ║
║    Watchdog:   Stage 0 (Normal)     L2 Circuit Breaker: closed                       ║
║    Disk p95:   1.25ms     Redis p95: 0.85ms     Bypassed: 0                          ║
║    OOM Evictions: 0      SWR Revalidations: 12,410                                   ║
╠══════════════════════════════════════════════════════════════════════════════════════╣
║  🔥 Top Hot Keys (Count-Min Sketch)                                                  ║
║  1. user:profile:102                            14,200 hits (2.1 KB)                 ║
║  2. config:tenant:global                         9,840 hits (8.4 KB)                 ║
║  3. catalog:category:electronics                 5,420 hits (16.2 KB)                ║
╚══════════════════════════════════════════════════════════════════════════════════════╝
```

### Enabling IPC Telemetry in Your App

To enable the local IPC bridge in your application, set `enableIpc: true`:

```typescript
import { CacheService } from 'tricache';

const cache = CacheService.create({
  namespace: 'my-app',
  enableIpc: true, // Listens on /tmp/tricache-<pid>.sock or \\.\pipe\tricache-<pid>
});
```

* **Platform-Agnostic IPC**: Automatically resolves to Unix domain sockets on POSIX (`/tmp/tricache-<pid>.sock` or `$TMPDIR/...`) and Windows Named Pipes (`\\.\pipe\tricache-<pid>`) on `win32`.
* **Non-Blocking Telemetry Pull**: Serialization and stats sampling run on tick boundaries via `setImmediate`, eliminating event-loop stalls in the monitored host application.
* **POSIX Socket Hygiene**: Signal/exit hooks clean up socket files, but the host application owns process termination and graceful shutdown. The library does not call `process.exit()`.

---

## 5. Standalone Troubleshooting Commands

```bash
# 1. Live telemetry from the running process (requires enableIpc: true)
npx tricache top --pid <pid> --once --json

# 2. Clear keys matching a prefix
npx tricache clear --namespace my-app --prefix user: --redis redis://127.0.0.1:6379

# 3. Measure three-tier round-trip latency
npx tricache ping --redis redis://127.0.0.1:6379
```
