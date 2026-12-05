// Opaque resources retain identity. Plain configuration containers are copied so
// mutating the caller's object later cannot rewrite the singleton's baseline.
const IDENTITY_KEYS = new Set(['redisClient', 'redisSubClient', 'originCapacityLimiter', 'logger', 'tracer', 'meter', 'adapter', 'relay']);

export function captureConfiguration(value: unknown, key = '', seen = new WeakMap<object, unknown>()): any {
  if (value === null || typeof value !== 'object' || IDENTITY_KEYS.has(key)) return value;
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return value;
  if (seen.has(value)) return seen.get(value);
  const result: any = Array.isArray(value) ? [] : Object.create(null);
  seen.set(value, result);
  for (const field of Object.keys(value)) result[field] = captureConfiguration((value as any)[field], field, seen);
  return result;
}

export function sameConfiguration(a: unknown, b: unknown, key = '', seen = new WeakMap<object, WeakSet<object>>()): boolean {
  if (Object.is(a, b)) return true;
  if (IDENTITY_KEYS.has(key) || a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  const plain = (value: object) => Array.isArray(value) || [null, Object.prototype].includes(Object.getPrototypeOf(value));
  if (!plain(a) || !plain(b) || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && a.length !== (b as unknown[]).length) return false;
  const pairs = seen.get(a) ?? new WeakSet<object>();
  if (pairs.has(b)) return true;
  pairs.add(b);
  seen.set(a, pairs);
  const keys = Object.keys(a).sort(), other = Object.keys(b).sort();
  return keys.length === other.length && keys.every((field, index) => field === other[index] &&
    sameConfiguration((a as any)[field], (b as any)[field], field, seen));
}
