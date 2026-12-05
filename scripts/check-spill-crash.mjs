#!/usr/bin/env node
// Deliberate process-exit fault on task-owned temporary files only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DiskTier, CachePriority } from '../dist/index.js';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const childDirectory = process.argv[2] === '--child' ? process.argv[3] : undefined;
if (childDirectory) {
  const disk = new DiskTier({ dir: childDirectory, maxBytes: 1024 * 1024, entryMaxBytes: 65536, compression: 'none', logger });
  // Initialize the index without persisting a value, then inject a crash after
  // file replacement but before the SQLite row becomes visible.
  disk.load('initialize');
  if (disk.indexMode !== 'sqlite') { process.exitCode = 3; }
  else {
    const insert = disk._stmtInsert;
    insert.run = () => { process.exit(17); };
    await disk.save('crash:key', { data: JSON.stringify({ retained: true }), isCompressed: false,
      expiresAt: Date.now() + 60000, priority: CachePriority.NORMAL, hits: 0, lastAccess: Date.now(), sizeBytes: 20 });
    throw new Error('Crash hook was not reached');
  }
} else {
  const directory = mkdtempSync(path.join(tmpdir(), 'tricache-crash-probe-'));
  try {
    const code = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--child', directory], { stdio: 'ignore' });
      const timer = setTimeout(() => { child.kill(); reject(new Error('Crash child timed out')); }, 15000);
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('exit', status => { clearTimeout(timer); resolve(status); });
    });
    if (code === 3) throw new Error('Crash/index probe requires a Node runtime with node:sqlite; not a passing skip');
    assert.equal(code, 17);
    const files = readdirSync(directory, { recursive: true }).filter(file => /^[0-9a-f]{64}_/.test(path.basename(String(file))));
    assert(files.length > 0, 'Expected a renamed file before the injected crash');
    const disk = new DiskTier({ dir: directory, maxBytes: 1024 * 1024, entryMaxBytes: 65536, compression: 'none', logger });
    try {
      const entry = disk.load('crash:key');
      // Safe cold miss is acceptable; this probe does not promise file/index durability.
      if (entry) assert.deepEqual(JSON.parse(entry.data), { retained: true });
      console.log(JSON.stringify({ passed: true, fault: 'process exit before index insert after rename',
        readOutcome: entry ? 'verified value' : 'cold miss', renamedFiles: files.length,
        scope: 'process-local temporary directory; not fsync or shared-directory safety' }, null, 2));
    } finally { disk.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
