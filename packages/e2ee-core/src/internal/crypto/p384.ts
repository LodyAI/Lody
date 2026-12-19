import { p384 } from '@noble/curves/nist.js';
import { Effect, Result } from 'effect';
import { NativeSignatureError } from '../foundation/signature';
import { ValidationError } from '../foundation/errors';

/**
 * ECDSA-P384 with SHA-384, fixed 96-byte `r || s` (IEEE P1363) signatures.
 *
 * Every verifier runs {@link p384PublicKeyValid} and {@link p384SignatureValid}
 * before any library, so WebCrypto and a JavaScript verifier accept exactly the
 * same inputs: a 97-byte SEC1 uncompressed point with both coordinates below p
 * on the curve, and 1 ≤ r < n, 1 ≤ s ≤ (n − 1)/2 (low-S). Signers normalize to
 * low-S. The arithmetic here touches only public points and signatures; private
 * keys stay non-extractable WebCrypto handles.
 */

export const P384_SIGNATURE_BYTES = 96;
const COORDINATE_BYTES = 48;
const P =
  0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffeffffffff0000000000000000ffffffffn;
const B =
  0xb3312fa7e23ee7e4988e056be3f82d19181d9c6efe8141120314088f5013875ac656398d8a2ed19d2a85c8edd3ec2aefn;
const N =
  0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n;
const HALF_N = (N - 1n) / 2n;

const ECDSA_P384 = { name: 'ECDSA', namedCurve: 'P-384' } as const;
const ECDSA_SHA384 = { name: 'ECDSA', hash: 'SHA-384' } as const;

function readUint(bytes: Uint8Array, start: number, length: number): bigint {
  let value = 0n;
  for (let i = start; i < start + length; i++) value = (value << 8n) | BigInt(bytes[i]!);
  return value;
}

function writeUint(value: bigint, out: Uint8Array, start: number, length: number): void {
  for (let i = start + length - 1; i >= start; i--) {
    out[i] = Number(value & 0xffn);
    value >>= 8n;
  }
}

/** SEC1 uncompressed point: 0x04 prefix, both coordinates below p, on y² = x³ − 3x + b. */
export function p384PublicKeyValid(publicKey: unknown): boolean {
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== 1 + 2 * COORDINATE_BYTES)
    return false;
  if (publicKey[0] !== 0x04) return false;
  const x = readUint(publicKey, 1, COORDINATE_BYTES);
  const y = readUint(publicKey, 1 + COORDINATE_BYTES, COORDINATE_BYTES);
  if (x >= P || y >= P) return false;
  const rhs = (((((x * x) % P) * x) % P) - ((3n * x) % P) + B + 2n * P) % P;
  return (y * y) % P === rhs;
}

/** Fixed 96-byte `r || s` with 1 ≤ r < n and 1 ≤ s ≤ (n − 1)/2. */
export function p384SignatureValid(signature: unknown): boolean {
  if (!(signature instanceof Uint8Array) || signature.length !== P384_SIGNATURE_BYTES) return false;
  const r = readUint(signature, 0, COORDINATE_BYTES);
  const s = readUint(signature, COORDINATE_BYTES, COORDINATE_BYTES);
  return r >= 1n && r < N && s >= 1n && s <= HALF_N;
}

/**
 * Returns a copy of a 96-byte `r || s` with s replaced by n − s when s is high.
 * Both forms verify under ECDSA; Lody signers emit only the low form.
 */
export function normalizeP384LowS(signature: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(signature);
  if (out.length !== P384_SIGNATURE_BYTES) return out;
  const s = readUint(out, COORDINATE_BYTES, COORDINATE_BYTES);
  if (s > HALF_N && s < N) writeUint(N - s, out, COORDINATE_BYTES, COORDINATE_BYTES);
  return out;
}

function derLength(der: Uint8Array, at: number): readonly [length: number, next: number] | null {
  const first = der[at];
  if (first === undefined) return null;
  if (first < 0x80) return [first, at + 1];
  if (first !== 0x81) return null;
  const length = der[at + 1];
  return length !== undefined && length >= 0x80 ? [length, at + 2] : null;
}

function derInteger(der: Uint8Array, at: number): readonly [value: bigint, next: number] | null {
  if (der[at] !== 0x02) return null;
  const header = derLength(der, at + 1);
  if (!header) return null;
  const [length, start] = header;
  if (length === 0 || start + length > der.length) return null;
  if (der[start]! & 0x80) return null;
  if (length > 1 && der[start] === 0 && !(der[start + 1]! & 0x80)) return null;
  return [readUint(der, start, length), start + length];
}

/**
 * Strict DER `ECDSA-Sig-Value` (RFC 5480/3279) to fixed 96-byte `r || s`.
 * Rejects non-minimal encodings, trailing bytes, and r or s outside [1, n).
 * It does not normalize S; that is the verifier's policy.
 */
