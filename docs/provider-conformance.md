# Adapter conformance scope

The shared conformance suite in `scripts/lib/edge-conformance.ts` exercises round trips, ordered batch misses, pagination beyond 256 keys, supplied tag addresses, scoped clearing and exact cleanup. It uses a fresh random prefix, bounded eight-operation batches, and only deletes keys belonging to that invocation. If a write fails, the suite waits for its admitted peers before cleanup so a late write cannot recreate a deleted test key.

The unit suite runs Upstash/KV/DO adapters against local immediate-visibility models. This verifies adapter logic and the test fixture, not live authentication, KV propagation, Durable Object input gates, concurrent generation semantics or cross-location consistency.

## Live Upstash

Use a dedicated disposable database and set `TRICACHE_CONFORMANCE_UPSTASH_URL` and `TRICACHE_CONFORMANCE_UPSTASH_TOKEN` privately. After `npm run build`, run:

```sh
node scripts/check-edge-provider.mjs --confirm-disposable
```

Missing credentials are a nonzero, **not-run** result. The script does not create resources, print credentials, use a generic production Upstash variable, run unscoped clear, or claim that an omitted provider check passed. A failed cleanup also fails the check. Provider tests can consume metered operations.

## Live Cloudflare

The fixture at `examples/edge-conformance-worker/worker.ts` runs the same checks inside a Worker and a native Durable Object. Bind disposable test resources and a private token following its README, then invoke the authenticated POST endpoints. A KV immediate-visibility failure is meaningful; preserve it instead of turning retries into an undocumented stronger guarantee.

No cloud resources, account credentials or live passes are supplied by the repository. Before calling an adapter production-validated, retain the provider/runtime version, deployment configuration, invocation location, exact result, cleanup outcome and the consistency contract tested. This suite deliberately does not certify fleet-wide freshness.
