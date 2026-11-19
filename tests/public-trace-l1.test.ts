import { expect, it } from 'vitest';
import { candidatePolicy, l1Policies, parseReplay, replayL1 } from '../bench/public-trace/l1-replay';

it('serves objects above one percent of the L1 byte budget and counts only actual oversize insertions', () => {
  const events = parseReplay([
    '0,w,0,1,60', '0,w,0,2,20', '1,r,1,1,60', '1,d,1,1,60', '1,r,1,1,60',
    '1,m,2,2,2', '1,r,2,2,20', '1,r,3,3,1000', '1,w,4,1,1001', '1,r,4,1,60',
  ].join('\n') + '\n');
  for (const policy of l1Policies) {
    expect(replayL1(events, policy, 1000, 42)).toMatchObject({
      reads: 6, misses: 5, readBytes: 1202, missBytes: 1142, zeroReads: 1,
      largeReads: 4, largeMisses: 3, largeReadBytes: 200, largeMissBytes: 140,
      readFills: 4, oversizeReadFills: 1, otherRejectedReadFills: 0,
      writes: 1, oversizeWrites: 1, otherRejectedWrites: 0, memoryEnd: { entries: 2, packedBytes: 84 },
    });
  }
});

it('tests repeat admission only under byte pressure and clears pending observations on delete', () => {
  const events = parseReplay([
    '0,w,0,1,900', '1,r,1,2,200', '1,d,1,2,200', '1,r,2,2,200', '1,r,2,2,200', '1,r,2,2,200',
  ].join('\n') + '\n');
  expect(replayL1(events, candidatePolicy, 1000, 42)).toMatchObject({
    reads: 4, misses: 3, bypassedReadFills: 2, oversizeReadFills: 0,
  });
});
