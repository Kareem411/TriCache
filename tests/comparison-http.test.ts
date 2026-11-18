import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { driveTrace } from '../bench/compare/client';
import { parseConfig } from '../bench/compare/config';
import { makeTrace, makePayload } from '../bench/compare/workload';

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No listener address');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>(resolve => { server.close(() => resolve()); server.closeIdleConnections(); });
}

describe('Comparison load generator: real HTTP timing and error accounting', () => {
  it('keeps every scheduled request and includes concurrency backlog in latency', async () => {
    const config = parseConfig(['--requests=6', '--rate=10000', '--concurrency=1']);
    const trace = makeTrace(config, 'hot', 0);
    const server = createServer(async (request, response) => {
      const key = new URL(request.url!, 'http://test').searchParams.get('key')!;
      const started = Date.now();
      await sleep(5);
      response.end(JSON.stringify({ value: makePayload(key, 1, 32, started + 1000), readStartedAt: started }));
    });
    const url = await listen(server);
    try {
      const result = await driveTrace(url, 'test-token', trace, config);
      expect(result.samples).toHaveLength(6);
      expect(result.latencyMs.count).toBe(6);
      expect(result.errors).toBe(0);
      expect(result.dispatchBacklogMs!.max).toBeGreaterThan(0);
      expect(result.latencyMs.max).toBeGreaterThan(result.serviceLatencyMs.min);
      expect(result.samples.map(value => value.index)).toEqual([0, 1, 2, 3, 4, 5]);
    } finally { await close(server); }
  });

  it('counts HTTP failures, malformed replies and bad checksums instead of dropping samples', async () => {
    const config = parseConfig(['--requests=4', '--rate=0', '--concurrency=1']);
    const trace = makeTrace(config, 'hot', 0);
    let received = 0;
    const server = createServer((request, response) => {
      const key = new URL(request.url!, 'http://test').searchParams.get('key')!;
      const index = received++;
      if (index === 0) { response.writeHead(500); response.end('{}'); return; }
      if (index === 1) { response.end('not-json'); return; }
      const value = makePayload(key, 1, 32, Date.now() + 1000);
      response.end(JSON.stringify({ value: index === 2 ? { ...value, checksum: 'bad' } : value, readStartedAt: Date.now() }));
    });
    const url = await listen(server);
    try {
      const result = await driveTrace(url, 'test-token', trace, config);
      expect(result.samples).toHaveLength(4);
      expect(result.latencyMs.count).toBe(4);
      expect(result.errors).toBe(2);
      expect(result.wrongValues).toBe(1);
      expect(result.dispatchBacklogMs).toBeNull();
    } finally { await close(server); }
  });

  it('captures dispatch-boundary snapshots without draining earlier HTTP requests', async () => {
    const config = parseConfig(['--requests=10', '--rate=0', '--concurrency=2', '--spill-shadow', '--spill-shadow-phase-snapshots']);
    const trace = makeTrace(config, 'shift', 0);
    let received = 0, active = 0, checkpoints = 0, release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const server = createServer(async (request, response) => {
      const endpoint = new URL(request.url!, 'http://test');
      if (endpoint.pathname === '/checkpoint') {
        checkpoints++; response.end(JSON.stringify({ appElapsedMs: 10 + checkpoints, activeRequests: active, backend: {} }));
        release(); return;
      }
      const index = received++, key = endpoint.searchParams.get('key')!, started = Date.now();
      active++;
      if (index === 4) await held;
      response.end(JSON.stringify({ value: makePayload(key, 1, 32, started + 10000), readStartedAt: started }));
      active--;
    });
    const url = await listen(server);
    try {
      const result = await driveTrace(url, 'test-token', trace, config);
      expect(result.samples).toHaveLength(10); expect(result.errors).toBe(0);
      expect(result.checkpoints.map(point => point.index)).toEqual([5, 7, 8, 9]);
      expect(result.checkpoints[0].pendingBefore).toBeGreaterThan(0);
      expect(result.checkpoints[0].snapshot!.activeRequests).toBeGreaterThan(0);
      expect(result.checkpoints.every(point => !point.error && point.completedAtMs >= point.requestedAtMs)).toBe(true);
    } finally { release(); await close(server); }
  });

  it('retains checkpoint failures separately without silently omitting workload samples', async () => {
    const config = parseConfig(['--requests=6', '--rate=0', '--concurrency=1', '--spill-shadow', '--spill-shadow-phase-snapshots']);
    const trace = makeTrace(config, 'hot', 0);
    const server = createServer((request, response) => {
      const endpoint = new URL(request.url!, 'http://test');
      if (endpoint.pathname === '/checkpoint') { response.writeHead(500); response.end('{}'); return; }
      const key = endpoint.searchParams.get('key')!, started = Date.now();
      response.end(JSON.stringify({ value: makePayload(key, 1, 32, started + 10000), readStartedAt: started }));
    });
    const url = await listen(server);
    try {
      const result = await driveTrace(url, 'test-token', trace, config);
      expect(result.samples).toHaveLength(6); expect(result.errors).toBe(0);
      expect(result.checkpoints).toHaveLength(1); expect(result.checkpoints[0].error).toBeTruthy();
      expect(result.checkpoints[0].snapshot).toBeUndefined();
    } finally { await close(server); }
  });
});
