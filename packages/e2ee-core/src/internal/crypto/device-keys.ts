import { sha256 } from '@noble/hashes/sha2.js';
import { Effect, Result } from 'effect';
import { encryptionPublicKey, signingPublicKey as ed25519PublicKey } from '../foundation/bytes';
import { deriveXWingPublicKey } from './xwing';
import { ValidationError } from '../foundation/errors';
import { NativeSignatureError } from '../foundation/signature';
import { importP384SigningKey, p384PublicKeyValid } from './p384';
import {
  ED25519_PUBLIC_KEY_BYTES,
  MLDSA65_PUBLIC_KEY_BYTES,
  P384_PUBLIC_KEY_BYTES,
  SIGNATURE_SEED_BYTES,
  wasmEd25519PublicKey,
  wasmMlDsa65PublicKey,
  wasmP384Key,
} from './pq-signature-wasm';

/**
 * Post-quantum device key set (proposal 2026-12-03 §2–§3): a composite control
 * key (ML-DSA-65 + control P-384), a device P-384 signing key, the existing
 * X-Wing encryption key, and the Ed25519 transport key used only for iroh.
 */

/** ML-DSA-65 public key (1,952 B) followed by the control P-384 point (97 B). */
export const CONTROL_PUBLIC_KEY_BYTES = MLDSA65_PUBLIC_KEY_BYTES + P384_PUBLIC_KEY_BYTES;
export const ENCRYPTION_PUBLIC_KEY_BYTES = 1216;
/** controlPublicKey || signingPublicKey || encryptionPublicKey || transportPublicKey. */
export const DEVICE_KEY_BUNDLE_BYTES =
  CONTROL_PUBLIC_KEY_BYTES +
  P384_PUBLIC_KEY_BYTES +
  ENCRYPTION_PUBLIC_KEY_BYTES +
  ED25519_PUBLIC_KEY_BYTES;
export const DEVICE_ID_BYTES = 32;

const DEVICE_ID_DOMAIN = new TextEncoder().encode('lody-e2ee/device-id/v1\0');

declare const validatedBundle: unique symbol;

/**
 * The four public keys that identify a device. Branded: only
 * {@link deviceKeyBundle} produces one, so every bundle hashed by
 * {@link deviceIdOf} has the fixed field lengths 2,049, 97, 1,216 and 32.
 */
export type DeviceKeyBundle = {
  readonly controlPublicKey: Uint8Array<ArrayBuffer>;
  readonly signingPublicKey: Uint8Array<ArrayBuffer>;
  readonly encryptionPublicKey: Uint8Array<ArrayBuffer>;
  readonly transportPublicKey: Uint8Array<ArrayBuffer>;
  readonly [validatedBundle]: true;
};

const bytesEqual = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((value, i) => value === b[i]);

/**
 * Validates and copies a key bundle: exact lengths; both P-384 points pass the
 * strict point check and differ (RFC 10073 forbids standalone use of a
 * composite component key); the X-Wing key passes the ML-KEM modulus check;
 * the Ed25519 transport key passes the same strict check every envelope and
 * device object signer must pass (`Bytes.signingPublicKey`: canonical RFC 8032
 * encoding with y < p and no x = 0 / sign-bit-1 form, a point on the curve,
 * not of small order and in the prime-order subgroup). A ledger therefore never
 * admits a recipient that key rotation could not address.
 * ML-DSA-65 public keys have no invalid encodings beyond their length.
 */
