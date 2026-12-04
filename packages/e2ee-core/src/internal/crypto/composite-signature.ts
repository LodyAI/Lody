import { sha512 } from '@noble/hashes/sha2.js';
import { Effect, Result } from 'effect';
import { ValidationError } from '../foundation/errors';
import { NativeSignatureError } from '../foundation/signature';
import { CONTROL_PUBLIC_KEY_BYTES } from './device-keys';
import {
  P384_SIGNATURE_BYTES,
  p384PublicKeyValid,
  p384SignatureValid,
  signP384,
  verifyP384,
  verifyP384Sync,
} from './p384';
import {
  MLDSA65_PUBLIC_KEY_BYTES,
  MLDSA65_SIGNATURE_BYTES,
  SIGNATURE_SEED_BYTES,
  wasmMlDsa65Sign,
  wasmMlDsa65Verify,
} from './pq-signature-wasm';

/**
 * Composite control signature, RFC 10073 `id-MLDSA65-ECDSA-P384-SHA512`
 * (proposal 2026-12-03 §4). The Lody encoding is
 * `mldsaSignature (3,309 B) || ecdsaSignature (r || s, 96 B)`; RFC 10073 uses
 * DER for the ECDSA component, so standard vectors are compared after
 * conversion. Verification requires both components and a low-S ECDSA part.
 */

export const COMPOSITE_SIGNATURE_BYTES = MLDSA65_SIGNATURE_BYTES + P384_SIGNATURE_BYTES;

// Only the complete asynchronous verification path (WebAssembly ML-DSA plus
// WebCrypto ECDSA after the strict pre-checks) adds exact successful tuples, so
// synchronous replay can skip recomputing them. A hit proves mathematics only.
const VERIFIED_CACHE_LIMIT = 1024;
const verifiedComposites = new Set<string>();
const tupleId = (key: Uint8Array, ctx: Uint8Array, message: Uint8Array, signature: Uint8Array) => {
  const h = sha512.create();
  for (const part of [key, Uint8Array.of(ctx.length), ctx, signature]) h.update(part);
  h.update(sha512(message));
  return Array.from(h.digest().subarray(0, 32), (b) => b.toString(16).padStart(2, '0')).join('');
};
function remember(id: string) {
  if (verifiedComposites.has(id)) return;
  if (verifiedComposites.size === VERIFIED_CACHE_LIMIT)
    verifiedComposites.delete(verifiedComposites.values().next().value!);
  verifiedComposites.add(id);
}
const MAX_CTX_BYTES = 255;

const encoder = new TextEncoder();
const PREFIX = encoder.encode('CompositeAlgorithmSignatures2025');
/** RFC 10073 label; also the ML-DSA-65 context string. */
export const COMPOSITE_LABEL = encoder.encode('COMPSIG-MLDSA65-ECDSA-P384-SHA512');

