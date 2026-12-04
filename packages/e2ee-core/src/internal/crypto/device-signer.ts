import { Effect, Exit, Result, Scope } from 'effect';
import { ContentError, ValidationError } from '../foundation/errors';
import type { NativeSignatureError } from '../foundation/signature';
import { signComposite, verifyCompositeSync } from './composite-signature';
import {
  deriveSignatureKeys,
  deviceIdOf,
  deviceKeyBundle,
  type DeviceKeyBundle,
} from './device-keys';
import { signDeviceP384, verifyDeviceP384Sync } from './p384';
import { SIGNATURE_SEED_BYTES } from './pq-signature-wasm';

/**
 * A device's post-quantum signing capability (formats-v1 §2.3–§2.4): the
 * composite control signature for trust-root objects (ledger records,
 * possession evidence) and the device P-384 signature. It never exposes the
 * seed or a private key, and grants no ledger authority: replay decides that.
 */
export interface DeviceKeySigner {
  readonly deviceId: Uint8Array<ArrayBuffer>;
  readonly keyBundle: DeviceKeyBundle;
  /** Composite ML-DSA-65 + ECDSA-P384 signature over `message` with the object domain as `ctx`. */
  signControl(
    ctx: Uint8Array,
    message: Uint8Array
  ): Effect.Effect<Uint8Array<ArrayBuffer>, ContentError>;
  /** Low-S ECDSA-P384 device signature over `domain || encoding`. */
  signDevice(
    domain: Uint8Array,
    encoding: Uint8Array
  ): Effect.Effect<Uint8Array<ArrayBuffer>, ContentError>;
}

const signFailed = () => new ContentError({ code: 'sign-failed' });

/**
 * Builds a signer from a device's signature seed and the public halves of its
 * other keys, holding its own seed copy until `close` wipes it. The caller
 * keeps ownership of its buffer and must run `close` exactly when the device's
 * owner closes. Every signature is verified against the bundle before it is
 * returned, so a faulty backend cannot emit an unverifiable record.
 */
export function openDeviceKeySigner(input: {
  readonly signatureSeed: Uint8Array;
  readonly encryptionPublicKey: Uint8Array;
  readonly transportPublicKey: Uint8Array;
}): Effect.Effect<
  { readonly signer: DeviceKeySigner; readonly close: Effect.Effect<void> },
  ValidationError | NativeSignatureError
> {
  return Effect.gen(function* () {
    const scope = yield* Scope.make();
    const signer = yield* makeDeviceKeySigner(input).pipe(
      Scope.provide(scope),
      Effect.onError(() => Scope.close(scope, Exit.void))
    );
    return { signer, close: Scope.close(scope, Exit.void) };
  });
}

/**
 * Builds a signer from a device's signature seed and the public halves of its
 * other keys. The seed copy lives in the Scope and is wiped when it closes;
 * the caller keeps ownership of its own buffer. Every signature is verified
 * against the bundle before it is returned, so a faulty backend cannot emit
 * an unverifiable record.
 */
export function makeDeviceKeySigner(input: {
  readonly signatureSeed: Uint8Array;
  readonly encryptionPublicKey: Uint8Array;
  readonly transportPublicKey: Uint8Array;
}): Effect.Effect<DeviceKeySigner, ValidationError | NativeSignatureError, Scope.Scope> {
  return Effect.gen(function* () {
    if (
      !(input.signatureSeed instanceof Uint8Array) ||
      input.signatureSeed.length !== SIGNATURE_SEED_BYTES
    )
      return yield* new ValidationError({ code: 'invalid-key' });
    const seed = yield* Effect.acquireRelease(
      Effect.sync(() => new Uint8Array(input.signatureSeed)),
      (owned) => Effect.sync(() => owned.fill(0))
    );
    const keys = yield* deriveSignatureKeys(seed);
    const keyBundle = yield* Effect.fromResult(
      deviceKeyBundle({
        controlPublicKey: keys.controlPublicKey,
        signingPublicKey: keys.signingPublicKey,
        encryptionPublicKey: input.encryptionPublicKey,
        transportPublicKey: input.transportPublicKey,
      })
    );
    const signer: DeviceKeySigner = Object.freeze({
      deviceId: deviceIdOf(keyBundle),
      keyBundle,
      signControl: (ctx: Uint8Array, message: Uint8Array) =>
        signComposite(
          { signatureSeed: seed, controlP384Key: keys.controlP384Key },
          ctx,
          message
        ).pipe(
          Effect.flatMap((signature) =>
            Result.isSuccess(
              verifyCompositeSync(keyBundle.controlPublicKey, ctx, message, signature)
            )
              ? Effect.succeed(signature)
              : Effect.fail(signFailed())
          ),
          Effect.mapError(() => signFailed())
        ),
      signDevice: (domain: Uint8Array, encoding: Uint8Array) =>
        signDeviceP384(keys.deviceP384Key, domain, encoding).pipe(
          Effect.flatMap((signature) =>
            Result.isSuccess(
              verifyDeviceP384Sync(keyBundle.signingPublicKey, domain, encoding, signature)
            )
              ? Effect.succeed(signature)
              : Effect.fail(signFailed())
          ),
          Effect.mapError(() => signFailed())
        ),
    });
    return signer;
  });
}
