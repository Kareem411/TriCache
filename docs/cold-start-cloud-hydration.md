# Architecture Design: Cold-Start Cloud Hydration (Gap 3)

## 1. Executive Summary & Problem Definition

In modern cloud-native infrastructures (Kubernetes HPA, AWS ECS/Fargate, Google Cloud Run, Fly.io, and Knative), application containers are fundamentally stateless and ephemeral. When traffic spikes trigger horizontal autoscaling or rolling deployments replace running pods, new instances spin up with **empty in-memory caches (L1 cold starts)**.

### The Autoscaling Stampede Problem

![The Autoscaling Stampede Problem](/docs/Database_traffic_spike_causing_c…_20260910184732.jpeg)

::: details ASCII Stampede Flow
```
                          ┌─────────────────────────────────────────────────────────┐
                          │         Traffic Spike / Rolling Deployment              │
                          └────────────────────────────┬────────────────────────────┘
                                                       │
                           ┌───────────────────────────┴───────────────────────────┐
                           ▼                                                       ▼
                [New Pod Replica 1] (Cold L1)                           [New Pod Replica 2] (Cold L1)
                           │                                                       │
                           └───────────────────────────┬───────────────────────────┘
                                                       ▼ (Thousands of concurrent misses)
                          ┌─────────────────────────────────────────────────────────┐
                          │          Upstream Databases & Shared Redis Cluster      │
                          │   ❌ Database thread pool exhaustion                    │
                          │   ❌ Redis CPU saturation & P99 latency spikes          │
                          │   ❌ Cascading 504 Gateway Timeouts                     │
                          └─────────────────────────────────────────────────────────┘
```
:::

Without cold-start hydration:
1. Every newly scheduled container replica hammers upstream databases and shared Redis instances with duplicate queries for hot keys.
2. Latency percentiles (P95/P99) spike dramatically during the first 1–5 minutes of deployment.
3. Database connection pools frequently exhaust under sudden connection bursts.

---

## 2. Cold-Start Cloud Hydration Architecture

TriCache's **Cold-Start Cloud Hydration** enables stateless containers to serialize L1 memory into compact, encrypted binary snapshots and persist them to multi-cloud object storage (AWS S3, Cloudflare R2, Google Cloud Storage, Azure Blob Storage, MinIO, or internal HTTP blob gateways).

![Cold-Start Cloud Hydration Architecture](/docs/Pod_state_serialization_and_migr…_20260910184554.jpeg)

::: details ASCII Hydration Lifecycle
```
                             [Object Storage: S3 / R2 / GCS / HTTP]
                                              ▲
                                     PUT (on shutdown / periodic)
                                     GET (on cold start)
                                              │
                   ┌──────────────────────────┴──────────────────────────┐
                   │                                                     │
                   ▼                                                     ▼
     ┌───────────────────────────┐                         ┌───────────────────────────┐
     │   Terminating Pod (US)    │                         │    Newly Scaled Pod (US)  │
     │                           │                         │                           │
     │ 1. SIGTERM received       │                         │ 1. Container starts       │
     │ 2. Serialize L1 to msgpack│                         │ 2. Download snapshot      │
     │ 3. Encrypt (if configured)│                         │ 3. Decrypt & verify GCM   │
     │ 4. HTTP PUT to S3 / R2    │                         │ 4. Re-hydrate L1 RAM      │
     │ 5. Container exits cleanly│                         │ 5. cache.ready() unblocks │
     │ └─────────────────────────┘                         │ 6. k8s routes traffic     │
     │                                                     └───────────────────────────┘
     └───────────────────────────┘
```
:::

---

## 3. The Six Reliability Pillars

### Pillar 1: Kubernetes Readiness Probe Gating (`cache.ready()`)
To gate initial hydration and the first backplane setup attempt, use `await cache.ready()`. A failed optional snapshot/backplane attempt degrades safely rather than guaranteeing warm state. Inspect `cache.health()` if readiness must fail on degraded transport.