export function deviceKeyBundle(input: {
  readonly controlPublicKey: unknown;
  readonly signingPublicKey: unknown;
  readonly encryptionPublicKey: unknown;
  readonly transportPublicKey: unknown;
}): Result.Result<DeviceKeyBundle, ValidationError> {
  const invalid = Result.fail(new ValidationError({ code: 'invalid-key' }));
  const { controlPublicKey, signingPublicKey, transportPublicKey } = input;
  if (
    !(controlPublicKey instanceof Uint8Array) ||
    controlPublicKey.length !== CONTROL_PUBLIC_KEY_BYTES ||
    !(signingPublicKey instanceof Uint8Array) ||
    !(transportPublicKey instanceof Uint8Array) ||
    transportPublicKey.length !== ED25519_PUBLIC_KEY_BYTES
  )
    return invalid;
  const controlPoint = controlPublicKey.subarray(MLDSA65_PUBLIC_KEY_BYTES);
  if (
    !p384PublicKeyValid(controlPoint) ||
    !p384PublicKeyValid(signingPublicKey) ||
    bytesEqual(controlPoint, signingPublicKey) ||
    Result.isFailure(ed25519PublicKey(transportPublicKey))
  )
    return invalid;
  return Result.map(
    encryptionPublicKey(input.encryptionPublicKey),
    (encryption) =>
      ({
        controlPublicKey: new Uint8Array(controlPublicKey),
        signingPublicKey: new Uint8Array(signingPublicKey),
        encryptionPublicKey: encryption.toBytes(),
        transportPublicKey: new Uint8Array(transportPublicKey),
      }) as DeviceKeyBundle
  );
}

/**
 * deviceId = SHA-256("lody-e2ee/device-id/v1\0" || controlPublicKey ||
 * signingPublicKey || encryptionPublicKey || transportPublicKey).
 * A fingerprint only: it proves neither possession nor freshness of any key.
 */
export function deviceIdOf(bundle: DeviceKeyBundle): Uint8Array<ArrayBuffer> {
  const hash = sha256.create().update(DEVICE_ID_DOMAIN);
  hash.update(bundle.controlPublicKey);
  hash.update(bundle.signingPublicKey);
  hash.update(bundle.encryptionPublicKey);
  hash.update(bundle.transportPublicKey);
  return new Uint8Array(hash.digest());
}

/** Signature keys derived from one signature seed. Private keys are non-extractable WebCrypto handles. */
export type DerivedSignatureKeys = {
  readonly controlPublicKey: Uint8Array<ArrayBuffer>;
  readonly signingPublicKey: Uint8Array<ArrayBuffer>;
  /** Control P-384 component; ML-DSA-65 signing re-derives ξ from the seed inside WebAssembly. */
  readonly controlP384Key: CryptoKey;
  readonly deviceP384Key: CryptoKey;
};

const unavailable = () => new NativeSignatureError({ code: 'native-unavailable' });

/**
 * Derives the control and device keys from a 32-byte signature seed inside
 * WebAssembly (HKDF-SHA-512, no salt, fixed info labels) and imports both
 * P-384 private keys into WebCrypto as non-extractable signing keys. The
 * temporary PKCS#8 buffers are zeroed. Fails with `native-unavailable` when
 * WebAssembly or WebCrypto P-384 is missing; there is no JavaScript fallback.
 */
export function deriveSignatureKeys(
  signatureSeed: Uint8Array
): Effect.Effect<DerivedSignatureKeys, ValidationError | NativeSignatureError> {
  if (!(signatureSeed instanceof Uint8Array) || signatureSeed.length !== SIGNATURE_SEED_BYTES)
    return Effect.fail(new ValidationError({ code: 'invalid-key' }));
  // Both PKCS#8 copies carry a private scalar: derive them in the acquire step
  // and wipe them in release, whatever happens between.
  return Effect.acquireUseRelease(
    Effect.try({
      try: () => {
        const mldsa = wasmMlDsa65PublicKey(signatureSeed);
        const control = mldsa ? wasmP384Key(signatureSeed, 'control') : undefined;
        const device = control ? wasmP384Key(signatureSeed, 'device') : undefined;
        if (!mldsa || !control || !device) {
          control?.pkcs8.fill(0);
          throw unavailable();
        }
        return { mldsa, control, device };
      },
      catch: (error) => (error instanceof NativeSignatureError ? error : unavailable()),
    }),
    ({ mldsa, control, device }) =>
      Effect.map(
        Effect.all([importP384SigningKey(control.pkcs8), importP384SigningKey(device.pkcs8)]),
        ([controlP384Key, deviceP384Key]) => {
          const controlPublicKey = new Uint8Array(CONTROL_PUBLIC_KEY_BYTES);
          controlPublicKey.set(mldsa, 0);
          controlPublicKey.set(control.publicKey, MLDSA65_PUBLIC_KEY_BYTES);
          return {
            controlPublicKey,
            signingPublicKey: device.publicKey,
            controlP384Key,
            deviceP384Key,
          };
        }
      ),
    ({ control, device }) =>
      Effect.sync(() => {
        control.pkcs8.fill(0);
        device.pkcs8.fill(0);
      })
  );
}

