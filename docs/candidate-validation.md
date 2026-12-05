# Freeze and validate a production candidate

Run this gate before treating earlier test totals as evidence for the assembled candidate. The runner copies tracked and untracked non-ignored files into a new directory outside the working tree. It leaves the working tree's dependency junction and compiled output alone.

```sh
node scripts/validate-production-candidate.mjs --output /absolute/new/candidate-directory
```

Use an approved temporary location on Windows, for example `C:/Users/<user>/AppData/Local/Temp/opencode/tricache-candidate-<unique-id>`. The output directory must not already exist for the first run. Requirements are Node 24 with SQLite, the package's pinned pnpm version, Docker with Linux containers, and access to the pinned package/container dependencies. This is a local validation run; it does not create cloud resources or publish artifacts.

The gate runs Windows or the current host's full checks, then Linux checks in the validation image, then the container fault probes. Both full-check stages require a disposable live Redis. Checks include source/test types, both lint scopes, the separate rehearsal regression suite, unit tests and the README badge, required Redis integration tests, package build and outside-workspace consumers/worker, production configuration smoke, spill crash recovery, and documentation. The container stage exercises shutdown, storage permissions, Redis recovery, rollout, five deliberate replica faults, and the Prometheus rule fixture.

For a review between stages, use `--stage freeze`, then run `--stage local`, `--stage linux`, and `--stage containers` against the same output directory. Resume with the script in `<output>/source/scripts/` if the working tree's runner has since changed. Each stage can be recorded once. A failed attempt remains evidence; fix the working tree and create a new candidate directory. The manifest is passing only when every stage and its cleanup passes. CI configuration is not a hosted pass, and this gate does not qualify an external provider, a physical storage device, or an independent pilot.

## Evidence

`manifest.json` records the starting branch/commit, a SHA-256 fingerprint over source-file identities and hashes, toolchain information, exact commands and deadlines, test outcomes, compiled-file hashes, container image identities, and cleanup results. `starting.diff`, `refs.txt`, and `status.txt` retain the starting Git state. Full logs and machine-readable reports stay alongside the snapshot, including failed checks. Source hashes are checked before and after validation. Container probes use the recorded host build, and Linux's independently produced build has its own recorded hashes.

Do not combine results from different source fingerprints. Keep the output directory and its manifest together. Preserve an earlier failure even if a subsequent candidate passes. Update the README badge only from a successful complete unit run.

## Rehearsal failure contract

The fast file/IPC rehearsal remains a diagnostic for the availability defaults. It can observe an old peer value after invalidation loss; a passing rehearsal does not enforce the proposed degraded-read policy or establish HTTP service readiness.

Replica startup and each correlated IPC request have a ten-second deadline. Graceful exit has a three-second deadline. Cleanup awaits termination and escalates from SIGTERM to SIGKILL if necessary. A crashed process, a failed spawn, or a disconnected IPC channel rejects outstanding requests. A late reply cannot satisfy another request.

The Docker controller uses thirty-second phase/exit deadlines, ten-second Docker command limits, and a separate five-minute image build limit. It records logs and container state even when the app exits before a phase marker. Containers are named before launch, so a lost launch response still leaves a known cleanup target. Cleanup removes only owned resources and checks that no labeled containers or networks remain.

```sh
pnpm check:rehearsal-runner
pnpm test:rollout-docker
```

The full container validation also injects startup crash/stall, reply crash/stall, and exit stall with `ROLLOUT_FAULT`. These runs must fail promptly, emit a failing replica report, and finish cleanup with no owned resources. An expected failure is recorded as a successful supervision assertion, never as a passing rollout scenario.

## Local validation record — December 1, 2026

M0 passed on the frozen, uncommitted `1.0.3` candidate with source fingerprint `cbc9366b7b3d58042a88f20d592c288d7a04d3f1d505342552fc1d1448f87ea0`. Windows and Linux each passed 1,426 unit tests, 72 required live Redis tests, eight rehearsal supervision regressions, both lint scopes, type checks, build/package/worker checks, production smoke, spill crash recovery, and docs. The recorded builds each contain 63 hashed compiled files.

