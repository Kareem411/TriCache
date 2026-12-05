/**
 * Encryption / obfuscation for L2 (Redis) values and disk snapshots at rest.
 *
 * Four modes are supported via the `encryptionMode` CacheOption:
 *
 * ┌──────────────┬────────────┬──────────────────────────────────────────────────────────────┐
 * │ Mode         │ Key bytes  │ Notes                                                        │
 * ├──────────────┼────────────┼──────────────────────────────────────────────────────────────┤
 * │ aes-256-gcm  │ 32         │ Default. Authenticated encryption (AEAD).                    │
 * │ aes-128-gcm  │ 16         │ ~15% faster than AES-256. AEAD.                              │
 * │ aes-128-ctr  │ 16         │ Fastest cipher. AES-NI keystream, no auth tag.               │
 * │              │            │ Use when integrity is guaranteed elsewhere (TLS, HMAC, etc.). │
 * │ xor          │ any (≥ 1)  │ XOR obfuscation ONLY — NOT cryptographic.                    │
 * │              │            │ Use only for dev or non-sensitive data.                       │
 * └──────────────┴────────────┴──────────────────────────────────────────────────────────────┘
 *
 * Key generation:
 *   AES-256 (32 B): node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
 *   AES-128 (16 B): node -e "console.log(require('crypto').randomBytes(16).toString('base64'))"
 *   CTR    (16 B):  node -e "console.log(require('crypto').randomBytes(16).toString('base64'))"
 *   XOR (any len):  node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
 *
 * Redis envelope formats:
 *   enc:v1:<base64(IV[12]|Tag[16]|CT)>   ← AES-256-GCM
 *   a128:v1:<base64(IV[12]|Tag[16]|CT)>  ← AES-128-GCM
 *   ctr:v1:<base64(IV[16]|CT)>           ← AES-128-CTR (no auth tag)
 *   xor:v1:<base64(key⊕data)>            ← XOR (self-inverse)
 *
 * Disk envelope formats:
 *   TRIC1ENC | IV[12] | Tag[16] | CT[N]  ← AES-256-GCM
 *   TRIC1128 | IV[12] | Tag[16] | CT[N]  ← AES-128-GCM
 *   TRIC1CTR | IV[16] | CT[N]            ← AES-128-CTR (no auth tag)
 *   TRIC1XOR | key⊕data[N]               ← XOR
 */

import {
  createCipheriv,
  createDecipheriv,
  createSecretKey,
  randomFillSync,
  constants,
  publicEncrypt,
  privateDecrypt,
  randomBytes,
  type KeyObject,
} from 'crypto';
import { type ILogger, consoleLogger } from './types';

// ── Public type ───────────────────────────────────────────────────────────────
/** Encryption algorithm used for L2 (Redis) values and disk-tier files. */
export type EncryptionMode = 'aes-256-gcm' | 'aes-128-gcm' | 'aes-128-ctr' | 'xor';

// ── GCM constants ─────────────────────────────────────────────────────────────
const IV_BYTES  = 12; // 96-bit IV (NIST recommended for GCM)
const TAG_BYTES = 16; // 128-bit auth tag

// ── Redis prefixes ────────────────────────────────────────────────────────────
const PREFIX_256 = 'enc:v1:';   // AES-256-GCM (legacy-compatible)
const PREFIX_128 = 'a128:v1:';  // AES-128-GCM
const PREFIX_BOUND_256 = 'enc:v2:'; // GCM with caller-supplied authenticated context
const PREFIX_BOUND_128 = 'a128:v2:';
const PREFIX_XOR = 'xor:v1:';   // XOR obfuscation

// ── Binary magic headers (8 bytes each) ──────────────────────────────────────
/** "TRIC1ENC" — AES-256-GCM disk blob */
const MAGIC_256 = Buffer.from([0x54, 0x52, 0x49, 0x43, 0x31, 0x45, 0x4e, 0x43]);
/** "TRIC1128" — AES-128-GCM disk blob */
const MAGIC_128 = Buffer.from([0x54, 0x52, 0x49, 0x43, 0x31, 0x31, 0x32, 0x38]);
const MAGIC_BOUND_256 = Buffer.from('TRIC2ENC');
const MAGIC_BOUND_128 = Buffer.from('TRIC2128');
/** "TRIC1XOR" — XOR-obfuscated disk blob */
const MAGIC_XOR = Buffer.from([0x54, 0x52, 0x49, 0x43, 0x31, 0x58, 0x4f, 0x52]);
/** "TRIC1CTR" — AES-128-CTR disk blob */
const MAGIC_CTR = Buffer.from([0x54, 0x52, 0x49, 0x43, 0x31, 0x43, 0x54, 0x52]);

