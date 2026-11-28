import type { SmartMemoryCache } from '../../src/smart-memory-cache.ts';
import type { WTinyLfuPolicy } from '../../src/wtiny-lfu.ts';

interface Sketch {
  inserts: number;
  table: Uint16Array;
  fnv32(key: string): number;
  decay(): void;
  estimate(key: string): number;
  increment(key: string): void;
}

type PolicyWithSketch = Pick<WTinyLfuPolicy, 'onSet' | 'getStats'> & { sketch: Pick<Sketch, 'estimate' | 'increment'> };

// Bench instrumentation is confined to a cache instance; no production hook is exposed.
export function inspectTinyLfu(cache: SmartMemoryCache) {
  const internals = cache as unknown as {
    sketch: Sketch; wtinyPolicy?: PolicyWithSketch; ensureCapacity(category: string, bytes: number): void;
  };
  if (!internals.wtinyPolicy || internals.sketch.table.length !== 2048) throw new Error('Expected the 4 × 512 W-TinyLFU sketch');
  return { internals, policy: internals.wtinyPolicy, sketch: internals.sketch };
}

export function installConservativeUpdates(cache: SmartMemoryCache): void {
  const { sketch } = inspectTinyLfu(cache);
  const table = sketch.table;
  const mask = table.length / 4 - 1, width = mask + 1;
  sketch.increment = key => {
    // Same row hashes, index masks, saturation and aging as CountMinSketch.
    const h = sketch.fnv32(key);
    const h1 = (h ^ (h >>> 16)) >>> 0;
    const h2 = (Math.imul(h1, 0x45d9f3b) ^ (h1 >>> 16)) >>> 0;
    const h3 = (Math.imul(h2, 0x7fb9b7a1) ^ (h2 >>> 16)) >>> 0;
    const h4 = (Math.imul(h3, 0x1b873593) ^ (h3 >>> 16)) >>> 0;
    const i0 = h1 & mask, i1 = width + (h2 & mask), i2 = 2 * width + (h3 & mask), i3 = 3 * width + (h4 & mask);
    const min = Math.min(table[i0], table[i1], table[i2], table[i3]);
    if (min < 0xffff) {
      if (table[i0] === min) table[i0]++;
      if (table[i1] === min) table[i1]++;
      if (table[i2] === min) table[i2]++;
      if (table[i3] === min) table[i3]++;
    }
    if (++sketch.inserts >= 100_000) sketch.decay();
  };
}
