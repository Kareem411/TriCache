import { SmartMemoryCache } from '../../src/smart-memory-cache.ts';
import { installConservativeUpdates } from './bench-sketch.ts';
import { S3FifoL1 } from './l1-s3fifo.ts';

export const l1Policies = ['wtinylfu', 'adaptive'] as const;
export const candidatePolicy = 'wtinylfu-repeat-large';
export const experimentPolicies = [...l1Policies, candidatePolicy] as const;
export const s3fifoPolicy = 's3fifo';
export const conservativePolicy = 'wtinylfu-conservative';
export type L1Policy = typeof experimentPolicies[number] | typeof s3fifoPolicy | typeof conservativePolicy;
export const l1MaxEntries = 2_000;
export const categoryMaxBytes = 50 * 1024 ** 2;
export const replaySeeds = [0xdeadbeef, 0xc0ffee, 0x12345678] as const;

export interface ReplayEvent {
  phase: 0 | 1;
  op: 'r' | 'm' | 'd' | 'w';
  second: number;
  key: string;
  bytes: number;
}

export function parseReplay(csv: string): ReplayEvent[] {
  const lines = csv.split('\n');
  if (lines.pop() !== '') throw new Error('Missing final replay newline');
  let previousSecond = -1, previousPhase = 0;
  return lines.map((line, i) => {
    const fields = line.split(',');
    const [phase, op, secondText, key, bytesText] = fields;
    const second = Number(secondText), bytes = Number(bytesText);
    if (fields.length !== 5 || (phase !== '0' && phase !== '1') || Number(phase) < previousPhase ||
        (op !== 'r' && op !== 'm' && op !== 'd' && op !== 'w') || !/^\d+$/.test(secondText) ||
        !Number.isSafeInteger(second) || second < previousSecond || !/^[1-9]\d*$/.test(key) ||
        !/^[1-9]\d*$/.test(bytesText) || bytes > 8 * 1024 ** 2) {
      throw new Error(`Invalid normalized replay event at line ${i + 1}`);
    }
    previousPhase = Number(phase);
    previousSecond = second;
    return { phase: phase === '1' ? 1 : 0, op, second, key, bytes };
  });
}

// msgpackr encodes a Buffer as MessagePack bin8, bin16 or bin32.
export function packedBufferBytes(bytes: number) {
  return bytes + (bytes <= 0xff ? 2 : bytes <= 0xffff ? 3 : 5);
}

function seededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

export interface ReplayOptions {
  maxEntries?: number;
  instrument?: (cache: SmartMemoryCache) => ((event: ReplayEvent) => void) | void;
}

