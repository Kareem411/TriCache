const NAMESPACE_KEY_VERSION = 'tricache:v3:';

/** Domains are fixed protocol tokens; caller-provided identifiers follow them. */
export type CacheKeyDomain = 'data' | 'tag-set' | 'tag-version' | 'tag-registry' | 'lock';

/** Fixed-width UTF-16 hex preserves every JS string, including lone surrogates.
 * Hex contains no glob, path, delimiter, or Redis hash-tag metacharacters.
 * The terminating ':' makes namespace prefixes disjoint even for empty names.
 */
export function encodeNamespaceSegment(namespace: string): string {
  let encoded = '';
  for (let index = 0; index < namespace.length; index++) {
    encoded += namespace.charCodeAt(index).toString(16).padStart(4, '0');
  }
  return encoded;
}

export function namespaceKeyPrefix(namespace: string): string {
  return `${NAMESPACE_KEY_VERSION}${encodeNamespaceSegment(namespace)}:`;
}

export function namespaceKey(namespace: string, key: string): string {
  return namespaceDomainKey(namespace, 'data', key);
}

export function namespaceDomainPrefix(namespace: string, domain: CacheKeyDomain): string {
  return `${namespaceKeyPrefix(namespace)}${domain}:`;
}

export function namespaceDomainKey(namespace: string, domain: CacheKeyDomain, identifier: string): string {
  return `${namespaceDomainPrefix(namespace, domain)}${identifier}`;
}

export function namespaceStreamKey(namespace: string, customBase?: string): string {
  const namespaceTag = `ns-${encodeNamespaceSegment(namespace)}`;
  const streamName = customBase === undefined
    ? 'default'
    : `custom-${encodeNamespaceSegment(customBase)}`;
  return `${NAMESPACE_KEY_VERSION}stream:{${namespaceTag}}:${streamName}`;
}

export function namespaceBackplaneChannel(namespace: string): string {
  return `${NAMESPACE_KEY_VERSION}inv:${encodeNamespaceSegment(namespace)}`;
}

export function namespaceSingletonKey(namespace: string): string {
  return `__tricache_v3_ns_${encodeNamespaceSegment(namespace)}__`;
}
