import { Brand, Result } from 'effect';
import { Point } from '@noble/ed25519';
import { ValidationError } from './errors';
import { wasmSigningKeyValid } from './ed25519-wasm';
import { keyId } from './identifiers';
import { OwnedBytes } from './owned-bytes';

/** A device's Ed25519 public key (32 bytes); also its device id in hex. */
export type SigningPublicKey = OwnedBytes<'SigningPublicKey'>;
/** A canonical 1216-byte X-Wing (ML-KEM-768 + X25519) public key; shape validation alone does not establish device membership. */
export type EncryptionPublicKey = OwnedBytes<'EncryptionPublicKey'>;
/** A 64-byte Ed25519 signature frame; its length alone proves neither validity nor authority. */
export type Signature = OwnedBytes<'Signature'>;
/** Hash of a workspace's genesis record: the workspace identity every protocol object is bound to. */
export type GenesisHash = OwnedBytes<'GenesisHash'>;
/** The 32-byte hash identifying exact signed ledger-record bytes. */
export type RecordHash = OwnedBytes<'RecordHash'>;
/** A 32-byte epoch-key commitment; validate its binding against a genuine ledger before use. */
export type EpochCommitment = OwnedBytes<'EpochCommitment'>;
export { epochKey, type EpochKey } from './epoch-key';
/** A 16-byte membership identifier scoped by the workspace ledger. */
export type MembershipId = OwnedBytes<'MembershipId'>;
/** A 16-byte admission request identifier; replay rules are enforced by the ledger. */
export type RequestId = OwnedBytes<'RequestId'>;
/** A 16-byte stable envelope delivery identifier, reused for retries of the same original. */
export type DeliveryId = OwnedBytes<'DeliveryId'>;
/** A device's 32-byte deviceId (formats-v1 §3.2): a fingerprint of its key bundle, proving neither possession nor freshness. */
export type DeviceId = OwnedBytes<'DeviceId'>;
/** A 32-byte user identifier encoding an account ID; it does not by itself prove an account or membership. */
export type UserId = OwnedBytes<'UserId'>;
/** A 32-byte device identifier: SHA-256 fingerprint of the device's key bundle (formats-v1 §3.2). It proves neither possession nor authority. */
export type DeviceId = OwnedBytes<'DeviceId'>;
/** A 32-byte digest of off-ledger possession evidence (formats-v1 §5.1); the digest alone proves no possession. */
export type PossessionDigest = OwnedBytes<'PossessionDigest'>;
/** A 32-byte canonical authorization-state digest (formats-v1 §6.3). */
export type StateDigest = OwnedBytes<'StateDigest'>;
/** A 3,405-byte composite control signature frame; its length alone proves neither validity nor authority. */
export type ControlSignature = OwnedBytes<'ControlSignature'>;
/** An unsigned 32-bit integer epoch number; parse with epochNumber before use. */
export type EpochNumber = number & Brand.Brand<'EpochNumber'>;
const epochBrand = Brand.nominal<EpochNumber>();
// Only exact bytes that passed the fixed point checks enter this bounded cache.
// A cache hit proves key shape, never signer authority or signature validity.
// Least recently used eviction: a ledger's frequent signers (its Owner) stay cached
// while thousands of members' keys pass through once.
const SIGNING_KEY_CACHE_LIMIT = 4096;
const validatedSigningKeys = new Set<string>();

function exact<K extends string>(
  kind: K,
  size: number,
  input: unknown
): Result.Result<OwnedBytes<K>, ValidationError> {
  if (!(input instanceof Uint8Array) || input.byteLength !== size) {
    return Result.fail(new ValidationError({ code: 'canonical' }));
  }
  return Result.succeed(new OwnedBytes(kind, input));
}

/** Copy and validate a canonical nonzero prime-subgroup Ed25519 key; returns canonical or invalid-key errors without repairing bytes. */
export function signingPublicKey(input: unknown): Result.Result<SigningPublicKey, ValidationError> {
  return Result.gen(function* () {
    const key = yield* exact('SigningPublicKey', 32, input);
    const bytes = key.toBytes();
    const id = keyId(bytes);
    if (validatedSigningKeys.has(id)) {
      validatedSigningKeys.delete(id);
      validatedSigningKeys.add(id);
      return key;
    }
    const fast = wasmSigningKeyValid(bytes);
    const valid =
      fast === undefined
        ? Result.try({
            try: () => {
              const point = Point.fromBytes(bytes, false);
              return !point.isSmallOrder() && point.isTorsionFree();
            },
            catch: () => new ValidationError({ code: 'invalid-key' }),
          })
        : Result.succeed(fast);
    if (!(yield* valid)) return yield* Result.fail(new ValidationError({ code: 'invalid-key' }));
    if (validatedSigningKeys.size === SIGNING_KEY_CACHE_LIMIT)
      validatedSigningKeys.delete(validatedSigningKeys.values().next().value!);
    validatedSigningKeys.add(id);
    return key;
  });
}

