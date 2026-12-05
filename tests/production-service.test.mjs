import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { startService } from '../examples/production-service/service.mjs';
import { startOrigin } from '../examples/production-service/origin.mjs';
import { MemoryRedis } from './helpers/memory-redis.ts';
import { fetchJson } from '../bench/compare/http.ts';
import { until } from '../bench/compare/m3-common.mjs';
import { metricSamples } from '../bench/compare/service-telemetry.mjs';

test('service reference separates permissions, preserves namespace versions and exports real HTTP outcomes', async () => {
  const [readToken, controlToken, metricsToken, originToken] = Array.from({ length: 4 }, () => randomUUID());
  const origin = await startOrigin({ token: originToken, port: 0, hostname: '127.0.0.1' });
  const data = new MemoryRedis();
  let app;
  try {
    app = await startService({ readToken, controlToken, metricsToken, originToken, originUrl: `http://127.0.0.1:${origin.server.address().port}`,
      port: 0, hostname: '127.0.0.1', cacheOptions: () => ({ redisClient: data, redisSubClient: data.duplicate() }) });
    const base = `http://127.0.0.1:${app.server.address().port}`;
    await until(() => app.state().caches.every(cache => cache.health.healthy), 1000, 'test consumer proof');
    assert.equal((await fetchJson(`${base}/value?key=item`, readToken)).status, 200);
    assert.equal((await fetchJson(`${base}/write?key=item`, readToken, { method: 'POST' })).status, 401);
    assert.equal((await fetchJson(`${base}/admin/route`, readToken, { method: 'POST', body: { mode: 'origin' } })).status, 401);
    assert.equal((await fetchJson(`${base}/write?key=item`, controlToken, { method: 'POST' })).body.value.version, 2);
    assert.equal((await fetchJson(`${base}/value?key=item`, readToken)).body.value.version, 2);
    assert.equal((await fetchJson(`${base}/value?namespace=service:a&key=item`, readToken)).body.value.version, 1);
    assert.equal((await fetchJson(`${base}/admin/route`, controlToken, { method: 'POST', body: { mode: 'origin' } })).status, 200);
    assert.equal((await fetchJson(`${base}/value?key=item`, readToken)).body.route, 'origin');
    assert.equal((await fetch(`${base}/metrics`, { headers: { authorization: `Bearer ${readToken}` } })).status, 401);
    const text = await (await fetch(`${base}/metrics`, { headers: { authorization: `Bearer ${metricsToken}` } })).text();
    assert.equal(metricSamples(text, 'tricache_app_request_duration_seconds_count').reduce((sum, value) => sum + value.value, 0), 6);
    assert.equal(app.state().origin.active, 0);
    assert.equal(metricSamples(text, 'tricache_app_origin_calls_total').reduce((sum, value) => sum + value.value, 0), 5);
  } finally { await app?.close(); await origin.close(); }
});

test('service reference rejects missing or reused credentials before opening listeners', async () => {
  await assert.rejects(startService({}), /Four distinct tokens/);
  const same = randomUUID();
  await assert.rejects(startService({ readToken: same, controlToken: same, metricsToken: same, originToken: same }), /distinct/);
});