export function p384SignatureFromDer(der: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (der[0] !== 0x30) return null;
  const header = derLength(der, 1);
  if (!header || header[1] + header[0] !== der.length) return null;
  const r = derInteger(der, header[1]);
  if (!r) return null;
  const s = derInteger(der, r[1]);
  if (!s || s[1] !== der.length) return null;
  if (r[0] < 1n || r[0] >= N || s[0] < 1n || s[0] >= N) return null;
  const out = new Uint8Array(P384_SIGNATURE_BYTES);
  writeUint(r[0], out, 0, COORDINATE_BYTES);
  writeUint(s[0], out, COORDINATE_BYTES, COORDINATE_BYTES);
  return out;
}

function encodeDerInteger(value: Uint8Array): Uint8Array {
  let start = 0;
  while (start < value.length - 1 && value[start] === 0) start++;
  const body = value.subarray(start);
  const pad = body[0]! & 0x80 ? 1 : 0;
  const out = new Uint8Array(2 + pad + body.length);
  out[0] = 0x02;
  out[1] = pad + body.length;
  out.set(body, 2 + pad);
  return out;
}

/** Fixed 96-byte `r || s` to minimal DER `ECDSA-Sig-Value`; null for a malformed signature. */
export function p384SignatureToDer(signature: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (signature.length !== P384_SIGNATURE_BYTES) return null;
  const r = readUint(signature, 0, COORDINATE_BYTES);
  const s = readUint(signature, COORDINATE_BYTES, COORDINATE_BYTES);
  if (r < 1n || r >= N || s < 1n || s >= N) return null;
  const ri = encodeDerInteger(signature.subarray(0, COORDINATE_BYTES));
  const si = encodeDerInteger(signature.subarray(COORDINATE_BYTES));
  const body = ri.length + si.length;
  const prefix = body < 0x80 ? [0x30, body] : [0x30, 0x81, body];
  const out = new Uint8Array(prefix.length + body);
  out.set(prefix, 0);
  out.set(ri, prefix.length);
  out.set(si, prefix.length + ri.length);
  return out;
}

const trySubtle = () => globalThis.crypto?.subtle;

const subtle = () => {
  const value = trySubtle();
  if (!value) throw new NativeSignatureError({ code: 'native-unavailable' });
  return value;
};

const nativeFailure = (error: unknown) =>
  error instanceof ValidationError || error instanceof NativeSignatureError
    ? error
    : new NativeSignatureError({ code: 'native-unavailable' });

/**
 * Imports a PKCS#8 P-384 private key as a non-extractable WebCrypto signing
 * key and zeroes `pkcs8` whether or not the import succeeds.
 */
export function importP384SigningKey(
  pkcs8: Uint8Array<ArrayBuffer>
): Effect.Effect<CryptoKey, NativeSignatureError> {
  return Effect.uninterruptible(
    Effect.tryPromise({
      try: async () => {
        try {
          return await subtle().importKey('pkcs8', pkcs8, ECDSA_P384, false, ['sign']);
        } finally {
          pkcs8.fill(0);
        }
      },
      catch: () => new NativeSignatureError({ code: 'native-unavailable' }),
    })
  );
}

/** ECDSA-P384/SHA-384 over `message` with a WebCrypto key; returns low-S `r || s`. */
export function signP384(
  key: CryptoKey,
  message: Uint8Array<ArrayBuffer>
): Effect.Effect<Uint8Array<ArrayBuffer>, NativeSignatureError> {
  return Effect.uninterruptible(
    Effect.tryPromise({
      try: async () => {
        const raw = new Uint8Array(await subtle().sign(ECDSA_SHA384, key, message));
        if (raw.length !== P384_SIGNATURE_BYTES) throw new Error('unexpected signature length');
        return normalizeP384LowS(raw);
      },
      catch: () => new NativeSignatureError({ code: 'native-unavailable' }),
    })
  );
}

/** Strict input checks, then WebCrypto ECDSA-P384/SHA-384 verification of `message`. */
export function verifyP384(
  publicKey: unknown,
  message: Uint8Array,
  signature: unknown
): Effect.Effect<void, ValidationError | NativeSignatureError> {
  return Effect.suspend(() => {
    if (!(publicKey instanceof Uint8Array))
      return Effect.fail(new ValidationError({ code: 'invalid-key' }));
    const key = new Uint8Array(publicKey);
    const native = trySubtle();
    const keyHex = native ? hexOf(key) : undefined;
    const cachedHit = keyHex !== undefined && getVerifyKeyCache(native!).has(keyHex);
    if (!cachedHit && !p384PublicKeyValid(key))
      return Effect.fail(new ValidationError({ code: 'invalid-key' }));
    if (!p384SignatureValid(signature))
      return Effect.fail(new ValidationError({ code: 'bad-signature' }));
    const sig = new Uint8Array(signature as Uint8Array);
    const data = new Uint8Array(message);
    return Effect.uninterruptible(
      Effect.tryPromise({
        try: async () => {
          const subtleApi = subtle();
          const imported = await cachedVerifyKey(subtleApi, key, keyHex);
          if ((await subtleApi.verify(ECDSA_SHA384, imported, sig, data)) !== true)
            throw new ValidationError({ code: 'bad-signature' });
        },
        catch: nativeFailure,
      })
    );
  });
}