const MAGIC_LEN = 8;

// ── CTR constants ─────────────────────────────────────────────────────────────
/** AES-128-CTR IV is the full 128-bit AES block used as the initial counter block. */
const CTR_IV_BYTES = 16;
const PREFIX_CTR   = 'ctr:v1:'; // AES-128-CTR (no auth tag)

// ── IV pool ───────────────────────────────────────────────────────────────────
// randomFillSync() fills the existing Buffer in-place — no allocation on refill.
const IV_POOL_COUNT = 64;

export class CacheEncryption {
  private _key:     Buffer    | null = null;  // raw bytes — used only for XOR
  private _keyObj:  KeyObject | null = null;  // parsed KeyObject — used for all AES modes
  private _mode: EncryptionMode;
  /** Fail-closed on invalid key material when opted in via constructor opts. */
  private readonly _strictKeyValidation: boolean;
  private readonly _allowLegacyPlaintextRead: boolean;
  private _prevKey:    Buffer    | null = null;
  private _prevKeyObj: KeyObject | null = null;
  private _prevMode: EncryptionMode = 'aes-256-gcm';

  // Pre-allocated GCM IV pool — 12-byte IVs (96-bit, NIST recommended).
  private readonly _ivPool = Buffer.allocUnsafe(IV_BYTES * IV_POOL_COUNT);
  private _ivOffset        = IV_BYTES * IV_POOL_COUNT; // start exhausted → fill on first use

  /** Return the next unique 12-byte IV slice from the pre-allocated GCM pool. */
  private _nextIV(): Buffer {
    if (this._ivOffset >= this._ivPool.length) {
      randomFillSync(this._ivPool); // fills existing Buffer in-place — zero allocation
      this._ivOffset = 0;
    }
    const iv = this._ivPool.subarray(this._ivOffset, this._ivOffset + IV_BYTES); // Buffer (not Uint8Array)
    this._ivOffset += IV_BYTES;
    return iv;
  }

  // Pre-allocated CTR IV pool — 16-byte IVs (full AES block = initial counter block).
  private readonly _ctrIvPool = Buffer.allocUnsafe(CTR_IV_BYTES * IV_POOL_COUNT);
  private _ctrIvOffset        = CTR_IV_BYTES * IV_POOL_COUNT;

  /** Return the next unique 16-byte IV slice from the pre-allocated CTR pool. */
  private _nextCtrIV(): Buffer {
    if (this._ctrIvOffset >= this._ctrIvPool.length) {
      randomFillSync(this._ctrIvPool);
      this._ctrIvOffset = 0;
    }
    const iv = this._ctrIvPool.subarray(this._ctrIvOffset, this._ctrIvOffset + CTR_IV_BYTES);
    this._ctrIvOffset += CTR_IV_BYTES;
    return iv;
  }

  /**
   * XOR `data` with the key, cycling through key bytes.
   * Self-inverse: _xorBuffer(_xorBuffer(x)) === x.
   *
   * Fast path: Uint32Array views over the existing Buffer memory — zero copy,
   * no method-call overhead. V8 JITs `out32[i] = data32[i] ^ key32[...]`
   * to a single `XOR r32, r32` instruction. Requires 4-byte-aligned byteOffsets,
   * which Node.js guarantees (pool rounds up to 8 bytes; direct allocs to page).
   *
   * WARNING: XOR is NOT cryptographic. It provides obfuscation only.
   */
  private _xorBuffer(data: Buffer): Buffer {
    const key  = this._key!;
    const klen = key.length;
    const len  = data.length;
    const out  = Buffer.allocUnsafe(len);

    if (
      klen % 4 === 0 &&
      len  >= 4 &&
      data.byteOffset % 4 === 0 &&
      out.byteOffset  % 4 === 0 &&
      key.byteOffset  % 4 === 0
    ) {
      const wordCount = len >>> 2;
      const data32    = new Uint32Array(data.buffer, data.byteOffset, wordCount);
      const out32     = new Uint32Array(out.buffer,  out.byteOffset,  wordCount);
      const key32     = new Uint32Array(key.buffer,  key.byteOffset,  klen >>> 2);
      const kLen32    = key32.length;
      for (let i = 0; i < wordCount; i++) {
        out32[i] = data32[i] ^ key32[i % kLen32];
      }
      // 0–3 trailing bytes
      for (let i = wordCount << 2; i < len; i++) {
        out[i] = data[i] ^ key[i % klen];
      }
      return out;
    }

    // Fallback: buffer not 4-byte-aligned or key length not a multiple of 4
    for (let i = 0; i < len; i++) {
      out[i] = data[i] ^ key[i % klen];
    }
    return out;
  }