/** M' = Prefix || Label || len(ctx) || ctx || SHA-512(M); null when ctx exceeds 255 bytes. */
export function compositeMessageRepresentative(
  ctx: Uint8Array,
  message: Uint8Array
): Uint8Array<ArrayBuffer> | null {
  if (ctx.length > MAX_CTX_BYTES) return null;
  const digest = sha512(message);
  const out = new Uint8Array(
    PREFIX.length + COMPOSITE_LABEL.length + 1 + ctx.length + digest.length
  );
  let at = 0;
  for (const part of [PREFIX, COMPOSITE_LABEL, Uint8Array.of(ctx.length), ctx, digest]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * Signs `message` under the object domain `ctx`. ML-DSA-65 runs in WebAssembly
 * from the signature seed (hedged with fresh randomness unless `rnd` is
 * given; an all-zero `rnd` is the deterministic variant); the control P-384
 * component signs in WebCrypto and is normalized to low-S.
 */
export function signComposite(
  signer: { readonly signatureSeed: Uint8Array; readonly controlP384Key: CryptoKey },
  ctx: Uint8Array,
  message: Uint8Array,
  rnd?: Uint8Array
): Effect.Effect<Uint8Array<ArrayBuffer>, ValidationError | NativeSignatureError> {
  return Effect.gen(function* () {
    const representative = compositeMessageRepresentative(ctx, message);
    if (!representative || signer.signatureSeed.length !== SIGNATURE_SEED_BYTES)
      return yield* Effect.fail(new ValidationError({ code: 'invalid-operation' }));
    const hedge = rnd ?? globalThis.crypto.getRandomValues(new Uint8Array(32));
    const mldsa = wasmMlDsa65Sign(signer.signatureSeed, hedge, COMPOSITE_LABEL, representative);
    if (rnd === undefined) hedge.fill(0);
    if (!mldsa) return yield* Effect.fail(new NativeSignatureError({ code: 'native-unavailable' }));
    const ecdsa = yield* signP384(signer.controlP384Key, representative);
    const out = new Uint8Array(COMPOSITE_SIGNATURE_BYTES);
    out.set(mldsa, 0);
    out.set(ecdsa, MLDSA65_SIGNATURE_BYTES);
    return out;
  });
}

/**
 * Verifies a 3,405-byte composite signature against a 2,049-byte control
 * public key. Both components must verify; the ECDSA component must pass the
 * strict P-384 checks (low-S included). `native-unavailable` means no
 * verdict was reached, never that the signature is invalid.
 */
export function verifyComposite(
  controlPublicKey: unknown,
  ctx: Uint8Array,
  message: Uint8Array,
  signature: unknown
): Effect.Effect<void, ValidationError | NativeSignatureError> {
  return Effect.gen(function* () {
    // One owned copy before any check or native wait: both components and the
    // success cache key describe exactly these bytes, whatever a caller does
    // with its buffers while WebCrypto runs.
    const key =
      controlPublicKey instanceof Uint8Array && controlPublicKey.length === CONTROL_PUBLIC_KEY_BYTES
        ? new Uint8Array(controlPublicKey)
        : null;
    const sig =
      signature instanceof Uint8Array && signature.length === COMPOSITE_SIGNATURE_BYTES
        ? new Uint8Array(signature)
        : null;
    return yield* verifyOwnedComposite(key, new Uint8Array(ctx), new Uint8Array(message), sig);
  });
}

const verifyOwnedComposite = (
  controlPublicKey: Uint8Array | null,
  ctx: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array | null
): Effect.Effect<void, ValidationError | NativeSignatureError> =>
  Effect.gen(function* () {
    if (
      !controlPublicKey ||
      !p384PublicKeyValid(controlPublicKey.subarray(MLDSA65_PUBLIC_KEY_BYTES))
    )
      return yield* Effect.fail(new ValidationError({ code: 'invalid-key' }));
    if (!signature || !p384SignatureValid(signature.subarray(MLDSA65_SIGNATURE_BYTES)))
      return yield* Effect.fail(new ValidationError({ code: 'bad-signature' }));
    const representative = compositeMessageRepresentative(ctx, message);
    if (!representative) return yield* Effect.fail(new ValidationError({ code: 'bad-signature' }));
    const mldsa = wasmMlDsa65Verify(
      controlPublicKey.subarray(0, MLDSA65_PUBLIC_KEY_BYTES),
      signature.subarray(0, MLDSA65_SIGNATURE_BYTES),
      COMPOSITE_LABEL,
      representative
    );
    if (mldsa === undefined)
      return yield* Effect.fail(new NativeSignatureError({ code: 'native-unavailable' }));
    if (!mldsa) return yield* Effect.fail(new ValidationError({ code: 'bad-signature' }));
    yield* verifyP384(
      controlPublicKey.subarray(MLDSA65_PUBLIC_KEY_BYTES),
      representative,
      signature.subarray(MLDSA65_SIGNATURE_BYTES)
    );
    remember(tupleId(controlPublicKey, ctx, message, signature));
  });

/**
 * Synchronous form of {@link verifyComposite} for pure replay: ML-DSA-65 in
 * WebAssembly and ECDSA-P384 through {@link verifyP384Sync}. Identical
 * acceptance; `native-unavailable` without the signature-key module.
 */
export function verifyCompositeSync(
  controlPublicKey: unknown,
  ctx: Uint8Array,
  message: Uint8Array,
  signature: unknown
): Result.Result<void, ValidationError | NativeSignatureError> {
  if (
    !(controlPublicKey instanceof Uint8Array) ||
    controlPublicKey.length !== CONTROL_PUBLIC_KEY_BYTES ||
    !p384PublicKeyValid(controlPublicKey.subarray(MLDSA65_PUBLIC_KEY_BYTES))
  )
    return Result.fail(new ValidationError({ code: 'invalid-key' }));
  if (
    !(signature instanceof Uint8Array) ||
    signature.length !== COMPOSITE_SIGNATURE_BYTES ||
    !p384SignatureValid(signature.subarray(MLDSA65_SIGNATURE_BYTES))
  )
    return Result.fail(new ValidationError({ code: 'bad-signature' }));
  const representative = compositeMessageRepresentative(ctx, message);
  if (!representative) return Result.fail(new ValidationError({ code: 'bad-signature' }));
  if (verifiedComposites.has(tupleId(controlPublicKey, ctx, message, signature)))
    return Result.succeed(undefined);
  const mldsa = wasmMlDsa65Verify(
    controlPublicKey.subarray(0, MLDSA65_PUBLIC_KEY_BYTES),
    signature.subarray(0, MLDSA65_SIGNATURE_BYTES),
    COMPOSITE_LABEL,
    representative
  );
  if (mldsa === undefined)
    return Result.fail(new NativeSignatureError({ code: 'native-unavailable' }));
  if (!mldsa) return Result.fail(new ValidationError({ code: 'bad-signature' }));
  return verifyP384Sync(
    controlPublicKey.subarray(MLDSA65_PUBLIC_KEY_BYTES),
    representative,
    signature.subarray(MLDSA65_SIGNATURE_BYTES)
  );
}