// Complete canonical low-order Montgomery u-coordinates (the other RFC7748
// aliases are excluded by the canonical field encoding check below).
const lowOrderEncryptionKeys = new Set([
  '00'.repeat(32),
  '01' + '00'.repeat(31),
  'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
  '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157',
  'ec' + 'ff'.repeat(30) + '7f',
]);
/** Size in bytes of an X-Wing (ML-KEM-768 + X25519) encryption public key. */
export const ENCRYPTION_PUBLIC_KEY_BYTES = 1216;
const MLKEM768_POLY_BYTES = 1152;
const MLKEM768_PK_BYTES = 1184;
const MLKEM_Q = 3329;
/** Copy a canonical 1216-byte X-Wing key (FIPS 203 ML-KEM-768 modulus check + canonical non-low-order X25519); grants no membership or ownership. */
export function encryptionPublicKey(
  input: unknown
): Result.Result<EncryptionPublicKey, ValidationError> {
  return Result.gen(function* () {
    const key = yield* exact('EncryptionPublicKey', ENCRYPTION_PUBLIC_KEY_BYTES, input);
    const bytes = key.toBytes();
    for (let i = 0; i < MLKEM768_POLY_BYTES; i += 3) {
      const b0 = bytes[i]!;
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      const d0 = b0 | ((b1 & 0x0f) << 8);
      const d1 = (b1 >> 4) | (b2 << 4);
      if (d0 >= MLKEM_Q || d1 >= MLKEM_Q) {
        return yield* Result.fail(new ValidationError({ code: 'invalid-key' }));
      }
    }
    const xBytes = bytes.subarray(MLKEM768_PK_BYTES);
    let coordinate = 0n;
    for (let index = 31; index >= 0; index--)
      coordinate = (coordinate << 8n) | BigInt(xBytes[index]!);
    if (coordinate >= (1n << 255n) - 19n || lowOrderEncryptionKeys.has(keyId(xBytes))) {
      return yield* Result.fail(new ValidationError({ code: 'invalid-key' }));
    }
    return key;
  });
}

/** Copy exactly 64 bytes as a signature; wrong type or length returns canonical, and parsing grants no authority. */
export const signature = (input: unknown) => exact('Signature', 64, input);
/** Copy exactly 32 bytes as a genesis hash; wrong type or length returns canonical, and parsing grants no authority. */
export const genesisHash = (input: unknown) => exact('GenesisHash', 32, input);
/** Copy exactly 32 bytes as a record hash; wrong type or length returns canonical, and parsing grants no authority. */
export const recordHash = (input: unknown) => exact('RecordHash', 32, input);
/** Copy exactly 32 bytes as a epoch commitment; wrong type or length returns canonical, and parsing grants no authority. */
export const epochCommitment = (input: unknown) => exact('EpochCommitment', 32, input);
/** Copy exactly 16 bytes as a membership id; wrong type or length returns canonical, and parsing grants no authority. */
export const membershipId = (input: unknown) => exact('MembershipId', 16, input);
/** Copy exactly 16 bytes as a request id; wrong type or length returns canonical, and parsing grants no authority. */
export const requestId = (input: unknown) => exact('RequestId', 16, input);
/** Copy exactly 16 bytes as a delivery id; wrong type or length returns canonical, and parsing grants no authority. */
export const deliveryId = (input: unknown) => exact('DeliveryId', 16, input);
/** Copy exactly 32 bytes as a deviceId; wrong type or length returns canonical, and parsing grants no authority. */
export const deviceId = (input: unknown) => exact('DeviceId', 32, input);
/** Copy exactly 32 bytes as a user id; wrong type or length returns canonical, and parsing grants no authority. */
export const userId = (input: unknown) => exact('UserId', 32, input);
/** Copy an exact 32-byte device identifier. */
export const deviceId = (input: unknown) => exact('DeviceId', 32, input);
/** Copy an exact 32-byte possession-evidence digest. */
export const possessionDigest = (input: unknown) => exact('PossessionDigest', 32, input);
/** Copy an exact 32-byte authorization-state digest. */
export const stateDigest = (input: unknown) => exact('StateDigest', 32, input);
/** Copy an exact 3,405-byte composite control signature frame. */
export const controlSignature = (input: unknown) => exact('ControlSignature', 3405, input);

/** Accept an integer from 0 through 2^32−1; otherwise return invalid-operation without coercion. */
export function epochNumber(input: unknown): Result.Result<EpochNumber, ValidationError> {
  return typeof input === 'number' &&
    Number.isSafeInteger(input) &&
    input >= 0 &&
    input <= 0xffff_ffff
    ? Result.succeed(epochBrand(input))
    : Result.fail(new ValidationError({ code: 'invalid-operation' }));
}