  constructor(
    keyBase64: string | undefined,
    loggerOrMode: ILogger | EncryptionMode = consoleLogger,
    mode: EncryptionMode = 'aes-256-gcm',
    previousKeyBase64?: string,
    previousMode?: EncryptionMode,
    opts?: { strictKeyValidation?: boolean; allowLegacyPlaintextRead?: boolean },
  ) {
    const logger: ILogger = (typeof loggerOrMode === 'object' && loggerOrMode !== null)
      ? loggerOrMode
      : consoleLogger;
    const resolvedMode: EncryptionMode = typeof loggerOrMode === 'string'
      ? loggerOrMode
      : mode;
    this._strictKeyValidation = opts?.strictKeyValidation ?? false;
    this._allowLegacyPlaintextRead = opts?.allowLegacyPlaintextRead ?? true;

    this._mode = resolvedMode;
    if (keyBase64 === undefined || keyBase64 === null) {
      // Key not configured at all — warn (prod) and run without encryption.
      if (process.env.NODE_ENV === 'production') {
        logger.warn(
          'SECURITY: encryption key not set — cache data stored unencrypted at rest',
          { hint: 'Set encryptionKey option or CACHE_ENCRYPTION_KEY env var' },
        );
      }
      return;
    }
    if (keyBase64 === '') {
      // Key EXPLICITLY configured but empty — always a configuration mistake.
      // Strict mode fails closed; default logs loudly and continues unencrypted.
      const err = new Error('Encryption key is empty — set encryptionKey option or CACHE_ENCRYPTION_KEY');
      if (this._strictKeyValidation) throw err;
      logger.error('Empty encryption key — falling back to plaintext', {}, err);
      return;
    }
    try {
      const buf = Buffer.from(keyBase64, 'base64');
      const requiredLen = resolvedMode === 'aes-256-gcm' ? 32 : (resolvedMode === 'aes-128-gcm' || resolvedMode === 'aes-128-ctr') ? 16 : 0;
      if (requiredLen > 0 && buf.length !== requiredLen) {
        throw new Error(`${resolvedMode} requires exactly ${requiredLen} bytes (got ${buf.length})`);
      }
      if (buf.length < 1) {
        throw new Error('XOR key must be at least 1 byte');
      }
      this._key = buf;
      if (resolvedMode !== 'xor') {
        this._keyObj = createSecretKey(buf);
        // Pre-warm OpenSSL's lazy key-schedule cache: first use of a KeyObject is slower
        // because OpenSSL initialises internal state on demand. Paying that cost now
        // (at construction) guarantees every production encrypt/decrypt call is fast.
        const _wc = createCipheriv(
          resolvedMode,
          this._keyObj,
          Buffer.alloc(resolvedMode === 'aes-128-ctr' ? CTR_IV_BYTES : IV_BYTES),
        );
        _wc.update(Buffer.alloc(0));
        _wc.final();
      }
      if (resolvedMode === 'xor') {
        logger.warn(
          'Cache obfuscation enabled (XOR). WARNING: XOR is NOT cryptographic — use only for dev or non-sensitive data.',
        );
      } else {
        logger.debug(`Cache encryption enabled (${mode.toUpperCase()})`);
      }
    } catch (err) {
      // Fail-open by default (backward compat): log loudly and continue WITHOUT
      // encryption rather than crashing every process that typo'd a key.
      // strictKeyValidation opts into fail-closed for deployments where serving
      // plaintext at rest is worse than failing startup (PCI/HIPAA-style bars).
      if (this._strictKeyValidation) {
        throw err;
      }
      logger.error('Invalid encryption key — falling back to plaintext', {}, err as Error);
    }

    if (previousKeyBase64) {
      try {
        this._prevMode = previousMode ?? mode;
        this._prevKey  = Buffer.from(previousKeyBase64, 'base64');
        if (this._prevMode !== 'xor') {
          this._prevKeyObj = createSecretKey(this._prevKey);
          const _wc = createCipheriv(
            this._prevMode,
            this._prevKeyObj,
            Buffer.alloc(this._prevMode === 'aes-128-ctr' ? CTR_IV_BYTES : IV_BYTES),
          );
          _wc.update(Buffer.alloc(0));
          _wc.final();
        }
        logger.debug('Previous encryption key loaded for key rotation fallback');
      } catch (err) {
        logger.warn('Invalid previousEncryptionKey — rotation fallback disabled', { error: (err as Error).message });
      }
    }
  }

