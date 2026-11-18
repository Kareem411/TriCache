import type { DiskCacheEntry } from './types.js';

/** Read-only, single-key snapshot; bounded hash fields avoid reading an arbitrary HGETALL payload. */
export const VERIFIED_SPILL_FALLBACK_LUA = `
-- tricache:verified-spill-fallback:v1
local kind = redis.call('TYPE', KEYS[1]).ok
if kind ~= 'hash' then return {kind} end
if redis.call('HSTRLEN', KEYS[1], 'd') > 8192 then return {'oversized'} end
for _, field in ipairs({'t', 'e', 'tv', 's', 'tags', 'deps'}) do
  if redis.call('HSTRLEN', KEYS[1], field) > 512 then return {'oversized'} end
end
return {'hash', redis.call('HMGET', KEYS[1], 'd', 't', 'e', 'tv', 's', 'tags', 'deps'), redis.call('PTTL', KEYS[1])}
`;

export const VERIFIED_SPILL_LIMITS = Object.freeze({ maxConcurrent: 2, maxPerSecond: 8, timeoutMs: 100,
  permitAgeMs: 100, minRemainingMs: 100, maxEntryBytes: 4096, maxJsonBytes: 4096, maxJsonNodes: 1024, maxJsonDepth: 16 });
export const VERIFIED_SPILL_REASONS = ['confirmed', 'unsupported-entry', 'missing-envelope', 'oversized', 'expired',
  'version-mismatch', 'value-mismatch', 'metadata-mismatch', 'missing-expiry', 'fenced', 'redis-unavailable',
  'probe-busy', 'rate-limit', 'timeout', 'read-error', 'closed'] as const;
export type VerifiedSpillReason = typeof VERIFIED_SPILL_REASONS[number];
export interface VerifiedSpillRequest {
  key: string;
  entry: DiskCacheEntry;
  redisAvailable: boolean;
  /** Include key/global mutation era, local-entry ownership, invalidation, and metadata constraints. */
  canCommit(): boolean;
  /** Synchronous, owner-scoped cleanup and actual skip; return true only if applied. */
  commit(): boolean;
}
export interface VerifiedSpillGateOptions {
  /** Execute VERIFIED_SPILL_FALLBACK_LUA atomically; never emulate this with separate non-atomic reads. */
  read(key: string): Promise<unknown>;
  /** Decode the packed spill payload, not a potentially mutated deserialized entry.value. */
  decode(entry: DiskCacheEntry): unknown;
  now?: () => number;
  wallNow?: () => number;
}
export type VerifiedSpillResult = { kind: 'retain'; reason: Exclude<VerifiedSpillReason, 'confirmed'> }
  | { kind: 'permit'; reason: 'confirmed'; commit(): boolean };
export interface VerifiedSpillGateSnapshot {
  settings: typeof VERIFIED_SPILL_LIMITS;
  checks: number; probes: number; active: number; peakActive: number; recentProbes: number;
  reasons: Record<VerifiedSpillReason, number>; commitAccepted: number; commitDenied: number; closed: boolean;
}

/** Conservative JSON equivalence: no getters, richer types, aliases, holes, or lossy numbers. */
export function stableSpillJson(value: unknown): string | null {
  if (Object.getOwnPropertyDescriptor(Object.prototype, 'toJSON') || Object.getOwnPropertyDescriptor(Array.prototype, 'toJSON')) return null;
  const seen = new WeakSet<object>();
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  let nodes = 0;
  while (stack.length) {
    const current = stack.pop()!;
    if (++nodes > VERIFIED_SPILL_LIMITS.maxJsonNodes || current.depth > VERIFIED_SPILL_LIMITS.maxJsonDepth) return null;
    const item = current.value;
    if (item === null || typeof item === 'string' || typeof item === 'boolean') continue;
    if (typeof item === 'number') { if (!Number.isFinite(item) || Object.is(item, -0)) return null; continue; }
    if (typeof item !== 'object' || seen.has(item)) return null;
    seen.add(item);
    const array = Array.isArray(item), prototype = Object.getPrototypeOf(item);
    if (prototype !== (array ? Array.prototype : Object.prototype) || Object.getOwnPropertySymbols(item).length) return null;
    const names = Object.getOwnPropertyNames(item);
    if (names.length > VERIFIED_SPILL_LIMITS.maxJsonNodes) return null;
    if (array && (names.length !== item.length + 1 || item.length > VERIFIED_SPILL_LIMITS.maxJsonNodes)) return null;
    for (const name of names) {
      if (array && name === 'length') continue;
      if (array && (!/^(?:0|[1-9]\d*)$/.test(name) || Number(name) >= item.length)) return null;
      const descriptor = Object.getOwnPropertyDescriptor(item, name)!;
      if (!descriptor.enumerable || !('value' in descriptor)) return null;
      stack.push({ value: descriptor.value, depth: current.depth + 1 });
    }
  }
  try {
    const json = JSON.stringify(value);
    return typeof json === 'string' && Buffer.byteLength(json, 'utf8') <= VERIFIED_SPILL_LIMITS.maxJsonBytes ? json : null;
  } catch { return null; }
}

