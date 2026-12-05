import { Effect } from 'effect';

/**
 * Device signatures for public E2EE objects that the shared package encodes (formats-v1
 * §2.4, §15): ECDSA-P384 with SHA-384 over `domain || encoding`, a fixed 96-byte low-S
 * `r || s`. The verifier applies the same strict input rules as `@lody/e2ee-core` before
 * WebCrypto: a 97-byte SEC1 uncompressed key on the curve, `1 <= r < n` and
 * `1 <= s <= (n - 1) / 2`. A valid signature only proves possession of that key; whether
 * the key belongs to an admitted device is decided against a verified ledger.
 */

/** A device that signs with its P-384 key; `DeviceKeySigner` from `@lody/e2ee-core` fits. */
export interface E2eeDeviceObjectSigner {
  readonly deviceId: Uint8Array;
  readonly keyBundle: { readonly signingPublicKey: Uint8Array };
  signDevice(domain: Uint8Array, encoding: Uint8Array): Effect.Effect<Uint8Array, unknown>;
}

export const DEVICE_SIGNATURE_BYTES = 96;
export const DEVICE_SIGNING_PUBLIC_KEY_BYTES = 97;
const COORDINATE = 48;
const P =
  0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffeffffffff0000000000000000ffffffffn;
const B =
  0xb3312fa7e23ee7e4988e056be3f82d19181d9c6efe8141120314088f5013875ac656398d8a2ed19d2a85c8edd3ec2aefn;
const N =
  0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n;
const HALF_N = (N - 1n) / 2n;

const readUint = (bytes: Uint8Array, start: number) => {
  let value = 0n;
  for (let i = start; i < start + COORDINATE; i++) value = (value << 8n) | BigInt(bytes[i]!);
  return value;
};

/** A 97-byte SEC1 uncompressed P-384 point whose coordinates are below p and on the curve. */
export function p384PublicKeyValid(key: Uint8Array): boolean {
  if (key.length !== DEVICE_SIGNING_PUBLIC_KEY_BYTES || key[0] !== 0x04) return false;
  const x = readUint(key, 1);
  const y = readUint(key, 1 + COORDINATE);
  if (x >= P || y >= P) return false;
  return (y * y) % P === (((((x * x) % P) * x) % P) - ((3n * x) % P) + B + 2n * P) % P;
}

/** A fixed 96-byte `r || s` with `1 <= r < n` and low `s`. */
export function p384SignatureValid(signature: Uint8Array): boolean {
  if (signature.length !== DEVICE_SIGNATURE_BYTES) return false;
  const r = readUint(signature, 0);
  const s = readUint(signature, COORDINATE);
  return r >= 1n && r < N && s >= 1n && s <= HALF_N;
}

/** Exact bytes a device signs: the object domain followed by its encoding. */
export function deviceSigningInput(domain: Uint8Array, encoding: Uint8Array) {
  const out = new Uint8Array(domain.length + encoding.length);
  out.set(domain);
  out.set(encoding, domain.length);
  return out;
}

/** Sign `domain || encoding` with the device key; the result is checked before it is returned. */
export const signDeviceObject = (
  signer: E2eeDeviceObjectSigner,
  domain: Uint8Array,
  encoding: Uint8Array
) =>
  Effect.gen(function* () {
    const signature = yield* signer.signDevice(domain, encoding);
    if (
      !(yield* verifyDeviceObject(signer.keyBundle.signingPublicKey, domain, encoding, signature))
    )
      return yield* Effect.fail(new Error('e2ee_device_signature_invalid'));
    return new Uint8Array(signature);
  });

/**
 * Whether `signature` is a valid strict device signature of `domain || encoding` under
 * `publicKey`. Malformed keys or signatures are `false`; only a missing WebCrypto fails.
 */
export const verifyDeviceObject = (
  publicKey: Uint8Array,
  domain: Uint8Array,
  encoding: Uint8Array,
  signature: Uint8Array
) =>
  Effect.suspend(() => {
    if (!p384PublicKeyValid(publicKey) || !p384SignatureValid(signature))
      return Effect.succeed(false);
    const key = new Uint8Array(publicKey);
    const sig = new Uint8Array(signature);
    const data = deviceSigningInput(domain, encoding);
    return Effect.tryPromise({
      try: async () => {
        const subtle = globalThis.crypto.subtle;
        const imported = await subtle.importKey(
          'raw',
          key,
          { name: 'ECDSA', namedCurve: 'P-384' },
          false,
          ['verify']
        );
        return subtle.verify({ name: 'ECDSA', hash: 'SHA-384' }, imported, sig, data);
      },
      catch: () => new Error('e2ee_device_signature_unavailable'),
    });
  });

const hexPattern = /^(?:[0-9a-f]{2})*$/;
/** Lowercase hex to bytes; throws on any other input. */
export function fromHex(value: string): Uint8Array<ArrayBuffer> {
  if (!hexPattern.test(value)) throw new Error('e2ee_invalid_hex');
  const out = new Uint8Array(value.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(value.slice(2 * i, 2 * i + 2), 16);
  return out;
}
export const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

const CREDENTIAL_BINDING_DOMAIN = new TextEncoder().encode(
  'lody-e2ee/device-credential-binding/v2\0'
);
/** The pairing context a device credential binding (v2) commits to (formats-v1 §15). */
export interface DeviceCredentialBindingV2 {
  readonly genesis: Uint8Array;
  readonly pairingSessionId: Uint8Array;
  readonly deviceId: Uint8Array;
  readonly credentialHash: Uint8Array;
}
/** `genesis(32) || pairingSessionId(16) || deviceId(32) || credentialHash(32)`, 112 bytes. */
export function deviceCredentialBindingV2Bytes(input: DeviceCredentialBindingV2) {
  if (
    input.genesis.length !== 32 ||
    input.pairingSessionId.length !== 16 ||
    input.deviceId.length !== 32 ||
    input.credentialHash.length !== 32
  )
    throw new Error('e2ee_invalid_input');
  const out = new Uint8Array(112);
  out.set(input.genesis, 0);
  out.set(input.pairingSessionId, 32);
  out.set(input.deviceId, 48);
  out.set(input.credentialHash, 80);
  return out;
}
/** The new device binds its credential to this pairing context with its own key. */
export const signDeviceCredentialBindingV2 = (
  input: Omit<DeviceCredentialBindingV2, 'deviceId'>,
  signer: E2eeDeviceObjectSigner
) =>
  Effect.suspend(() =>
    signDeviceObject(
      signer,
      CREDENTIAL_BINDING_DOMAIN,
      deviceCredentialBindingV2Bytes({ ...input, deviceId: signer.deviceId })
    )
  );
/** Verify a credential binding under the device key the caller extracted for `deviceId`. */
export const verifyDeviceCredentialBindingV2 = (
  input: DeviceCredentialBindingV2,
  signingPublicKey: Uint8Array,
  signature: Uint8Array
) =>
  Effect.suspend(() =>
    verifyDeviceObject(
      signingPublicKey,
      CREDENTIAL_BINDING_DOMAIN,
      deviceCredentialBindingV2Bytes(input),
      signature
    )
  );
