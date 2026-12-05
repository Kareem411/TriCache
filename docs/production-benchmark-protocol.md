# Local production-candidate comparison protocol — December 4, 2026

This protocol is recorded before collecting the follow-up measurements. It prepares M5 using synthetic local traffic. M3 staging qualification and M4's independent operator exercise remain separate prerequisites for accepting the complete milestone. No independent service baseline, owner or deployment budget has been supplied. Do not describe these local measurements as a completed pilot or raise the 7/10 rating.

## Candidates and matching

- Starting candidate: the accepted M0 source/build snapshot, identified by its validation manifest and compiled-file hashes. Read it without modifying its frozen directory.
- Changed candidate: a new validated snapshot after the M3 and automated observability corrections, with separate source/build hashes and validation evidence.
- Simpler control: the existing disclosed `lru-redis` composition from the common comparison harness. Its singleflight, absolute-expiry envelope and mutation fences are benchmark-owned code.
- Use one copied comparison harness and dependency lockfile for every candidate. Keep each candidate's compiled package intact; record its library identity separately from the common harness identity. Freeze each benchmark workspace before collecting results.

Run default-availability TriCache and the simpler control under the same single-replica healthy contract, with invalidation backplanes disabled. Separately measure the changed candidate with opt-in invalidation read protection and the shared origin limiter. That configuration has a stronger consumer-progress requirement; label its costs separately rather than pooling it with the compatibility/control rows. Do not pass an unsupported strict option to the starting package and assume that it worked.

## Fixed local matrix

Use three repetitions with the harness's deterministic paired seeds and retained trace hashes. Run 600 scheduled requests at 100/s, concurrency 8, 64 L1 entries, 128 KiB L1 target, 96 MiB V8 old-space, a 192 MiB application container with one CPU, 128 MiB Redis, a 2 KiB immutable payload and 8 ms synthetic HTTP-origin delay. Preserve the existing TTL, mutation, value and container-accounting probes. Use the hot, pressure, churn and cold profiles. Cold means no workload warm keys; setup/probe time is reported separately.

Repeat pressure and churn at 32 KiB payloads with the same byte/container limits as a separate capacity condition. Do not pool payload sizes. Run the changed strict configuration separately over the four 2 KiB profiles. Keep its selected 500 ms consumer-progress deadline and shared eight-slot origin budget explicit in the report.

Run measured trials serially, with counterbalanced backend/candidate ordering. Retain every requested trial, including failed setup, incompatible contracts, host-stalled captures and cleanup failures. Do not run profiles or unrelated validation containers concurrently with the measured trials. Record the Docker daemon identity and disclose that unrelated host services are uncontrolled. Use no CPU profiler or forced GC inside the measured interval.

## Report and decision

Report scheduled and service p99, dispatch backlog, errors/rejections/timeouts, CPU, total cgroup memory, Redis commands/bytes, physical origin attempts and freshness together. Join only identical trace hashes and contracts. Include the independent M3 fault report rather than treating the healthy single-replica comparison as fleet failure evidence.

These are correctness and operability changes, not a proposed elective optimization. No speedup is a required outcome; slower or inconclusive results remain visible. Three repetitions describe this local screen, not statistical significance or superiority. Any later elective optimization requires a new predeclared primary metric, at least six counterbalanced paired seeds, five of six improved pairs, at least 10% median improvement, at most 5% median CPU/service-p99 regression, and no correctness/resource failure, as specified in the implementation plan. Reject unsupported optimizations.

An accepted M5 record additionally requires M1–M4's complete gates and the service's absolute budgets. Until the external operator/staging prerequisites exist, local comparisons are preparation with explicitly limited scope. No physical-storage, provider, production ROI or pilot claim follows from this matrix.
