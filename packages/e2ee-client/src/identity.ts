import { Result } from 'effect';
import { sha256 } from '@noble/hashes/sha2.js';
import { Bytes, decodeCbor, deriveDeviceKeySet, encodeCbor } from '@lody/e2ee-core/protocol';
import type { ClientCustodyBinding } from '@lody/e2ee-core/services';
import { verifyPersonalOffer, type PersonalPairingOffer } from './pairing';
import { toHex } from './bytes';
import { fail } from './errors';

// This is a local credential payload, inside the approved fixed-purpose AES-GCM wrapper.
// Reopening authenticates the independently imported pin rather than trusting a saved label.
const pinDigest = (binding: ClientCustodyBinding, offer: PersonalPairingOffer) => {
  Result.getOrThrow(verifyPersonalOffer(offer));
  if (
    offer.workspaceId !== binding.workspaceId ||
    offer.genesisHash !== toHex(binding.genesis.toBytes()) ||
    !/^[0-9a-f]{64}$/.test(binding.installationId)
  )
    throw fail('scope-mismatch');
  return sha256(
    new TextEncoder().encode(
      JSON.stringify([
        'lody-e2ee/client-credential-pin/v1\0',
        binding.accountId,
        binding.workspaceId,
        toHex(binding.genesis.toBytes()),
        toHex(binding.device.toBytes()),
        binding.installationId,
        offer.genesisRecordHex,
        offer.endorser,
        offer.membershipId,
      ])
    )
  );
};
/** Internal current-only credential payload. Never export through a UI/IPC method. */
export function credentialPacket(
  binding: ClientCustodyBinding,
  offer: PersonalPairingOffer,
  credential: Uint8Array
) {
  return Result.try({
    try: () => {
      if (!(credential instanceof Uint8Array) || credential.length !== 32)
        throw fail('invalid-input');
      return Result.getOrThrow(encodeCbor([1, credential, pinDigest(binding, offer)]));
    },
    catch: (cause) => fail('corrupt', cause),
  });
}
/** Internal owned credential readback; session retries keep the original immutable offer pin. */
export function openCredentialPacket(
  binding: ClientCustodyBinding,
  offer: PersonalPairingOffer,
  packet: Uint8Array
) {
  return Result.try({
    try: () => {
      if (!(packet instanceof Uint8Array) || packet.length > 256) throw fail('corrupt');
      const owned = new Uint8Array(packet);
      let parsed: unknown;
      try {
        parsed = Result.getOrThrow(decodeCbor(owned));
        const expected = pinDigest(binding, offer);
        if (
          !Array.isArray(parsed) ||
          parsed.length !== 3 ||
          parsed[0] !== 1 ||
          !(parsed[1] instanceof Uint8Array) ||
          parsed[1].length !== 32 ||
          !(parsed[2] instanceof Uint8Array) ||
          parsed[2].length !== 32 ||
          !parsed[2].every((byte, index) => byte === expected[index])
        )
          throw fail('conflict');
        return new Uint8Array(parsed[1]);
      } finally {
        owned.fill(0);
        if (Array.isArray(parsed!) && parsed[1] instanceof Uint8Array) parsed[1].fill(0);
      }
    },
    catch: (cause) => fail('corrupt', cause),
  });
}

/**
 * Recomputes a client identity's deviceId (formats-v1 §3.2) from its three seeds:
 * the 32-byte signature seed, the X-Wing seed and the Ed25519 transport seed.
 * The seeds stay caller-owned. Without the signature-key WebAssembly module the
 * identity cannot be created or reopened (`keys-unavailable`); a malformed seed
 * or key is `corrupt`.
 */
export function clientDeviceId(seeds: {
  readonly signatureSeed: Uint8Array;
  readonly encryptionSeed: Uint8Array;
  readonly transportSeed: Uint8Array;
}): Result.Result<Bytes.DeviceId, ReturnType<typeof fail>> {
  const set = deriveDeviceKeySet(seeds);
  if (Result.isFailure(set))
    return Result.fail(
      set.failure._tag === 'NativeSignatureError'
        ? fail('keys-unavailable', set.failure)
        : fail('corrupt', set.failure)
    );
  return Result.mapError(Bytes.deviceId(set.success.deviceId), (cause) => fail('corrupt', cause));
}