Shutdown, storage permission recovery, Redis recovery, normal rollout, all five deliberate replica faults, and Prometheus rule checks passed their respective assertions. Failure reports remained available when a child exited before its first phase marker; owned child termination and Docker cleanup completed. The known stale-peer result still reproduced during invalidation loss, so M1 remains necessary.

The repository evidence records are `bench/results-examples/2026-12-01-production-candidate-validation.md` and its adjacent JSON file. They identify the full external manifest and retained logs. Reporting-only updates to this page and the plan were made after the frozen candidate run. The rating stays 7/10; hosted CI, staging service exercises, provider/device qualification, and the independent pilot are not claimed by this local result.

## Assembled follow-up validation — December 4, 2026

The final follow-up candidate `48a9a2cf-75b1-424b-8081-55fab9e33ce2` passed the complete local, isolated Linux and container stages. Its source fingerprint is `dcad96e795fa934d72803659b18731d2393a4130dbd3b44aef9701dd7b94dc05`.

| Platform | Full unit tests | Required live Redis tests | Hashed compiled files |
| --- | ---: | ---: | ---: |
| Windows | 1,515 | 82 | 63 |
| Linux x64, 4 GiB / 2 CPUs | 1,515 | 82 | 63 |

Both platforms passed types, both lint scopes, supervision and HTTP/service regressions, build/package/worker consumers, origin-capacity stress, production configuration smoke, spill crash and documentation checks. Shutdown, storage, Redis recovery, the three-application service reference, normal rollout, all five deliberate crash/stall supervision assertions and Prometheus checks passed. Every owned cleanup passed; no cleanup errors were recorded. Expected crash/stall subprocess failures are distinct from their passing supervision assertions.

The manifest is `C:/Users/zadka/AppData/Local/Temp/opencode/tricache-production-followup-candidate-20261204-02/manifest.json`, SHA-256 `284b1abb7c6cd1156d9e9daca5e9cec09d222ea51eab907b089a810280fb7b38`. It retains original source/build hashes, exact commands, image identities and complete logs. The earlier passing follow-up snapshot is retained separately at `tricache-production-followup-candidate-20261204-01`; subsequent benchmark-harness corrections were frozen and validated in snapshot 02 rather than amending its predecessor.

The local [M3 matrix](./m3-validation.md), [automated M4 evidence](./m4-validation.md), [operator exercise](./m4-operator-exercise.md) and [comparison protocol](./production-benchmark-protocol.md) have distinct scopes. Service-owner staging, an independent operator, previous-image rollback and an independent pilot remain external gates. The rating stays 7/10. This section and other reporting updates were written after the freeze and are outside the accepted source fingerprint.

On December 5 the local branch and package candidate were renamed to `2.0.0` to reflect breaking changes. The frozen manifests retain their original `1.0.3` labels and hashes. The version bump and migration-documentation edits are outside those fingerprints; the historical 1,515/82 totals do not constitute full validation of the newly labeled checkout. A final release candidate still requires a new freeze and the applicable validation gates.

## 2.0.0 stability attempt — December 5, 2026

The renamed `2.0.0` checkout was frozen three times at HEAD `4413045776370bb008deca6d11ee2c3d569d5164`. All three attempts are retained; none completed the gate.

| Attempt | Candidate | Outcome |
| --- | --- | --- |
| 1 | `a4b78923-ccff-40f3-83f6-e9323dd77b07` | Interrupted during the Linux stage. |
| 2 | `b16f2a49-c742-48f1-93fb-18a8081f4200` | Local stage failed a snapshot-cancellation assertion; Docker became unreachable during the Linux stage. |
| 3 | `4305bc31-6429-4e69-a081-ca200143da6c` | Local and container stages passed; Linux build hit its 300-second command deadline. |

Fingerprint `dc2f8860564bffc3dbff6b4d9ab980a8b94a0216f7d6247f636644856bd1245f` covers attempt 3. Windows and isolated Linux each reported 1,517 passing unit tests across 128 files and 82 required live Redis tests across 12 files. Both platforms passed source/test types, both lint scopes, the rehearsal supervision suite, badge checks and documentation. Windows additionally passed its package build (64.9 s), package and consumer checks, production-start smoke, spill crash recovery, the M3 rehearsal and origin-capacity stress. Those build-dependent checks were skipped on Linux after its build timeout. Every container assertion passed, including the five deliberate crash/stall supervision cases, Prometheus, and all owned cleanup, with no cleanup errors.

