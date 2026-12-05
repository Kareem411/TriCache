# M4 operator exercise and staging handoff

This exercise completes the human part of [M4](./production-implementation-plan.md#m4-verify-an-operator-can-act). Automated telemetry and alert checks are necessary preparation. They do not establish that another operator can diagnose an incident or that a real service can roll back safely. No participating service owner or independent operator is recorded in this repository.

## Agree the exercise before injecting faults

Keep the completed record private with the service's operational evidence. Record the service, owner role, independent operator role, approved staging environment, authoritative origin, representative traffic, maximum replicas including rollout overlap, and previous compatible application image. Identify the exact source/build/image fingerprints and the monitoring configuration.

Agree numeric diagnosis, fallback cutover, recovery and previous-image rollback limits before the exercise. Also agree request p99/deadline, allowed rejections/errors, physical origin concurrency/connections, fleet request rate, total container/fleet memory, and data-class freshness. The local M3 protocol is synthetic evidence and is not a substitute for these service-owner limits.

Do not inject faults into production or reuse a production Redis keyspace. Keep previous/new storage isolated when their protocols differ. Verify access to the origin route and rollback image before starting. The exercise controller retains the original limits, raw observations and cleanup outcomes even if the exercise fails.

## Verify monitoring first

1. Scrape the service's protected `/metrics` endpoint. Verify `tricache_app_request_duration_seconds_count`, `tricache_app_requests_total` and `tricache_app_origin_calls_total` against a known request, a forced miss and a direct-origin read. Include rejected/error responses. Cache fetch counters do not include every bypass attempt.
2. Compare `tricache_app_container_memory_bytes` with the platform's total cgroup usage. It has one sample per container, without a cache namespace label. Do not replace it with RSS, heap or L1 entry accounting. An unavailable cgroup metric must remain absent.
3. Render `dashboards/tricache-inventory.rules.yml` from the deployment's desired targets and namespaces. Match `job`, `instance` and `namespace` after scrape relabeling. Load the inventory independently of the applications, together with the shipped alert rules. Confirm that a failed scrape, a removed target, and a missing required series are visible. The inventory example is not an inventory of the service's actual deployment.
4. Run `node scripts/check-service-observability.mjs`. Keep its report, rule fixtures and exporter-format check. The legacy cache exporter has two retained `_ms` naming warnings; the new service and origin metrics must pass lint without warnings.

## Diagnose, cut over and recover

The fault controller records the injection time and withholds the fault identity from the operator until the diagnosis is recorded. Use the already approved staging fault mechanism. For a local synthetic reference, the M3 rehearsal provides invalidation loss with a healthy Redis data channel, Redis stop/restart, and origin saturation as separate scenarios.

1. Record alert receipt and diagnosis timestamps. An active `tricache_backplane_read_protection_active` with a working Redis data ping indicates an invalidation-consumer problem; a closed breaker does not prove the consumer is healthy. Check both namespaces and every desired replica.
2. Compare request p99/error classes, `tricache_origin_active`, `tricache_origin_capacity`, `rate(tricache_origin_rejections_total[1m])`, actual origin calls and container memory. Capacity exhaustion and freshness protection are separate conditions. An absent series is an instrumentation incident, not a healthy zero.
3. If the agreed origin headroom permits it, use the application's authenticated route switch to select its bounded authoritative path. Cache loaders and direct reads must share the same limiter. Record first safe fallback response, cutover completion, origin amplification and all rejections. Do not add retries or a second origin budget. A write reporting `originCommitted: true` with failed invalidation publication must not be retried as if it never committed.
4. Restore the dependency. Keep protected reads closed until a fresh consumer challenge establishes progress. Verify authoritative versions and validity deadlines through fresh replicas before restoring the cache route. Record recovery time, p99, wrong-namespace/stale/expired responses and physical reservations after drain.
5. Separately roll back to the supplied previous compatible application image in staging under representative traffic. Verify restored readiness, authoritative values and storage compatibility. A route switch or restart of the same image is not this binary rollback.

## Decision record

Record the agreed limit, observed duration and pass/fail for diagnosis, cutover, safe-read recovery, SIGTERM drain and previous-image rollback. Attach raw request/origin/metrics evidence, source/build/image identities, incident actions and cleanup. Record every freshness, isolation, resource or error-budget violation, including failures during an otherwise successful exercise.

The independent operator records whether the runbook was sufficient and which steps needed maintainer help. The service owner accepts or rejects the result against the original limits. Until those records exist, M4's independent operator gate and M3's staging/previous-image rollback gates remain pending; the production-fit rating stays 7/10.