```typescript
// server.ts
const cache = CacheService.create({
  remoteSnapshot: { adapter: mySnapshotAdapter },
});

// Gate Kubernetes readiness probe:
app.get('/health/ready', async (_req, res) => {
  await cache.ready();
  const health = cache.health();
  res.status(health.healthy ? 200 : 503).send(health);
});
```

### Pillar 2: Staleness Fence (`maxAgeMs`)
A snapshot captured 6 hours ago during low traffic could contain outdated cache entries. TriCache embeds an exact UTC timestamp into the snapshot header and enforces `maxAgeMs` (default: 2 hours). If the snapshot age exceeds `maxAgeMs`:
- The snapshot is safely rejected.
- A warning is logged with the snapshot age in minutes.
- The cache falls back to starting cold without crashing.

Both local and remote loaders first require `writtenAt` to be a finite, non-negative number. Missing, non-numeric, negative, and non-finite timestamps are rejected before age arithmetic, preventing `NaN` from bypassing the age and future-skew checks. A timestamp beyond the configured clock-skew tolerance is also rejected.

### Pillar 3: Graceful Shutdown Flush (`saveOnShutdown: true`)
With shutdown saving configured, TriCache's process termination hook attempts snapshot writes on `SIGTERM` and `SIGINT`. The host application still owns request draining and process exit. For an explicit shutdown sequence, stop admitting application work, await `cache.flushSnapshotOnShutdown(timeoutMs)`, inspect its boolean result, then await `cache.destroy()`. A reported local write failure makes the flush return `false`; neither the timeout nor the hook guarantees completion before forced termination.

### Pillar 4: Periodic Heartbeat Snapshotting (`intervalMs`)
Containers do not always shut down gracefully. `intervalMs: 5 * 60 * 1000` schedules periodic uploads, but failed writes, partitions, and process termination can leave no fresh snapshot. Monitor upload outcomes and enforce retention/age limits.

### Pillar 5: Security & Compliance (At-Rest AEAD Encryption)
With AES-GCM configured, snapshots are authenticated and encrypted before transmission. Other supported modes do not all provide authentication. Encryption is one control, not a certification of HIPAA/SOC2 compliance.

### Pillar 6: Resilience & Fail-Safe Cold Fallback
If object storage returns HTTP 404 (first deployment), 500, or if data is truncated/corrupted:
- TriCache logs a descriptive warning.
- The startup sequence falls back to cold start immediately.
- `cache.ready()` resolves successfully so the container passes health checks and serves traffic normally.

---

## 4. Snapshot Wire Specification

The current Node symmetric AES-GCM snapshot layout is:

```text
Magic (8 bytes) | IV (12 bytes) | GCM tag (16 bytes) | Ciphertext
```