  get isEnabled(): boolean { return this._key !== null; }
  get mode(): EncryptionMode { return this._mode; }

  /**
   * Snapshot the key material needed to spin up an off-main-thread worker pool.
   * Replaces the previously-used `as unknown as { _key, _mode, … }` private-field
   * cast in cache-service.ts — the worker pool reads these via this accessor
   * instead of reaching into underscore-prefixed internals.
   */
  toWorkerInit(): {
    keyBase64:     string;
    mode:          EncryptionMode;
    prevKeyBase64: string | undefined;
    prevMode:      EncryptionMode;
    allowLegacyPlaintextRead: boolean;
  } {
    return {
      keyBase64:     this._key ? this._key.toString('base64') : '',
      mode:          this._mode,
      prevKeyBase64: this._prevKey ? this._prevKey.toString('base64') : undefined,
      prevMode:      this._prevMode,
      allowLegacyPlaintextRead: this._allowLegacyPlaintextRead,
    };
  }

  /**
   * Rotate the active encryption key dynamically at runtime.
   * Promotes the current primary key to previousEncryptionKey for zero-downtime
   * fallback decryption of existing cache entries in L2/Disk, and installs
   * the new key as primary for all subsequent writes.
   */
  rotateKey(newKeyBase64: string, newMode?: EncryptionMode): void {
    if (!newKeyBase64) {
      throw new Error('rotateKey requires a valid non-empty base64 key');
    }
    const mode = newMode ?? this._mode;
    const buf = Buffer.from(newKeyBase64, 'base64');
    const requiredLen = mode === 'aes-256-gcm' ? 32 : (mode === 'aes-128-gcm' || mode === 'aes-128-ctr') ? 16 : 0;
    if (requiredLen > 0 && buf.length !== requiredLen) {
      throw new Error(`${mode} requires exactly ${requiredLen} bytes (got ${buf.length})`);
    }
    if (buf.length < 1) {
      throw new Error('XOR key must be at least 1 byte');
    }

    let newKeyObj: KeyObject | null = null;
    if (mode !== 'xor') {
      newKeyObj = createSecretKey(buf);
      const _wc = createCipheriv(
        mode,
        newKeyObj,
        Buffer.alloc(mode === 'aes-128-ctr' ? CTR_IV_BYTES : IV_BYTES),
      );
      _wc.update(Buffer.alloc(0));
      _wc.final();
    }

    // Shift current primary to previous key
    this._prevKey = this._key;
    this._prevKeyObj = this._keyObj;
    this._prevMode = this._mode;

    // Set new primary key
    this._key = buf;
    this._keyObj = newKeyObj;
    this._mode = mode;
  }

  // ── String (Redis) ────────────────────────────────────────────────────────

