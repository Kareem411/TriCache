# TriCache

[![CI](https://github.com/Kareem411/TriCache/actions/workflows/ci.yml/badge.svg)](https://github.com/Kareem411/TriCache/actions/workflows/ci.yml)
[![Docs](https://img.shields.io/badge/docs-VitePress-blue.svg)](https://kareem411.github.io/TriCache/)
[![npm version](https://img.shields.io/npm/v/tricache.svg)](https://www.npmjs.com/package/tricache)
[![npm downloads](https://img.shields.io/npm/dm/tricache.svg)](https://www.npmjs.com/package/tricache)
[![Tests](https://img.shields.io/badge/tests-1296%20passing-brightgreen)](tests)
[![Code Quality](https://img.shields.io/badge/oxlint-0%20warnings-brightgreen)](src)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js ≥ 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](https://nodejs.org)

> 🌐 **Documentation Site**: **[https://kareem411.github.io/TriCache/](https://kareem411.github.io/TriCache/)**  
> 📦 **npm Package**: **[`npm install tricache`](https://www.npmjs.com/package/tricache)**

**TriCache** is a Node.js cache library for teams that need bounded process-local memory, Redis/Valkey sharing, and explicit cache behavior during backend outages and shutdown. It combines optional local spill, per-process singleflight, configurable stale-while-revalidate, invalidation, observability, and framework adapters. The strongest case is operational: a controlled Linux probe verified that a retained spill entry can serve during a Redis outage without an origin read, and same-key misses coalesce within one process. This is not a performance or durability guarantee. Spill adds local CPU and memory costs; start with two tiers and [evaluate the tradeoffs against your workload](docs/when-to-choose.md).

---

## Quickstart

```bash
npm install tricache # or pnpm add tricache
```

**Upgrade from 1.0.3 and earlier (or the unreleased v2 format):** the v3 keyspace separates user data from tag metadata and locks, and changes Node and Edge storage keys, invalidation channels/streams, and default disk/snapshot paths, including the default namespace. Earlier entries and snapshots are not read as a fallback. Plan for a cold cache and coordinate all writers, or isolate storage for the new deployment. Use separate Node and Edge namespaces because their value formats differ. See [namespace keyspace upgrades](docs/clustering-high-availability.md#namespace-keyspace-upgrades).

```typescript
import { CacheService } from 'tricache';

// 1. Start with RAM + Redis; evaluate local spill separately
const cache = CacheService.preset('nextjs', {
  redisHost: process.env.REDIS_HOST,
  disableDisk: true,
});
await cache.ready();

// 2. Get-or-fetch with thundering-herd coalescing & 60s background SWR
const user = await cache.get(
  `user:${userId}`,
  () => db.users.findById(userId),
  300,        // 5-minute TTL
  { swr: 60, tags: ['users'] } // Serve stale for 60s while refreshing in the background
);

// 3. Bump a concrete tag generation and publish invalidation to peers
await cache.invalidateTag('users');
```

To opt into local spill for an evaluation, set `disableDisk: false` and configure a writable `diskCacheDir` and a suitable `diskMaxBytes` budget. The [multi-replica outage study](bench/results-examples/2026-11-18-multi-replica-outage.md) did not pass its performance screen: expanded RAM matched or beat spill's outage-origin peaks with lower healthy-period CPU in the tested workloads.

---

## Architecture

The diagram shows an example using W-TinyLFU, as selected by the built-in presets. Raw `CacheService.create()` defaults to the adaptive policy unless `l1AdmissionPolicy` is configured. Single reads try disk before Redis; Node batch reads try Redis before disk.

```
                           [Incoming Read Request]
                                      │
                                      ▼
             ┌──────────────────────────────────────────────────┐
             │       L1: Smart Memory (W-TinyLFU + CMS)         │  Bounded RAM
             │   Window LRU (1%) + Segmented Main SLRU (99%)    │  Packed values
             └────────────────────────┬─────────────────────────┘
                                      │ Miss / Eviction Spill
                                      ▼
             ┌──────────────────────────────────────────────────┐
             │    L1.5: Off-Heap /dev/shm & NVMe Spill Tier     │  Bounded I/O
             │   tmpfs counts toward container memory usage   │  Writable mount needed
             └────────────────────────┬─────────────────────────┘
                                      │ Miss
                                      ▼
             ┌──────────────────────────────────────────────────┐
             │       L2: Redis / Valkey Distributed Tier        │  Network-dependent
             │   Optional AES-GCM + expiry/tag metadata        │  Pipelined commands
             └────────────────────────┬─────────────────────────┘
                                      │ Complete Cache Miss
                                      ▼
             ┌──────────────────────────────────────────────────┐
             │   Upstream Database / API (Singleflight)         │  Per process/key
             │   Inflight Promise Map coalesces concurrent work│  Not a fleet-wide lock
             └──────────────────────────────────────────────────┘
```

* **L1 admission**: Choose W-TinyLFU or the built-in adaptive policy. W-TinyLFU is an established algorithm; effects depend on workload. [[Internals $\rightarrow$](https://kareem411.github.io/TriCache/architecture-internals)]
* **Compression**: Configurable compression with Zstandard and fallback support. Size reduction and CPU cost depend on the payload; presets may override compression.
* **Optional local spill**: On eligible Linux hosts, the default directory resolver may select `/dev/shm`; tmpfs uses cgroup memory and requires a writable mount. Local reads, encoding, and buffers consume CPU/memory. [[SRE Guide $\rightarrow$](https://kareem411.github.io/TriCache/kubernetes-production-guide)]
* **Disk latency watchdog**: Can probabilistically divert disk reads to Redis when measured disk latency is sufficiently higher. This adds Redis traffic and depends on Redis health and adequate samples.
* **Ephemeral Quotas & K8s Eviction Defense**: Chunked watermark pruning (80% $\rightarrow$ 60% in 500-entry batches) and proactive $<10\%$ space spill pauses.
* **Wildcard & Hierarchical Tag Invalidation**: Concrete generation updates avoid scanning every cached value; wildcard and hierarchy resolution scan matching tag metadata.
* **Differential Multi-Tier Waterfall Batching**: Node `cache.mget` resolves L1 $\rightarrow$ L2 $\rightarrow$ Disk and passes only unresolved keys to the caller's batch fetch function. The caller determines how many origin queries run.
* **Zero-SDK Cloud Hydration (SigV4)**: Restores eligible snapshots from S3/R2 via Web Crypto signing. Startup time depends on snapshot size, object storage, and decoding. [[Cloud Guide $\rightarrow$](https://kareem411.github.io/TriCache/cold-start-cloud-hydration)]

---

## 🏆 Feature Overview

| Feature | Behavior |
|:---|:---|
| **Storage hierarchy** | RAM → optional local disk/tmpfs spill → Redis/Valkey |
| **Singleflight** | Coalesces concurrent work per process and key |
| **Tag invalidation** | Concrete generation bumps; metadata scans for patterns/cascades |
| **Backplane** | Pub/Sub or retained-event Redis Streams replay |
| **Compression** | Zstandard with fallback; optional Brotli, gzip, LZ4, or custom compressor |
| **Batch reads** | Resolves cached keys and fetches only remaining misses |
| **Resource controls** | Packed-data limits, bounded disk I/O, and cgroup pressure guards |
| **Encryption** | Optional AES-GCM for Node and Web Crypto edge storage |

The local spill tier is not durable storage and may be shed or unavailable under quota, filesystem, process, or container failures. When an entry has spilled from L1, a Redis outage can result in an origin fetch. Use two-tier mode or retain normal disk spills when this fallback matters.

---

## 🎯 Production Presets (`CacheService.preset`)

```typescript
// 1. Next.js 16 App Router (React 19 RSC streams & generational tags)
const cache = CacheService.preset('nextjs', { redisHost: 'redis.internal' });

// 2. High-Throughput Microservice (Streams backplane, TTL jitter, circuit breakers)
const cache = CacheService.preset('microservice', { redisHost: 'redis.internal' });

// 3. Serverless (AWS Lambda / Cloud Run: memory-only, fast 1s timeouts, pubsub)
const cache = CacheService.preset('serverless', { redisHost: 'redis.internal' });

// 4. Strict singleton/fail-closed defaults with generational tags and OOM protection
const cache = CacheService.preset('enterprise-hardened', { redisHost: 'redis.internal' });
```

---

## 🗄️ Turnkey Ecosystem Integrations

| Integration | Import Path | Description |
|:---|:---|:---|
| **Next.js 16** | `tricache/next` | Native Cache Components `cacheHandlers` with bounded RSC streams, timing preservation, and soft-tag expiry. |
| **NestJS 10–12** | `tricache/nestjs` | `TriCacheModule`, millisecond TTL facade, Keyv 5/cache-manager 7 adapter, and `@Cacheable`. |
| **Prisma ORM** | `tricache/prisma` | `$extends` client extension with query hashing and auto-mutation tag eviction. |
| **Drizzle ORM** | `tricache/drizzle` | `withCache(query, opts)` query wrapper with SQL+parameters hashing and background SWR. |
| **Express & Fastify** | `tricache/http` | Route caching middleware with deterministic query sorting, weak ETag, and `304 Not Modified`. |
| **Node Hono** | `tricache/hono` | Response caching with TTL/tags, privacy guards, and `304 Not Modified`. |
| **Edge Isolates & Hono** | `tricache/edge` | Web Standards implementation without Node built-in dependencies for Cloudflare Workers, Fastly Compute, Hono, and Vercel Edge. |
| **SSE Dashboard** | `tricache/dashboard` | Self-contained Server-Sent Events admin dashboard. |
| **Live CLI Top** | `npx tricache top` | Real-time terminal ASCII monitor over Unix sockets and Windows named pipes. |

### Safety and consistency

- HTTP middleware bypasses credentialed requests by default and excludes private, cookie-setting, partial, and unkeyed `Vary` responses. Response refreshes run on live requests; use `cache.get()`/`wrap()` for data-level SWR.
- Dashboard access should be authenticated and private. It defaults to `readOnly: true`; administrative writes require explicit opt-in.
- Redis Streams provide replay only while events are retained. A detected gap flushes local state. `awaitInvalidationBackplane: true` confirms publication, not peer acknowledgments or exactly-once delivery.
- Redis promotions preserve remaining TTL where supported. Custom drivers without atomic expiry reads use fallback TTLs; edge legacy JSON without expiry metadata is read without local promotion.
- `/dev/shm` reduces disk I/O but still consumes container memory. Encryption and cache configuration do not by themselves establish regulatory compliance.

---

## 📚 Documentation & Deep Dives

* 📖 **[Documentation Portal](https://kareem411.github.io/TriCache/)** — Official VitePress guides, architecture, and API reference
* **[When to choose TriCache](docs/when-to-choose.md)** — Fit, tested failure behavior, tradeoffs, and an evaluation plan
* **[Pilot intake sheet](docs/pilot-intake.md)** — Proposed intake and decision record for one prospective-user pilot
* **[Pilot trace format](docs/pilot-trace-format.md)** — Proposed privacy-safe trace schema; importer intentionally deferred
* **[Entry-bound admission result](bench/results-examples/2026-11-19-entry-bound-admission.md)** — Public-trace calibration and conservative-update no-go
* 🔬 **[Architecture & Implementation Details](docs/architecture-internals.md)** — L1 admission, bounded tiers, invalidation, serialization and snapshot implementation
* ☸️ **[Kubernetes SRE & Production Guide](docs/kubernetes-production-guide.md)** — `/dev/shm`, cgroups, eviction defense, readiness probes
* ☁️ **[Cold-Start Cloud Snapshot Hydration](docs/cold-start-cloud-hydration.md)** — S3, Cloudflare R2, readiness gates
* 📈 **[Prometheus /metrics Scraping Recipe](docs/metrics-recipe.md)** — Express / Fastify / Next.js endpoints, scrape config, and one-command local Grafana stack
* **[Cloud degradation contract](docs/cloud-degradation-contract.md)** — Reproducible Linux shutdown, storage-permission, and Redis recovery checks with explicit limits
* 💰 **[Illustrative Cloud ROI Model](bench/cloud-roi-simulation.ts)** — Seeded Zipfian simulation with assumed costs and latencies (`pnpm bench:roi`), not measured savings
* 📊 **[Full Benchmark Suite](BENCHMARKS.md)** — Throughput, serialization, concurrency analysis
* 🧪 **[Reproducible Linux Comparisons](bench/compare/README.md)** — Two-/three-tier controls and pinned baselines, real HTTP requests, freshness checks, cgroup/CPU/Redis accounting (`pnpm bench:compare`)

---

## 📄 License

MIT © [Kareem](https://github.com/Kareem411)
