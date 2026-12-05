# Three-replica service integration reference

This runnable local example demonstrates the two-tier production integration: three separately limited Node.js application containers, disposable Redis and a separate authoritative HTTP origin. It shares one four-slot limiter across both cache namespaces, cache fills, writes and direct-origin fallback in each process. It enables opt-in invalidation read protection and serves explicit capacity, freshness, deadline and partial-write errors.

The origin is synthetic and keeps at most 1,024 written keys in memory. This example is preparation for a real integration, not a qualified deployment or an independent pilot. Replace the authority and obtain service-owner limits before staging. The [M3 protocol](../../docs/m3-rehearsal-protocol.md) and [operator exercise](../../docs/m4-operator-exercise.md) define the separate failure and operational evidence.

## Start locally

Build the package with `pnpm build`. Generate four independent random tokens of at least 24 characters and put them in a private `.env` beside `compose.yml`:

```text
APP_READ_TOKEN=<independent random value>
APP_CONTROL_TOKEN=<independent random value>
METRICS_TOKEN=<independent random value>
ORIGIN_TOKEN=<independent random value>
```

The `.env` file is ignored. Do not reuse tokens across roles. From the repository root:

```sh
docker compose --env-file examples/production-service/.env -f examples/production-service/compose.yml up --build -d
```

Applications bind only to `127.0.0.1:3101`, `:3102` and `:3103`. Origin and Redis have no published ports. Containers have explicit memory/swap and CPU ceilings: 256 MiB/0.5 CPU per application, 128 MiB/0.25 CPU each for origin and Redis. The five workload containers total 1 GiB and 2 CPUs in configured ceilings. Do not start more than three application replicas without resizing the declared fleet budget. The per-process limiter provides concurrency control, not a fleet requests-per-second cap; use the deployment's gateway/origin admission for that requirement.

Use an HTTP client that obtains authorization values from the private environment; do not put real credentials in URLs or logs:

| Endpoint | Required bearer token | Behavior |
| --- | --- | --- |
| `GET /livez` | None | Process liveness only. |
| `GET /readyz` | Control | Selected-route readiness; dependency availability still needs real request checks. |
| `GET /value?namespace=service&key=item` | Read | Cache or bounded authoritative fallback. |
| `POST /write?namespace=service&key=item` | Control | Authoritative write followed by acknowledged invalidation. |
| `GET /metrics` | Metrics | Service histogram, physical attempts, one cgroup-memory series, shared origin budget and both cache namespaces. |
| `GET /admin/state` | Control | Sanitized readiness and budget diagnostics. |
| `POST /admin/route` with `{"mode":"origin"}` | Control | Explicit cutover to the shared bounded origin route. |
| `POST /admin/route` with `{"mode":"cache"}` | Control | Allowed only after consumer progress has recovered. |

The second namespace is `service:a`. A read token cannot write, administer or scrape metrics. There is no fault-injection endpoint in this example. Administrative access is read-only unless the caller possesses the distinct control credential.

## Failure and shutdown contract

The external request deadline is two seconds. An abandoned/timed-out caller stops waiting while its origin promise retains capacity until it settles. The HTTP origin transport has a separate five-second bound. A transport failure cannot prove that arbitrary work inside a real origin stopped; enforce origin-side limits and qualify its cancellation behavior before deployment. There are no automatic retries or an origin queue.

On SIGTERM, readiness closes, new work rejects, caches are destroyed and physical work drains within five seconds; Compose allows seven seconds for process exit. Missing/failed invalidation publication after an origin write returns `503 invalidation-unacknowledged`, `originCommitted: true` and the committed version. Verify the authoritative result instead of blindly retrying the mutation. The strict read guarantee starts at observed consumer failure or the 500 ms progress deadline, not at the beginning of an undetected partition.

The CLI resolves Redis once at startup and pins that address for the process lifetime, matching the local server-loss rehearsal. Restart the application after changing that address. DNS loss, address migration and provider discovery behavior require separate qualification; this example does not claim them.

For monitoring, render `dashboards/tricache-inventory.rules.yml` using the actual scrape addresses and the two namespace labels. Store metrics credentials in the Prometheus secret mechanism and protect administrative access. The observability fixture checks missing targets/series, counter resets and exporter format. The M3 rehearsal checks real count reconciliation and cgroup observations across its fixed fault matrix. Neither substitutes for an independent operator exercise or a rollback to a previous compatible application image in staging.

Remove only this example's owned local stack:

```sh
docker compose --env-file examples/production-service/.env -f examples/production-service/compose.yml down
```
