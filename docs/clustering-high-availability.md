# Clustering & High Availability

> **Enterprise Topology Reference**: Multi-Node Redis Cluster, Sentinel Failover, Sharded Pub/Sub, Pluggable `@redis/client` Drivers, and Multi-Region Cross-Cluster Invalidation Relays.

---

## 1. Redis Cluster (Slot-Based Sharding)

In high-throughput distributed architectures, running a multi-node **Redis Cluster** (e.g., AWS ElastiCache Cluster Mode Enabled or Azure Managed Redis) partitions your key space across 16,384 hash slots.

TriCache integrates natively with Redis Cluster topologies via `redisClusterNodes`:

```typescript
import { CacheService } from 'tricache';

const cache = CacheService.create({
  redisClusterNodes: [
    { host: 'redis-node-1.internal', port: 6379 },
    { host: 'redis-node-2.internal', port: 6379 },
    { host: 'redis-node-3.internal', port: 6379 },
  ],
  redisTls: true,
  useShardedPubSub: true, // Recommended for Redis 7+
});
```

### Topology Discovery & Slot Routing
* **Auto-Discovery**: You only need to supply an initial subset of cluster nodes. TriCache queries `CLUSTER SLOTS` on startup and dynamically maps the complete cluster topology.
* **Automatic Redirect Handling**: Handles `MOVED` and `ASK` redirects transparently during live slot migrations and cluster rebalancing with zero dropped commands.
* **Hash Tag Scoping**: The default stream key uses an encoded namespace hash tag (`tricache:v3:stream:{ns-<namespace-hex>}:default`). Ordinary data/tag keys can span slots; batch operations group commands by owning master and avoid cross-slot transactions.

### Namespace keyspace upgrades

The following migration notes describe the local unreleased remediation candidate. The dated November 19 changelog section remains a historical record; these notes make no publication claim.

The v3 **keyspace format** replaces the ambiguous raw/colon-prefixed format used through `1.0.x`, as well as the untyped development formats. It applies to Node and Edge, including the empty/default namespace. Logical API keys stay the same. Stored data keys use `tricache:v3:<namespace-hex>:data:<logical-key>`, where the trimmed namespace is encoded as four lowercase hex digits per UTF-16 code unit. For example, namespace `a` with key `b:item` is distinct from namespace `a:b` with key `item`. Namespace delimiters, glob characters, path separators, and lone surrogates cannot escape their segment. See the [2.0.0 upgrade guide](./upgrade-to-2.0.0.md) for the rollout checklist.

These tuples all produced the legacy key `a:b:item`, but now have distinct identities:

| Namespace | Logical key | Stored data key |
|:---|:---|:---|
| `a` | `b:item` | `tricache:v3:0061:data:b:item` |
| `a:b` | `item` | `tricache:v3:0061003a0062:data:item` |
| `''` (default) | `a:b:item` | `tricache:v3::data:a:b:item` |

Internal domains follow the same namespace segment: `tag-set:<tag>`, `tag-version:<tag>`, and `lock:<resource>`. Arbitrary user keys always follow `data:`, so even a user key containing a complete internal address cannot address metadata. Counters retain their public key identity in the data domain. Data scans, wildcard deletes, and full clears affect data only; they preserve active locks, tag discovery sets, and monotonic tag generations. Snapshot entries must also belong to the data domain.

Node writes use an opaque per-write revision. Generational Redis hashes carry it in `r`, alongside the wall-clock timestamp `t`; L1, disk spills, and snapshots preserve the same identity. Stale cleanup compares the captured revision, including cancellation of queued spills, so a newer write made in the same millisecond survives. Conditional hash TTL updates also compare revisions. Revisions identify writes; they are not ordered fencing tokens or replay protection.

This revision protocol is part of the unreleased v3 format. Drain **all earlier v3 writers and cleanup work** before sharing their storage with revision-based writers, or use separate storage for the new fleet. Adding `r` does not make an older script that compares only `t` safe. If testing earlier v3 builds, start with a fresh deployment-owned namespace or reset its data after draining those processes. New cleanup never falls back to timestamps: stale hashes without a usable revision are rejected on reads and left for expiry or replacement.

Set-tagged values also use the Node hash envelope on built-in and hash-capable custom Redis drivers, preserving tags and hard expiry through cold reads and touches. Untagged set-strategy values remain strings. Earlier v3 strings do not contain recoverable tag metadata; rebuild tagged entries from the origin or start with a fresh namespace after draining earlier processes. A set-tag registry now receives an atomic maximum expiry based on members' hard deadlines plus one hour of cleanup grace, including extended retention. Existing persistent registries remain persistent; their unknown member lifetimes cannot safely be inferred from a new short-lived write.