  /**
   * Encrypt a string for Redis storage.
   * Returns a mode-prefixed base64 string when a key is configured;
   * otherwise returns the original string unchanged (backward-compatible).
   */
  encrypt(plaintext: string, context?: string): string {
    if (!this._key) return plaintext;
    if (this._mode === 'xor') {
      // WARNING: XOR is NOT cryptographic — obfuscation only.
      const masked = this._xorBuffer(Buffer.from(plaintext, 'utf8'));
      return PREFIX_XOR + masked.toString('base64');
    }
    if (this._mode === 'aes-128-ctr') {
      const iv  = this._nextCtrIV();
      const c   = createCipheriv('aes-128-ctr', this._keyObj!, iv);
      const enc = c.update(plaintext, 'utf8');
      const fin = c.final(); // CTR: almost always empty — captured defensively
      const out = Buffer.allocUnsafe(CTR_IV_BYTES + enc.length + fin.length);
      iv.copy(out, 0);
      enc.copy(out, CTR_IV_BYTES);
      if (fin.length > 0) fin.copy(out, CTR_IV_BYTES + enc.length);
      return PREFIX_CTR + out.toString('base64');
    }
    const algo   = this._mode === 'aes-128-gcm' ? 'aes-128-gcm' : 'aes-256-gcm';
    const prefix = context === undefined
      ? (this._mode === 'aes-128-gcm' ? PREFIX_128 : PREFIX_256)
      : (this._mode === 'aes-128-gcm' ? PREFIX_BOUND_128 : PREFIX_BOUND_256);
    const iv  = this._nextIV();
    const c   = createCipheriv(algo, this._keyObj!, iv);
    if (context !== undefined) c.setAAD(Buffer.from(context, 'utf8'));
    const enc = c.update(plaintext, 'utf8'); // GCM: final() emits no bytes
    c.final();                               // finalise — makes auth tag available
    const out = Buffer.allocUnsafe(IV_BYTES + TAG_BYTES + enc.length);
    iv.copy(out, 0);
    c.getAuthTag().copy(out, IV_BYTES);
    enc.copy(out, IV_BYTES + TAG_BYTES);
    return prefix + out.toString('base64');
  }

  /**
   * Decrypt a Redis value.
   * Auto-detects the envelope prefix; returns plaintext unchanged if no prefix matches.
   * Falls back to `previousEncryptionKey` when the primary key fails (key rotation).
   */
  assertReadPolicy(value: string | Buffer, context?: string): void {
    if (!this.isEnabled || this._allowLegacyPlaintextRead || !this._mode.endsWith('-gcm')) return;
    if (context === undefined) throw new Error('Authenticated cache read requires context');
    if (typeof value === 'string') {
      if (value.startsWith('ecp:v1:')) return this.assertReadPolicy(Buffer.from(value.slice(7), 'base64'), context);
      if (value.startsWith(PREFIX_BOUND_256) || value.startsWith(PREFIX_BOUND_128)) return;
    } else if (value.subarray(0, 8).equals(MAGIC_BOUND_256) || value.subarray(0, 8).equals(MAGIC_BOUND_128)) return;
    throw new Error('Legacy or plaintext cache value rejected; opt in to allowLegacyPlaintextRead for migration');
  }

  decrypt(value: string, context?: string): string {
    this.assertReadPolicy(value, context);
    try {
      return this._decryptWithKey(value, this._key, this._keyObj, context);
    } catch (primaryErr) {
      if (this._prevKey) {
        try {
          return this._decryptWithKey(value, this._prevKey, this._prevKeyObj, context);
        } catch { /* ignore — fall through to re-throw primary */ }
      }
      throw primaryErr;
    }
  }

