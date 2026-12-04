import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';
import { Result } from 'effect';
import * as Bytes from '../foundation/bytes';
import { concat } from '../foundation/concat';

const SUITE_ID = Uint8Array.of(0x48, 0x50, 0x4b, 0x45, 0x64, 0x7a, 0x00, 0x01, 0x00, 0x03);
const HPKE_V1 = new TextEncoder().encode('HPKE-v1');
const EMPTY = new Uint8Array(0);
const ZERO_SALT = new Uint8Array(32);
const LABEL_PSK_ID_HASH = new TextEncoder().encode('psk_id_hash');
const LABEL_INFO_HASH = new TextEncoder().encode('info_hash');
const LABEL_SECRET = new TextEncoder().encode('secret');
const LABEL_KEY = new TextEncoder().encode('key');
const LABEL_BASE_NONCE = new TextEncoder().encode('base_nonce');
const MODE_BASE = Uint8Array.of(0);

function hkdfExtract(salt: Uint8Array, ikm: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(32);
  const h = hmac.create(sha256, salt.length > 0 ? salt : ZERO_SALT);
  h.update(ikm);
  h.digestInto(out);
  h.destroy();
  return out;
}

function hkdfExpand(prk: Uint8Array, info: Uint8Array, length: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  const block = new Uint8Array(32);
  let pos = 0;
  let counter = 1;
  try {
    while (pos < length) {
      const h = hmac.create(sha256, prk);
      if (counter > 1) h.update(block);
      h.update(info);
      h.update(Uint8Array.of(counter));
      h.digestInto(block);
      h.destroy();
      const take = Math.min(32, length - pos);
      out.set(block.subarray(0, take), pos);
      pos += take;
      counter++;
    }
    return out;
  } finally {
    block.fill(0);
  }
}

function labeledExtract(
  salt: Uint8Array,
  label: Uint8Array,
  ikm: Uint8Array
): Uint8Array<ArrayBuffer> {
  const labeled = concat([HPKE_V1, SUITE_ID, label, ikm]);
  try {
    return hkdfExtract(salt, labeled);
  } finally {
    labeled.fill(0);
  }
}

function labeledExpand(
  prk: Uint8Array,
  label: Uint8Array,
  info: Uint8Array,
  length: number
): Uint8Array<ArrayBuffer> {
  const labeled = concat([
    Uint8Array.of((length >> 8) & 0xff, length & 0xff),
    HPKE_V1,
    SUITE_ID,
    label,
    info,
  ]);
  try {
    return hkdfExpand(prk, labeled, length);
  } finally {
    labeled.fill(0);
  }
}

function deriveKeyAndNonce(sharedSecret: Uint8Array, info: Uint8Array) {
  const pskIdHash = labeledExtract(EMPTY, LABEL_PSK_ID_HASH, EMPTY);
  const infoHash = labeledExtract(EMPTY, LABEL_INFO_HASH, info);
  const context = concat([MODE_BASE, pskIdHash, infoHash]);
  const secret = labeledExtract(sharedSecret, LABEL_SECRET, EMPTY);
  try {
    const key = labeledExpand(secret, LABEL_KEY, context, 32);
    const nonce = labeledExpand(secret, LABEL_BASE_NONCE, context, 12);
    return { key, nonce };
  } finally {
    secret.fill(0);
    context.fill(0);
    pskIdHash.fill(0);
    infoHash.fill(0);
  }
}

/** Pure-JS fallback for environments where WebAssembly is unavailable. */
export function jsXWingDerivePublicKey(seed: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (seed.length !== 32) return null;
  const copy = new Uint8Array(seed);
  let secretKey: Uint8Array | undefined;
  try {
    const kp = ml_kem768_x25519.keygen(copy);
    secretKey = kp.secretKey;
    const validated = Bytes.encryptionPublicKey(kp.publicKey);
    return Result.isSuccess(validated) ? validated.success.toBytes() : null;
  } catch {
    return null;
  } finally {
    copy.fill(0);
    secretKey?.fill(0);
  }
}

/** Pure-JS fallback for fixed RFC 9180 Base HPKE seal (X-Wing 0x647A / HKDF-SHA256 / ChaCha20Poly1305). */
export function jsXWingSeal(
  pk: Uint8Array,
  ekm: Uint8Array,
  info: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array
): { readonly enc: Uint8Array<ArrayBuffer>; readonly ct: Uint8Array<ArrayBuffer> } | null {
  if (
    pk.length !== 1216 ||
    ekm.length !== 64 ||
    plaintext.length !== 32 ||
    Result.isFailure(Bytes.encryptionPublicKey(pk))
  )
    return null;
  const ekmCopy = new Uint8Array(ekm);
  let sharedSecret: Uint8Array | undefined;
  let key: Uint8Array | undefined;
  let nonce: Uint8Array | undefined;
  try {
    const res = ml_kem768_x25519.encapsulate(pk, ekmCopy);
    sharedSecret = res.sharedSecret;
    const derived = deriveKeyAndNonce(sharedSecret, info);
    key = derived.key;
    nonce = derived.nonce;
    const ct = chacha20poly1305(key, nonce, aad).encrypt(plaintext);
    if (res.cipherText.length !== 1120 || ct.length !== 48) return null;
    return {
      enc: new Uint8Array(res.cipherText),
      ct: new Uint8Array(ct),
    };
  } catch {
    return null;
  } finally {
    ekmCopy.fill(0);
    sharedSecret?.fill(0);
    key?.fill(0);
    nonce?.fill(0);
  }
}

/** Pure-JS fallback for fixed RFC 9180 Base HPKE open (X-Wing 0x647A / HKDF-SHA256 / ChaCha20Poly1305). */
export function jsXWingOpen(
  seed: Uint8Array,
  enc: Uint8Array,
  info: Uint8Array,
  aad: Uint8Array,
  ct: Uint8Array
): Uint8Array<ArrayBuffer> | null {
  if (seed.length !== 32 || enc.length !== 1120 || ct.length !== 48) return null;
  const seedCopy = new Uint8Array(seed);
  let sharedSecret: Uint8Array | undefined;
  let key: Uint8Array | undefined;
  let nonce: Uint8Array | undefined;
  let pt: Uint8Array | undefined;
  try {
    // Rejects non-contributory X25519 ciphertexts (throws on low-order ct_x).
    sharedSecret = ml_kem768_x25519.decapsulate(enc, seedCopy);
    const derived = deriveKeyAndNonce(sharedSecret, info);
    key = derived.key;
    nonce = derived.nonce;
    pt = chacha20poly1305(key, nonce, aad).decrypt(ct);
    if (pt.length !== 32) return null;
    return new Uint8Array(pt);
  } catch {
    return null;
  } finally {
    seedCopy.fill(0);
    sharedSecret?.fill(0);
    key?.fill(0);
    nonce?.fill(0);
    pt?.fill(0);
  }
}
