# Minimal pilot trace format

**Status:** proposed `pilot-trace/v0`; review this format with one prospective user before implementing an importer. It is designed to preserve workload shape without collecting customer values or raw identifiers. This is a privacy-conscious proposal, not a guarantee that an export has been anonymized safely.

The importer is intentionally not part of this milestone. First confirm that a prospective user can produce these fields, that the fields answer the agreed pilot question, and that the privacy review accepts the anonymization method.

## Package layout

```text
pilot-trace/
  manifest.json
  events.jsonl
  metrics.jsonl                 # optional aggregate observations
  README.txt                    # capture notes and known gaps
```

`events.jsonl` is newline-delimited JSON. One event per line. The package must not contain raw cache keys, values, payloads, authorization data, tenant names, user IDs, URLs with identifiers, or unreviewed application logs.

## Manifest

```json
{
  "schema": "pilot-trace/v0",
  "trace_id": "private-run-alias",
  "captured_at": "2026-01-01T00:00:00Z",
  "duration_ms": 3600000,
  "time_origin": "monotonic-relative",
  "time_unit": "ms",
  "key_id_method": "pilot-secret-hmac-sha256-truncated-32-hex",
  "key_id_secret_shared": false,
  "replica_id_method": "stable-anonymous-label",
  "source": "application-instrumentation",
  "fields_missing": [],
  "notes": "No payload values or raw identifiers included."
}
```

Required manifest rules:

- `time_origin` must be relative monotonic time where possible. Do not merge wall-clock timestamps from different hosts without recording the uncertainty.
- `key_id_method` must produce stable IDs within this trace. Keep the HMAC secret private and never commit it.
- `key_id_secret_shared` is an exporter declaration only; an importer cannot prove the secret is absent from other files or systems.
- `trace_id` is an alias, not a customer or service name.
- Unknown values go in `fields_missing` or as JSON `null`; do not infer them from TriCache defaults.
- Record whether the source sampled events, dropped events, or joined data from multiple collectors.

## Request and cache events

Each request is a `request` event. Cache-tier observations are optional and must be marked as observed rather than inferred.

```json
{
  "event": "request",
  "t_ms": 1234.5,
  "request_id": "r_000001",
  "key_id": "k_7c1a2e9b4f0d1234",
  "replica_id": "replica_02",
  "operation": "read",
  "payload_bytes": 4096,
  "ttl_ms": 60000,
  "started_ms": 1234.5,
  "completed_ms": 1238.2,
  "status": "hit",
  "tier": "redis",
  "origin_latency_ms": null,
  "origin_attempted": false,
  "error_class": null
}
```

Allowed `operation` values are `read`, `write`, and `delete`. `invalidate` is represented by an invalidation event. Allowed observed `status` values are `hit`, `miss`, `error`, and `unknown`; allowed `tier` values are `l1`, `spill`, `redis`, `origin`, and `unknown`.

Rules:

- `request_id` need only be unique within the package; it is not a production trace ID.
- `key_id` is required for a request and must remain stable for the same source key. It must not be reversible from the package.
- `payload_bytes`, `ttl_ms`, `origin_latency_ms`, `started_ms`, and `completed_ms` are optional numeric observations. Preserve the original unit in the field name and use `null` when unavailable.
- `origin_attempted` is a measured boolean when available. It must not be inferred from `status` or a cache miss.
- `replica_id` is required when routing is known. Use `null` for an unroutable request.
- For writes, include the new payload size and TTL if known, but never the value. If the application has a safe version counter, it may include an integer `version`; do not include timestamps or identifiers that reveal customer data unless approved.

## Invalidation events

In v0, invalidation events are **observational only**: preserve their timing, declared scope, and anonymized target for analysis, but do not apply them to cache state during replay. A target ID alone does not reveal which request key IDs are members of a tag or prefix. Key membership and hierarchical/pattern semantics would be needed for faithful replay. Before a later version replays tag or prefix invalidations, agree on an approved, privacy-reviewed membership representation with the pilot team. Do not infer membership from similar IDs or event order.

```json
{
  "event": "invalidation",
  "t_ms": 2345.0,
  "invalidation_id": "i_000014",
  "scope": "key",
  "target_id": "k_7c1a2e9b4f0d1234",
  "replica_id": "replica_01",
  "source": "application-write",
  "completed_ms": 2347.0,
  "delivery": "observed"
}
```

