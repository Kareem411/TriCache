# Verified-spill enforcing pilot — frozen protocol v1

This protocol precedes the first enforcing performance run. Keep the gate limits, exact-envelope comparison, entry exclusions, and current L1 expiry semantics unchanged. Do not cap test entries or pad Redis TTLs in this benchmark. Low eligibility or zero actual skips is a result, not a reason to retune.

## Design

Use the existing seeded Docker HTTP harness and four controls:

- `tricache-3tier-verified`: actual default-off `verifiedSpillExperiment` enabled.
- `tricache-3tier`: unchanged spill admission.
- `tricache-2tier`: same fixed L1, disk disabled.
- `tricache-2tier-expanded`: disk budget added to L1, same container ceilings.

`--verified-spill-study` selects generational Redis hash envelopes for **all four** TriCache adapters, including controls. This isolates enforcement from a string-versus-hash storage change. No shadow learner, profiling, altered clock, test interception, or backplane is enabled. Entry and byte limits remain disclosed; expanded RAM is not an identical heap footprint.

Pilot command, after building:

```sh
pnpm bench:compare --verified-spill-study --providers tricache-3tier,tricache-3tier-verified,tricache-2tier,tricache-2tier-expanded --profiles pressure,scan,shift --repetitions 3 --requests 3000 --rate 300 --seed 12648432
```

36 trials, about 10 seconds offered load each. Rotate provider order using the existing protocol; pair traces within profile/repetition. Payload 2KiB, TTL 60s, origin delay 8ms, fixed L1 256 entries/1MiB, disk 8MiB on tmpfs, one app CPU/192MiB/96MiB heap; Redis one CPU/128MiB with 70% maxmemory and `allkeys-lru`. This is a bounded pilot, not a production trace or statistical power claim.

Run a separate quick wiring smoke first; it cannot count as performance evidence. Preserve failed, zero-skip, and unfavorable trials. Record compiled image fingerprints, raw traces/requests, measurement boundaries, cleanup, and every gate reason. Gate counters are cumulative; report measured before/after deltas separately from priming.

## Predeclared go/no-go gates

1. No request, identity/checksum, stale-version, or expired-value flags; freshness/singleflight/mutation preflights pass. No OOM, incomplete trials, leaked containers, or undrained physical probes. Any failure blocks a recommendation.
2. The enforcing adapter must acknowledge the requested option and return valid bounded gate ledgers. A completed trial with zero actual skips is **not** an achieved-skipping performance result.
3. To justify a larger study, require at least 30 measured actual skips per enforcing trial in at least two profiles; otherwise report inadequate exposure. No post-hoc gate retuning.
4. For each exposed profile versus unchanged three-tier, trial-median app CPU must improve by at least 5%; median total p99 must not worsen by more than 5% or 2ms (whichever is larger); origin attempts must not increase; Redis commands must not grow by more than 10%. These are engineering screening limits, not significance tests or production guarantees.
5. Always report individual regressions/ranges and all four controls, even if aggregate screening limits pass. Full request latency includes offered-load backlog; service latency is separate. Disk writes and final file count are different: use physical write counters only where available, and never infer avoided writes from net file counts.

## Failure and shift evidence

The `shift` profile measures changed residency with the actual option. The existing `pnpm test:spill-failures` suite separately exercises controlled Redis eviction/pause/outage, invalidation, hard expiry, origin errors, and retained-disk availability. Its test-hook fault cases are not performance or real-option workload-outage measurements.

Before any production recommendation, extend outage/eviction load phases to the real option across all four controls, quantify origin amplification and recovery under concurrent arrivals, and exercise live selected-feedback exploration. This pilot does not substitute fault-suite timings for outage p99, and does not claim fleet consistency.

Passing this pilot permits only a larger held-out experiment. Keep defaults/presets unchanged.

## Frozen successor candidate v1b: local repeat-only probe filter

The v1 screen failed. Do not rerun or retune v1. A single successor may be measured using `verifiedSpillCandidate: 'repeat-only'`: before decoding, Redis probe, or rate-slot reservation, require the existing spill entry's `hits >= 2`. Gate eligibility, exact Redis value/version/expiry proof, two physical slots, eight-probes/second budget, permit lifetime, fences, and cleanup remain identical. Filtered candidates take the unchanged normal disk-save path. No remote ack/history, TTL padding, frequency sketch, learned model, counters, or additional Redis calls are introduced.

The hypothesis is limited: fewer candidates should need proof traffic, with potential omission of cold entries. It does **not** assume that `hits >= 2` predicts future reuse or positive net benefit. The v1 232 actual skips do not establish avoided physical-save counts.

Run one fresh, predeclared 45-trial pilot with the same workload/resources but a new seed (`12648433`), selecting both `tricache-3tier-verified` and `tricache-3tier-repeat` alongside unchanged three-tier, fixed two-tier, and expanded-RAM controls. This pairs the old and filtered candidates on identical traces. Do not compare to v1 as if same-seed paired: retain it only as historical context. Before execution retain filter-count deltas in every trial artifact, run a quick wiring smoke, and use the same >=30 actual skips per repetition in at least two profiles, at least 5% CPU improvement versus baseline, p99 regression limit, origin nonincrease, and Redis command +10% limits versus both baseline and unrestricted verifier. Require at least 30 filtered entries per repetition and >=30% fewer proof probes than unrestricted in at least two profiles. Any change after run start invalidates it.

After performance screening, exercise the exact repeat-only option under workload-level Redis eviction/outage and measure origin amplification; the current fault suite does not yet run this filter option through its outage matrix. Keep defaults unchanged regardless of a pilot pass.
