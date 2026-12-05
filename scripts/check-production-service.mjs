import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { root, writeReport, hashes } from './candidate-checks.mjs';
import { fetchJson } from '../bench/compare/http.ts';
import { until } from '../bench/compare/m3-common.mjs';
import { metricSamples } from '../bench/compare/service-telemetry.mjs';

const id = randomUUID(), project = `tricache-reference-${id}`, image = `${project}:test`;
const index = process.argv.indexOf('--output');
const directory = index < 0 ? path.join(root, 'bench/results/production-service', id) : path.resolve(process.argv[index + 1]);
await fs.mkdir(path.dirname(directory), { recursive: true }); await fs.mkdir(directory);
const tokens = Array.from({ length: 4 }, () => randomUUID());
const [readToken, controlToken, metricsToken, originToken] = tokens;
const env = { ...process.env, APP_READ_TOKEN: readToken, APP_CONTROL_TOKEN: controlToken, METRICS_TOKEN: metricsToken, ORIGIN_TOKEN: originToken,
  APP1_PORT: '0', APP2_PORT: '0', APP3_PORT: '0', TRICACHE_REFERENCE_IMAGE: image };
const redact = value => tokens.reduce((text, token) => text.replaceAll(token, '[redacted]'), String(value));
const exec = promisify(execFile);
const compose = ['compose', '--project-name', project, '-f', path.join(root, 'examples/production-service/compose.yml')];
const report = { createdAt: new Date().toISOString(), scope: 'local synthetic three-container service example', passed: false, deploymentQualified: false,
  previousImageRollback: 'not-run', commands: [], cleanupErrors: [], observations: {} };
