import { Effect, Result } from 'effect';
import { deriveXWingPublicKey } from '../crypto/xwing';
import * as Bytes from '../foundation/bytes';
import { createEncryptionHandle } from '../foundation/encryption-handle';
import { nativeDeviceSigner, type DeviceSigner } from '../foundation/signing';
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
const b64 = (value: string) =>
  Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (v) => v.charCodeAt(0));
const closers = new WeakMap<RecoveryIdentity, Effect.Effect<void>>();

/** The recovery device's signer and encryption key pair, imported from a private package. */
export interface RecoveryIdentity extends DeviceSigner {
  readonly encryptionPublicKey: Bytes.EncryptionPublicKey;
  readonly encryption: CryptoKeyPair;
}

/** Drain and wipe the temporary X-Wing seed owned by an imported recovery identity. */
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
    | 'signingPublic'
    | 'encryptionPublic'
    | 'signingPrivate'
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
    let returned = false;
    try {
      const encryptionPublic = deriveXWingPublicKey(encryptionPrivate);
      if (encryptionPublic === undefined) throw vaultError('wasm-unavailable');
      if (!encryptionPublic) throw vaultError('authentication');
      const result: RecoveryPrivatePackage = {
        ...binding,
        formatVersion: 1 as const,
        signingPublic: new Uint8Array(await crypto.subtle.exportKey('raw', signing.publicKey)),
        encryptionPublic,
        signingPrivate: new Uint8Array(await crypto.subtle.exportKey('pkcs8', signing.privateKey)),
        encryptionPrivate,
        credentialSecret,
      };
      returned = true;
      return result;
    } finally {
      if (!returned) {
        encryptionPrivate.fill(0);
        credentialSecret.fill(0);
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
    if (value.credentialSecret.length !== 32) throw vaultError('authentication');
    const signingPrivate = await crypto.subtle.importKey(
      'pkcs8',
      new Uint8Array(value.signingPrivate),
      'Ed25519',
      true,
      ['sign']
    );
    const signingJwk = await crypto.subtle.exportKey('jwk', signingPrivate);
    if (typeof signingJwk.x !== 'string' || !same(b64(signingJwk.x), value.signingPublic))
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
    try {
      const signing = await crypto.subtle.importKey(
        'pkcs8',
        new Uint8Array(value.signingPrivate),
        'Ed25519',
        false,
        ['sign']
      );
      const signer = Result.getOrThrow(
        nativeDeviceSigner(Result.getOrThrow(Bytes.signingPublicKey(value.signingPublic)), signing)
      );
      const identity: RecoveryIdentity = Object.freeze({
        ...signer,
        encryptionPublicKey: managed.success.enc,
        encryption: managed.success.encryption,
      });
      closers.set(identity, managed.success.close);
      return identity;
    } catch (cause) {
      await managed.success.closeAsync();
      throw cause;
    }
  });
});

export const validateRecoveryPackage = Effect.fnUntraced(function* (value: RecoveryPrivatePackage) {
  yield* attempt(() => {
    if (
      value.signingPrivate.length > 256 ||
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
