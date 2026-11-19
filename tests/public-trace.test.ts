import { describe, expect, it } from 'vitest';
import { parseRow, projectWindow } from '../bench/public-trace/trace';

const window = { start: 0, measure: 2, end: 8 };
const project = (model: 'invalidate' | 'overwrite', ...lines: string[]) =>
  projectWindow(lines.map((line, index) => parseRow(line, index + 1)), window, model);

describe('Twitter cache trace projection', () => {
  it('parses recorded sizes and rejects malformed rows with a row number', () => {
    expect(parseRow('4,a:key,5,12,17,gets,0', 1)).toEqual({
      second: 4, key: 'a:key', keyBytes: 5, valueBytes: 12, operation: 'gets', ttl: 0,
    });
    for (const invalid of ['4,a,1,-1,1,get,0', '4,a,1,2,1,unknown,0', '4,a,1,2,1,get', '4294967295,a,1,2,1,set,1']) {
      expect(() => parseRow(invalid, 9)).toThrow('row 9');
    }
  });

  it('removes expired entries at their deadline before later requests, even without another lookup of that key', () => {
    const result = project('invalidate', '1,a,1,10,1,set,2', '2,a,1,10,1,get,0', '5,b,1,6,1,get,0', '8,b,1,7,1,get,0');
    expect(result.csv).toBe('0,w,1,1,11\n1,r,2,1,11\n1,d,3,1,11\n1,r,5,2,7\n');
    expect(result.stats).toMatchObject({ expiredKeys: 1, reads: 2, readBytes: 18, unknownTtlReads: 1 });
  });

  it('preserves order within the same second and ignores superseded deadlines', () => {
    const result = project('invalidate', '1,a,1,9,1,set,1', '1,a,1,8,1,set,0', '2,a,1,8,1,get,0', '2,a,1,0,1,delete,0', '2,a,1,8,1,get,0');
    expect(result.csv).toBe('0,w,1,1,10\n0,w,1,1,9\n1,r,2,1,9\n1,d,2,1,1\n1,r,2,1,9\n');
    expect(result.stats).toMatchObject({ expiredKeys: 0, unknownTtlReads: 1 });
  });

  it('retains the read denominator when assumptions, zero values or observed size changes alter admission', () => {
    const rows = ['1,a,1,8,1,get,0', '2,a,1,20,1,cas,0', '3,a,1,20,1,get,0', '4,a,1,0,1,get,0', '5,b,2,2,1,get,0', '6,b,2,8,1,get,0'];
    const invalidate = project('invalidate', ...rows);
    const overwrite = project('overwrite', ...rows);
    expect(invalidate.csv).toContain('1,d,2,1,21\n');
    expect(overwrite.csv).toContain('1,w,2,1,21\n');
    expect(overwrite.csv).toContain('1,m,4,1,1\n');
    expect(overwrite.csv).toContain('1,d,6,2,4\n1,r,6,2,10\n');
    expect(invalidate.stats).toMatchObject({ assumedWrites: 0, reads: 4, readBytes: 36, zeroReads: 1, sizeChanges: 1 });
    expect(overwrite.stats).toMatchObject({ assumedWrites: 1, reads: 4, readBytes: 36, zeroReads: 1, sizeChanges: 1 });
  });

  it('counts reads absent from the whole warmup and expires entries through the window end', () => {
    const result = project('invalidate', '0,a,1,5,1,set,7', '1,b,1,1,1,set,0', '2,b,1,1,1,get,0',
      '2,c,1,3,1,set,0', '3,c,1,3,1,get,0', '4,c,1,3,1,get,0', '5,d,1,0,1,get,0');
    expect(result.csv).toMatch(/1,d,7,1,6\n$/);
    expect(result.stats).toMatchObject({ warmupKeys: 2, measuredReadKeys: 3, readKeysAbsentFromWarmup: 2, readsOfKeysAbsentFromWarmup: 3 });
  });
});
