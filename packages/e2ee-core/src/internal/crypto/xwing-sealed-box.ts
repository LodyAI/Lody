import { Data, Result } from 'effect';
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import {
  wasmXWingDerivePublicKey,
  wasmXWingOpen,
  wasmXWingPublicKeyValid,
  wasmXWingSeal,
  isWebAssemblyCryptoAvailable,
} from './xwing-hpke-wasm';

/** Size of an X-Wing sealed-box recipient seed (the only secret a recipient keeps). */
export const XWING_SEALED_BOX_SEED_BYTES = 32;
/** Size of an X-Wing sealed-box recipient public key. */
export const XWING_SEALED_BOX_PUBLIC_KEY_BYTES = 1216;
/** Bytes a sealed box adds to its plaintext: `enc` (1120) + wrapped key (48) + AEAD tag (16). */
export const XWING_SEALED_BOX_OVERHEAD_BYTES = 1120 + 48 + 16;

const ENC_BYTES = 1120;
const WRAPPED_BYTES = 48;
const CEK_BYTES = 32;
const EKM_BYTES = 64;
const ZERO_NONCE = new Uint8Array(12);

/** An X-Wing sealed-box operation failed; carries no secret detail.
 * `unavailable` means this runtime has no working X-Wing WebAssembly module:
 * there is deliberately no JavaScript fallback, so callers choose an older
 * protocol version (where one still exists) or fail closed. `open-failed`
 * covers every authentication or decapsulation rejection. */
export class XWingSealedBoxError extends Data.TaggedError('XWingSealedBoxError')<{
  readonly code:
    | 'unavailable'
    | 'random-unavailable'
    | 'invalid-input'
    | 'seal-failed'
    | 'open-failed';
}> {}

/**
 * Accepts byte arrays from another realm (iframes, test DOMs) the way noble does;
 * `own` then copies them so later checks and the WebAssembly calls see this realm's arrays.
 */
const isBytes = (value: unknown): value is Uint8Array =>
  value instanceof Uint8Array ||
  (ArrayBuffer.isView(value) && value.constructor?.name === 'Uint8Array');