const save = () => writeReport(path.join(directory, 'report.json'), report);
async function docker(args, timeout = 30000) {
  const started = performance.now(), command = { args, startedAt: new Date().toISOString() }; report.commands.push(command);
  try { const result = await exec('docker', args, { cwd: root, env, timeout, maxBuffer: 8 * 1024 * 1024 }); command.exitCode = 0; return result.stdout.trim(); }
  catch (error) { command.exitCode = error.code; command.error = redact(error.stderr ?? error); throw new Error(command.error); }
  finally { command.elapsedMs = performance.now() - started; }
}
async function api(url, route, token = readToken, body) {
  return fetchJson(`${url}${route}`, token, { timeoutMs: 3000, ...(body === undefined ? {} : { method: 'POST', body }) });
}
try {
  report.compiledFiles = await hashes(path.join(root, 'dist'));
  report.phase = 'build and start';
  await save();
  await docker([...compose, 'up', '--build', '-d'], 300000);
  report.imageId = await docker(['image', 'inspect', '--format', '{{.Id}}', image]);
  const urls = [];
  for (let replica = 1; replica <= 3; replica++) {
    const mapping = await docker([...compose, 'port', `app-${replica}`, '3000']);
    assert.match(mapping, /^127\.0\.0\.1:\d+$/); urls.push(`http://${mapping}`);
  }
  report.quotas = [];
  for (const component of ['app-1', 'app-2', 'app-3', 'origin', 'redis']) {
    const container = await docker([...compose, 'ps', '-q', component]);
    const config = JSON.parse(await docker(['inspect', '--format', '{{json .HostConfig}}', container]));
    const application = component.startsWith('app-');
    assert.equal(config.Memory, (application ? 256 : 128) * 1024 ** 2);
    assert.equal(config.MemorySwap, config.Memory); assert.equal(config.NanoCpus, application ? 500000000 : 250000000);
    report.quotas.push({ component, container, memoryBytes: config.Memory, swapBytes: config.MemorySwap, nanoCpus: config.NanoCpus });
  }
  report.phase = 'readiness'; await save();
  await until(async () => {
    try { return (await Promise.all(urls.map(url => api(url, '/readyz', controlToken)))).every(result => result.status === 200); }
    catch { return false; }
  }, 15000, 'service reference readiness');
  report.phase = 'reads writes and namespace isolation'; await save();
  const initial = await Promise.all(urls.map(url => api(url, '/value?key=item')));
  assert.ok(initial.every(result => result.status === 200 && result.body.value.version === 1));
  assert.equal((await api(urls[0], '/write?key=item', controlToken, {})).body.value.version, 2);
  await until(async () => (await Promise.all(urls.map(url => api(url, '/value?key=item')))).every(result => result.body.value.version === 2), 1000, 'peer invalidation');
  assert.equal((await api(urls[1], '/value?namespace=service:a&key=item')).body.value.version, 1);
  assert.equal((await api(urls[0], '/write?key=item', readToken, {})).status, 401);
  const cutover = performance.now();
  report.phase = 'bounded route cutover';
  await Promise.all(urls.map(url => api(url, '/admin/route', controlToken, { mode: 'origin' })));
  assert.ok((await Promise.all(urls.map(url => api(url, '/value?key=item')))).every(result => result.body.route === 'origin'));
  report.observations.cutoverMs = performance.now() - cutover;
  assert.ok(report.observations.cutoverMs <= 5000);
  report.phase = 'Redis stop and partial authoritative write'; await save();
  await docker([...compose, 'stop', '--timeout', '1', 'redis']);
  const committed = await api(urls[0], '/write?key=item', controlToken, {});
  assert.equal(committed.status, 503); assert.equal(committed.body.originCommitted, true); assert.equal(committed.body.committedVersion, 3);
  assert.ok((await Promise.all(urls.map(url => api(url, '/value?key=item')))).every(result => result.body.value.version === 3));
  await docker([...compose, 'start', 'redis']);
  report.phase = 'consumer recovery'; await save();
  await until(async () => (await Promise.all(urls.map(url => api(url, '/admin/state', controlToken)))).every(result => result.body.caches.every(cache => !cache.health.details.invalidationReadProtection.active)), 10000, 'service consumer recovery');
  await Promise.all(urls.map(url => api(url, '/admin/route', controlToken, { mode: 'cache' })));
  const recovered = await Promise.all(urls.map(url => api(url, '/value?key=item')));
  assert.ok(recovered.every(result => result.status === 200 && result.body.value.version === 3));
  for (let index = 0; index < urls.length; index++) {
    const response = await fetch(`${urls[index]}/metrics`, { headers: { authorization: `Bearer ${metricsToken}` }, signal: AbortSignal.timeout(2000) });
    assert.equal(response.status, 200); const text = await response.text();
    await fs.writeFile(path.join(directory, `app-${index + 1}.prom`), text);
    const state = (await api(urls[index], '/admin/state', controlToken)).body;
    assert.equal(metricSamples(text, 'tricache_app_origin_calls_total').reduce((sum, value) => sum + value.value, 0), state.telemetry.originAttempts);
    assert.equal(metricSamples(text, 'tricache_app_request_duration_seconds_count').reduce((sum, value) => sum + value.value, 0), state.telemetry.requestCount);
    assert.equal(metricSamples(text, 'tricache_app_container_memory_bytes').length, 1);
    assert.equal(state.origin.active, 0); assert.equal(state.origin.capacity, 4);
  }
  report.observations = { ...report.observations, separateApplications: 3, peerInvalidation: true, namespaceIsolation: true,
    roleSeparation: true, committedOutageWrite: true, authoritativeFallback: true, recoveredVersion: 3, metricsReconciled: true };
  report.passed = true;
} catch (error) { report.error = redact(error); process.exitCode = 1; }
finally {
  for (const component of ['app-1', 'app-2', 'app-3', 'origin', 'redis']) {
    try { await fs.writeFile(path.join(directory, `${component}.log`), redact(await docker([...compose, 'logs', '--no-color', '--tail', '80', component]))); }
    catch { /* A failed launch may have no container; the original error is retained. */ }
  }
  try { await docker([...compose, 'down', '--timeout', '7', '--remove-orphans'], 45000); }
  catch (error) { report.cleanupErrors.push(String(error)); }
  try { await docker(['image', 'rm', image]); }
  catch (error) { if (!/No such image/i.test(String(error))) report.cleanupErrors.push(String(error)); }
  try {
    report.remainingContainers = await docker(['ps', '-aq', '--filter', `label=com.docker.compose.project=${project}`]);
    report.remainingNetworks = await docker(['network', 'ls', '-q', '--filter', `label=com.docker.compose.project=${project}`]);
    if (report.remainingContainers || report.remainingNetworks) report.cleanupErrors.push('Owned example resources remain');
  } catch (error) { report.cleanupErrors.push(String(error)); }
  report.passed &&= report.cleanupErrors.length === 0;
  if (!report.passed) process.exitCode = 1;
  report.completedAt = new Date().toISOString(); await save();
  console.log(JSON.stringify({ passed: report.passed, observations: report.observations, error: report.error, cleanupErrors: report.cleanupErrors }));
  console.log(`Service example artifacts: ${directory}`);
}