New Node Redis payloads use the `mpk:v1:` MessagePack envelope, including `setIfAbsent`, so Date, BigInt, Maps, and other supported rich values survive cold reads. Updated readers can still decode JSON values in the current keyspace, but older writers/readers cannot maintain this value contract. Drain earlier v3 processes or isolate their storage as above; JSON fallback does not make mixed fleets safe. Node and Edge value formats remain separate. See [Node value types](./api-reference.md#node-value-types).

Node and Edge use different value envelopes and Redis types. Configure disjoint namespaces for the two runtimes even though they share the addressing utility. Custom Edge adapters receive the complete `tag-version:` storage address in tag methods; use that key unchanged and return batch versions under the exact supplied keys.

Redis data, tag metadata, counters, locks, invalidation channels/streams, Edge remote keys, singleton identity, and default disk/snapshot paths all move together. A custom `backplaneStreamKey` is now a logical base encoded into a namespace-specific stream name rather than a literal Redis key. Update external stream readers, publishers, monitoring, and cleanup scripts accordingly.

There is **no fallback or automatic migration** for earlier keys or snapshots, including v2. All tiers start cold after upgrade. Counters reset and distributed locks use new identities. Old cache data is not automatically purged; allow it to expire or remove it using deployment-owned cleanup.

For rollout:

1. Drain earlier processes and upgrade all Node/Edge writers, invalidators, and relay consumers together before resuming traffic. For a rolling deployment, use separate storage (a different Redis database/deployment and separate Edge storage bindings) for the new fleet. Legacy default-namespace keys can contain arbitrary text, including the v3 marker, so the marker alone does not make a mixed deployment safe. Old and new lock holders also cannot coordinate with each other.
2. Budget for increased origin traffic during the cold start; repopulate from authoritative data. Do not bulk-copy or rekey ambiguous legacy entries.
3. Keep explicit disk directories, snapshot paths, and remote snapshot objects separate per namespace and deployment. Default local paths are versioned automatically. New snapshots carry version `3` and the encoded identity of the trimmed namespace; Node also validates the data domain of every stored entry. Foreign, unbound, and earlier snapshots are rejected, so shared snapshot objects cannot warm another namespace.

### Encryption and runtime-default upgrades

CacheService now defaults to `strictKeyValidation: true`: a malformed supplied key throws instead of silently disabling encryption. A missing key still means encryption is not configured. With GCM enabled, reads require context-bound ciphertext by default. Use `allowLegacyPlaintextRead: true` only for a deliberate, temporary migration of values in an otherwise accepted keyspace, allow them to expire or rewrite them, then remove it. This flag does not restore old keyspaces, accept old snapshot versions, or make a mixed fleet safe. Standalone `CacheEncryption` retains its earlier compatibility default; see [security migration](./security.md#legacy-and-plaintext-read-migration).

New symmetric GCM disk writes bind the complete namespaced key; CacheEncryption-backed Node snapshots bind namespace and snapshot-format context. Remote `TRICENV1` envelope encryption is a separate format. Validate old-data handling before rollout and expect cold misses for rejected records. Context binding does not prevent same-key replay or authenticate Redis's independent TTL.

The compatibility defaults remain `compression: 'zstd'` and `disableDisk: false` outside detected serverless runtimes. When `disableDisk` is omitted, runtime detection may still turn disk off; explicit `false` forces it on. Zstandard and LZ4 load lazily, but selecting Zstandard still initializes that codec when needed. Runtime key rotation retains compression settings and worker count.

---

## 2. Sharded Pub/Sub (`useShardedPubSub: true`)

Traditional Redis Pub/Sub (`PUBLISH` / `SUBSCRIBE`) broadcasts messages across **every single node** in a Redis cluster over the inter-node cluster bus, causing significant CPU and network gossip amplification under heavy invalidation load.

When `useShardedPubSub: true` is enabled on Redis 7+ or Valkey:

```typescript
const cache = CacheService.create({
  redisClusterNodes: [/* ... */],
  useShardedPubSub: true,
});
```

### How Sharded Pub/Sub Optimizes Fleet Throughput:
1. **Shard-Bound Routing (`SPUBLISH` / `SSUBSCRIBE`)**: Messages are bound directly to the slot containing the `{namespace}` hash tag.
2. **Gossip Elimination**: Broadcasts are constrained exclusively to the specific primary and replica nodes owning that hash slot.
3. **CPU Preservation**: Cluster bus traffic drops to near zero, freeing cluster bus threads for high-volume read/write workloads.

---

## 3. Redis Sentinel (Automatic Primary Failover)

For non-clustered, high-availability Redis setups utilizing Sentinel quorums, TriCache monitors master elections and automatically fails over without service interruption:

```typescript
import { CacheService } from 'tricache';

const cache = CacheService.create({
  redisSentinel: {
    name: 'mymaster',
    sentinels: [
      { host: 'sentinel-1.internal', port: 26379 },
      { host: 'sentinel-2.internal', port: 26379 },
      { host: 'sentinel-3.internal', port: 26379 },
    ],
  },
  redisTls: true,
});
```

### Sentinel Resilience Properties:
* **Dynamic Master Resolution**: TriCache queries the Sentinel pool for the current active master and reconnects automatically when failovers occur.
* **Dedicated Subscriber Reconnection**: The invalidation backplane client reconnects concurrently with the primary command client, resynchronizing in-flight stream sequences.
* **Precedence Rule**: `redisClusterNodes` takes precedence over `redisSentinel`, which in turn takes precedence over static `redisHost`/`redisPort`.

---

## 4. Wire Protocol Switching: RESP3 vs. RESP2

TriCache defaults to the modern **RESP3** wire protocol (`redisProtocol: 3`) for structured type parsing and streaming.

However, if your infrastructure routes Redis traffic through intermediate proxies (such as **Twemproxy**, **Envoy Redis proxy filter**, or older AWS ElastiCache Serverless proxy endpoints that reject the `HELLO 3` handshake), set `redisProtocol: 2`:

```typescript
const cache = CacheService.create({
  redisHost: 'envoy-redis-proxy.internal',
  redisProtocol: 2, // Forces RESP2 wire protocol
});
```

---

## 5. Pluggable Redis Driver (`@redis/client` / `node-redis`)

Organizations standardizing on `@redis/client` (`npm:redis`), AWS ElastiCache IAM authentication, or Azure Managed Identity can plug their existing connection pools directly into TriCache without maintaining duplicate socket connections:

```typescript
import { createClient } from 'redis';
import { CacheService, createNodeRedisAdapter } from 'tricache';

// 1. Initialize your company-standard node-redis client (e.g. with AWS IAM)
const nodeRedisClient = createClient({
  url: 'redis://prod-cluster.internal:6379',
});
await nodeRedisClient.connect();

// 2. Wrap and pass directly to TriCache with zero runtime overhead
const cache = CacheService.create({
  redisClient: createNodeRedisAdapter(nodeRedisClient),
  // Optional: pass a dedicated subscriber or let TriCache duplicate automatically
  redisSubClient: createNodeRedisAdapter(nodeRedisClient.duplicate()),
});
```

### Adapter Architecture & Features
* **Zero Runtime Dependencies**: Implemented via structural duck-typing; zero external runtime dependencies added to TriCache.
* **Tuple-Normalized Replies**: Atomic `.multi()` transactions and non-transactional, same-tick command batches preserve per-command `[error, result]` replies. A failed command does not hide successful replies or trigger unsafe replay of writes.
* **Safe Teardown**: `cache.destroy()` gracefully disconnects internal listeners while leaving your external shared connection pool open.

### Delivery and expiry boundaries

- Local exact/pattern deletion and clearing fence cold Redis reads while asynchronous remote removal is pending, so an old value cannot be promoted back during that window. This is a per-process safeguard, not a peer-acknowledgment or successful-deletion guarantee during Redis failures; existing fail-open cache-error behavior remains explicit.
- Call `await cache.ready()` before serving traffic. Readiness finishes the initial backplane attempt; inspect `cache.health()` for degraded transport state.
- Streams replay retained events from concrete cursors, including cursors saved in snapshots. If retention has removed the cursor or events are missing, local state is conservatively flushed. Redis persistence, replication, and retention policy determine durability.
- Reconnect/gap coherence cutoffs also evict affected `CRITICAL` entries. Eviction priority does not exempt a value from invalidation or establish freshness after missed events.
- `awaitInvalidationBackplane: true` awaits publication and reports failures. It does not wait for every peer to apply an event, and is not exactly-once delivery. Cross-region callers should implement durable retry where required.
- Regional relay receivers invalidate their regional L2 as well as local tiers. Regional generation counters advance monotonically even when an incoming region's counter is smaller.
- Cold Redis reads preserve remaining TTL through atomic value/PTTL reads where supported. Custom drivers without those capabilities use bounded fallback TTLs.
- With `autoPipeline`, supported drivers perform each value/hash-plus-PTTL observation in a single-key Lua operation; drivers without pipeline scripting use a capable transaction path. A whole batch is not a single atomic multi-key snapshot.

---

## 6. Multi-Cluster Cross-Region Invalidation Relay

In multi-region cloud architectures (e.g. `us-east-1` + `eu-central-1`), maintaining independent regional Redis clusters is standard practice to preserve $<1\text{ ms}$ read/write latencies. However, when an invalidation or mutation occurs in one region, other regions remain stale without multi-master synchronization.

TriCache includes an enterprise **Cross-Region Invalidation Relay** that synchronizes `del`, `del-glob`, and generational `tag_incr` events across independent regional clusters:

![Multi-Cluster Cross-Region Invalidation Relay Architecture](/docs/Cross-Region_Relay_Architecture_…_20260910215902.jpeg)

::: details Relay Topology Diagram
```
┌─────────────────────────┐               ┌─────────────────────────┐
│   Region: us-east-1     │               │   Region: eu-central-1  │
│  ┌───────────────────┐  │               │  ┌───────────────────┐  │
│  │ Local TriCache    │  │               │  │ Local TriCache    │  │
│  │ L1 RAM + L1.5 Disk│  │               │  │ L1 RAM + L1.5 Disk│  │
│  └─────────┬─────────┘  │               │  └─────────▲─────────┘  │
│            │            │               │            │            │
│  ┌─────────▼─────────┐  │               │  ┌─────────┴─────────┐  │
│  │ Local Redis Cluster  │  │               │  │ Local Redis Cluster  │  │
│  └─────────┬─────────┘  │               │  └───────────────────┘  │
└────────────┼────────────┘               └─────────────────────────┘
             │                                         ▲
             │  Cross-Region Relay (HTTP/SNS/Kafka)    │
             └─────────────────────────────────────────┘
                   Loop-Prevented / Deduplicated
```
:::

### 1. Zero-Dependency HTTP Webhook Mesh

Connect regional peer endpoints directly using Node 22 native `fetch()` over VPC peering or service meshes:

```typescript
import { CacheService, createHttpMeshRelay, createCrossRegionWebhookHandler } from 'tricache';

const cache = CacheService.create({
  crossRegion: {
    currentRegion: process.env.AWS_REGION || 'us-east-1',
    relay: createHttpMeshRelay({
      peerUrls: ['https://eu.internal.api/cache/invalidation'],
      authSecret: process.env.CROSS_REGION_SECRET,
      timeoutMs: 3000,
    }),
    authSecret: process.env.CROSS_REGION_SECRET,
  },
});

// Framework-agnostic webhook receiver (Express / Fastify / Next.js / Node http)
const webhookHandler = createCrossRegionWebhookHandler(cache, {
  authSecret: process.env.CROSS_REGION_SECRET,
});

app.post('/cache/invalidation', async (req, res) => {
  const result = await webhookHandler({ headers: req.headers, body: req.body });
  res.status(result.status).json(result.body);
});
```

### 2. Message Broker Relay (AWS SNS/SQS, EventBridge, Kafka, NATS)

For decoupled event-driven cloud architectures:

```typescript
import { CacheService, createCustomCrossRegionRelay } from 'tricache';
import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';

const sns = new SNSClient({ region: 'us-east-1' });

const snsRelay = createCustomCrossRegionRelay({
  async broadcast(event) {
    await sns.send(new PublishCommand({
      TopicArn: 'arn:aws:sns:us-east-1:123456789012:global-cache-invalidation',
      Message: JSON.stringify(event),
    }));
  },
});

const cache = CacheService.create({
  crossRegion: {
    currentRegion: 'us-east-1',
    relay: snsRelay,
  },
});

// In your regional SQS / Kafka consumer:
sqsConsumer.on('message', async (msg) => {
  const event = JSON.parse(msg.Body);
  await cache.receiveCrossRegionInvalidation(event);
});
```

### Invalidation Loop Prevention & Deduplication
* **Origin Checking**: If `event.originRegion === this.currentRegion`, the event is dropped immediately.
* **UUID Ring-Buffer**: Tracks the last 10,000 processed event IDs in an in-memory ring buffer, discarding duplicate transmissions without touching the local cache.
* **Local Fan-Out**: When an incoming cross-region event is accepted, it invalidates local L1/disk and broadcasts to the regional Redis backplane so sibling pods update instantly without re-broadcasting back to the cross-region mesh.
