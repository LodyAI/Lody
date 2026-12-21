import { wasmXWingDerivePublicKey, wasmXWingOpen, wasmXWingSeal } from './xwing-hpke-wasm';

/** Derive the 1216-byte X-Wing public key for a 32-byte seed (Rust WASM only; `undefined` when WASM is unavailable, `null` on invalid input). */
export function deriveXWingPublicKey(seed: Uint8Array): Uint8Array<ArrayBuffer> | null | undefined {
  return wasmXWingDerivePublicKey(seed);
}

/** Seal a 32-byte plaintext with fixed RFC 9180 Base HPKE (X-Wing 0x647A / HKDF-SHA256 / ChaCha20Poly1305) via Rust WASM only (`undefined` when WASM is unavailable, `null` on invalid input). */
export function sealXWingHpkeBase(
  pk: Uint8Array,
  ekm: Uint8Array,
  info: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array
):
  | { readonly enc: Uint8Array<ArrayBuffer>; readonly ct: Uint8Array<ArrayBuffer> }
  | null
  | undefined {
  return wasmXWingSeal(pk, ekm, info, aad, plaintext);
}

/** Open a 48-byte ciphertext with fixed RFC 9180 Base HPKE (X-Wing 0x647A / HKDF-SHA256 / ChaCha20Poly1305) via Rust WASM only (`undefined` when WASM is unavailable, `null` on open failure). */
export function openXWingHpkeBase(
  seed: Uint8Array,
  enc: Uint8Array,
  info: Uint8Array,
  aad: Uint8Array,
  ct: Uint8Array
): Uint8Array<ArrayBuffer> | null | undefined {
  return wasmXWingOpen(seed, enc, info, aad, ct);
}
