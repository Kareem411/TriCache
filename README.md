# TriCache

[![CI](https://github.com/Kareem411/TriCache/actions/workflows/ci.yml/badge.svg)](https://github.com/Kareem411/TriCache/actions/workflows/ci.yml)
[![Docs](https://img.shields.io/badge/docs-VitePress-blue.svg)](https://kareem411.github.io/TriCache/)
[![npm version](https://img.shields.io/npm/v/tricache.svg)](https://www.npmjs.com/package/tricache)
[![npm downloads](https://img.shields.io/npm/dm/tricache.svg)](https://www.npmjs.com/package/tricache)
[![Tests](https://img.shields.io/badge/tests-1424%20passing-brightgreen)](https://github.com/Kareem411/TriCache/tree/main/tests)
[![Code Quality](https://img.shields.io/badge/oxlint-0%20warnings-brightgreen)](https://github.com/Kareem411/TriCache/tree/main/src)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js ≥ 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](https://nodejs.org)

**Node.js caching with bounded local memory and Redis/Valkey sharing.** TriCache adds tags, stale-while-revalidate, per-process request coalescing, observability, and framework adapters. Local disk spill is optional—start with RAM + Redis and measure before adding another tier.

**Quick links:** [Docs](https://kareem411.github.io/TriCache/) · [API reference](https://kareem411.github.io/TriCache/api-reference) · [When to choose](https://kareem411.github.io/TriCache/when-to-choose) · [Benchmarks](https://kareem411.github.io/TriCache/benchmarks)

---

## Quick start

```bash
npm install tricache
```

This example uses Redis and explicitly disables disk spill. Set `REDIS_HOST` to your Redis/Valkey endpoint before running it.

```typescript
import { CacheService } from 'tricache';

const cache = CacheService.create({
  namespace: 'catalog',
  redisHost: process.env.REDIS_HOST ?? '127.0.0.1',
  disableDisk: true,
});
await cache.ready();

// TTLs are seconds. Same-key concurrent misses coalesce within this process.
const product = await cache.get('product:42', () => loadProduct(42), 300, {
  swr: 30,
  tags: ['catalog'],
});

await cache.invalidateTag('catalog');
```

**Keyspace upgrade note:** `1.0.3` uses a versioned, typed keyspace. Earlier entries and snapshots are not read as a fallback. Coordinate all writers during migration or isolate the new deployment; use separate namespaces for Node and Edge. See the [upgrade guide](https://kareem411.github.io/TriCache/clustering-high-availability#namespace-keyspace-upgrades).

---

## What you get

| Capability | Summary |
| --- | --- |
| **Bounded L1 cache** | Process-local memory with adaptive or W-TinyLFU admission and configurable limits. |
| **Redis / Valkey L2** | Shared values, remaining-TTL promotion where supported, and Pub/Sub or Redis Streams invalidation. |
| **Freshness & invalidation** | TTL, stale-while-revalidate, tags, dependency invalidation, and mutation fences. |
| **Origin protection** | Per-process same-key singleflight and configurable work limits. This is not fleet-wide coalescing. |
| **Optional local spill** | Disk/tmpfs tier for workloads that benefit from it; ephemeral cache only, not durable storage. |
| **Integrations** | Next.js, NestJS, Prisma, Drizzle, Express, Fastify, Hono, and a separate Edge package entry. |

For a local-only cache, set both `disableRedis: true` and `disableDisk: true`. To evaluate spill, set `disableDisk: false`, select a writable `diskCacheDir`, and set a suitable `diskMaxBytes` budget.

---

## How it works

`Request → bounded L1 RAM → [optional local spill] → Redis/Valkey → origin callback`

Raw `CacheService.create()` uses the adaptive admission policy; built-in presets select W-TinyLFU. Single-key and batch reads have different tier orders, documented in the [API guide](https://kareem411.github.io/TriCache/api-reference). Compression is configurable, and payload-dependent CPU/size tradeoffs should be measured.

### Operational limits

- **Spill is not durable storage.** It may be unavailable or shed under filesystem, quota, process, or container failure. `/dev/shm` consumes container memory. A Redis outage after a cache miss can still invoke the origin.
- **Singleflight is process-local**, not a fleet-wide origin lock. Redis Streams replay is bounded by retention; awaiting publication is not peer acknowledgment.
- **Encryption migration is explicit.** CacheService rejects malformed supplied keys by default and, when AES-GCM is enabled, rejects plaintext/legacy context-free reads unless `allowLegacyPlaintextRead` is opted into for migration.
- **Spill is not a default performance recommendation.** The historical multi-replica screen found expanded RAM matched or beat spill's outage-origin peaks with lower healthy-period CPU in the tested workloads. [Read the report](https://github.com/Kareem411/TriCache/blob/main/bench/results-examples/2026-11-18-multi-replica-outage.md).

For the qualitative **7/10 product-fit score**, comparison alternatives, and workload guidance, see [When to choose TriCache](https://kareem411.github.io/TriCache/when-to-choose).

---

## Presets

| Preset | Starting point |
| --- | --- |
| `nextjs` | Next.js Cache Components, generational tags, and framework-specific defaults. |
| `microservice` | Redis Streams, TTL jitter, and circuit-breaker settings. |
| `serverless` | Disk disabled and short Redis command timeouts. |
| `enterprise-hardened` | Strict singleton and fail-closed lock settings. Not a compliance certification. |

Presets are configuration starting points; review their behavior and override options for your deployment.

---

## Integrations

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
- Default HTTP response keys include validated `Host`/`:authority`; forwarded host headers are not trusted implicitly. Add tenant, locale, and other representation-changing inputs to your key policy.
- Dashboard access should be authenticated and private. It defaults to `readOnly: true`; administrative writes require explicit opt-in.
- Redis Streams provide replay only while events are retained. A detected gap flushes local state. `awaitInvalidationBackplane: true` confirms publication, not peer acknowledgments or exactly-once delivery.
- Redis timed reads pair the value/hash and PTTL atomically when scripts or transactions are supported. Custom drivers without either capability use a reduced fallback; edge legacy JSON without expiry metadata is read without local promotion.
- `/dev/shm` reduces disk I/O but still consumes container memory. Encryption and cache configuration do not by themselves establish regulatory compliance.

---

## Documentation and benchmarks

- [Documentation portal](https://kareem411.github.io/TriCache/)
- [When to choose TriCache](https://kareem411.github.io/TriCache/when-to-choose) — fit, competitor assessment, and tradeoffs
- [API reference](https://kareem411.github.io/TriCache/api-reference) · [Security](https://kareem411.github.io/TriCache/security) · [Kubernetes guide](https://kareem411.github.io/TriCache/kubernetes-production-guide)
- [Production starting point](https://kareem411.github.io/TriCache/production-start) · [Provider conformance](https://kareem411.github.io/TriCache/provider-conformance) · [Independent pilot runbook](https://kareem411.github.io/TriCache/pilot-runbook)
- [Benchmark methodology](https://kareem411.github.io/TriCache/benchmarks) · [Linux comparison harness](https://github.com/Kareem411/TriCache/tree/main/bench/compare)
- [Current candidate validation and measurements](https://github.com/Kareem411/TriCache/blob/main/bench/results-examples/2026-11-29-candidate-improvements.md) — separate fingerprints, retained failures, and no superiority claim
- [Historical multi-replica outage results](https://github.com/Kareem411/TriCache/blob/main/bench/results-examples/2026-11-18-multi-replica-outage.md) — scoped findings, not current performance guarantees
- [Changelog](https://github.com/Kareem411/TriCache/blob/main/CHANGELOG.md)

---

## 📄 License

MIT © [Kareem](https://github.com/Kareem411)
