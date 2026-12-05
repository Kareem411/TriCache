// Runs only inside the disposable recovery harness. Each child owns its L1 and Redis clients.
import assert from 'node:assert/strict';
import { readFile, writeFile, access } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { CacheService } from 'tricache';
import { ProbeReplica } from './probe-replica.mjs';

const originFile = '/cache/origin-version';
const logger = { debug() {}, info() {}, warn() {}, error() {} };

async function replica(namespace) {
  const fault = process.env.ROLLOUT_FAULT;
  if (namespace === 'candidate' && fault === 'startup-crash') process.exit(23);
  if (namespace === 'candidate' && fault === 'startup-stall') { setInterval(() => {}, 1000); return; }
  const cache = namespace === 'bypass' ? null : new CacheService({ namespace, redisHost: 'redis', redisTls: false,
    disableDisk: true, invalidationBackplane: true, backplaneMode: 'stream',
    backplaneStreamBlockMs: 50, redisCommandTimeoutMs: 200,
    l2CircuitBreakerThreshold: 1, l2CircuitBreakerCooldownMs: 500, logger });
  await cache?.ready();
  let originCalls = 0;
  const load = async () => { originCalls++; return Number(await readFile(originFile, 'utf8')); };
  const read = key => cache ? cache.get(key, load, 60) : load();
  process.on('message', async ({ id, op, key }) => {
    try {
      let value;
      if (fault === 'reply-stall' && op === 'read') return;
      if (fault === 'reply-crash' && op === 'read') process.exit(24);
      if (fault === 'exit-stall' && op === 'stop') return;
      if (op === 'stop') {
        const started = performance.now();
        console.error(JSON.stringify({ event: 'replica-stop-start', pid: process.pid, namespace }));
        await cache?.destroy();
        console.error(JSON.stringify({ event: 'replica-cache-destroyed', pid: process.pid, namespace,
          elapsedMs: performance.now() - started, resources: process.getActiveResourcesInfo() }));
        const diagnostic = setTimeout(() => console.error(JSON.stringify({ event: 'replica-still-exiting', pid: process.pid,
          namespace, resources: process.getActiveResourcesInfo() })), 500);
        diagnostic.unref();
        process.disconnect(); return;
      }
      if (op === 'read') value = await read(key);
      else if (op === 'delete') await cache.delete(key);
      else if (op === 'peek') value = await cache.peek(key);
      else if (op === 'burst') value = await Promise.all(Array.from({ length: 16 }, (_, i) => read(`item:${i}`)));
      else throw new Error(`Unknown operation: ${op}`);
      process.send({ id, value, originCalls, circuit: cache?.metrics().l2CircuitBreaker.state });
    } catch (error) { process.send({ id, error: String(error) }); }
  });
  process.send({ ready: true });
}

async function run() {
  const children = new Set();
  const report = { passed: false, cleanup: [], cleanupErrors: [] };
  async function start(namespace) {
    const child = new ProbeReplica(fileURLToPath(import.meta.url), [namespace]);
    children.add(child);
    await child.ready;
    return child;
  }
  async function phase(name) {
    await writeFile(`/cache/${name}`, 'ready');
    const deadline = performance.now() + 30000;
    while (performance.now() < deadline) {
      try { await access(`/cache/${name}-continue`); return; } catch { await sleep(25); }
    }
    throw new Error(`Timed out: ${name}`);
  }
  try {
    await writeFile(originFile, '1');
    const writer = await start('candidate');
    const peer = await start('candidate');
    assert.equal((await writer.call('read', 'item:0')).value, 1);
    const warm = await peer.call('read', 'item:0');
    assert.equal(warm.value, 1);
    assert.equal(warm.originCalls, 0);
    await phase('primed');
    await writeFile(originFile, '2');
    await writer.call('delete', 'item:0');
    const refreshed = await writer.call('read', 'item:0');
    assert.equal(refreshed.value, 2);
    assert.equal(refreshed.circuit, 'open');
    const beforeRollback = await peer.call('read', 'item:0');
    assert.ok([1, 2].includes(beforeRollback.value));

    const started = performance.now();
    await Promise.all([writer.stop(), peer.stop()]);
    const bypass = await start('bypass');
    const reads = await bypass.call('burst');
    assert.deepEqual(reads.value, Array(16).fill(2));
    assert.equal(reads.originCalls, 16);
    const cutoverThroughBurstMs = performance.now() - started;
    await bypass.stop();
    await phase('outage-checked');

    // The controller restarted Redis with persistence disabled. Verify the exact primed key.
    const verifier = await start('candidate');
    assert.equal((await verifier.call('peek', 'item:0')).value, null);
    assert.equal((await verifier.call('read', 'item:0')).value, 2);
    const coldPeer = await start('candidate');
    const shared = await coldPeer.call('read', 'item:0');
    assert.equal(shared.value, 2);
    assert.equal(shared.originCalls, 0);
    await Promise.all([verifier.stop(), coldPeer.stop()]);
    Object.assign(report, { passed: true, writerVersion: refreshed.value, peerVersionBeforeRollback: beforeRollback.value,
      stalePeerObserved: beforeRollback.value === 1, bypassRequests: 16, bypassOriginCalls: reads.originCalls,
      cutoverThroughBurstMs, coldPeerSharedVersion: shared.value });
  } catch (error) {
    report.error = String(error);
    process.exitCode = 1;
  } finally {
    for (const child of children) {
      try { report.cleanup.push(await child.terminate()); }
      catch (error) { report.cleanupErrors.push(String(error)); }
    }
    if (report.cleanupErrors.length) { report.passed = false; process.exitCode = 1; }
    await writeFile('/cache/rollout-report.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
  }
}

if (process.send) await replica(process.argv[2]);
else await run();
