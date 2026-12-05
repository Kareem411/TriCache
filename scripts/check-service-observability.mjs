import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { root, writeReport } from './candidate-checks.mjs';
import { createServiceTelemetry, joinPrometheus } from '../bench/compare/service-telemetry.mjs';
import { CacheService, OriginCapacityLimiter } from '../dist/index.js';

const index = process.argv.indexOf('--output');
const directory = index < 0 ? path.join(root, 'bench/results/observability', randomUUID()) : path.resolve(process.argv[index + 1]);
await fs.mkdir(path.dirname(directory), { recursive: true });
await fs.mkdir(directory);
const report = { createdAt: new Date().toISOString(), scope: 'local exporter-format and alert-rule checks', passed: false, cleanupErrors: [] };
const exec = promisify(execFile);
const name = `tricache-observability-${randomUUID()}`;
const image = 'prom/prometheus@sha256:378f4e03703557d1c6419e6caccf922f96e6d88a530f7431d66a4c4f4b1000fe';
const caches = ['service', 'service:a'].map(namespace => new CacheService({ namespace, disableRedis: true, disableDisk: true,
  invalidationBackplane: false, logger: { debug() {}, info() {}, warn() {}, error() {} } }));
try {
  const rules = await fs.readFile(path.join(root, 'dashboards/tricache-alerts.yaml'), 'utf8');
  const start = rules.indexOf('\nspec:\n');
  if (start < 0) throw new Error('Alert manifest has no spec section');
  await fs.writeFile(path.join(directory, 'rules.yml'), rules.slice(start + 7));
  await fs.copyFile(path.join(root, 'dashboards/tricache-inventory.rules.yml'), path.join(directory, 'inventory.yml'));
  for (const fixture of ['redis-circuit.yml', 'service-health.yml']) await fs.copyFile(path.join(root, 'tests/fixtures/prometheus', fixture), path.join(directory, fixture));
  const telemetry = createServiceTelemetry(['service', 'service:a'], () => 123456);
  telemetry.observeRequest('service', 0.02, 200); telemetry.observeRequest('service:a', 0.1, 503);
  telemetry.originAttempt('service');
  const limiter = new OriginCapacityLimiter({ maxConcurrent: 4 });
  await fs.writeFile(path.join(directory, 'service.prom'), joinPrometheus(telemetry.toPrometheusText(), limiter.toPrometheusText()));
  await fs.writeFile(path.join(directory, 'metrics.prom'), joinPrometheus(telemetry.toPrometheusText(), limiter.toPrometheusText(),
    ...caches.map(cache => CacheService.toPrometheusText(cache.metrics()))));
  report.note = 'Exporter-format fixture uses a declared synthetic memory value; actual cgroup readings and count reconciliation are required in the M3 rehearsal.';
  const args = ['run', '--name', name, '--rm', '--network', 'none', '-v', `${directory}:/test:ro`, '-w', '/test', '--entrypoint', '/bin/sh', image,
    '-c', 'promtool check rules inventory.yml && promtool test rules redis-circuit.yml service-health.yml && promtool check metrics < service.prom'];
  report.command = ['docker', ...args];
  const result = await exec('docker', args, { timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
  await fs.writeFile(path.join(directory, 'promtool.log'), result.stdout + result.stderr);
  try {
    await exec('docker', [...args.slice(0, -1), 'promtool check metrics < metrics.prom'], { timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
    report.compatibilityWarnings = [];
  } catch (error) {
    const warnings = ((error.stdout ?? '') + (error.stderr ?? '')).trim().split('\n').map(value => value.trim()).sort();
    const existing = ['tricache_disk_p95_ms metric names should not contain abbreviated units',
      'tricache_redis_p95_ms metric names should not contain abbreviated units'].sort();
    if (error.code !== 3 || JSON.stringify(warnings) !== JSON.stringify(existing)) throw error;
    report.compatibilityWarnings = warnings;
    await fs.writeFile(path.join(directory, 'compatibility-warnings.log'), warnings.join('\n') + '\n');
  }
  report.passed = true;
  console.log(result.stdout);
} catch (error) {
  report.error = String(error);
  await fs.writeFile(path.join(directory, 'promtool.log'), (error.stdout ?? '') + (error.stderr ?? '') + '\n' + report.error);
  console.error(report.error); process.exitCode = 1;
} finally {
  await Promise.all(caches.map(cache => cache.destroy()));
  try { await exec('docker', ['rm', '-f', name], { timeout: 10000 }); }
  catch (error) { if (!/No such (container|object)/i.test(error.stderr ?? '')) report.cleanupErrors.push(String(error)); }
  report.passed &&= report.cleanupErrors.length === 0;
  if (!report.passed) process.exitCode = 1;
  await writeReport(path.join(directory, 'report.json'), report);
  console.log(`Observability artifacts: ${directory}`);
}