/** Signing input for a device signature: `domain || encoding` (proposal §5). */
export function deviceSigningInput(
  domain: Uint8Array,
  encoding: Uint8Array
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(domain.length + encoding.length);
  out.set(domain, 0);
  out.set(encoding, domain.length);
  return out;
}

/** Device P-384 signature over `domain || encoding`, low-S `r || s` (96 B). */
export function signDeviceP384(
  key: CryptoKey,
  domain: Uint8Array,
  encoding: Uint8Array
): Effect.Effect<Uint8Array<ArrayBuffer>, NativeSignatureError> {
  return signP384(key, deviceSigningInput(domain, encoding));
}

type NodeCryptoVerify = {
  createPublicKey(input: { key: Uint8Array; format: 'der'; type: 'spki' }): unknown;
  verify(
    algorithm: string,
    data: Uint8Array,
    key: { key: unknown; dsaEncoding: 'ieee-p1363' },
    signature: Uint8Array
  ): boolean;
};

const P384_SPKI_PREFIX = new Uint8Array([
  0x30, 0x76, 0x30, 0x10, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x05, 0x2b,
  0x81, 0x04, 0x00, 0x22, 0x03, 0x62, 0x00,
]);

let cachedNodeCrypto: NodeCryptoVerify | null | undefined;
function getNodeCrypto(): NodeCryptoVerify | null {
  if (cachedNodeCrypto !== undefined) return cachedNodeCrypto;
  try {
    const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } })
      .process;
    const mod = proc?.getBuiltinModule?.('node:crypto') as Partial<NodeCryptoVerify> | undefined;
    cachedNodeCrypto =
      mod && typeof mod.createPublicKey === 'function' && typeof mod.verify === 'function'
        ? (mod as NodeCryptoVerify)
        : null;
  } catch {
    cachedNodeCrypto = null;
  }
  return cachedNodeCrypto;
}

const NODE_VERIFY_KEY_CACHE_LIMIT = 256;
const nodeVerifyKeyCache = new Map<string, unknown>();

function cachedNodeVerifyKey(
  nodeCrypto: NodeCryptoVerify,
  publicKey: Uint8Array,
  keyHex: string
): unknown {
  const cached = nodeVerifyKeyCache.get(keyHex);
  if (cached !== undefined) {
    nodeVerifyKeyCache.delete(keyHex);
    nodeVerifyKeyCache.set(keyHex, cached);
    return cached;
  }
  const spki = new Uint8Array(P384_SPKI_PREFIX.length + publicKey.length);
  spki.set(P384_SPKI_PREFIX, 0);
  spki.set(publicKey, P384_SPKI_PREFIX.length);
  const key = nodeCrypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  if (nodeVerifyKeyCache.size === NODE_VERIFY_KEY_CACHE_LIMIT) {
    nodeVerifyKeyCache.delete(nodeVerifyKeyCache.keys().next().value!);
  }
  nodeVerifyKeyCache.set(keyHex, key);
  return key;
}

/**
 * Synchronous strict verification for replay and hosts without WebCrypto:
 * the same pre-checks as {@link verifyP384}, then OpenSSL via Node's builtin
 * `node:crypto` when available (with a bounded cache of validated public
 * `KeyObject`s) or `@noble/curves` ECDSA-P384 with SHA-384 and low-S
 * enforcement, so every path accepts exactly the same inputs without adding
 * any static Node import.
 */
