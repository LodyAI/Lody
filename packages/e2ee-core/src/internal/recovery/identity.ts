import { Effect, Result } from 'effect';
import { deriveDeviceKeySet, type DeviceKeyBundle } from '../crypto/device-keys';
import { openDeviceKeySigner, type DeviceKeySigner } from '../crypto/device-signer';
import { deriveXWingPublicKey } from '../crypto/xwing';
import * as Bytes from '../foundation/bytes';
import { createEncryptionHandle } from '../foundation/encryption-handle';
import { nativeDeviceSigner, type DeviceSigner } from '../foundation/signing';
import { ContentError } from '../foundation/errors';
import { attempt, random, RecoveryVaultError, vaultError } from './crypto';
import type { RecoveryPrivatePackage } from './vault';

const native = <A>(work: () => Promise<A>) =>
  Effect.uninterruptible(
    Effect.tryPromise({
      try: work,
      catch: (cause) =>
        cause instanceof RecoveryVaultError ? cause : vaultError('authentication'),
    })
  );
const closers = new WeakMap<RecoveryIdentity, Effect.Effect<void>>();

/** The recovery device's signer and encryption key pair, imported from a private package. */
export interface RecoveryIdentity extends DeviceSigner {
  readonly encryptionPublicKey: Bytes.EncryptionPublicKey;
  readonly encryption: CryptoKeyPair;
  /** R's post-quantum key bundle, derived from the package seeds (formats-v1 §3.1). */
  readonly keyBundle: DeviceKeyBundle;
  /** R's deviceId, recomputed on import and equal to the package's `deviceId`. */
  readonly deviceId: Uint8Array;
  /** R's post-quantum ledger signer; valid until {@link disposeRecoveryIdentity}. */
  readonly ledgerSigner: DeviceKeySigner;
}

const hexOf = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/** Public key set of the package seeds; the signature-key module is required. */
const keySetOf = (
  signatureSeed: Uint8Array,
  encryptionSeed: Uint8Array,
  transportPkcs8: Uint8Array
) => {
  const set = deriveDeviceKeySet({
    signatureSeed,
    encryptionSeed,
    transportSeed: transportPkcs8.subarray(16),
  });
  if (Result.isFailure(set))
    throw vaultError(
      set.failure._tag === 'NativeSignatureError' ? 'wasm-unavailable' : 'authentication'
    );
  return set.success;
};

/** Revoke the identity's Ed25519 and ledger signers (later signing fails `closed`), then drain and wipe its temporary X-Wing seed. */
export function disposeRecoveryIdentity(identity: RecoveryIdentity): Effect.Effect<void> {
  return closers.get(identity) ?? Effect.void;
}

/** Fresh keys only for temporary R. Exports are operation-owned vault plaintext,
 * never a device-store fallback. WebCrypto cannot zeroize imported native signing handles;
 * the X-Wing seed and independent credential secret are wiped explicitly. */
export const generateRecoveryPackage = Effect.fnUntraced(function* (
  binding: Omit<
    RecoveryPrivatePackage,
    | 'formatVersion'
    | 'deviceId'
    | 'signatureSeed'
    | 'transportPublic'
    | 'encryptionPublic'
    | 'transportPrivate'
    | 'encryptionPrivate'
    | 'credentialSecret'
  >
) {
  return yield* native(async () => {
    const signing = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
    if (!('privateKey' in signing) || !('publicKey' in signing)) {
      throw vaultError('authentication');
    }
    const encryptionPrivate = random(32);
    const credentialSecret = random(32);
    const signatureSeed = random(32);
    let transportPrivate: Uint8Array | undefined;
    let returned = false;
    try {
      const encryptionPublic = deriveXWingPublicKey(encryptionPrivate);
      if (encryptionPublic === undefined) throw vaultError('wasm-unavailable');
      if (!encryptionPublic) throw vaultError('authentication');
      const transportPublic = new Uint8Array(
        await crypto.subtle.exportKey('raw', signing.publicKey)
      );
      transportPrivate = new Uint8Array(await crypto.subtle.exportKey('pkcs8', signing.privateKey));
      const set = keySetOf(signatureSeed, encryptionPrivate, transportPrivate);
      const result: RecoveryPrivatePackage = {
        ...binding,
        formatVersion: 2 as const,
        deviceId: hexOf(set.deviceId),
        signatureSeed,
        transportPublic,
        encryptionPublic,
        transportPrivate,
        encryptionPrivate,
        credentialSecret,
      };
      returned = true;
      return result;
    } finally {
      if (!returned) {
        encryptionPrivate.fill(0);
        credentialSecret.fill(0);
        signatureSeed.fill(0);
        transportPrivate?.fill(0);
      }
    }
  });
});

