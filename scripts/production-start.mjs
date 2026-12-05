import { CacheService } from '../dist/index.js';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';

/** Remove only after I/O is idle or the owning process has exited; destroy() has a bounded drain. */
export function createOwnedSpillDirectory(baseDirectory) {
  mkdirSync(baseDirectory, { recursive: true });
  const diskCacheDir = mkdtempSync(path.join(baseDirectory, `tricache-${process.pid}-`));
  return { diskCacheDir, cleanup: () => rmSync(diskCacheDir, { recursive: true, force: true }) };
}

/** Explicit two-tier starting point; global package defaults are unchanged. */
export function createProductionCache(overrides = {}) {
  return CacheService.preset('microservice', {
    namespace: 'production-start',
    strictSingleton: true,
    disableDisk: true,
    l1MaxBytes: 32 * 1024 * 1024,
    l1MaxEntries: 10000,
    categoryLimits: { default: { maxEntries: 10000, maxSizeBytes: 32 * 1024 * 1024 } },
    maxConcurrentFetches: 64,
    maxBackgroundRefreshes: 8,
    workerMaxPendingTasks: 32,
    workerMaxPendingBytes: 16 * 1024 * 1024,
    strictKeyValidation: true,
    allowLegacyPlaintextRead: false,
    compression: 'zstd',
    ...overrides,
  });
}
