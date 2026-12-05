import { describe, expect, it } from 'vitest';
import { generateDrizzleCacheKey } from '../src/drizzle/index.js';

describe('Drizzle query parameter keys', () => {
  const key = (...params: unknown[]) => generateDrizzleCacheKey({ sql: 'select $1', params });
  it('accepts BigInt parameters and distinguishes them from numbers and strings', () => {
    expect(key(1n << 100n)).toBe(key(1n << 100n));
    expect(new Set([key(7n), key(7), key('7'), key('bigint:7'), key({ bigint: '7' })]).size).toBe(5);
  });
  it('sorts nested object fields while preserving parameter and array order', () => {
    expect(key({ a: 7n, b: { c: 1, d: 2 } })).toBe(key({ b: { d: 2, c: 1 }, a: 7n }));
    expect(key([1, 2])).not.toBe(key([2, 1]));
    expect(key(1, 2)).not.toBe(key(2, 1));
  });
  it('distinguishes Date and binary parameters from their string representations', () => {
    const date = new Date('2026-11-27T00:00:00.000Z');
    expect(key(date)).not.toBe(key(date.toISOString()));
    expect(key(Buffer.from([0, 255]))).toBe(key(new Uint8Array([0, 255])));
    expect(key(new Uint8Array([0, 255]))).not.toBe(key('AP8='));
  });
});
