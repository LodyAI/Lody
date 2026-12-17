import { Effect, Result } from 'effect';
import * as Bytes from './bytes';
import { ValidationError } from './errors';
import { verifyDeviceSignature } from '../crypto/p384';
import type { DeviceKeySigner } from '../crypto/device-signer';

/** `lody-e2ee/device-credential-binding/v2\0` (formats-v1 §15): a device P-384 signature. */
const domain = new TextEncoder().encode('lody-e2ee/device-credential-binding/v2\0');

/** Trusted pairing context. The approver supplies the exact active session and pinned genesis; this proof grants no ledger permission. */
export interface DeviceCredentialBinding {
  readonly genesis: Bytes.GenesisHash;
  /** 16 bytes: the pairing session, or a member join's `join-evidence/v1` requestId (§18.1). */
  readonly pairingSessionId: Uint8Array;
  /** The binding device's deviceId (formats-v1 §3.2). */
  readonly deviceId: Bytes.DeviceId;
  readonly credentialHash: Uint8Array;
}

/** The fixed 112-byte v2 encoding `genesis(32) || pairingSessionId(16) || deviceId(32) || credentialHash(32)`, copying every field. Invalid lengths return canonical; no key or credential is exported. */
export function deviceCredentialBindingBytes(input: DeviceCredentialBinding) {
  return Result.gen(function* () {
    const genesis = yield* Bytes.genesisHash(input.genesis.toBytes());
    const deviceId = yield* Bytes.deviceId(input.deviceId.toBytes());
    if (
      !(input.pairingSessionId instanceof Uint8Array) ||
      input.pairingSessionId.length !== 16 ||
      !(input.credentialHash instanceof Uint8Array) ||
      input.credentialHash.length !== 32
    )
      return yield* Result.fail(new ValidationError({ code: 'canonical' }));
    const output = new Uint8Array(112);
    output.set(genesis.toBytes(), 0);
    output.set(input.pairingSessionId, 32);
    output.set(deviceId.toBytes(), 48);
    output.set(input.credentialHash, 80);
    return output;
  });
}

/** Sign only this pairing context with the new device's own P-384 device key; `deviceId` must be the signer's. Retrying admission must retain its original ledger record separately. */
export const signDeviceCredentialBinding = Effect.fnUntraced(function* (
  input: Omit<DeviceCredentialBinding, 'deviceId'> & { readonly signer: DeviceKeySigner }
) {
  const deviceId = yield* Effect.fromResult(Bytes.deviceId(input.signer.deviceId));
  const message = yield* Effect.fromResult(deviceCredentialBindingBytes({ ...input, deviceId }));
  return yield* input.signer.signDevice(domain, message);
});

/** Strict ECDSA-P384 verification over the approver's independently trusted context, under the 97-byte device key the caller took from the device's verified key bundle. Changing session, genesis, device or hash invalidates the proof. */
export function verifyDeviceCredentialBinding(
  input: DeviceCredentialBinding,
  signingPublicKey: Uint8Array,
  signature: Uint8Array
): Result.Result<void, ValidationError> {
  return Result.flatMap(deviceCredentialBindingBytes(input), (message) =>
    verifyDeviceSignature(signingPublicKey, domain, message, signature)
  );
}