const own = (value: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(value);

const fail = (code: XWingSealedBoxError['code']) => Result.fail(new XWingSealedBoxError({ code }));

const random = (length: number): Uint8Array | null => {
  try {
    const bytes = new Uint8Array(length);
    globalThis.crypto.getRandomValues(bytes);
    return bytes;
  } catch {
    return null;
  }
};

/**
 * Whether sealed boxes work in this runtime: `isWebAssemblyCryptoAvailable()`, the
 * shared check that the X-Wing WebAssembly module loaded and passed its known-answer
 * checks. Protocols that negotiate a sealed-box version use it as their WebAssembly signal.
 */
export function xwingSealedBoxAvailable(): boolean {
  return isWebAssemblyCryptoAvailable();
}

/**
 * Create a fresh recipient: a random 32-byte seed and its 1216-byte X-Wing
 * public key. The caller owns the seed (keep it in memory, or persist it under
 * the same protection as other private keys) and should zero it when done.
 */
export function generateXWingSealedBoxKey(): Result.Result<
  { readonly seed: Uint8Array<ArrayBuffer>; readonly publicKey: Uint8Array<ArrayBuffer> },
  XWingSealedBoxError
> {
  if (!xwingSealedBoxAvailable()) return fail('unavailable');
  const seed = random(XWING_SEALED_BOX_SEED_BYTES);
  if (!seed) return fail('random-unavailable');
  const publicKey = wasmXWingDerivePublicKey(seed);
  if (publicKey === undefined) {
    seed.fill(0);
    return fail('unavailable');
  }
  if (!publicKey) {
    seed.fill(0);
    return fail('seal-failed');
  }
  return Result.succeed({ seed: new Uint8Array(seed), publicKey });
}

/**
 * Seal an arbitrary-length plaintext to an X-Wing public key (single-shot,
 * anonymous sender, no forward secrecy beyond the recipient key's lifetime).
 *
 * Layout: `enc (1120) || wrappedKey (48) || ciphertext (len + 16)`.
 * - A fresh 32-byte content key K is sealed with RFC 9180 Base-mode HPKE
 *   (X-Wing `0x647A` / HKDF-SHA256 / ChaCha20Poly1305) under `info` and `aad`,
 *   giving `enc` and `wrappedKey`.
 * - The plaintext is sealed with ChaCha20-Poly1305 under K, a zero 12-byte
 *   nonce (K is used exactly once) and the same `aad`.
 *
 * `info` names the protocol and version; `aad` binds the caller's context.
 * Both must be reproduced exactly by the opener. Does not authenticate a
 * sender.
 */
export function sealXWingSealedBox(
  publicKey: Uint8Array,
  info: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array
): Result.Result<Uint8Array<ArrayBuffer>, XWingSealedBoxError> {
  if (!xwingSealedBoxAvailable()) return fail('unavailable');
  if (
    !isBytes(publicKey) ||
    publicKey.byteLength !== XWING_SEALED_BOX_PUBLIC_KEY_BYTES ||
    !isBytes(info) ||
    !isBytes(aad) ||
    !isBytes(plaintext)
  )
    return fail('invalid-input');
  publicKey = own(publicKey);
  info = own(info);
  aad = own(aad);
  plaintext = own(plaintext);
  const valid = wasmXWingPublicKeyValid(publicKey);
  if (valid === undefined) return fail('unavailable');
  if (!valid) return fail('invalid-input');
  const cek = random(CEK_BYTES);
  const ekm = random(EKM_BYTES);
  try {
    if (!cek || !ekm) return fail('random-unavailable');
    const wrapped = wasmXWingSeal(publicKey, ekm, info, aad, cek);
    if (wrapped === undefined) return fail('unavailable');
    if (!wrapped || wrapped.enc.byteLength !== ENC_BYTES || wrapped.ct.byteLength !== WRAPPED_BYTES)
      return fail('seal-failed');
    const ciphertext = chacha20poly1305(cek, ZERO_NONCE, aad).encrypt(plaintext);
    const out = new Uint8Array(ENC_BYTES + WRAPPED_BYTES + ciphertext.byteLength);
    out.set(wrapped.enc, 0);
    out.set(wrapped.ct, ENC_BYTES);
    out.set(ciphertext, ENC_BYTES + WRAPPED_BYTES);
    return Result.succeed(out);
  } catch {
    return fail('seal-failed');
  } finally {
    cek?.fill(0);
    ekm?.fill(0);
    plaintext.fill(0);
  }
}

/** Open a sealed box produced by {@link sealXWingSealedBox} with the recipient seed and the same `info` and `aad`. */
export function openXWingSealedBox(
  seed: Uint8Array,
  info: Uint8Array,
  aad: Uint8Array,
  sealed: Uint8Array
): Result.Result<Uint8Array<ArrayBuffer>, XWingSealedBoxError> {
  if (!xwingSealedBoxAvailable()) return fail('unavailable');
  if (
    !isBytes(seed) ||
    seed.byteLength !== XWING_SEALED_BOX_SEED_BYTES ||
    !isBytes(info) ||
    !isBytes(aad) ||
    !isBytes(sealed) ||
    sealed.byteLength < XWING_SEALED_BOX_OVERHEAD_BYTES
  )
    return fail('invalid-input');
  info = own(info);
  aad = own(aad);
  sealed = own(sealed);
  let cek: Uint8Array | null | undefined;
  try {
    cek = wasmXWingOpen(
      seed,
      sealed.subarray(0, ENC_BYTES),
      info,
      aad,
      sealed.subarray(ENC_BYTES, ENC_BYTES + WRAPPED_BYTES)
    );
    if (cek === undefined) return fail('unavailable');
    if (!cek || cek.byteLength !== CEK_BYTES) return fail('open-failed');
    const plaintext = chacha20poly1305(cek, ZERO_NONCE, aad).decrypt(
      sealed.subarray(ENC_BYTES + WRAPPED_BYTES)
    );
    return Result.succeed(new Uint8Array(plaintext));
  } catch {
    return fail('open-failed');
  } finally {
    cek?.fill(0);
  }
}