  private _decryptWithKey(value: string, key: Buffer | null, keyObj: KeyObject | null, context?: string): string {
    if (value.startsWith(PREFIX_XOR)) {
      if (!key) throw new Error('Cannot decrypt: encryption key is not set');
      // WARNING: XOR is NOT cryptographic — obfuscation only.
      const masked = Buffer.from(value.slice(PREFIX_XOR.length), 'base64');
      // XOR is self-inverse; use the provided key regardless of mode
      const klen = key.length;
      const len  = masked.length;
      const out  = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) out[i] = masked[i] ^ key[i % klen];
      return out.toString('utf8');
    }
    if (value.startsWith(PREFIX_CTR)) {
      if (!keyObj) throw new Error('Cannot decrypt: encryption key is not set');
      const combined = Buffer.from(value.slice(PREFIX_CTR.length), 'base64');
      const iv = combined.subarray(0, CTR_IV_BYTES);
      const ct = combined.subarray(CTR_IV_BYTES);
      const d  = createDecipheriv('aes-128-ctr', keyObj, iv);
      const plain = d.update(ct);
      const fin   = d.final(); // CTR: almost always empty — concat before UTF-8 decode to avoid split-sequence corruption
      return (fin.length > 0 ? Buffer.concat([plain, fin]) : plain).toString('utf8');
    }
    const bound = value.startsWith(PREFIX_BOUND_256) || value.startsWith(PREFIX_BOUND_128);
    const is256 = value.startsWith(PREFIX_256) || value.startsWith(PREFIX_BOUND_256);
    const is128 = value.startsWith(PREFIX_128) || value.startsWith(PREFIX_BOUND_128);
    if (!is256 && !is128) return value;
    if (!keyObj) throw new Error('Cannot decrypt: encryption key is not set');
    if (bound && context === undefined) throw new Error('Encrypted value requires authenticated context');
    const prefix = bound ? (is128 ? PREFIX_BOUND_128 : PREFIX_BOUND_256) : (is128 ? PREFIX_128 : PREFIX_256);
    const algo   = is128 ? 'aes-128-gcm' : 'aes-256-gcm';
    const combined = Buffer.from(value.slice(prefix.length), 'base64');
    const iv  = combined.subarray(0, IV_BYTES);
    const tag = combined.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const ct  = combined.subarray(IV_BYTES + TAG_BYTES);
    const d   = createDecipheriv(algo, keyObj, iv);
    if (bound) d.setAAD(Buffer.from(context!, 'utf8'));
    d.setAuthTag(tag);
    const plain = d.update(ct);  // GCM: final() emits no bytes
    d.final();                   // verifies auth tag — throws on tamper
    return plain.toString('utf8');
  }

  // ── Buffer (disk / snapshot) ──────────────────────────────────────────────

  /** Encrypt a raw Buffer for disk/snapshot. Returns MAGIC | payload when a key is set. */
  encryptBuffer(data: Buffer, context?: string): Buffer {
    if (!this._key) return data;
    if (this._mode === 'xor') {
      // WARNING: XOR is NOT cryptographic — obfuscation only.
      const masked = this._xorBuffer(data);
      const out = Buffer.allocUnsafe(MAGIC_LEN + masked.length);
      MAGIC_XOR.copy(out, 0);
      masked.copy(out, MAGIC_LEN);
      return out;
    }
    if (this._mode === 'aes-128-ctr') {
      const iv  = this._nextCtrIV();
      const c   = createCipheriv('aes-128-ctr', this._keyObj!, iv);
      const enc = c.update(data);
      const fin = c.final(); // CTR: almost always empty — captured defensively
      // Single pre-allocated output buffer: magic(8) | iv(16) | ciphertext(N)
      const out = Buffer.allocUnsafe(MAGIC_LEN + CTR_IV_BYTES + enc.length + fin.length);
      MAGIC_CTR.copy(out, 0);
      iv.copy(out, MAGIC_LEN);
      enc.copy(out, MAGIC_LEN + CTR_IV_BYTES);
      if (fin.length > 0) fin.copy(out, MAGIC_LEN + CTR_IV_BYTES + enc.length);
      return out;
    }
    const magic = context === undefined
      ? (this._mode === 'aes-128-gcm' ? MAGIC_128 : MAGIC_256)
      : (this._mode === 'aes-128-gcm' ? MAGIC_BOUND_128 : MAGIC_BOUND_256);
    const algo  = this._mode === 'aes-128-gcm' ? 'aes-128-gcm' : 'aes-256-gcm';
    const iv    = this._nextIV();
    const c     = createCipheriv(algo, this._keyObj!, iv);
    if (context !== undefined) c.setAAD(Buffer.from(context, 'utf8'));
    const enc   = c.update(data); // GCM: final() emits no bytes
    c.final();                    // finalise — makes auth tag available
    // Single pre-allocated output buffer: magic(8) | iv(12) | tag(16) | ciphertext(N)
    const out   = Buffer.allocUnsafe(MAGIC_LEN + IV_BYTES + TAG_BYTES + enc.length);
    magic.copy(out, 0);
    iv.copy(out, MAGIC_LEN);
    c.getAuthTag().copy(out, MAGIC_LEN + IV_BYTES);
    enc.copy(out, MAGIC_LEN + IV_BYTES + TAG_BYTES);
    return out;
  }

  /**
   * Decrypt a raw Buffer from disk/snapshot.
   * Auto-detects the magic header; returns the original buffer if no magic matches (legacy/unencrypted).
   * Falls back to `previousEncryptionKey` when the primary key fails (key rotation).
   */
  decryptBuffer(data: Buffer, context?: string): Buffer {
    this.assertReadPolicy(data, context);
    try {
      return this._decryptBufferWithKey(data, this._key, this._keyObj, context);
    } catch (primaryErr) {
      if (this._prevKey) {
        try {
          return this._decryptBufferWithKey(data, this._prevKey, this._prevKeyObj, context);
        } catch { /* ignore — re-throw primary */ }
      }
      throw primaryErr;
    }
  }

  private _decryptBufferWithKey(data: Buffer, key: Buffer | null, keyObj: KeyObject | null, context?: string): Buffer {
    if (data.length < MAGIC_LEN) return data;
    const magic = data.subarray(0, MAGIC_LEN);

    if (magic.equals(MAGIC_XOR)) {
      if (!key) throw new Error('Cannot decrypt buffer: encryption key is not set');
      // WARNING: XOR is NOT cryptographic — obfuscation only.
      const raw  = data.subarray(MAGIC_LEN);
      const klen = key.length;
      const out  = Buffer.allocUnsafe(raw.length);
      for (let i = 0; i < raw.length; i++) out[i] = raw[i] ^ key[i % klen];
      return out;
    }

    if (magic.equals(MAGIC_CTR)) {
      if (!keyObj) throw new Error('Cannot decrypt buffer: encryption key is not set');
      const iv = data.subarray(MAGIC_LEN, MAGIC_LEN + CTR_IV_BYTES);
      const ct = data.subarray(MAGIC_LEN + CTR_IV_BYTES);
      const d  = createDecipheriv('aes-128-ctr', keyObj, iv);
      const plain = d.update(ct);
      const fin   = d.final(); // CTR: almost always empty — captured defensively
      return fin.length > 0 ? Buffer.concat([plain, fin]) : plain;
    }
    const bound = magic.equals(MAGIC_BOUND_256) || magic.equals(MAGIC_BOUND_128);
    const is256 = magic.equals(MAGIC_256) || magic.equals(MAGIC_BOUND_256);
    const is128 = magic.equals(MAGIC_128) || magic.equals(MAGIC_BOUND_128);
    if (!is256 && !is128) return data;
    if (!keyObj) throw new Error('Cannot decrypt buffer: encryption key is not set');
    if (bound && context === undefined) throw new Error('Encrypted buffer requires authenticated context');
    const algo = is128 ? 'aes-128-gcm' : 'aes-256-gcm';
    const iv  = data.subarray(MAGIC_LEN, MAGIC_LEN + IV_BYTES);
    const tag = data.subarray(MAGIC_LEN + IV_BYTES, MAGIC_LEN + IV_BYTES + TAG_BYTES);
    const ct  = data.subarray(MAGIC_LEN + IV_BYTES + TAG_BYTES);
    const d   = createDecipheriv(algo, keyObj, iv);
    if (bound) d.setAAD(Buffer.from(context!, 'utf8'));
    d.setAuthTag(tag);
    const plain = d.update(ct);  // GCM: final() emits no bytes
    d.final();                   // verifies auth tag — throws on tamper
    return plain;
  }
}

