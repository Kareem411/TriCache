# Origin admission experiment

This private benchmark tests an application wrapper around the existing cache
loader. Neither `OriginGate` nor `PLimitControl` is exported by TriCache.
Read [PROTOCOL.md](./PROTOCOL.md) before running or interpreting a result.

```sh
pnpm build
npm --prefix bench/origin-admission ci --ignore-scripts --no-audit --no-fund
node --test bench/origin-admission/gate.test.mjs tests/origin-admission-study.test.mjs
node bench/origin-admission/run.mjs --quick
node bench/origin-admission/run.mjs --measure
node bench/origin-admission/audit.mjs bench/results/origin-admission/<run-id>
```

Docker must be available. Only UUID-named study containers/networks are created
or removed. Published control endpoints bind to loopback; workload HTTP uses
the private bridge. Existing services, images and volumes are left alone.
The run directory includes an owned-resource journal for interrupted cleanup.
No automatic benchmark retries or failing-trial exclusions occur.

The wrapper is placed inside a cache miss callback:

```js
const gate = new OriginGate({ concurrency: 4, maxPending: 8, queueWaitMs: 120 });
const value = await cache.get(key, () => gate.run(() => origin.read(key)), 60);
```

Those values belong to this synthetic experiment. Choose per-origin limits
from actual dependency headroom and maximum fleet size before proposing a pilot.
The example has no distributed budget, tenant fairness, automatic retry, stale
fallback or per-request cancellation wiring. Different origins need separate
budgets, while cache instances sharing one origin need a shared local gate.
Wrapping the entire `cache.get` call would apply admission to hits and consume
multiple queue slots for same-key waiters, changing the experiment's behavior.

The queue deadline only prevents work from **starting** after its allowed wait.
It does not abort running database/API work. A caller abandoning its response
does not establish that downstream work stopped, so the gate retains an active
permit until the returned promise settles. The HTTP fixture has a separate
transport timeout; the origin's independently recorded work can outlive that
transport. Such downstream work is retained in the accounting and drain checks.

Read [the result note](../results-examples/2026-11-21-origin-admission.md) for the
decision, failed harness history, limitations and evidence locations. The useful
work denominator includes every offered request. Successful-response latency,
all-response latency, explicit rejections and late successes are separate fields.
A low rejection latency alone is not a performance benefit.