const absent = (value: unknown) => value === false || value === null || value === undefined;
function emptyMetadata(value: unknown, array: boolean): boolean {
  if (absent(value)) return true;
  if (typeof value !== 'string') return false;
  try {
    const parsed = JSON.parse(value);
    return array ? Array.isArray(parsed) && parsed.length === 0
      : parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length === 0;
  } catch { return false; }
}

/** Safety primitive only. CacheService does not enable it or change admission by default. */
export class VerifiedSpillGate {
  private readonly now: () => number;
  private readonly wallNow: () => number;
  private readonly probeTimes = new Float64Array(VERIFIED_SPILL_LIMITS.maxPerSecond).fill(-Infinity);
  private probeIndex = 0;
  private lastProbeAt = -Infinity;
  private active = 0;
  private peakActive = 0;
  private checks = 0;
  private probes = 0;
  private commitAccepted = 0;
  private commitDenied = 0;
  private closed = false;
  private readonly reasons = Object.fromEntries(VERIFIED_SPILL_REASONS.map(reason => [reason, 0])) as Record<VerifiedSpillReason, number>;

  constructor(private readonly options: VerifiedSpillGateOptions) {
    this.now = options.now ?? (() => performance.now()); this.wallNow = options.wallNow ?? Date.now;
  }
  private fence(request: VerifiedSpillRequest): boolean { try { return !this.closed && request.canCommit() === true; } catch { return false; } }
  private retain(reason: Exclude<VerifiedSpillReason, 'confirmed'>): VerifiedSpillResult {
    this.reasons[reason]++; return { kind: 'retain', reason };
  }
  private rate(now: number): number { let count = 0; for (const time of this.probeTimes) if (now - time >= 0 && now - time < 1000) count++; return count; }

