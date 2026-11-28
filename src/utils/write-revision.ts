/** Bound externally restored metadata; revisions are opaque equality identities. */
export function isWriteRevision(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}
