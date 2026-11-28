import { createHash } from 'node:crypto';
import type { CompareConfig, Profile } from './config.ts';
import { entryLimit } from './config.ts';

export interface Payload { key: string; version: number; data: string; checksum: string; validUntil: number }
export interface Operation { index: number; key: string; write: boolean; arrivalMs: number }
export interface Trace { operations: Operation[]; warmKeys: string[]; hash: string; workingSet: number; seed: number;
  phases?: Array<{ startIndex: number; label: string }> }

export function random32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    let t = (state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function zipf(size: number): (random: () => number) => number {
  const cumulative = new Float64Array(size);
  let sum = 0;
  for (let index = 0; index < size; index++) { sum += 1 / Math.pow(index + 1, 0.99); cumulative[index] = sum; }
  for (let index = 0; index < size; index++) cumulative[index] /= sum;
  return random => {
    const point = random();
    let low = 0, high = size - 1;
    while (low < high) { const middle = (low + high) >>> 1; if (cumulative[middle] < point) low = middle + 1; else high = middle; }
    return low;
  };
}

export function makeTrace(config: CompareConfig, profile: Profile, repetition: number, shiftIndex = Math.floor(config.requests * 0.7)): Trace {
  const seed = (config.seed ^ Math.imul(repetition + 1, 0x9e3779b1) ^ createHash('sha256').update(profile).digest().readUInt32LE(0)) >>> 0;
  const random = random32(seed);
  const resident = entryLimit(config);
  const workingSet = profile === 'hot' ? Math.max(2, Math.floor(resident / 4)) : resident * 4;
  const select = zipf(workingSet);
  const hotSize = Math.max(2, Math.floor(resident / 4));
  const warmCount = profile === 'cold' ? 0 : profile === 'scan' || profile === 'shift' ? hotSize : workingSet;
  const warmKeys = Array.from({ length: warmCount }, (_, index) => `item:${index}`);
  // Do not accidentally favor a policy by priming keys in Zipf popularity order.
  for (let index = warmKeys.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [warmKeys[index], warmKeys[other]] = [warmKeys[other], warmKeys[index]];
  }
  const operations = Array.from({ length: config.requests }, (_, index): Operation => ({
    index,
    key: profile === 'shift' && index >= shiftIndex
      ? `item:${workingSet + Math.floor(random() * resident * 2)}`
      : (profile === 'scan' || profile === 'shift') && random() >= 0.5 ? `scan:${index}`
        : `item:${profile === 'scan' || profile === 'shift' ? Math.floor(random() * hotSize) : select(random)}`,
    write: profile === 'churn' && random() < 0.05,
    arrivalMs: config.rate ? index * 1000 / config.rate : 0,
  }));
  const hash = createHash('sha256').update(JSON.stringify({ seed, warmKeys, operations })).digest('hex');
  return { operations, warmKeys, hash, workingSet, seed,
    ...(profile === 'shift' && { phases: [{ startIndex: 0, label: 'mixed hot/unique scan' },
       { startIndex: shiftIndex, label: 'new-key uniform reuse burst; twice fixed L1 entry target' }] }) };
}

export function makePayload(key: string, version: number, bytes: number, validUntil: number): Payload {
  const block = createHash('sha256').update(`${key}:${version}`).digest('hex');
  const data = block.repeat(Math.ceil(bytes / block.length)).slice(0, bytes);
  return { key, version, data, checksum: createHash('sha256').update(data).digest('hex'), validUntil };
}

export function validatePayload(value: unknown, key: string): value is Payload {
  if (!value || typeof value !== 'object') return false;
  const payload = value as Payload;
  return payload.key === key && Number.isSafeInteger(payload.version) && payload.version > 0 && Number.isFinite(payload.validUntil) &&
    typeof payload.data === 'string' && typeof payload.checksum === 'string' && createHash('sha256').update(payload.data).digest('hex') === payload.checksum;
}