The recorded Linux failure was the `pnpm build` command: `timedOut: true`, `signal: SIGKILL`, elapsed 302,326 ms. Its log shows ESM and CJS success at about 1.6 s and a declaration build reporting success at 269,535 ms. A separately rebuilt diagnostic image from the same frozen source, run with `--cpus 2 --memory 4g`, completed the build with exit code 0 in 53.8 s including container startup. This is separate diagnostic evidence, not a replacement for the failed stage. Host measurements after the failed run showed 73% CPU load, 3.9 GB free RAM of 15.3 GB, and disk space near the disk tier's 10% threshold. Contention is plausible but not established as the timeout's cause; an intermittent post-build lifecycle problem is not excluded. No full-gate pass is claimed.

Investigation of the snapshot assertion exposed a deterministically reproduced defect: a snapshot response whose body arrived after the deadline was left unread instead of cancelled. `src/utils/snapshot-transfer.ts` now cancels the late body before throwing on an already-aborted signal, and `tests/snapshot-transfer-limits.test.ts` gained regressions that fail without the fix. Two consecutive local full runs after the fix passed 1,517/1,517. The exact cause of the original stalled-body assertion remains uncertain because asynchronous SigV4 signing can consume its deadline before fetch starts.

The earlier one-off disk-encryption round-trip failure remains unexplained. That test passed 6/6 in isolation and in both subsequent full suites. A bounded-write timeout is possible, but no failing-case shedding statistics were captured. Low host space alone does not establish its cause: a fresh tier does not check host space until its 2,000th write. Earlier rehearsal timing failures likewise remain evidence of sensitivity, not proof that process-lifecycle defects have been ruled out.

The user stopped further Docker qualification and cache cleanup, accepting the current host space. The diagnostic image was removed; the failed manifests remain unchanged. This reporting update is outside the frozen fingerprint. Waiving another run does not turn the incomplete Linux stage into a pass.

No publication, commit, tag or deployment occurred. Published npm remains `1.0.2`. The rating stays 7/10, and hosted CI, service-owner staging, previous-image rollback, an independent operator, a live Edge provider and verified physical storage remain unqualified.

## 2.0.0 complete frozen validation — December 5, 2026

After the user reauthorized Docker validation, a new snapshot completed all three stages without changing the command deadlines or correctness gates. Candidate `aa785255-464b-4b37-adac-8d544fd4a3ec` has source fingerprint `e4a626ec6c307b54c9f74fd5601a875f3b438710457a1b58a13f667c5f2074e5`. Its manifest records `passed: true`; the preceding failed attempts remain unchanged.

Windows and isolated Linux (2 CPUs / 4 GiB) each passed 1,517 unit tests across 128 files, 82 required live Redis tests, source/test type checks, both lint scopes, rehearsal supervision, badge checks, package builds, origin-capacity stress, outside-workspace package/worker consumers, production-start smoke, spill crash recovery, M3 rehearsal checks and documentation. The package builds completed in 25.0 s on Windows and 26.6 s on Linux, within the unchanged 300-second deadline. This closes the previously incomplete Linux qualification, without proving the cause of earlier intermittent failures.

Shutdown, storage permissions, Redis recovery, the three-application service reference, normal rollout, all five deliberately injected crash/stall supervision assertions and Prometheus checks passed. Raw exit-1 console labels for the fault injections are expected; their acceptance results in the manifest are passing. Every owned cleanup passed with zero cleanup errors.

Evidence is retained at `C:/Users/zadka/AppData/Local/Temp/opencode/tricache-200-stability-20261205-04/manifest.json`, SHA-256 `23e14c7a7165e7ed8de56ed7b26c07f11da7df32646e8e9cb20dcb326e7b6a29`. This reporting update is outside that frozen source fingerprint.

