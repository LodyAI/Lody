import { createPrivateKey, createPublicKey } from 'node:crypto';
import { Data, Effect, Result } from 'effect';
import { Bytes } from '@lody/e2ee-core';
import { createEncryptionHandle, deriveXWingPublicKey } from '@lody/e2ee-core/internal';
import { verifySignature } from '@lody/e2ee-core/protocol';
import { type DeviceSigner } from '@lody/e2ee-core';
import { nativeDeviceSigner } from '@lody/e2ee-core/services';
import { labPossessionMessage } from './credentials';

export class LabDeviceError extends Data.TaggedError('LabDeviceError')<{
  readonly code: 'invalid-fixture' | 'native-crypto';
}> {}
const ok = Result.getOrThrow;
const invalid = () => new LabDeviceError({ code: 'invalid-fixture' });
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const native = <A>(work: () => Promise<A>) =>
  Effect.uninterruptible(
    Effect.tryPromise({
      try: work,
      catch: (error) =>
        error instanceof LabDeviceError ? error : new LabDeviceError({ code: 'native-crypto' }),
    })
  );

// Synthetic fixture only: remembers the 32-byte X-Wing seed for exportDevice().
const fixtureSeeds = new WeakMap<DemoDevice, Uint8Array>();

/** Synthetic fixture only. Caller owns native handles; WebCrypto has no key close
 * or revocation API. Exportable fixture keys are not a platform custody contract. */
export interface DemoDevice extends DeviceSigner {
  readonly enc: Bytes.EncryptionPublicKey;
  readonly signing: CryptoKeyPair;
  readonly encryption: CryptoKeyPair;
}
function device(
  signing: CryptoKeyPair,
  encryption: CryptoKeyPair,
  publicKey: Uint8Array,
  enc: Uint8Array,
  encryptionSeed: Uint8Array
): DemoDevice {
  const signer = ok(nativeDeviceSigner(ok(Bytes.signingPublicKey(publicKey)), signing.privateKey));
  const out = Object.freeze({
    ...signer,
    enc: ok(Bytes.encryptionPublicKey(enc)),
    signing: Object.freeze({ ...signing }),
    encryption: Object.freeze({ ...encryption }),
  });
  fixtureSeeds.set(out, new Uint8Array(encryptionSeed));
  return out;
}
/** Optional trusted native port is for instrumented synthetic fixtures only. */
export function generateDevice(subtle: SubtleCrypto = crypto.subtle) {
  return native(async () => {
    const signing = (await subtle.generateKey('Ed25519', true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const encryptionSeed = new Uint8Array(32);
    crypto.getRandomValues(encryptionSeed);
    const managed = createEncryptionHandle(encryptionSeed);
    if (Result.isFailure(managed)) {
      encryptionSeed.fill(0);
      throw invalid();
    }
    try {
      return device(
        signing,
        managed.success.encryption,
        new Uint8Array(await subtle.exportKey('raw', signing.publicKey)),
        managed.success.enc.toBytes(),
        encryptionSeed
      );
    } finally {
      encryptionSeed.fill(0);
    }
  });
}

export function deviceHex(value: DemoDevice): string {
  return hex(value.publicKey.toBytes());
}
function decode(value: unknown, bytes?: number): Uint8Array<ArrayBuffer> {
  if (
    typeof value !== 'string' ||
    !/^(?:[0-9a-f]{2})+$/.test(value) ||
    value.length > 4096 ||
    (bytes !== undefined && value.length !== bytes * 2)
  )
    throw invalid();
  return new Uint8Array(Buffer.from(value, 'hex'));
}
function checkSigningPair(privateBytes: Uint8Array, publicBytes: Uint8Array) {
  const key = createPrivateKey({
    key: Buffer.from(privateBytes.buffer, privateBytes.byteOffset, privateBytes.byteLength),
    format: 'der',
    type: 'pkcs8',
  });
  if (key.asymmetricKeyType !== 'ed25519') throw invalid();
  const actual = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32);
  if (actual.length !== publicBytes.length || actual.some((byte, i) => byte !== publicBytes[i]))
    throw invalid();
}
function checkXWingPair(seed: Uint8Array, publicBytes: Uint8Array) {
  const actual = deriveXWingPublicKey(seed);
  if (
    !actual ||
    actual.length !== publicBytes.length ||
    actual.some((byte, i) => byte !== publicBytes[i])
  )
    throw invalid();
}
/** Preserve original four-field synthetic JSON, not a recovery-vault wire format.
 * Await native export before clearing scratch; strings/native handles cannot be zeroized. */
export function exportDevice(value: DemoDevice) {
  return native(async () => {
    let signing: Uint8Array | undefined, encryption: Uint8Array | undefined;
    try {
      signing = new Uint8Array(await crypto.subtle.exportKey('pkcs8', value.signing.privateKey));
      const stored = fixtureSeeds.get(value);
      if (!stored) throw invalid();
      encryption = new Uint8Array(stored);
      const publicKey = value.publicKey.toBytes(),
        enc = value.enc.toBytes();
      checkSigningPair(signing, publicKey);
      checkXWingPair(encryption, enc);
      return JSON.stringify({
        publicKey: hex(publicKey),
        enc: hex(enc),
        signing: hex(signing),
        encryption: hex(encryption),
      });
    } finally {
      signing?.fill(0);
      encryption?.fill(0);
    }
  });
}
export function importDevice(raw: string) {
  return native(async () => {
    let signing: Uint8Array<ArrayBuffer> | undefined,
      encryption: Uint8Array<ArrayBuffer> | undefined;
    try {
      if (typeof raw !== 'string' || raw.length > 8192) throw invalid();
      const value: unknown = JSON.parse(raw);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
      const fields = value as Record<string, unknown>;
      if (Object.keys(fields).sort().join(',') !== 'enc,encryption,publicKey,signing')
        throw invalid();
      const publicKey = decode(fields.publicKey, 32),
        enc = decode(fields.enc, 1216);
      signing = decode(fields.signing);
      encryption = decode(fields.encryption, 32);
      checkSigningPair(signing, publicKey);
      checkXWingPair(encryption, enc);
      const signingPair = {
        privateKey: await crypto.subtle.importKey('pkcs8', signing, 'Ed25519', true, ['sign']),
        publicKey: await crypto.subtle.importKey('raw', publicKey, 'Ed25519', true, ['verify']),
      };
      const managed = createEncryptionHandle(encryption);
      if (Result.isFailure(managed)) throw invalid();
      return device(signingPair, managed.success.encryption, publicKey, enc, encryption);
    } catch (error) {
      if (error instanceof LabDeviceError) throw error;
      throw invalid();
    } finally {
      signing?.fill(0);
      encryption?.fill(0);
    }
  });
}
export function possessionProof(account: string, value: DemoDevice, nonce: string) {
  return Effect.flatMap(
    Effect.fromResult(labPossessionMessage(account, value.publicKey, nonce)),
    value.sign
  );
}
export function verifyPossession(
  account: string,
  publicKey: Bytes.SigningPublicKey,
  nonce: string,
  signature: Bytes.Signature
) {
  return Effect.gen(function* () {
    const message = yield* Effect.fromResult(labPossessionMessage(account, publicKey, nonce));
    return Result.isSuccess(verifySignature(publicKey.toBytes(), message, signature.toBytes()));
  });
}
