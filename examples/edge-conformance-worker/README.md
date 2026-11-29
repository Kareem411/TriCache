# Disposable Cloudflare conformance worker

This source is a provider test fixture, not a deployed service or evidence of a live pass. Bundle it with the repository's `tricache/edge` sources using your approved Worker build. Bind a **dedicated disposable** KV namespace as `TEST_KV`, a Durable Object namespace/class `ConformanceObject` as `TEST_DO`, and a private `CONFORMANCE_TOKEN` secret.

Authenticated POST requests to `/kv` exercise KV; `/do` exercises native Durable Object storage. The shared suite writes 260 run-scoped values to cross the adapters' 256-key page boundary, verifies ordered batches, complete discovery, exact tag addresses and scoped clear isolation, then deletes its own keys. Never point this fixture at production bindings. Remove the deployment and disposable resources after testing.

A KV test can fail because writes or listings are not yet visible. Retain that outcome; do not interpret an immediate round-trip pass as a cross-location propagation guarantee. This fixture does not establish concurrent-generation correctness or fleet linearizability. Add platform-location/concurrency experiments only with a separate stated acceptance contract.

Local model tests cannot substitute for these native-platform checks. Deployment, credentials, live results and provider charges require the team's actual account and disposable bindings; none are supplied or created by this repository.
