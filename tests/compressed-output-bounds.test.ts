import { describe, expect, it, vi } from 'vitest';
import { compressBuffer, decompressBuffer, initZstd, MAX_DECOMPRESS_BYTES } from '../src/compression.js';
import { lz4DecodedSize } from '../src/utils/lz4-size.js';
import { WorkLimit, CacheCapacityError } from '../src/utils/work-limits.js';

describe('pre-allocation compressed output checks', () => {
  it('counts actual LZ4 output rather than allocating a whole maximum block per block', () => {
    for (const size of [0, 1, 100, 10000, 100000]) {
      const original = Buffer.alloc(size, 42);
      const frame = compressBuffer(original, 'lz4');
      expect(lz4DecodedSize(frame, MAX_DECOMPRESS_BYTES)).toBe(size);
      expect(decompressBuffer(frame, 'lz4')).toEqual(original);
    }
  });

  it('rejects oversized LZ4 content-size declarations before allocating output', () => {
    const frame = compressBuffer(Buffer.from('small'), 'lz4');
    const size = Buffer.alloc(8);
    size.writeBigUInt64LE(BigInt(MAX_DECOMPRESS_BYTES + 1));
    const declared = Buffer.concat([frame.subarray(0, 6), size, frame.subarray(6)]);
    declared[4] |= 8;
    expect(() => decompressBuffer(declared, 'lz4')).toThrow(/maximum safety threshold/);
  });

  it('rejects LZ4 match amplification even without a declared content size', () => {
    const extension = Buffer.alloc(Math.ceil(MAX_DECOMPRESS_BYTES / 255), 255);
    const block = Buffer.concat([Buffer.from([0x1f, 42, 1, 0]), extension, Buffer.from([0])]);
    const length = Buffer.alloc(4); length.writeUInt32LE(block.length);
    const frame = Buffer.concat([Buffer.from([4, 34, 77, 24, 64, 112, 0]), length, block, Buffer.alloc(4)]);
    expect(() => decompressBuffer(frame, 'lz4')).toThrow(/maximum safety threshold/);
  });

  it('rejects truncated LZ4 blocks and unsupported dictionary/checksum modes', () => {
    const frame = compressBuffer(Buffer.alloc(100, 42), 'lz4');
    expect(() => decompressBuffer(frame.subarray(0, frame.length - 1), 'lz4')).toThrow();
    for (const flag of [1, 16]) {
      const unsupported = Buffer.from(frame); unsupported[4] |= flag;
      expect(() => lz4DecodedSize(unsupported, MAX_DECOMPRESS_BYTES)).toThrow(/unsupported/);
    }
  });

  it('rejects an oversized Zstandard content size before invoking its allocating decoder', async () => {
    const simple = await initZstd();
    const decode = vi.spyOn(simple, 'decompress');
    try {
      const frame = Buffer.alloc(12);
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0xa0]).copy(frame);
      frame.writeUInt32LE(MAX_DECOMPRESS_BYTES + 1, 5);
      frame[9] = 1; // Last, empty raw block; content-size inspection needs no decode.
      expect(() => decompressBuffer(frame, 'zstd')).toThrow(/maximum safety threshold/);
      expect(decode).not.toHaveBeenCalled();
    } finally { decode.mockRestore(); }
  });

  it('passes the allocation ceiling to custom decompressors', () => {
    const custom = { name: 'bounded', compress: (buf: Buffer) => buf,
      decompress: vi.fn((buf: Buffer, maximum?: number) => { expect(maximum).toBe(MAX_DECOMPRESS_BYTES); return buf; }) };
    expect(decompressBuffer(Buffer.from('safe'), 'none', custom).toString()).toBe('safe');
  });
});

it('releases growing byte reservations exactly once and leaves failed growth unchanged', () => {
  const limit = new WorkLimit(5, 'bytes');
  const reservation = limit.reservation();
  reservation.grow(4);
  expect(() => reservation.grow(2)).toThrow(CacheCapacityError);
  reservation.grow(1);
  reservation.release(); reservation.release();
  const release = limit.acquire(5); release();
  expect(() => reservation.grow(1)).toThrow(/released/);
});