The local engineering qualification now supports proceeding with a `2.0.0` pull request and release if required hosted CI passes on the final revision and merged commit. It is not universal production certification: service-owner staging/rollback, independent operators/pilots, live Edge providers and verified physical devices remain outside this result. The production-fit rating stays 7/10 and mixed benchmark results remain unchanged. No merge, commit, push, tag, publication or deployment was performed by this validation.

## Initial pull-request CI timing failure - December 5, 2026

PR 79 revision `ae6c8a09e8b9b4899631560070c10dd90f7334f7` passed eight of the nine required hosted contexts. Its [comparative benchmark smoke job](https://github.com/Kareem411/TriCache/actions/runs/47545102558/job/145752100351) failed: `tricache-2tier`, `tricache-3tier`, `bentocache` and `node-redis-csc` each recorded `Invalid timing sample`. The other three trials completed. Cleanup errors and remaining owned resources were zero. This failed run remains a failed run.

The retained artifact is `benchmark-smoke-47545102558`, artifact ID `15943018807`. Its original `report.json` SHA-256 is `6932f3501fede4b2af0aa49843a5ffbcaf5f355ce99c30f1b129aba77654e762`, with compiled/adapter fingerprint `1088d15da93b73e517e090bc94af91c4a436c205b2879d08cd0881bbecd7c4c8`. The downloaded copy is under `C:/Users/zadka/AppData/Local/Temp/opencode/tricache-200-pr-preparation-20261205/github-benchmark-smoke-47545102558-artifact/`. Request samples from the three completed trials contain 89, 108 and 17 early dispatches, respectively, with the largest lead approximately 0.24 ms. Samples for the four incomplete trials were not retained by the original driver; they cannot be reconstructed from this report.

The driver waited once for each scheduled arrival and then assumed that the timer had reached the high-resolution deadline. A deterministic regression reproduced the same `Invalid timing sample` exception when repeated early wakes let a fast response finish before its nominal arrival. The fix rechecks the original monotonic deadline after every wake. It preserves actual late-dispatch backlog and keeps negative/non-finite timing rejection, the offered trace, concurrency, deadlines and correctness gates unchanged.

After the fix, all 36 targeted comparison/scheduling tests and the complete 1,519-test suite across 129 files passed, as did source/test type checks and both lint scopes. The prior 1,517-test frozen qualification retains its original identity and count. Earlier performance records are not rerun, rescored or relabeled: the corrected scheduler is a new harness revision, and a smoke pass does not establish performance superiority. The rating remains 7/10; final-revision hosted CI and the other external release/rollout gates remain required.

The local Docker pressure smoke then completed all seven backends and 4,200 requests with zero early dispatches, request/freshness errors or cleanup errors. Its trace hash matches the initial hosted run (`bbb79f6acc362c99f3710847cb60b534860785b77e0fce144b8d5aa52ba77d8a`); all rows remain explicitly ineligible as performance evidence. The report is `C:/Users/zadka/AppData/Local/Temp/opencode/tricache-200-ci-timing-fix-20261205/smoke/265c6065-af78-4964-bbb8-69d186b52304/report.json`, SHA-256 `47a1d3074d182011fddc0a5fe02115bf18b551d429859f348ee22cf34a6ed8f2`, compiled/adapter fingerprint `72170aeaa89a32a23d93b5b23b84073ce6f71178615946435eb4c791455f389b`. All fifteen supplementary local checks passed, including builds, package/worker consumers, rehearsal regressions, production/spill smoke, origin-capacity stress, tarball and documentation checks. This is separate follow-up evidence; it does not replace the failed hosted report.

## Hosted Node 24 unit follow-up - December 5, 2026

The [next hosted run, 47547239098](https://github.com/Kareem411/TriCache/actions/runs/47547239098), checked revision `95c764a8493a907b2bbbf07921ca2ffb0aa54e18`. Comparative benchmark smoke and container resilience passed, along with the other five passing required contexts. Two required Node 24 unit jobs failed, so the revision did not pass CI. Publication was skipped. The earlier failed benchmark run is unchanged.

- [Ubuntu Node 24, job 145758754739](https://github.com/Kareem411/TriCache/actions/runs/47547239098/job/145758754739): all 1,519 assertions across 129 files passed, but Vitest reported `EnvironmentTeardownError: [vitest-worker]: Closing rpc while "onUserConsoleLog" was pending`, associated with `tests/worker-staleness-serverless.test.ts`. A passing assertion total does not override that unhandled error or the job's exit 1.
- [Windows Node 24, job 145758754781](https://github.com/Kareem411/TriCache/actions/runs/47547239098/job/145758754781): 1,518 assertions passed and one failed. The renamed-key corruption test found no file immediately after `await disk.save()`, before it could test the payload mismatch. The failing test took 1,166 ms. The log did not capture the write queue's state, so a caller timeout is consistent with the failure but is not conclusively established as its cause.

Both original failed-step logs are retained under `C:/Users/zadka/AppData/Local/Temp/opencode/tricache-200-node24-ci-fix-20261205/`. Ubuntu log SHA-256 is `2d5c784769b54a865a58a1e7c43cde094472d34978e31f02d4bd8bdb8cb7be11`; Windows log SHA-256 is `c7530311f806b4a9a2e4d8b30d1b6681f0422fc478f7e2c8fbf16a18b3ecc0cf`. Local before-fix regression failures and subsequent validation logs are retained alongside them.

Controlled connection failures reproduce a lifecycle defect in both Pub/Sub and stream startup: a connection rejection settling after `destroy()` still logs an initialization warning. Both startup error handlers now return when the cache has been destroyed; active-cache failures remain observable. Four deterministic regressions cover the two transports before and after destruction. This repairs a reproduced source of late console activity without disabling Vitest's unhandled-error gate; the original hosted teardown log does not identify the exact pending console message.

Disk file assertions now use `save()` followed by an asserted successful `drain()`. The 500 ms caller timeout intentionally does not cancel physical writes, so `save()` alone is not a file-materialization barrier. A controlled blocked-write regression advances the caller past that unchanged timeout, confirms the physical slot remains occupied, and proves inspection waits until the real write finishes. Fixture cleanup drains and closes the index before removing its directory. The renamed-key test explicitly uses file-only lookup and asserts the renamed payload was read, preserving its mismatch rejection instead of accepting an unrelated SQLite-index miss.

The first complete local follow-up passed 1,524 unit tests across 130 files. Targeted backplane/lifecycle checks passed 133 tests and targeted disk checks passed 48 tests. The five added regressions change the current total; historical 1,517-test frozen qualification and 1,519-test timing-fix evidence retain their original counts, hashes and outcomes. No correctness gate, workload limit, production timeout, benchmark result or frozen manifest was relaxed or relabeled. The production-fit rating remains 7/10. Hosted CI on the final revision and merged commit remains required before deliberate release execution; this PR remains unmerged and the candidate unpublished.

Follow-up commits `e13d856` and `9ef35dd` separate the runtime lifecycle fix from disk-test completion handling. A second full local run after the final fixture edits passed 1,524/1,524 across 130 files, and the README badge check passed. Source/test types, both lint scopes, build, outside-workspace ESM/CJS and compiled-worker consumers, the `v2.0.0` version check, production-start smoke, spill-crash probe, rehearsal supervision, M3 regressions and the documentation build passed. These are follow-up checks on the changed checkout, not a new frozen qualification or a replacement for either failed hosted run.

## Release review: compiled CLI version parity — December 5, 2026

The release review found a remaining current-version defect on `a5590bb`: the compiled ESM CLI reported `tricache v2.0.0`, while the compiled CommonJS CLI reported `tricache v1.0.2`. The runtime package-file lookup used `import.meta.url`, which is unavailable in the CommonJS build, and silently selected the stale fallback. The earlier source-level CLI test exercised the successful metadata read and did not cover this packaged CommonJS path.

The CLI now imports the package manifest so both bundles derive their version from the same `package.json`. The outside-workspace package check invokes `--version` through both compiled formats and asserts that each matches the package version. This check failed against the preceding CommonJS build before the source correction and passed after rebuilding. The root package remains `2.0.0`; all six framework example dependencies resolve the local root package. Historical version labels, storage protocol versions, test payloads and third-party dependency versions retain their original meanings.

Fresh local validation passed 1,524 unit tests across 130 files, source/test types, both lint scopes, package build, all nine ESM/CommonJS entry-point consumers, the compiled worker round trip, both compiled CLI version checks, the test badge, `v2.0.0` version validation and the tarball dry run. The original three raw unit logs remain untracked and unchanged.

[Hosted run 47549963001](https://github.com/Kareem411/TriCache/actions/runs/47549963001) passed all nine required contexts on the preceding `a5590bb` revision, with publication skipped. That successful run does not qualify this later CLI correction. The final pull-request revision and any later merged commit must each pass all nine hosted contexts before a release tag is pushed. The active ruleset also requires one approving review; the Copilot comment is not an approval. The unpublished warning and `[2.0.0] - Unreleased` remain until publication succeeds. This review does not replace external production qualification or change the 7/10 rating.

## 2.0.0 publication — December 5, 2026

The final [PR #79 run 47553038280](https://github.com/Kareem411/TriCache/actions/runs/47553038280) passed all nine required contexts on `20d2f71dfcbb173e12203ca60e332ac5994a44da`. PR #79 was merged with a merge commit, preserving all 76 branch commits, including the original 58 commits, focused follow-ups and Cursor Agent attribution. Repository owner and PR author `Kareem411` could not approve their own pull request: GitHub rejected the self-approval. The explicitly authorized merge used the existing owner/admin override; no approving review was recorded or fabricated. The existing `* @Kareem411` CODEOWNERS entry, one-code-owner-review setting and all nine required contexts were preserved without settings changes.

The [merged-commit run 47555902330](https://github.com/Kareem411/TriCache/actions/runs/47555902330) passed all nine contexts on `e95fd7182ff8c4beefe196a7078c7014bf836e9d`; publication was skipped on both the PR and main runs. Only then was annotated tag `v2.0.0` created at that exact successful merge commit. The [tag run 47556542104](https://github.com/Kareem411/TriCache/actions/runs/47556542104) passed the nine contexts again, then successfully ran `Publish to npm & GitHub Release`.

The registry now serves `tricache@2.0.0` with only `latest: 2.0.0`, and [GitHub release v2.0.0](https://github.com/Kareem411/TriCache/releases/tag/v2.0.0) is published, neither draft nor prerelease. An initial post-run registry request returned `version not found`; later exact-version, dist-tag and tarball requests succeeded. No republish, tag movement or prerelease dist-tag was used. The downloaded 138-file tarball matches registry SHA-512 integrity. An isolated consumer passed ESM/CommonJS imports for seven runtime entry points, both encrypted-worker round trips, both compiled CLI version checks and the installed CLI command; all nine entry points' declared runtime/type files are present. Each CLI reports `tricache v2.0.0`. The npm SLSA provenance identifies `.github/workflows/ci.yml`, `refs/tags/v2.0.0`, the exact merge commit and tag workflow attempt, and its subject digest matches the tarball. `npm audit signatures --json` on the registry-installed consumer exited 0 with no invalid or missing signatures. The original raw unit logs are absent from the package.

Release-execution evidence, decoded provenance, registry metadata, the published tarball and consumer checks are retained externally in `C:/Users/zadka/AppData/Local/Temp/opencode/tricache-200-release-execution-20261205/`. The original three `tmp-unit-run*.log` files remain locally unchanged and untracked, with their original hashes. Historical failures, frozen fingerprints, 66 eligible benchmark trials/39,600 requests, the never-published `1.0.3` comparison baseline and measured regressions retain their original scope; the production-fit rating remains 7/10. Service-owner staging/rollback, independent operators/pilots, live Edge providers and physical-storage qualification remain external requirements.

The existing documentation workflow automatically deployed GitHub Pages after the PR #79 merge ([run 47555902309](https://github.com/Kareem411/TriCache/actions/runs/47555902309)); this was confirmed during publication verification. No separate deployment command or cloud-resource creation was performed. These publication-status documentation edits are a follow-up to the immutable published artifact, which retains its pre-publication README warning. They are outside all frozen qualification fingerprints and are submitted separately for review and CI; merging this documentation follow-up would trigger another automatic Pages deployment under the existing workflow.