  async verify(request: VerifiedSpillRequest): Promise<VerifiedSpillResult> {
    this.checks++;
    if (this.closed) return this.retain('closed');
    if (!request.redisAvailable) return this.retain('redis-unavailable');
    if (!this.fence(request)) return this.retain('fenced');
    const entry = request.entry;
    const bytes = typeof entry.data === 'string' ? Buffer.byteLength(entry.data, 'utf8')
      : entry.data instanceof Uint8Array ? entry.data.byteLength : 0;
    if (!Number.isSafeInteger(entry.setAt) || !Number.isSafeInteger(entry.expiresAt) || entry.setAt! <= 0 || bytes > VERIFIED_SPILL_LIMITS.maxEntryBytes ||
        entry.expiresAt <= entry.setAt! || bytes < 1 || !Number.isInteger(entry.priority) || entry.priority < 1 || entry.priority > 2 || entry.staleAt !== undefined || entry.tags?.length || entry.dependsOn?.length ||
        entry.tagVersions && Object.keys(entry.tagVersions).length) return this.retain('unsupported-entry');
    const wallNow = this.wallNow();
    if (!Number.isFinite(wallNow) || entry.expiresAt - wallNow <= VERIFIED_SPILL_LIMITS.minRemainingMs) return this.retain('expired');
    let json: string | null;
    try { json = stableSpillJson(this.options.decode(entry)); } catch { json = null; }
    if (json === null) return this.retain('unsupported-entry');
    if (!this.fence(request)) return this.retain('fenced');
    const now = this.now();
    if (this.active >= VERIFIED_SPILL_LIMITS.maxConcurrent) return this.retain('probe-busy');
    if (!Number.isFinite(now) || now < this.lastProbeAt || this.rate(now) >= VERIFIED_SPILL_LIMITS.maxPerSecond) return this.retain('rate-limit');
    this.probeTimes[this.probeIndex++ % this.probeTimes.length] = now; this.lastProbeAt = now;
    this.active++; this.probes++; this.peakActive = Math.max(this.peakActive, this.active);
    const setAt = entry.setAt!, expiresAt = entry.expiresAt, startedAt = this.wallNow();
    const work = Promise.resolve().then(() => this.options.read(request.key)).then(reply => {
      if (!this.fence(request)) return 'fenced' as const;
      const finishedAt = this.now();
      // A blocked event loop can delay the timeout callback past the read callback.
      if (!Number.isFinite(finishedAt) || finishedAt < now || finishedAt - now > VERIFIED_SPILL_LIMITS.timeoutMs) return 'timeout' as const;
      const wall = this.wallNow();
      if (!Number.isFinite(wall) || !Number.isFinite(startedAt) || expiresAt - wall <= VERIFIED_SPILL_LIMITS.minRemainingMs) return 'expired' as const;
      if (!Array.isArray(reply)) return 'missing-envelope' as const;
      if (reply[0] !== 'hash') return reply[0] === 'oversized' ? 'oversized' as const : 'missing-envelope' as const;
      const fields = reply[1], ttl = Number(reply[2]);
      if (!Array.isArray(fields) || fields.length !== 7) return 'missing-envelope' as const;
      if (typeof fields[0] === 'string' && Buffer.byteLength(fields[0], 'utf8') > 8192 ||
          fields.slice(1).some(field => typeof field === 'string' && Buffer.byteLength(field, 'utf8') > 512)) return 'oversized' as const;
      if (!Number.isSafeInteger(ttl) || ttl <= 0 || startedAt + ttl < expiresAt) return 'missing-expiry' as const;
      if (typeof fields[1] !== 'string' || typeof fields[2] !== 'string' || !/^\d+$/.test(fields[1]) || !/^\d+$/.test(fields[2]) ||
          Number(fields[1]) !== setAt || Number(fields[2]) !== expiresAt) return 'version-mismatch' as const;
      if (!emptyMetadata(fields[3], false) || !absent(fields[4]) || !emptyMetadata(fields[5], true) || !emptyMetadata(fields[6], true)) return 'metadata-mismatch' as const;
      return fields[0] === json ? 'confirmed' as const : 'value-mismatch' as const;
    }).catch(() => 'read-error' as const).finally(() => { this.active--; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), VERIFIED_SPILL_LIMITS.timeoutMs); });
    const reason = await Promise.race([work, timeout]); if (timer) clearTimeout(timer);
    if (reason !== 'confirmed') return this.retain(reason);
    if (!this.fence(request)) return this.retain('fenced');
    const issuedAt = this.now(); let consumed = false;
    if (!Number.isFinite(issuedAt)) return this.retain('rate-limit');
    this.reasons.confirmed++;
    return { kind: 'permit', reason: 'confirmed', commit: () => {
      if (consumed) return false;
      consumed = true;
      const committedAt = this.now(), committedWall = this.wallNow();
      if (!this.fence(request) || !Number.isFinite(committedAt) || !Number.isFinite(committedWall) || committedAt - issuedAt > VERIFIED_SPILL_LIMITS.permitAgeMs || committedAt < issuedAt ||
          expiresAt - committedWall <= VERIFIED_SPILL_LIMITS.minRemainingMs) { this.commitDenied++; return false; }
      let accepted = false;
      try { accepted = request.commit() === true; } catch { /* Owner cleanup failure must retain the existing spill path. */ }
      if (accepted) this.commitAccepted++; else this.commitDenied++;
      return accepted;
    } };
  }

  snapshot(): VerifiedSpillGateSnapshot {
    return { settings: { ...VERIFIED_SPILL_LIMITS }, checks: this.checks, probes: this.probes, active: this.active, peakActive: this.peakActive,
      recentProbes: this.rate(this.now()), reasons: { ...this.reasons }, commitAccepted: this.commitAccepted, commitDenied: this.commitDenied, closed: this.closed };
  }
  close(): void { this.closed = true; }
}
