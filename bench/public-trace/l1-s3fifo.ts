import { defaultCodec } from '../../src/codec.ts';
import type { SmartMemoryCache } from '../../src/smart-memory-cache.ts';

interface Entry {
  key: string;
  bytes: number;
  hits: number;
  newer?: Entry;
  older?: Entry;
}

/** FIFO with constant-time removal for projected deletes and expiry. */
class Queue {
  readonly entries = new Map<string, Entry>();
  bytes = 0;
  oldest?: Entry;
  private newest?: Entry;

  append(entry: Entry) {
    entry.older = this.newest;
    if (this.newest) this.newest.newer = entry;
    else this.oldest = entry;
    this.newest = entry;
    this.entries.set(entry.key, entry);
    this.bytes += entry.bytes;
  }

  remove(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    if (entry.older) entry.older.newer = entry.newer;
    else this.oldest = entry.newer;
    if (entry.newer) entry.newer.older = entry.older;
    else this.newest = entry.older;
    entry.newer = entry.older = undefined;
    this.entries.delete(key);
    this.bytes -= entry.bytes;
    return entry;
  }

  shift() {
    return this.oldest && this.remove(this.oldest.key);
  }
}

/** Bench-only S3-FIFO queues. SmartMemoryCache owns every resident payload. */
export class S3FifoL1 {
  private readonly small = new Queue();
  private readonly main = new Queue();
  private readonly ghost = new Queue();
  private readonly smallBytes: number;
  private readonly smallEntries: number;
  private readonly mainBytes: number;
  private readonly mainEntries: number;
  private hasEvicted = false;
  private readonly stats = { smallEvictions: 0, mainEvictions: 0, promotions: 0, reinsertions: 0,
    ghostHits: 0, peakGhostEntries: 0, peakGhostWeightBytes: 0 };

  constructor(private readonly cache: SmartMemoryCache, private readonly maxBytes: number, private readonly maxEntries: number,
    private readonly maxObjectBytes: number) {
    this.smallBytes = Math.floor(maxBytes / 10);
    this.smallEntries = Math.floor(maxEntries / 10);
    this.mainBytes = maxBytes - this.smallBytes;
    this.mainEntries = maxEntries - this.smallEntries;
  }

  get(key: string) {
    const hit = this.cache.get(key);
    const entry = this.small.entries.get(key) ?? this.main.entries.get(key);
    if (Boolean(hit) !== Boolean(entry)) throw new Error(`S3-FIFO resident mismatch for ${key}`);
    if (entry && entry.hits < 3) entry.hits++;
    return hit;
  }

  delete(key: string) {
    const entry = this.small.remove(key) ?? this.main.remove(key);
    this.ghost.remove(key);
    if (this.cache.delete(key) !== Boolean(entry)) throw new Error(`S3-FIFO removal mismatch for ${key}`);
  }

  set(key: string, value: Buffer, bytes: number, ttlMs: number): boolean | 'small-queue' {
    if (bytes > this.maxObjectBytes) return this.cache.set(key, value, ttlMs);
    if (bytes >= this.smallBytes) {
      // Charge the same encoding as SmartMemoryCache's own size rejections.
      if (defaultCodec.encode(value).byteLength !== bytes) throw new Error('S3-FIFO packed size mismatch');
      return 'small-queue';
    }

    const ghostHit = Boolean(this.ghost.remove(key));
    while (this.cache.size >= this.maxEntries || this.cache.memoryUsage + bytes > this.maxBytes) {
      this.hasEvicted = true;
      if (!this.small.oldest || this.main.bytes > this.mainBytes || this.main.entries.size > this.mainEntries) {
        this.evictMain();
      } else {
        this.evictSmall();
      }
    }
    const before = this.cache.memoryUsage;
    if (!this.cache.set(key, value, ttlMs) || this.cache.memoryUsage !== before + bytes) {
      throw new Error(`S3-FIFO storage failed for ${key}`);
    }
    if (ghostHit) this.stats.ghostHits++;
    const fillMain = !this.hasEvicted && (this.small.bytes >= this.smallBytes || this.small.entries.size >= this.smallEntries);
    const queue = ghostHit || fillMain ? this.main : this.small;
    queue.append({ key, bytes, hits: 0 });
    return true;
  }

  private drop(entry: Entry) {
    if (!this.cache.delete(entry.key)) throw new Error(`S3-FIFO eviction lost ${entry.key}`);
  }

  private evictSmall() {
    for (let entry = this.small.shift(); entry; entry = this.small.shift()) {
      if (entry.hits >= 2) {
        this.stats.promotions++;
        entry.hits = 0;
        this.main.append(entry);
        continue;
      }
      this.drop(entry);
      this.stats.smallEvictions++;
      this.ghost.append(entry);
      while (this.ghost.entries.size > this.mainEntries || this.ghost.bytes > this.mainBytes) this.ghost.shift();
      this.stats.peakGhostEntries = Math.max(this.stats.peakGhostEntries, this.ghost.entries.size);
      this.stats.peakGhostWeightBytes = Math.max(this.stats.peakGhostWeightBytes, this.ghost.bytes);
      return;
    }
  }

  private evictMain() {
    for (;;) {
      const entry = this.main.shift();
      if (!entry) throw new Error('S3-FIFO cannot free space from an empty main queue');
      if (!entry.hits) {
        this.drop(entry);
        this.stats.mainEvictions++;
        return;
      }
      entry.hits--;
      this.stats.reinsertions++;
      this.main.append(entry);
    }
  }

  snapshot() {
    if (this.cache.size !== this.small.entries.size + this.main.entries.size ||
        this.cache.memoryUsage !== this.small.bytes + this.main.bytes) throw new Error('S3-FIFO payload accounting mismatch');
    return { ...this.stats, smallEntries: this.small.entries.size, mainEntries: this.main.entries.size, ghostEntries: this.ghost.entries.size };
  }
}