/** Import the recovery device identity (signer and encryption keys) from a private recovery package. */
export const importRecoveryIdentity = Effect.fnUntraced(function* (value: RecoveryPrivatePackage) {
  // Derive actual public halves from private material rather than trusting the
  // public bytes stored next to a private key in an encrypted package.
  return yield* native(async () => {
    const same = (actual: Uint8Array, expected: Uint8Array) =>
      actual.length === expected.length && actual.every((byte, i) => byte === expected[i]);
    if (value.credentialSecret.length !== 32 || value.signatureSeed.length !== 32)
      throw vaultError('authentication');
    const set = keySetOf(value.signatureSeed, value.encryptionPrivate, value.transportPrivate);
    if (
      hexOf(set.deviceId) !== value.deviceId ||
      !same(set.bundle.transportPublicKey, value.transportPublic) ||
      !same(set.bundle.encryptionPublicKey, value.encryptionPublic)
    )
      throw vaultError('authentication');
    const managed = createEncryptionHandle(value.encryptionPrivate);
    if (Result.isFailure(managed)) {
      throw vaultError(
        managed.failure.code === 'wasm-unavailable' ? 'wasm-unavailable' : 'authentication'
      );
    }
    if (!same(managed.success.enc.toBytes(), value.encryptionPublic)) {
      await managed.success.closeAsync();
      throw vaultError('authentication');
    }
    const pkcs8 = new Uint8Array(value.transportPrivate);
    try {
      const signing = await crypto.subtle.importKey('pkcs8', pkcs8, 'Ed25519', false, ['sign']);
      const signer = Result.getOrThrow(
        nativeDeviceSigner(
          Result.getOrThrow(Bytes.signingPublicKey(value.transportPublic)),
          signing
        )
      );
      const ledger = await Effect.runPromise(
        openDeviceKeySigner({
          signatureSeed: value.signatureSeed,
          encryptionPublicKey: value.encryptionPublic,
          transportPublicKey: value.transportPublic,
        })
      );
      let transport: DeviceSigner | undefined = signer;
      const identity: RecoveryIdentity = Object.freeze({
        publicKey: signer.publicKey,
        sign: (message: Uint8Array) =>
          Effect.suspend(() =>
            transport ? transport.sign(message) : Effect.fail(new ContentError({ code: 'closed' }))
          ),
        encryptionPublicKey: managed.success.enc,
        encryption: managed.success.encryption,
        keyBundle: set.bundle,
        deviceId: set.deviceId,
        ledgerSigner: ledger.signer,
      });
      const revoke = Effect.sync(() => {
        transport = undefined;
      });
      closers.set(
        identity,
        revoke.pipe(Effect.andThen(ledger.close), Effect.andThen(managed.success.close))
      );
      return identity;
    } catch (cause) {
      await managed.success.closeAsync();
      throw cause;
    } finally {
      pkcs8.fill(0);
    }
  });
});

export const validateRecoveryPackage = Effect.fnUntraced(function* (value: RecoveryPrivatePackage) {
  yield* attempt(() => {
    if (
      value.transportPrivate.length > 256 ||
      value.signatureSeed.length !== 32 ||
      value.encryptionPrivate.length !== 32 ||
      value.credentialSecret.length !== 32
    )
      throw vaultError('invalid-input');
  });
  return yield* Effect.acquireUseRelease(
    importRecoveryIdentity(value),
    (identity) => Effect.succeed(identity),
    (identity) => disposeRecoveryIdentity(identity)
  );
});
