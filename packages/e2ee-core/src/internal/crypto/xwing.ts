import { jsXWingDerivePublicKey, jsXWingOpen, jsXWingSeal } from './xwing-hpke-js';
import { wasmXWingDerivePublicKey, wasmXWingOpen, wasmXWingSeal } from './xwing-hpke-wasm';

/** Derive the 1216-byte X-Wing public key for a 32-byte seed (Rust WASM primary, pure-JS fallback). */
export function deriveXWingPublicKey(seed: Uint8Array): Uint8Array<ArrayBuffer> | null {
  const fast = wasmXWingDerivePublicKey(seed);
  return fast === undefined ? jsXWingDerivePublicKey(seed) : fast;
}

/** Seal a 32-byte plaintext with fixed RFC 9180 Base HPKE (X-Wing 0x647A / HKDF-SHA256 / ChaCha20Poly1305). */
export function sealXWingHpkeBase(
  pk: Uint8Array,
  ekm: Uint8Array,
  info: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array
): { readonly enc: Uint8Array<ArrayBuffer>; readonly ct: Uint8Array<ArrayBuffer> } | null {
  const fast = wasmXWingSeal(pk, ekm, info, aad, plaintext);
  return fast === undefined ? jsXWingSeal(pk, ekm, info, aad, plaintext) : fast;
}

/** Open a 48-byte ciphertext with fixed RFC 9180 Base HPKE (X-Wing 0x647A / HKDF-SHA256 / ChaCha20Poly1305). */
export function openXWingHpkeBase(
  seed: Uint8Array,
  enc: Uint8Array,
  info: Uint8Array,
  aad: Uint8Array,
  ct: Uint8Array
): Uint8Array<ArrayBuffer> | null {
  const fast = wasmXWingOpen(seed, enc, info, aad, ct);
  return fast === undefined ? jsXWingOpen(seed, enc, info, aad, ct) : fast;
}
