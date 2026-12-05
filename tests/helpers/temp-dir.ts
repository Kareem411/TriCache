import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Allow a test runner to supply an approved scratch location. */
export function makeTestTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(process.env.TRICACHE_TEST_TMPDIR || os.tmpdir(), prefix));
}