Allowed `scope` values are `key`, `tag`, `prefix`, and `all`. `target_id` is an opaque, approved stable HMAC ID for the scope; omit it for `all`. Allowed `delivery` values are `observed`, `attempted`, and `unknown`. Do not claim peer delivery from a publisher-side event. A `key`-scoped ID may match a request ID for descriptive analysis, but v0 still does not execute the invalidation during replay.

## Optional aggregate metrics

`metrics.jsonl` may contain periodic observations without request-level identity:

```json
{
  "event": "metric",
  "t_ms": 60000,
  "replica_id": "replica_02",
  "requests": 18000,
  "reads": 16500,
  "writes": 1200,
  "invalidations": 300,
  "origin_reads": 1400,
  "redis_commands": 28000,
  "p95_ms": 4.8,
  "p99_ms": 16.2,
  "cpu_ms": 21000,
  "cgroup_memory_bytes": 128000000,
  "redis_state": "healthy"
}
```

Aggregate metrics must identify their observation interval. `redis_state` is `healthy`, `degraded`, `unavailable`, `recovering`, or `unknown`; it is an observation from the team's monitoring, not a runner-inferred label.

## Mechanical validation before replay

An importer can check syntax and declared structural constraints. It cannot prove that a producer anonymized identifiers correctly, obtained consent, preserved every event, or described capture gaps honestly. Reject or quarantine a package when these **mechanical** checks fail:

1. `schema` is unsupported or required manifest fields are missing.
2. JSON is malformed, event types are unknown, numeric fields are negative/non-finite, or `t_ms` is outside `[0, duration_ms]`.
3. A request has no `key_id` or an event has an invalid field shape. The importer may flag values matching known sensitive formats for manual review, but that heuristic is not proof that the remaining IDs are anonymous.
4. `completed_ms < started_ms`, an invalidation has an invalid scope, or a replica ID is missing where required. The importer cannot verify what a `replica_id` refers to.
5. Duplicate request IDs, duplicate invalidation IDs, or impossible field combinations are found.
6. `fields_missing` is not an array of strings or the package layout/readme required by the agreed pilot is absent. This check validates declaration shape only; it cannot discover omissions the exporter did not report.

Validation should produce a report containing counts, time range, key cardinality, payload-size quantiles, TTL quantiles, read/write/invalidation counts, replica distribution, missing fields, and rejected lines. It should not print key IDs or event payloads.

## Exporter and privacy review

Before export, the pilot team's data owner must attest separately that:

- raw keys, values, payloads, credentials, customer/tenant/user identifiers, and sensitive URL parts were removed;
- `key_id` values use a stable keyed transform for the agreed capture, the secret is not in the package, and the remaining IDs cannot reasonably be linked back by the recipient;
- replica labels and timestamps do not reveal sensitive topology or identities beyond what the pilot needs;
- sampling, dropped events, clock uncertainty, routing gaps, unavailable origin measurements, and all other known capture omissions are disclosed;
- collection, transfer, access, retention, and deletion have been approved by the team.

Record the attestation, reviewer role (not personal identifying details unless approved), review date, and limitations in the private pilot record. A JSON field or importer check cannot establish these facts. Do not place an unreviewed production trace in this repository or run directory.

## Replay semantics and limits

Replay may preserve relative request timing, supplied pseudonymous key identity, operation type, payload-size/TTL metadata, and replica routing when those fields exist and the pilot approves their use. In v0, invalidations remain observational and are **not applied** to replay state. Even for other fields, replay may not reproduce:

- the team's origin implementation, database contention, or real origin capacity;
- Redis topology, network distance, failover, command mix, or server-side eviction unless separately modeled;
- application serialization, compression, encryption, GC, framework middleware, or background work;
- exact clock alignment across replicas or missing/sampled events;
- payload-dependent CPU unless a safe synthetic payload generator uses the recorded size and shape classes;
- production co-tenancy, host contention, or customer traffic after the capture window.

Reports must call this a replay approximation and list which fields were synthetic. Compare the current stack, tuned two-tier baseline, TriCache with disk disabled, and optional ordinary spill under the customer's resource/freshness limits. Do not enable verified spill or a new admission policy for the first replay.
