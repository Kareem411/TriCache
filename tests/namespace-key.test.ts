import { describe, expect, it } from 'vitest';
import {
  encodeNamespaceSegment,
  namespaceBackplaneChannel,
  namespaceDomainKey,
  namespaceDomainPrefix,
  namespaceKey,
  namespaceKeyPrefix,
  namespaceSingletonKey,
  namespaceStreamKey,
} from '../src/utils/namespace-key.js';

describe('collision-free namespace key format', () => {
  it('distinguishes namespace/key tuples that collided under colon concatenation', () => {
    expect(namespaceKey('a', 'b:item')).not.toBe(namespaceKey('a:b', 'item'));
    expect(namespaceKey('', 'a:b:item')).not.toBe(namespaceKey('a', 'b:item'));
  });

  it('encodes empty, glob, delimiter, and UTF-16 namespaces injectively', () => {
    const namespaces = ['', 'default', 'a:b', 'a*?[]', 'x\u0000y', '😀', '\ud800', '\ud801', '\ufffd', '../a', '{a}', 'a\\b'];
    const encoded = namespaces.map(encodeNamespaceSegment);
    expect(new Set(encoded).size).toBe(namespaces.length);
    expect(new Set(namespaces.map(namespaceKeyPrefix)).size).toBe(namespaces.length);
    expect(namespaceKeyPrefix('a*?[]')).not.toMatch(/[?*[\]]/);
  });

  it('round-trips every UTF-16 code unit without replacement or normalization', () => {
    const segments = new Set<string>();
    for (let code = 0; code <= 0xffff; code++) {
      const segment = encodeNamespaceSegment(String.fromCharCode(code));
      if (segment.length !== 4 || Number.parseInt(segment, 16) !== code) throw new Error(`Lost code unit ${code}`);
      segments.add(segment);
    }
    expect(segments.size).toBe(0x10000);
  });

  it('has disjoint namespace prefixes for generated namespace/key tuples', () => {
    const alphabet = ['a', ':', '*', '\u0000', '\ud800'];
    const namespaces = ['', ...alphabet, ...alphabet.flatMap(a => alphabet.map(b => a + b))];
    const keys = ['', ':item', 'a:item', '*', 'tricache:v2::item', ...namespaces];
    const tuples = new Set<string>();
    for (const ns of namespaces) {
      for (const key of new Set(keys)) tuples.add(namespaceKey(ns, key));
      for (const other of namespaces) {
        if (ns !== other) expect(namespaceKeyPrefix(ns).startsWith(namespaceKeyPrefix(other))).toBe(false);
      }
    }
    expect(tuples.size).toBe(namespaces.length * new Set(keys).size);
  });

  it('uses distinct backplane channels and stream hash tags for every namespace', () => {
    expect(namespaceBackplaneChannel('')).not.toBe(namespaceBackplaneChannel('default'));
    expect(namespaceStreamKey('')).not.toBe(namespaceStreamKey('default'));
    expect(namespaceStreamKey('a:b', 'custom')).not.toBe(namespaceStreamKey('a', 'b:custom'));
    expect(namespaceStreamKey('a')).not.toBe(namespaceStreamKey('a', 'default'));
    expect(namespaceStreamKey('a', '')).not.toBe(namespaceStreamKey('a'));
    expect(namespaceSingletonKey('')).not.toBe(namespaceSingletonKey('instance'));
    expect(namespaceStreamKey('{a}*', '{other}')).toMatch(/^tricache:v3:stream:\{ns-[0-9a-f]+\}:custom-[0-9a-f]+$/);
  });

  it('keeps arbitrary user identifiers inside disjoint typed domains', () => {
    const domains = ['data', 'tag-set', 'tag-version', 'lock'] as const;
    const identifiers = ['', 'catalog', 'tag_ver:catalog', '_tag_:catalog', 'lock:catalog',
      'data:catalog', 'tag-set:catalog', 'tag-version:catalog', 'x\u0000y', '\ud800', '{a}:*?'];
    for (const namespace of ['', 'a:b', '\ud800']) {
      const keys = domains.flatMap(domain => identifiers.map(id => namespaceDomainKey(namespace, domain, id)));
      expect(new Set(keys).size).toBe(domains.length * identifiers.length);
      for (const domain of domains) {
        for (const other of domains) {
          if (domain !== other) expect(namespaceDomainPrefix(namespace, domain).startsWith(namespaceDomainPrefix(namespace, other))).toBe(false);
        }
      }
      expect(namespaceKey(namespace, 'catalog')).toBe(namespaceDomainKey(namespace, 'data', 'catalog'));
      expect(keys).not.toContain(namespaceStreamKey(namespace));
    }
  });
});
