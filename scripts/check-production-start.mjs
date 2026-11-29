#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createProductionCache, createOwnedSpillDirectory } from './production-start.mjs';
import { tmpdir } from 'node:os';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const cache = createProductionCache({ namespace: `production-smoke-${crypto.randomUUID()}`, disableRedis: true, logger });
try {
  await cache.ready();
  let calls = 0;
  const value = await cache.get('catalog:item', async () => { calls++; return { id: 1 }; }, 60);
  assert.deepEqual(value, { id: 1 });
  assert.deepEqual(await cache.get('catalog:item', async () => { throw new Error('unexpected origin'); }, 60), value);
  assert.equal(calls, 1);
  await cache.delete('catalog:*');
  assert.equal(cache.has('catalog:item'), false);
  assert.equal(cache.metrics().disk.disabled, true);
  assert.equal(cache.options.workerMaxPendingBytes, 16 * 1024 * 1024);
  console.log('Production-start smoke passed (local mode; no live Redis or production-readiness claim).');
} finally { await cache.destroy(); }

const first = createOwnedSpillDirectory(tmpdir());
const second = createOwnedSpillDirectory(tmpdir());
try { assert.notEqual(first.diskCacheDir, second.diskCacheDir); }
finally { first.cleanup(); second.cleanup(); }
