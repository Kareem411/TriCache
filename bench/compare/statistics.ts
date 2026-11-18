export interface Distribution { count: number; min: number; p50: number; p95: number; p99: number; max: number; mean: number }

/** Nearest-rank percentiles of individual samples, not batch averages. */
export function distribution(values: number[]): Distribution {
  if (!values.length) return { count: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  if (values.some(value => !Number.isFinite(value) || value < 0)) throw new Error('Invalid timing sample');
  const sorted = [...values].sort((left, right) => left - right);
  const percentile = (fraction: number) => sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
  return { count: sorted.length, min: sorted[0], p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99),
    max: sorted[sorted.length - 1], mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length };
}

export function parseRedisInfo(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const separator = line.indexOf(':');
    if (separator > 0) result[line.slice(0, separator)] = line.slice(separator + 1);
  }
  return result;
}

export function commandCounts(info: Record<string, string>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [key, value] of Object.entries(info)) {
    if (!key.startsWith('cmdstat_')) continue;
    const match = value.match(/(?:^|,)calls=(\d+)(?:,|$)/);
    if (match) counts[key.slice(8)] = Number(match[1]);
  }
  return counts;
}

/** INFO's default sections omit commandstats. Missing accounting must never look like zero traffic. */
export function measuredRedisInfo(text: string): Record<string, string> {
  const info = parseRedisInfo(text);
  if (!info.redis_version || !Object.keys(info).some(key => key.startsWith('cmdstat_')) || !info.total_net_input_bytes || !info.total_net_output_bytes) {
    throw new Error('Redis measurement requires INFO ALL with commandstats and network counters');
  }
  return info;
}

export function redisDelta(before: Record<string, string>, after: Record<string, string>) {
  const first = commandCounts(before), last = commandCounts(after);
  const commands: Record<string, number> = {};
  for (const name of new Set([...Object.keys(first), ...Object.keys(last)])) {
    const delta = (last[name] ?? 0) - (first[name] ?? 0);
    if (delta < 0) throw new Error('Redis command counters reset during a trial');
    if (delta) commands[name] = delta;
  }
  const numberDelta = (field: string) => Number(after[field] ?? 0) - Number(before[field] ?? 0);
  return { commands, commandsExcludingInfo: Object.entries(commands).reduce((sum, [name, count]) => sum + (name === 'info' ? 0 : count), 0),
    instrumentationInfoCommands: commands.info ?? 0,
    inputBytesIncludingInstrumentation: numberDelta('total_net_input_bytes'),
    outputBytesIncludingInstrumentation: numberDelta('total_net_output_bytes'),
    usedMemoryBytes: Number(after.used_memory ?? 0), peakMemoryBytes: Number(after.used_memory_peak ?? 0) };
}
