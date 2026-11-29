# Security Policy

## Reporting a Vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Report security issues privately via [GitHub Security Advisories](https://github.com/Kareem411/TriCache/security/advisories/new). This lets us triage, verify, and release a patch before public disclosure.

Include as much detail as possible:
- A description of the vulnerability and its potential attack surface
- Minimal reproduction steps or proof-of-concept
- Affected versions and configurations
- Suggested mitigations or patches (if known)

We aim to acknowledge receipt within **48–72 hours** and release security patches within **7 days** for confirmed critical issues.

---

## Cryptography & At-Rest Encryption

TriCache supports AES-256-GCM (default), AES-128-GCM, AES-128-CTR, and XOR (non-cryptographic, dev-only) for at-rest encryption of L2 (Redis) values, disk spill files, and cold-start snapshots.

### Key Generation

Generate cryptographically strong random keys via Node.js:

```bash
# AES-256-GCM (Recommended, 32 bytes)
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"

# AES-128-GCM / AES-128-CTR (16 bytes)
node -e "console.log(require('crypto').randomBytes(16).toString('base64'))"
```

Store the key in the `CACHE_ENCRYPTION_KEY` environment variable or inject via secret managers — never hardcode cryptographic keys in source files.

---

## Fail-Open vs. Fail-Closed Key Validation

For `CacheService`, a supplied invalid or malformed key throws during construction by default. Set `strictKeyValidation: false` only if you explicitly require the legacy availability-first behavior, which can continue with encryption disabled. A missing key is different from a malformed supplied key: it means encryption was not configured and does not trigger strict-key failure.

For PCI-DSS, HIPAA, or strict financial environments where unencrypted data at rest is strictly prohibited, enable `strictKeyValidation`:

```typescript
const cache = CacheService.create({
  encryptionKey: process.env.CACHE_ENCRYPTION_KEY,
  strictKeyValidation: true, // Default for CacheService; malformed supplied keys throw
});
```

---

## Legacy and plaintext read migration

Built-in decompression retains a 25 MiB output ceiling and now checks Zstandard content sizes and the supported LZ4 frame/token structure before output allocation. Zstandard frames without a valid bounded content size reject. Compressed inputs above 32 MiB reject. Dictionary/block-checksum LZ4 modes unsupported by the pinned decoder reject; checksums are not treated as authentication. Gzip and Brotli use their bounded-output APIs. Custom decompressors receive the output ceiling as an optional second argument and must honor it during allocation; checking their return value cannot bound a plugin's internal allocations. These limits do not cap total process RSS.

New AES-GCM `CacheService` writes use authenticated context. When AES-GCM encryption is enabled, `CacheService` rejects plaintext and legacy context-free encrypted cache values on read by default. If an installation needs to read existing values while migrating, explicitly set `allowLegacyPlaintextRead: true`, allow old data to expire or rewrite it under the new format, then remove the option. This opt-in weakens protection against a storage layer able to replace values. Do not enable it as a permanent compatibility default in a hostile-storage threat model. Standalone `CacheEncryption` keeps its older permissive read default unless configured otherwise.

The new Node disk format binds the namespaced key as authenticated context; CacheEncryption-backed Node snapshots bind namespace and snapshot format context. Legacy encrypted disk files may be treated as misses with the default policy; enable migration compatibility only for the migration window. Context binding detects cross-key/context substitution, but it does not prevent replay of a complete valid value at the same key or authenticate Redis's independent TTL.

---

## Live Zero-Downtime Key Rotation

TriCache allows seamless key rotation without requiring a maintenance window:

```typescript
// Writes use newKey; reads seamlessly fall back to previousKey
const cache = CacheService.create({
  encryptionKey: process.env.NEW_KEY,
  previousEncryptionKey: process.env.OLD_KEY,
});
```

Or trigger rotation dynamically in a running process:
```typescript
await cache.rotateEncryptionKey(newKeyBase64, 'aes-256-gcm');
```

---

## Asymmetric Key Envelope Encryption (`EnvelopeEncryption`)

For zero-trust snapshot transfers to object storage (S3, R2, GCS) or cross-region invalidation meshes, TriCache supports asymmetric envelope encryption:

```typescript
import { EnvelopeEncryption } from 'tricache';

const encryptedBuffer = await EnvelopeEncryption.encrypt(serializedSnapshot, {
  publicKey: process.env.RSA_PUBLIC_KEY,
});
const decryptedBuffer = await EnvelopeEncryption.decrypt(encryptedBuffer, {
  privateKey: process.env.RSA_PRIVATE_KEY,
});
```

### Security Properties:
* **Ephemeral DEKs**: Each snapshot payload generates a cryptographically random 256-bit AES-GCM data key (`crypto.randomBytes(32)`).
* **Asymmetric Protection**: The ephemeral DEK is wrapped using RSA-OAEP with SHA-256 digest padding.
* **Tamper Proofing (`TRICENV1`)**: Encapsulated within a binary envelope containing authentication tags and big-endian key length bounds, preventing truncation attacks and bit-flipping.
* **Hardware Security Module (HSM) / KMS**: Use `kmsEncrypt` and `kmsDecrypt` callbacks to delegate key wrapping directly to AWS KMS, GCP KMS, or Azure Key Vault without storing private keys in application memory.

## Cache privacy and diagnostics

New Node Redis values encrypted with AES-256-GCM or AES-128-GCM authenticate their complete storage key and record type as additional authenticated data. Hash records also bind their write timestamp, revision, tag generations, hard/soft deadlines, tags, and dependencies. Moving a new ciphertext to another key or namespace, or altering those fields, causes a cache miss. Touching an encrypted hash re-encrypts its payload and updates the bound deadline atomically after comparing the write revision. Compression and worker paths use the same context.

Context-bound strings use `enc:v2:`/`a128:v2:`; compressed encrypted payloads contain `TRIC2ENC`/`TRIC2128`. Previous-key reads retain this binding. CacheService rejects legacy v1/plaintext reads by default; `allowLegacyPlaintextRead: true` opts into a migration path and does not retroactively authenticate old entries. Drain or isolate earlier writers before using the new format. CTR and XOR remain unauthenticated; key binding does not add integrity to those modes. This does not prevent replay of a complete valid record at its original key, authenticate every snapshot envelope field, or provide a distributed freshness guarantee.

HTTP response caching is shared unless an identity-aware key explicitly partitions it. Default keys include validated `:authority` or `host` (including port); forwarded-host headers are not trusted implicitly. Add tenant, locale, or other representation-changing inputs through the configured key/header policy. Credentials bypass caching by default; `Set-Cookie`, private directives, partial responses, and unkeyed `Vary` fields prohibit storage. Do not place plaintext secrets in custom keys, tags, or log fields.

`cache.options` is a sanitized diagnostic view, not reusable live configuration. Credential fields and opaque adapters are not exposed. Retain original configuration when constructing another instance.

Dashboard mode defaults to read-only. Bind management endpoints privately and require authentication; URL tokens can leak into history/access logs. A cache library does not itself certify HIPAA, SOC2, PCI-DSS, or CIS compliance.