1. **Magic header**: `TRIC2ENC` for context-bound AES-256-GCM or `TRIC2128` for AES-128-GCM. The additional authenticated context is the encoded namespace prefix plus the `snapshot-v1` format identifier; the decoded payload's version is separately `3`.
2. **Decoded payload**: MessagePack containing `version`, `namespace`, `writtenAt`, `entries`, and an optional retained stream cursor. `writtenAt` is inside this payload, not a separate eight-byte plaintext timestamp before the IV. Entries retain their expiry, stale deadline, priority, and write-revision metadata.
3. **Other modes**: Without encryption, the payload is raw MessagePack. Remote snapshots configured with `remoteSnapshot.envelope` instead use the distinct `TRICENV1` asymmetric envelope described in the [architecture reference](./architecture-internals.md#_14-asymmetric-key-envelope-encryption-tricenv1). Edge snapshots use their own JSON envelope and are not interchangeable with Node snapshots.

With CacheService GCM enabled, plaintext and older context-free encrypted inputs require explicit `allowLegacyPlaintextRead: true` migration opt-in. The decoded version and namespace checks still apply: enabling legacy encryption reads does not make an earlier snapshot payload version acceptable. See [encryption migration](./security.md#legacy-and-plaintext-read-migration).

### Local snapshot replacement

`cache.writeSnapshot(altPath?)` serializes eligible entries to a unique staging file beside the destination, then renames it into place. A failed write or rename returns `false`, cleans up the staging file where possible, and preserves the previous destination. With no eligible entries it returns `true` without replacing an existing file. Atomic replacement does not imply fsync durability, and local cache storage does not survive host loss by contract.

```typescript
writeSnapshot(altPath?: string): boolean
```

### Snapshot namespace ownership

The decoded Node snapshot payload now requires `version: 3` and a `namespace` field containing the encoded v3 namespace identity, such as `tricache:v3:0061:` for namespace `a`. The binding uses the encoded identity so MessagePack cannot replace lone surrogate characters in a raw namespace string. Node validates every stored entry against the namespace's `data:` domain before importing the snapshot; metadata and lock addresses are rejected. Edge JSON snapshots use the same version and namespace binding, while keeping logical keys in their entries. Earlier snapshots, including v2, start cold without fallback. Node and Edge snapshot value formats remain distinct.

Legacy snapshots, missing namespace bindings, and snapshots owned by another namespace start cold. Choose a separate remote object and explicit local snapshot path for each namespace and deployment. Do not copy or rewrite an ambiguous legacy snapshot into the new format; repopulate it from authoritative data. See the [namespace upgrade guide](./clustering-high-availability.md#namespace-keyspace-upgrades) for coordinated rollout and storage isolation.

Edge `hydrate()` validates each entry before importing it and skips malformed values, tag metadata, or deadlines individually. Its return value counts entries actually imported, not every entry presented in the input.

---

## 5. Implementation Recipes

### Recipe A: Zero-Dependency S3 / Cloudflare R2 Presigned URLs
```typescript
import { CacheService, createHttpSnapshotAdapter } from 'tricache';

const httpAdapter = createHttpSnapshotAdapter({
  getUrl: process.env.SNAPSHOT_GET_PRESIGNED_URL!,
  putUrl: process.env.SNAPSHOT_PUT_PRESIGNED_URL!,
});

export const cache = CacheService.create({
  disableDisk: true,
  encryptionKey: process.env.CACHE_ENCRYPTION_KEY,
  remoteSnapshot: {
    adapter: httpAdapter,
    maxAgeMs: 3600_000,          // 1 hour staleness ceiling
    intervalMs: 5 * 60 * 1000,   // upload fresh snapshot every 5 minutes
    saveOnShutdown: true,        // flush on SIGTERM
  },
});
```

### Recipe B: Native AWS SDK v3 Adapter
```typescript
import { CacheService, createCustomSnapshotAdapter } from 'tricache';
import { S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';

const s3 = new S3Client({ region: 'us-east-1' });

const s3Adapter = createCustomSnapshotAdapter({
  async get() {
    try {
      const res = await s3.send(new GetObjectCommand({
        Bucket: 'app-cache-snapshots',
        Key: 'production-l1.snap',
      }));
      const ab = await res.Body?.transformToByteArray();
      return ab ? Buffer.from(ab) : null;
    } catch (e: any) {
      if (e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404) return null;
      throw e;
    }
  },
  async put(data: Buffer) {
    await s3.send(new PutObjectCommand({
      Bucket: 'app-cache-snapshots',
      Key: 'production-l1.snap',
      Body: data,
    }));
  },
});

export const cache = CacheService.create({
  remoteSnapshot: { adapter: s3Adapter },
});
```

## Transfer limits and cancellation

The HTTP and SigV4 snapshot adapters accept `maxBytes` (default 220 MiB) and `timeoutMs` (default 30 seconds). The deadline covers signing, the request, and reading the response body. Downloads check `Content-Length` when present and count actual streamed bytes, rejecting oversized bodies even when the header is missing or misleading. Error and 404 response bodies are cancelled rather than buffered. The bound covers downloaded payload bytes, not total process memory; decoding, decompression, and chunk assembly can allocate additional memory.

`IRemoteSnapshotAdapter.get(options?)` and `put(data, options?)` accept an optional `{ signal: AbortSignal }`. Cache destruction aborts that signal; the built-in HTTP/SigV4 adapters cancel active transport work. Custom adapters should honor it. A custom adapter that finishes late cannot hydrate a destroyed cache or record a successful post-destroy upload.
