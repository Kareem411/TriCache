import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServiceTelemetry, joinPrometheus } from '../bench/compare/service-telemetry.mjs';

test('service telemetry includes rejected requests and physical bypass attempts with bounded labels', () => {
  const telemetry = createServiceTelemetry(['service', 'service:a'], () => 123456);
  telemetry.observeRequest('service', 0.02, 200);
  telemetry.observeRequest('service', 0.3, 503);
  telemetry.observeRequest('secret-user-input', 0.01, 401);
  telemetry.originAttempt('service', 'read');
  telemetry.originAttempt('service:a', 'write');
  assert.equal(telemetry.snapshot().requestCount, 3);
  assert.equal(telemetry.snapshot().originAttempts, 2);
  const text = telemetry.toPrometheusText();
  assert.match(text, /tricache_app_request_duration_seconds_count\{namespace="service"\} 2/);
  assert.match(text, /tricache_app_request_duration_seconds_bucket\{namespace="service",le="0.5"\} 2/);
  assert.match(text, /tricache_app_request_duration_seconds_bucket\{namespace="service",le="0.025"\} 1/);
  assert.match(text, /tricache_app_requests_total\{namespace="service",status_class="5xx"\} 1/);
  assert.equal((text.match(/^tricache_app_container_memory_bytes /gm) ?? []).length, 1);
  assert.ok(!text.includes('secret-user-input'));
  assert.throws(() => telemetry.originAttempt('secret-user-input'), /Invalid physical origin labels/);
});

test('missing container instrumentation stays absent and all declared namespaces start with real zero counters', () => {
  const telemetry = createServiceTelemetry(['service'], () => null);
  const text = telemetry.toPrometheusText();
  assert.ok(!text.includes('tricache_app_container_memory_bytes'));
  assert.match(text, /tricache_app_origin_calls_total\{namespace="service"\} 0/);
  assert.match(text, /tricache_app_request_duration_seconds_count\{namespace="service"\} 0/);
  assert.throws(() => telemetry.observeRequest('service', NaN, 200), /finite/);
  assert.throws(() => telemetry.observeRequest('service', -1, 200), /non-negative/);
});

test('joining namespace exporters preserves unique samples and rejects inconsistent metadata', () => {
  const first = '# HELP metric Example\n# TYPE metric counter\nmetric{namespace="one"} 1\n';
  const second = '# HELP metric Example\n# TYPE metric counter\nmetric{namespace="two"} 2\n';
  const text = joinPrometheus(first, second);
  assert.equal((text.match(/# TYPE metric/g) ?? []).length, 1);
  assert.match(text, /namespace="one"/); assert.match(text, /namespace="two"/);
  assert.throws(() => joinPrometheus(first, '# TYPE metric gauge'), /Conflicting/);
});
