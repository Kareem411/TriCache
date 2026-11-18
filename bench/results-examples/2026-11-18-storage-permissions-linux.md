# Non-root Linux pruning failure and recovery — 2026-11-18

Both SQLite and file-only pruning passed a real filesystem permission failure in Docker against the rebuilt compiled package.

Reproduce with `pnpm build` followed by `pnpm test:storage-docker`.

- Run: `tricache-storage-7f227d9f-cab3-471d-90a2-80f0b45569e4`.
- Image: `sha256:2692e3e2acbd23b5cb7f464b3eb67746fb6913b7836f3049ec49d67706369409`.
- UID/GID 1000, read-only root, all capabilities dropped, no-new-privileges, no network, one CPU, 192MiB memory/swap ceiling, private 16MiB tmpfs spill mount.
- Raw logs, source hashes, image ID and cleanup record: ignored `bench/results/storage-permissions/tricache-storage-7f227d9f-cab3-471d-90a2-80f0b45569e4/`.

Each case saved a real entry, reduced its internal disk quota to trigger explicit pruning, and removed write permission from the containing bucket directory. A direct unlink verified a real `EACCES` from Linux, without mocking filesystem functions. Pruning returned zero, left the file and accounting intact, exited its pruning state, and did not increment the physical-prune counter. After write permission was restored, a later pass deleted the file and released its accounted bytes. Both cases passed; cleanup errors were empty.

This validates permission-denied cleanup and recovery, not a runtime read-only remount producing `EROFS`, cloud block-device errors, disk exhaustion, or node failure. File-only mode was selected by disabling optional SQLite initialization in the test fixture; the filesystem operations remained real. Completion below the test's two-second bound is a termination assertion, not a latency SLO. UTC artifact creation time is November 17; the local session date is November 18.