export function replayL1(events: readonly ReplayEvent[], policy: L1Policy, capacityBytes: number, seed: number, options: ReplayOptions = {}) {
  const start = events.findIndex(event => event.phase === 1);
  const maxEntries = options.maxEntries ?? l1MaxEntries;
  if (start < 1 || !Number.isSafeInteger(capacityBytes) || capacityBytes < 1 ||
      !Number.isSafeInteger(maxEntries) || maxEntries < 2 || !seed) throw new Error('Invalid L1 replay inputs');
  const counters = {
    reads: 0, misses: 0, readBytes: 0, missBytes: 0, zeroReads: 0, zeroReadBytes: 0,
    largeReads: 0, largeMisses: 0, largeReadBytes: 0, largeMissBytes: 0,
    readFills: 0, oversizeReadFills: 0, otherRejectedReadFills: 0,
    writes: 0, oversizeWrites: 0, otherRejectedWrites: 0,
    bypassedReadFills: 0, bypassedWrites: 0,
    smallQueueRejectedReadFills: 0, smallQueueRejectedWrites: 0,
  };
  const maxObjectBytes = Math.min(capacityBytes, categoryMaxBytes * 0.5);
  const pending = policy === candidatePolicy ? new Map<string, number>() : undefined;
  const large = Math.floor(capacityBytes / 100);
  let oversize = false, attemptedSize = 0;
  const cache = new SmartMemoryCache({
    maxEntries,
    maxBytes: capacityBytes,
    categories: { default: { maxEntries, maxSizeBytes: categoryMaxBytes } },
    admissionPolicy: policy === 'adaptive' || policy === s3fifoPolicy ? 'adaptive' : 'wtinylfu',
    // The wrapper selects each victim before entering SmartMemoryCache.set().
    ...(policy === s3fifoPolicy && { evictionWatermark: Infinity }),
    logger: {
      debug(message, meta) {
        if (message !== 'SmartMemoryCache: entry too large, skipping') return;
        if (oversize || meta?.sizeBytes !== attemptedSize || attemptedSize <= maxObjectBytes) {
          throw new Error('Unexpected oversize rejection');
        }
        oversize = true;
      },
      info() {}, warn() {}, error() {},
    },
  });
  if (policy === conservativePolicy) installConservativeUpdates(cache);
  const observeEvent = options.instrument?.(cache);
  const fifo = policy === s3fifoPolicy ? new S3FifoL1(cache, capacityBytes, maxEntries, maxObjectBytes) : undefined;
  const storage = fifo ?? cache;
  const realDateNow = Date.now, realRandom = Math.random;
  let now = 0;
  const needsRepeat = (event: ReplayEvent) => {
    if (!pending) return false;
    const seenSize = pending.get(event.key);
    pending.delete(event.key);
    if (event.bytes <= large || attemptedSize > maxObjectBytes || cache.memoryUsage + attemptedSize <= capacityBytes ||
        seenSize === event.bytes) return false;
    if (pending.size >= maxEntries) pending.delete(pending.keys().next().value!);
    pending.set(event.key, event.bytes);
    return true;
  };
  const put = (event: ReplayEvent, marker: number) => {
    attemptedSize = packedBufferBytes(event.bytes);
    const read = event.op === 'r';
    if (event.phase) {
      if (read) counters.readFills++;
      else counters.writes++;
    }
    if (needsRepeat(event)) {
      if (event.phase) {
        if (read) counters.bypassedReadFills++;
        else counters.bypassedWrites++;
      }
      return;
    }
    const payload = Buffer.alloc(event.bytes);
    payload[0] = marker;
    oversize = false;
    // Deadlines come from explicit projected deletes. This TTL outlasts the window.
    const accepted = fifo ? fifo.set(event.key, payload, attemptedSize, 86_400_000) : cache.set(event.key, payload, 86_400_000);
    if (oversize !== (attemptedSize > maxObjectBytes) || (oversize && accepted)) throw new Error('Size guard disagrees with packed payload');
    if (!event.phase) return;
    if (read) {
      if (oversize) counters.oversizeReadFills++;
      else if (accepted === 'small-queue') counters.smallQueueRejectedReadFills++;
      else if (!accepted) counters.otherRejectedReadFills++;
    } else {
      if (oversize) counters.oversizeWrites++;
      else if (accepted === 'small-queue') counters.smallQueueRejectedWrites++;
      else if (!accepted) counters.otherRejectedWrites++;
    }
  };

  const apply = (event: ReplayEvent) => {
    now = 1_700_000_000_000 + event.second * 1_000;
    observeEvent?.(event);
    const { phase, bytes, key, op } = event;
    if (op === 'd') { pending?.delete(key); storage.delete(key); return; }
    const marker = key.charCodeAt(key.length - 1);
    if (op === 'w') { storage.delete(key); put(event, marker); return; }

    const hit = op === 'r' ? storage.get(key) : null;
    if (hit && (!(hit.value instanceof Uint8Array) || hit.value.length !== bytes || hit.value[0] !== marker || hit.isStale)) {
      throw new Error(`Unexpected replay hit for key ${key}`);
    }
    if (phase) {
      counters.reads++;
      counters.readBytes += bytes;
      if (!hit) { counters.misses++; counters.missBytes += bytes; }
      if (op === 'm') { counters.zeroReads++; counters.zeroReadBytes += bytes; }
      else if (bytes > large && packedBufferBytes(bytes) <= maxObjectBytes) {
        counters.largeReads++;
        counters.largeReadBytes += bytes;
        if (!hit) { counters.largeMisses++; counters.largeMissBytes += bytes; }
      }
    }
    if (op === 'm') { pending?.delete(key); storage.delete(key); }
    else if (!hit) put(event, marker);
  };

  const sample = () => ({ ...process.memoryUsage(), packedBytes: cache.memoryUsage, entries: cache.size });
  try {
    Date.now = () => now;
    Math.random = seededRandom(seed);
    for (let i = 0; i < start; i++) apply(events[i]);
    const memoryStart = sample(), memoryPeak = { ...memoryStart };
    let peakEntries = cache.size, peakPackedBytes = cache.memoryUsage;
    const observe = () => {
      const memory = sample();
      for (const key of Object.keys(memoryPeak) as Array<keyof typeof memoryPeak>) memoryPeak[key] = Math.max(memoryPeak[key], memory[key]);
      return memory;
    };
    const cpuStart = process.cpuUsage(), wallStart = performance.now();
    for (let i = start; i < events.length; i++) {
      apply(events[i]);
      peakEntries = Math.max(peakEntries, cache.size);
      peakPackedBytes = Math.max(peakPackedBytes, cache.memoryUsage);
      if (peakEntries > maxEntries || peakPackedBytes > capacityBytes) throw new Error('L1 exceeded configured limit');
      if ((i - start + 1) % 4096 === 0) observe();
    }
    const wallMs = performance.now() - wallStart, cpu = process.cpuUsage(cpuStart);
    const memoryEnd = observe();
    if (!counters.reads) throw new Error('No measured reads in L1 replay');
    return { policy, capacityBytes, seed, events: events.length, warmupEvents: start,
      ...counters, wallMs, cpuUserUs: cpu.user, cpuSystemUs: cpu.system, memoryStart, memoryPeak, memoryEnd, peakEntries, peakPackedBytes,
      tinyLfu: cache.getWTinyLfuStats() ?? null, s3fifo: fifo?.snapshot() ?? null };
  } finally {
    Date.now = realDateNow;
    Math.random = realRandom;
  }
}
