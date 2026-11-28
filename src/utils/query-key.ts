/** Stable typed serialization for ORM query keys; object property order is immaterial. */
export function deterministicStringify(val: unknown): string {
  if (val instanceof Date) return `date:${JSON.stringify(val.toISOString())}`;
  if (typeof val === 'bigint') return `bigint:${val}`;
  if (val instanceof Uint8Array) return `binary:${Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString('base64')}`;
  if (val && typeof val === 'object' && typeof (val as { toJSON?: unknown }).toJSON === 'function') {
    return deterministicStringify((val as { toJSON(): unknown }).toJSON());
  }
  if (val === null || typeof val !== 'object') return JSON.stringify(val) ?? 'undefined';
  if (Array.isArray(val)) return `[${val.map(deterministicStringify).join(',')}]`;
  const obj = val as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map(key => `${JSON.stringify(key)}:${deterministicStringify(obj[key])}`).join(',')}}`;
}
