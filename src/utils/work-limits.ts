/** Fail before allocating queues or starting user work. No implicit retry. */
export class CacheCapacityError extends Error {
  constructor(resource: string) {
    super(`TriCache capacity exceeded: ${resource}`);
    this.name = 'CacheCapacityError';
  }
}

export function positiveLimit(value: number | undefined, fallback: number, name: string): number {
  const limit = value ?? fallback;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError(`${name} must be a positive safe integer`);
  return limit;
}

export class WorkLimit {
  private active = 0;
  private rejected = 0;
  constructor(readonly maximum: number, private readonly name: string) {}
  acquire(weight = 1): () => void {
    if (!Number.isSafeInteger(weight) || weight < 1) throw new RangeError('Work weight must be a positive safe integer');
    if (weight > this.maximum - this.active) { this.rejected++; throw new CacheCapacityError(this.name); }
    this.active += weight;
    let released = false;
    return () => { if (!released) { released = true; this.active -= weight; } };
  }

  metrics(): { active: number; capacity: number; rejected: number } {
    return { active: this.active, capacity: this.maximum, rejected: this.rejected };
  }

  /** Grow one reservation without retaining one release closure per stream chunk. */
  reservation(): { grow(weight: number): void; release(): void } {
    let weight = 0;
    let released = false;
    return {
      grow: (extra: number) => {
        if (released) throw new Error('Cannot grow a released reservation');
        if (!Number.isSafeInteger(extra) || extra < 1) throw new RangeError('Work weight must be a positive safe integer');
        if (extra > this.maximum - this.active) { this.rejected++; throw new CacheCapacityError(this.name); }
        this.active += extra;
        weight += extra;
      },
      release: () => { if (!released) { released = true; this.active -= weight; } },
    };
  }
}

/** Count unique key/pattern edges shared by stored and pending registrations. */
export class DependencyBudget {
  private edges = 0;
  private readonly keys = new Map<string, Map<string, number>>();
  constructor(private readonly maximum: number) {}
  reserve(key: string, patterns: string[]): () => void {
    const unique = [...new Set(patterns)];
    const refs = this.keys.get(key) ?? new Map<string, number>();
    const extra = unique.filter(pattern => !refs.has(pattern)).length;
    if (extra > this.maximum - this.edges) throw new CacheCapacityError('dependency edges');
    this.edges += extra;
    if (unique.length) this.keys.set(key, refs);
    for (const pattern of unique) refs.set(pattern, (refs.get(pattern) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const pattern of unique) {
        const count = refs.get(pattern)! - 1;
        if (count > 0) refs.set(pattern, count);
        else { refs.delete(pattern); this.edges--; }
      }
      if (!refs.size && this.keys.get(key) === refs) this.keys.delete(key);
    };
  }
}