// ── Envelope Encryption (Asymmetric RSA-OAEP / KMS) ───────────────────────────

/** "TRICENV1" — Asymmetric Envelope Encrypted blob */
export const MAGIC_ENVELOPE = Buffer.from([0x54, 0x52, 0x49, 0x43, 0x45, 0x4e, 0x56, 0x31]);

export interface EnvelopeEncryptionOptions {
  /** RSA public key (PEM string, KeyObject, or Buffer) for encrypting ephemeral snapshot DEKs via RSA-OAEP (SHA-256) */
  publicKey?: string | KeyObject | Buffer;
  /** RSA private key (PEM string, KeyObject, or Buffer) for decrypting ephemeral snapshot DEKs via RSA-OAEP (SHA-256) */
  privateKey?: string | KeyObject | Buffer;
  /** Optional custom KMS encrypt hook for cloud HSM / KMS integration */
  kmsEncrypt?: (dek: Buffer) => Promise<Buffer> | Buffer;
  /** Optional custom KMS decrypt hook for cloud HSM / KMS integration */
  kmsDecrypt?: (encryptedDek: Buffer) => Promise<Buffer> | Buffer;
}

/**
 * EnvelopeEncryption — Asymmetric envelope encryption for remote snapshots and cold backups.
 *
 * Encrypts payload with an ephemeral 256-bit AES-GCM data encryption key (DEK),
 * then wraps the DEK using asymmetric RSA-OAEP (SHA-256) or a custom KMS hook.
 *
 * Storage format:
 *   [MAGIC "TRICENV1" (8B)] | [keyLen (4B BE)] | [encryptedDEK (N bytes)] | [iv (12B)] | [tag (16B)] | [ciphertext (M bytes)]
 */
