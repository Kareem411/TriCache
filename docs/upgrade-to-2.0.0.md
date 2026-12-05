# Upgrade to 2.0.0

**Status: published December 5, 2026.** `tricache@2.0.0` is available on npm with the `latest` dist-tag; see [GitHub release v2.0.0](https://github.com/Kareem411/TriCache/releases/tag/v2.0.0) and the [publication record](./candidate-validation.md#200-publication-—-december-5-2026).

`2.0.0` is a major release because cached data written by `1.0.x` is not compatible with it, and several runtime defaults changed. The public API keys and method signatures mostly stay the same; what changes is how values are stored, addressed, and validated.

There is **no fallback read, compatibility shim, or automatic migration**. The new fleet starts with cold cache tiers, fresh counters, and new distributed-lock identities. Old records remain in old storage until expiry or deployment-owned cleanup; they are not deleted by the upgrade. Plan for that before you roll out.

## Who is affected

You must follow this guide if any of the following apply:

- You share a Redis/Valkey deployment, disk directory, snapshot object, or Edge storage binding with an earlier TriCache version.
- You run more than one process, replica, or region against the same cache storage.
- You enabled encryption, snapshots, counters, distributed locks, or custom Edge adapters.
- You rely on the previous `autoPipeline`, `strictKeyValidation`, Map-serialization, or counter-TTL defaults.

If every deployment owns fresh storage and you are not reading old data, the upgrade is still a cold start, but the migration checklist is short.

## What changed

### Storage keyspace

Stored data keys now use an injective, namespace-scoped format:

```text
tricache:v3:<namespace-hex>:data:<logical-key>
```

The trimmed namespace is encoded as four lowercase hex digits per UTF-16 code unit. Tag sets, tag versions, and locks live in disjoint `tag-set:`, `tag-version:`, and `lock:` domains under the same namespace. This fixes collisions where `namespace: 'a'` + key `'b:item'` and `namespace: 'a:b'` + key `'item'` previously produced the same storage key. User keys can no longer overwrite internal tag or lock metadata.

Every storage-adjacent identity moves with this format:

- Redis data, tag metadata, and counters.
- Invalidation channels and streams.
- Distributed locks and singleton identity.
- Default local disk directories and snapshot paths.
- Edge remote keys.

See [namespace keyspace upgrades](./clustering-high-availability.md#namespace-keyspace-upgrades) for the full key table.

### Mixed-version fleets are unsupported

An older writer, reader, invalidator, relay, or cleanup script cannot safely share storage with `2.0.0`. Old writes are not visible to the new keyspace, and old lock holders cannot coordinate with new ones.

Choose one rollout model:

- **Drain and cut over.** Stop all `1.0.x` processes, upgrade every Node and Edge writer and invalidator together, then resume traffic. This produces a cold cache and a temporary origin-load increase.
- **Isolate the new fleet.** Give `2.0.0` its own Redis database or deployment, Edge storage bindings, disk directories, and snapshot objects, then migrate traffic deliberately.

Do not run a rolling mixed-version deployment against shared storage.

A different namespace alone is not a safe isolation boundary for mixed versions: legacy default-namespace keys can contain arbitrary text, including the new prefix, and old/new locks do not coordinate. Even with separate storage, coordinate authoritative-data writes and invalidation across fleets or drain old traffic before cutover. Keep Node and Edge namespaces disjoint within the new fleet.

### Snapshots

Snapshots are versioned and bound to the encoded namespace identity. Legacy, unbound, foreign, and `1.0.x` snapshots are rejected instead of being warmed from. The strict invalidation-read mode additionally starts cold and skips snapshot hydration.

If you keep snapshot objects per namespace, point `2.0.0` at fresh paths. Do not bulk-copy old snapshots; let them expire or remove them with deployment-owned cleanup.

### Encryption

`CacheService` now fails closed by default:

- Malformed supplied encryption keys throw (`strictKeyValidation: true`) instead of silently disabling encryption. A missing key still means encryption is not configured.
- With AES-GCM enabled, reads reject plaintext and legacy context-free ciphertext unless you deliberately opt in.
- New GCM writes authenticate the storage key, namespace, record type, and hash metadata. Existing values cannot gain that binding retroactively.

For a migration window on otherwise accepted storage, set `allowLegacyPlaintextRead: true`, allow old values to expire or rewrite them, then remove the flag. It does not restore old keyspaces, accept old snapshot versions, or make a mixed fleet safe. Standalone `CacheEncryption` keeps its previous permissive default.

See [legacy and plaintext read migration](./security.md#legacy-and-plaintext-read-migration).

### Value serialization

- Node Redis writes use a versioned MessagePack envelope, including `setIfAbsent`. Date, BigInt, Map, Set, and binary values survive cold reads, workers, disk, and snapshots.
- `CacheCodec` preserves Maps by default (`mapsAsObjects: false`). Standalone generic MessagePack consumers can request the earlier object projection explicitly.
- Drizzle automatic query keys now use typed parameter hashing. Existing automatic query cache entries become unreachable; this is a cold query cache, not a correctness failure.
- Node and Edge use different value envelopes. Configure disjoint namespaces for the two runtimes.

### Changed defaults

| Option | `1.0.2` | `2.0.0` | Action |
| --- | --- | --- | --- |
| `autoPipeline` | `false` | `true` | Set `false` explicitly if you need the old request pattern. |
| `strictKeyValidation` | `false` | `true` | Fix malformed encryption keys before upgrading. |
| `CacheCodec.mapsAsObjects` | `true` | `false` | Set `true` explicitly if you depend on object projection. |
| Local/read-only counter, omitted or zero TTL | 60 s / immediate expiry | permanent | Always pass a positive TTL for rate limiters. |

The defaults `disableDisk: false` and `compression: 'zstd'` are unchanged. Confirm they match your deployment instead of assuming the upgrade adjusted them.

### Adapter contracts

- **Nest:** `TriCacheStore.wrap()` follows the `set()`/`mset()` TTL contract. Omitted TTL uses the engine default, `0` means indefinite, positive milliseconds convert to seconds, and invalid values throw. `@Cacheable` no longer infers milliseconds from round numbers; use `ttlUnit: 'milliseconds'`.
- **Edge:** tag adapter methods receive complete typed storage keys and must use them unchanged. Batch results must be returned under the exact supplied keys.
- **Backplane:** `backplaneStreamKey` is an encoded, namespace-scoped logical base, not a literal Redis key. Update external stream consumers, publishers, monitoring, and cleanup scripts.

### HTTP keys, TTLs, and admission limits

Default HTTP cache keys now include validated host/authority and port, so previously generated entries become unreachable. Forwarded-host identity still needs an application-owned trusted-proxy policy. Core scalar `get`, `wrap`, and `set` treat explicit TTL `0` as indefinite.

New bounded-work contracts can reject saturated origin/dependency work with `CacheCapacityError`, skip excess refreshes or Next.js stream cache writes, and reject oversized worker, codec, or snapshot inputs. Review limits and caller error handling before rollout. Limits bound admitted work, not total process RSS; see the [API reference](./api-reference.md) for options and defaults.

## Checklist

1. **Inventory storage.** List every Redis deployment, disk directory, snapshot path, Edge binding, relay, and external script that touches TriCache keys.
2. **Pick a rollout model.** Drain-and-cut-over, or isolated storage for the new fleet.
3. **Capture a baseline.** Record current hit rate, origin load, p99 latency, and Redis command counts so you can interpret the cold-start cost.
4. **Fix configuration.** Address malformed encryption keys, explicit Map projection, `autoPipeline`, counter TTLs, and adapter contracts.
5. **Upgrade atomically.** Deploy all Node and Edge writers and invalidators together against the new storage.
6. **Expect a cold cache.** Watch origin traffic and capacity limits while the cache refills. Per-process origin/background-refresh limits bound admitted work; fleet-wide origin capacity requires explicit application coordination, as in the production service example.
7. **Plan fresh counters and lock identities.** Old values remain in old storage but do not coordinate with the new fleet. Rehearse rate-limit and lock-protected workflows; do not blindly copy live counters or locks.
8. **Verify.** Confirm new keys under `tricache:v3:`, healthy invalidation consumers, and expected snapshot behavior before declaring success.
9. **Clean up old data.** Let old keys expire or remove them with deployment-owned tooling. `2.0.0` does not purge them.

## Rollback

Rolling back to `1.0.x` requires storage that `1.0.x` can read. Stop or isolate the new fleet before restoring old traffic. Retained isolated old storage may be reused after checking freshness, invalidation gaps, counter windows, and lock ownership; the upgrade has not deleted it. Otherwise plan a second cold start. Do not assume old cached data is still valid after authoritative data changed during the new deployment, and do not copy new-format records back into old storage.

Rehearse rollback against staging before production. The repository's production-readiness record still lists service-owner staging, an independent operator exercise, and an independent pilot as pending external gates.

## Scope of this release

`2.0.0` includes the work that was staged as `1.0.3` but never published, plus the remediation completed after it. The dated `1.0.3` changelog section is retained as a historical planning record. See the [changelog](./changelog.md) for the full list of fixes, changes, and validation evidence.
