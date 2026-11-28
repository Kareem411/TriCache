import { expect, it } from 'vitest';
import { parseReplay, replayL1, s3fifoPolicy } from '../bench/public-trace/l1-replay';
import { S3FifoL1 } from '../bench/public-trace/l1-s3fifo';
import { SmartMemoryCache } from '../src/smart-memory-cache';

it('counts segment rejections and full-budget oversize rejections separately', () => {
  const csv = '0,w,0,1,95\n1,r,1,1,95\n1,w,1,2,98\n1,r,1,2,98\n1,w,1,3,1000\n1,d,1,1,95\n1,r,2,1,95\n1,m,2,1,3\n1,r,2,1,95\n';
  expect(replayL1(parseReplay(csv), s3fifoPolicy, 1000, 42)).toMatchObject({
    reads: 5, misses: 4, readBytes: 386, missBytes: 291, zeroReads: 1,
    smallQueueRejectedReadFills: 1, smallQueueRejectedWrites: 1, oversizeReadFills: 0, oversizeWrites: 1,
    memoryEnd: { entries: 1, packedBytes: 97 },
  });
});

it('promotes reused small entries and keeps a bounded ghost queue under entry pressure', () => {
  const cache = new SmartMemoryCache({ maxBytes: 200, maxEntries: 20, categories: { default: { maxEntries: 20, maxSizeBytes: 400 } },
    evictionWatermark: Infinity, logger: { debug() {}, info() {}, warn() {}, error() {} } });
  const fifo = new S3FifoL1(cache, 200, 20, 200);
  const put = (key: string) => expect(fifo.set(key, Buffer.alloc(7), 9, 10_000)).toBe(true);
  for (let key = 0; key < 20; key++) put(`k${key}`);
  expect(fifo.get('k0')).toBeTruthy();
  expect(fifo.get('k0')).toBeTruthy();
  put('k20');
  expect(fifo.get('k0')).toBeTruthy();
  expect(fifo.get('k1')).toBeNull();
  expect(fifo.snapshot()).toMatchObject({ smallEntries: 1, mainEntries: 19, ghostEntries: 1, promotions: 1 });

  put('k1');
  expect(fifo.snapshot()).toMatchObject({ smallEntries: 1, mainEntries: 19, ghostHits: 1 });
  expect(fifo.get('k3')).toBeTruthy();
  put('k21');
  expect(fifo.get('k4')).toBeNull();
  expect(fifo.get('k3')).toBeTruthy();
  expect(fifo.snapshot()).toMatchObject({ mainEvictions: 2, reinsertions: 1 });

  put('k22');
  fifo.delete('k20'); // Clear a ghost as a projected delete would.
  fifo.delete('k3');
  put('k20');
  expect(fifo.snapshot()).toMatchObject({ ghostEntries: 0, ghostHits: 1, smallEntries: 3 });
  for (let key = 23; key < 65; key++) put(`k${key}`);
  expect(fifo.snapshot().peakGhostEntries).toBe(18);
  expect(cache.size).toBe(20);
  expect(cache.memoryUsage).toBe(180);
});