/** Ed25519 transport public key (iroh EndpointId) for the 32-byte transport seed, derived in WebAssembly. */
export function deriveTransportPublicKey(
  transportSeed: Uint8Array
): Result.Result<Uint8Array<ArrayBuffer>, ValidationError | NativeSignatureError> {
  if (!(transportSeed instanceof Uint8Array) || transportSeed.length !== SIGNATURE_SEED_BYTES)
    return Result.fail(new ValidationError({ code: 'invalid-key' }));
  const key = wasmEd25519PublicKey(transportSeed);
  return key ? Result.succeed(key) : Result.fail(unavailable());
}

/** A device's complete public key set and its identifier. */
export type DeviceKeySet = {
  readonly bundle: DeviceKeyBundle;
  readonly deviceId: Uint8Array<ArrayBuffer>;
};

/**
 * Derives a device's complete public key bundle and deviceId from its three
 * 32-byte seeds (formats-v1 §2.1, §3): the signature seed (ML-DSA-65 and both
 * P-384 keys), the X-Wing encryption seed and the Ed25519 transport seed.
 * Public derivation only; no private key leaves WebAssembly and nothing is
 * imported into WebCrypto (use {@link deriveSignatureKeys} to sign). Seeds stay
 * owned by the caller. `native-unavailable` without the signature-key module.
 */
export function deriveDeviceKeySet(seeds: {
  readonly signatureSeed: Uint8Array;
  readonly encryptionSeed: Uint8Array;
  readonly transportSeed: Uint8Array;
}): Result.Result<DeviceKeySet, ValidationError | NativeSignatureError> {
  const { signatureSeed, encryptionSeed, transportSeed } = seeds;
  for (const seed of [signatureSeed, encryptionSeed, transportSeed])
    if (!(seed instanceof Uint8Array) || seed.length !== SIGNATURE_SEED_BYTES)
      return Result.fail(new ValidationError({ code: 'invalid-key' }));
  const mldsa = wasmMlDsa65PublicKey(signatureSeed);
  const control = wasmP384Key(signatureSeed, 'control');
  control?.pkcs8.fill(0);
  const device = wasmP384Key(signatureSeed, 'device');
  device?.pkcs8.fill(0);
  const transport = wasmEd25519PublicKey(transportSeed);
  if (!mldsa || !control || !device || !transport) return Result.fail(unavailable());
  const encryption = deriveXWingPublicKey(encryptionSeed);
  if (!encryption) return Result.fail(new ValidationError({ code: 'invalid-key' }));
  const controlPublicKey = new Uint8Array(CONTROL_PUBLIC_KEY_BYTES);
  controlPublicKey.set(mldsa, 0);
  controlPublicKey.set(control.publicKey, MLDSA65_PUBLIC_KEY_BYTES);
  return Result.map(
    deviceKeyBundle({
      controlPublicKey,
      signingPublicKey: device.publicKey,
      encryptionPublicKey: encryption,
      transportPublicKey: transport,
    }),
    (bundle) => ({ bundle, deviceId: deviceIdOf(bundle) })
  );
}
