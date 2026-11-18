import { defineConfig } from 'vitest/config';

/** Destructive faults target only the disposable container created by the runner. */
export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    include: ['tests/integration/verified-spill-failures.test.ts'],
    testTimeout: 20000,
    hookTimeout: 20000,
    pool: 'forks',
    fileParallelism: false,
  },
});