export class EnvelopeEncryption {
  static isEnvelope(data: Buffer): boolean {
    return data.length >= MAGIC_LEN && data.subarray(0, MAGIC_LEN).equals(MAGIC_ENVELOPE);
  }

  static async encrypt(data: Buffer, options: EnvelopeEncryptionOptions): Promise<Buffer> {
    const dek = randomBytes(32);
    let encryptedKey: Buffer;

    if (options.kmsEncrypt) {
      encryptedKey = await options.kmsEncrypt(dek);
    } else if (options.publicKey) {
      encryptedKey = publicEncrypt(
        {
          key: options.publicKey as any,
          padding: constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: 'sha256',
        },
        dek,
      );
    } else {
      throw new Error('EnvelopeEncryption: either publicKey or kmsEncrypt must be provided to encrypt');
    }

    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', dek, iv);
    const ct = cipher.update(data);
    cipher.final();
    const tag = cipher.getAuthTag();

    const keyLen = encryptedKey.length;
    const out = Buffer.allocUnsafe(MAGIC_LEN + 4 + keyLen + IV_BYTES + TAG_BYTES + ct.length);

    MAGIC_ENVELOPE.copy(out, 0);
    out.writeUInt32BE(keyLen, MAGIC_LEN);
    encryptedKey.copy(out, MAGIC_LEN + 4);
    iv.copy(out, MAGIC_LEN + 4 + keyLen);
    tag.copy(out, MAGIC_LEN + 4 + keyLen + IV_BYTES);
    ct.copy(out, MAGIC_LEN + 4 + keyLen + IV_BYTES + TAG_BYTES);

    return out;
  }

  static async decrypt(data: Buffer, options: EnvelopeEncryptionOptions): Promise<Buffer> {
    if (!this.isEnvelope(data)) {
      throw new Error('EnvelopeEncryption: invalid header, expected TRICENV1');
    }

    if (data.length < MAGIC_LEN + 4 + IV_BYTES + TAG_BYTES) {
      throw new Error('EnvelopeEncryption: truncated envelope buffer');
    }

    const keyLen = data.readUInt32BE(MAGIC_LEN);
    const minExpected = MAGIC_LEN + 4 + keyLen + IV_BYTES + TAG_BYTES;
    if (data.length < minExpected) {
      throw new Error('EnvelopeEncryption: truncated envelope buffer (key length mismatch)');
    }

    const encryptedKey = data.subarray(MAGIC_LEN + 4, MAGIC_LEN + 4 + keyLen);
    const iv = data.subarray(MAGIC_LEN + 4 + keyLen, MAGIC_LEN + 4 + keyLen + IV_BYTES);
    const tag = data.subarray(MAGIC_LEN + 4 + keyLen + IV_BYTES, MAGIC_LEN + 4 + keyLen + IV_BYTES + TAG_BYTES);
    const ct = data.subarray(MAGIC_LEN + 4 + keyLen + IV_BYTES + TAG_BYTES);

    let dek: Buffer;
    if (options.kmsDecrypt) {
      dek = await options.kmsDecrypt(encryptedKey);
    } else if (options.privateKey) {
      dek = privateDecrypt(
        {
          key: options.privateKey as any,
          padding: constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: 'sha256',
        },
        encryptedKey,
      );
    } else {
      throw new Error('EnvelopeEncryption: either privateKey or kmsDecrypt must be provided to decrypt');
    }

    const decipher = createDecipheriv('aes-256-gcm', dek, iv);
    decipher.setAuthTag(tag);
    const pt = decipher.update(ct);
    decipher.final();
    return pt;
  }
}
