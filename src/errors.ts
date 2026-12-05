/** Thrown when the opt-in read gate lacks fresh invalidation consumer proof. */
export class CacheInvalidationUnavailableError extends Error {
  readonly reason: string;
  readonly detectedAt: number | null;

  constructor(reason: string, detectedAt: number | null) {
    super(`TriCacheError: cached reads are unavailable because invalidation is not ready (${reason})`);
    this.name = 'CacheInvalidationUnavailableError';
    this.reason = reason;
    this.detectedAt = detectedAt;
  }
}
