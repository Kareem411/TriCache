import { readCgroup } from './resources.ts';

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 2.5, 5];
const quote = value => JSON.stringify(String(value));

// Reconcile known counters in retained exposition; promtool validates the full
// text format separately. Missing or non-finite samples cannot become zero.
export function metricSamples(text, name) {
  return (text ?? '').split('\n').filter(line => line.startsWith(`${name} `) || line.startsWith(`${name}{`))
    .map(line => ({ labels: line.slice(name.length, line.lastIndexOf(' ')), value: Number(line.slice(line.lastIndexOf(' ') + 1)) }));
}

// Several cache namespaces may share one process and one physical origin budget.
// Keep one HELP/TYPE declaration per metric while retaining every labeled sample.
export function joinPrometheus(...chunks) {
  const metadata = new Map(), output = [];
  for (const line of chunks.join('\n').split('\n').filter(Boolean)) {
    const match = /^# (HELP|TYPE) (\S+)/.exec(line);
    if (match) {
      const key = `${match[1]} ${match[2]}`;
      if (metadata.has(key)) {
        if (metadata.get(key) !== line) throw new Error(`Conflicting Prometheus metadata for ${match[2]}`);
        continue;
      }
      metadata.set(key, line);
    }
    output.push(line);
  }
  return output.join('\n') + '\n';
}

/** Service-owned instrumentation; no keys, paths, values or unbounded labels. */
export function createServiceTelemetry(namespaces, memory = () => readCgroup('usage')) {
  if (!Array.isArray(namespaces) || !namespaces.length || new Set(namespaces).size !== namespaces.length ||
    namespaces.some(value => typeof value !== 'string' || !value || value === '__other__')) throw new Error('Expected distinct telemetry namespaces');
  const metrics = new Map([...namespaces, '__other__'].map(namespace => [namespace, {
    namespace, requestCount: 0, durationSumSeconds: 0, buckets: BUCKETS.map(() => 0),
    statusClasses: { '2xx': 0, '4xx': 0, '5xx': 0, other: 0 }, reads: 0, writes: 0,
  }]));
  const get = namespace => metrics.get(namespace) ?? metrics.get('__other__');
  return {
    observeRequest(namespace, seconds, status) {
      if (!Number.isFinite(seconds) || seconds < 0) throw new RangeError('Request duration must be finite and non-negative');
      const entry = get(namespace);
      entry.requestCount++; entry.durationSumSeconds += seconds;
      for (let index = 0; index < BUCKETS.length; index++) if (seconds <= BUCKETS[index]) entry.buckets[index]++;
      const category = `${Math.floor(status / 100)}xx`;
      entry.statusClasses[Object.hasOwn(entry.statusClasses, category) ? category : 'other']++;
    },
    originAttempt(namespace, operation = 'read') {
      if (!['read', 'write'].includes(operation) || !metrics.has(namespace) || namespace === '__other__') throw new Error('Invalid physical origin labels');
      metrics.get(namespace)[operation === 'read' ? 'reads' : 'writes']++;
    },
    snapshot() {
      const entries = [...metrics.values()].map(value => structuredClone(value));
      return { requestCount: entries.reduce((sum, value) => sum + value.requestCount, 0),
        originAttempts: entries.reduce((sum, value) => sum + value.reads + value.writes, 0), namespaces: entries };
    },
    toPrometheusText() {
      const lines = [
        '# HELP tricache_app_request_duration_seconds Data API duration including errors and service-visible waiting',
        '# TYPE tricache_app_request_duration_seconds histogram',
        '# HELP tricache_app_requests_total Completed data API responses by bounded status class',
        '# TYPE tricache_app_requests_total counter',
        '# HELP tricache_app_origin_calls_total Physical origin attempts including fills writes and direct fallback',
        '# TYPE tricache_app_origin_calls_total counter',
      ];
      for (const value of metrics.values()) {
        const labels = `namespace=${quote(value.namespace)}`;
        for (let index = 0; index < BUCKETS.length; index++) lines.push(`tricache_app_request_duration_seconds_bucket{${labels},le="${BUCKETS[index]}"} ${value.buckets[index]}`);
        lines.push(`tricache_app_request_duration_seconds_bucket{${labels},le="+Inf"} ${value.requestCount}`,
          `tricache_app_request_duration_seconds_count{${labels}} ${value.requestCount}`,
          `tricache_app_request_duration_seconds_sum{${labels}} ${value.durationSumSeconds}`,
          `tricache_app_origin_calls_total{${labels}} ${value.reads + value.writes}`);
        for (const [category, count] of Object.entries(value.statusClasses)) lines.push(`tricache_app_requests_total{${labels},status_class="${category}"} ${count}`);
      }
      const bytes = memory();
      // Missing cgroups are missing data, never a fabricated zero or process RSS.
      if (Number.isFinite(bytes) && bytes > 0) lines.push(
        '# HELP tricache_app_container_memory_bytes Total application container cgroup usage including tmpfs',
        '# TYPE tricache_app_container_memory_bytes gauge', `tricache_app_container_memory_bytes ${bytes}`);
      return lines.join('\n') + '\n';
    },
  };
}