export function verifyP384Sync(
  publicKey: unknown,
  message: Uint8Array,
  signature: unknown
): Result.Result<void, ValidationError> {
  if (!(publicKey instanceof Uint8Array))
    return Result.fail(new ValidationError({ code: 'invalid-key' }));
  const nodeCrypto = getNodeCrypto();
  const keyHex =
    nodeCrypto !== null && publicKey.length === 1 + 2 * COORDINATE_BYTES
      ? hexOf(publicKey)
      : undefined;
  const cachedHit = keyHex !== undefined && nodeVerifyKeyCache.has(keyHex);
  if (!cachedHit && !p384PublicKeyValid(publicKey))
    return Result.fail(new ValidationError({ code: 'invalid-key' }));
  if (!p384SignatureValid(signature))
    return Result.fail(new ValidationError({ code: 'bad-signature' }));
  if (nodeCrypto !== null && keyHex !== undefined) {
    const verified = Result.try({
      try: () =>
        nodeCrypto.verify(
          'sha384',
          message,
          { key: cachedNodeVerifyKey(nodeCrypto, publicKey, keyHex), dsaEncoding: 'ieee-p1363' },
          signature as Uint8Array
        ),
      catch: () => new ValidationError({ code: 'bad-signature' }),
    });
    return Result.isSuccess(verified) && verified.success
      ? Result.succeed(undefined)
      : Result.fail(new ValidationError({ code: 'bad-signature' }));
  }
  const nobleAccepts = Result.try({
    try: () =>
      p384.verify(signature as Uint8Array, message, publicKey, {
        prehash: true,
        lowS: true,
        format: 'compact',
      }),
    catch: () => new ValidationError({ code: 'bad-signature' }),
  });
  return Result.isSuccess(nobleAccepts) && nobleAccepts.success
    ? Result.succeed(undefined)
    : Result.fail(new ValidationError({ code: 'bad-signature' }));
}

/**
 * The device signature verifier (proposal §5): strict key and `r`/`s` checks,
 * then low-S ECDSA-P384/SHA-384 over `domain || encoding`. Every device-signed
 * object verifies here; devices sign through `DeviceKeySigner.signDevice`.
 */
export function verifyDeviceSignature(
  publicKey: unknown,
  domain: Uint8Array,
  encoding: Uint8Array,
  signature: unknown
): Result.Result<void, ValidationError> {
  return verifyP384Sync(publicKey, deviceSigningInput(domain, encoding), signature);
}

const DEVICE_VERIFY_KEY_CACHE_LIMIT = 256;
const verifyKeyCachesBySubtle = new WeakMap<SubtleCrypto, Map<string, Promise<CryptoKey>>>();
const hexOf = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

function getVerifyKeyCache(native: SubtleCrypto): Map<string, Promise<CryptoKey>> {
  let cache = verifyKeyCachesBySubtle.get(native);
  if (!cache) {
    cache = new Map();
    verifyKeyCachesBySubtle.set(native, cache);
  }
  return cache;
}

/** One validated, imported WebCrypto verify key per P-384 public key, most recent last. */
function cachedVerifyKey(
  native: SubtleCrypto,
  publicKey: Uint8Array,
  precomputedHex?: string
): Promise<CryptoKey> {
  const cache = getVerifyKeyCache(native);
  const id = precomputedHex ?? hexOf(publicKey);
  const cached = cache.get(id);
  if (cached) {
    cache.delete(id);
    cache.set(id, cached);
    return cached;
  }
  const imported = native.importKey('raw', new Uint8Array(publicKey), ECDSA_P384, false, [
    'verify',
  ]);
  if (cache.size === DEVICE_VERIFY_KEY_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  cache.set(id, imported);
  imported.catch(() => {
    if (cache.get(id) === imported) cache.delete(id);
  });
  return imported;
}

/**
 * The hot-path device signature verifier: the same strict key and `r`/`s` checks
 * as {@link verifyDeviceSignature}, then WebCrypto ECDSA-P384/SHA-384 over
 * `domain || encoding` with a cached imported key per device. A missing or failing
 * WebCrypto is `native-unavailable`, never a verdict on the signature.
 */
export function verifyDeviceSignatureEffect(
  publicKey: unknown,
  domain: Uint8Array,
  encoding: Uint8Array,
  signature: unknown
): Effect.Effect<void, ValidationError | NativeSignatureError> {
  const key = publicKey instanceof Uint8Array ? new Uint8Array(publicKey) : undefined;
  const sig = signature instanceof Uint8Array ? new Uint8Array(signature) : undefined;
  const data =
    domain instanceof Uint8Array && encoding instanceof Uint8Array
      ? deviceSigningInput(domain, encoding)
      : undefined;
  return Effect.suspend(() => {
    if (!key || !data || !p384SignatureValid(sig))
      return Effect.fail(new ValidationError({ code: 'bad-signature' }));
    const native = trySubtle();
    const keyHex = native ? hexOf(key) : undefined;
    if (
      !(keyHex !== undefined && getVerifyKeyCache(native!).has(keyHex)) &&
      !p384PublicKeyValid(key)
    )
      return Effect.fail(new ValidationError({ code: 'invalid-key' }));
    return Effect.uninterruptible(
      Effect.tryPromise({
        try: async () => {
          const subtleApi = subtle();
          const imported = await cachedVerifyKey(subtleApi, key, keyHex);
          if ((await subtleApi.verify(ECDSA_SHA384, imported, sig!, data)) !== true)
            throw new ValidationError({ code: 'bad-signature' });
        },
        catch: nativeFailure,
      })
    );
  });
}
