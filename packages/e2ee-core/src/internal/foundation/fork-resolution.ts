import { Effect, Result } from 'effect';
import type { DeviceKeySigner } from '../crypto/device-signer';
import { verifyDeviceSignature } from '../crypto/p384';
import * as Bytes from './bytes';
import { decodeCbor, encodeCbor } from './cbor';
import { ValidationError } from './errors';

/** Domain separator for `ForkClaimResolutionV1` (formats-v1 §15, §15.1). */
export const FORK_RESOLUTION_DOMAIN = 'lody-e2ee/fork-resolution/v1\0';

const domain = new TextEncoder().encode(FORK_RESOLUTION_DOMAIN);
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const MAX_WORKSPACE_ID_BYTES = 128;
const P384_SIGNATURE_BYTES = 96;

/**
 * Signed body of `ForkClaimResolutionV1` (formats-v1 §15, §15.1).
 *
 * Authorizes one halted machine to clear one exact owner-membership fork-claim
 * conflict tuple `(conflictSignerDeviceId, conflictPosition, localHead, claimedHead)`.
 */
export interface ForkClaimResolutionV1 {
  /** Protocol version (always `1`). */
  readonly version: 1;
  /** Target workspace identifier (strict UTF-8, 1..128 bytes). */
  readonly workspaceId: string;
  /** Target workspace genesis hash (32 bytes). */
  readonly genesis: Bytes.GenesisHash;
  /** Halted machine device identifier (32 bytes). */
  readonly targetMachineDeviceId: Bytes.DeviceId;
  /** Active `kind = 0` personal device of the machine owner's membership (32 bytes). */
  readonly resolverDeviceId: Bytes.DeviceId;
  /** Signer device of the conflicting execution intent (32 bytes). */
  readonly conflictSignerDeviceId: Bytes.DeviceId;
  /** Zero-based ledger position where the conflict was observed (`uint`). */
  readonly conflictPosition: number;
  /** Machine's verified local hash at `conflictPosition` (32 bytes). */
  readonly localHead: Bytes.RecordHash;
  /** Conflicting hash claimed by the execution intent (32 bytes). */
  readonly claimedHead: Bytes.RecordHash;
  /** Fresh 16-byte request identifier. */
  readonly requestId: Bytes.RequestId;
}

/** Decoded `ForkClaimResolutionV1` envelope prior to signature verification. */
export interface DecodedForkClaimResolutionV1 {
  /** Parsed body fields. */
  readonly body: ForkClaimResolutionV1;
  /** Canonical CBOR body bytes covered by `signature`. */
  readonly bodyBytes: Uint8Array;
  /** 96-byte low-S ECDSA-P384/SHA-384 device signature. */
  readonly signature: Uint8Array;
}

const canonicalError = () => new ValidationError({ code: 'canonical' });

/**
 * Encode `ForkClaimResolutionV1` body into canonical ledger-subset CBOR
 * (formats-v1 §15): `[1, workspaceIdUtf8(bstr 1..128), genesis(32),
 * targetMachineDeviceId(32), resolverDeviceId(32), conflictSignerDeviceId(32),
 * conflictPosition(uint), localHead(32), claimedHead(32), requestId(16)]`.
 */
export function encodeForkClaimResolutionBody(
  input: Omit<ForkClaimResolutionV1, 'version'> & { readonly version?: 1 }
): Result.Result<Uint8Array, ValidationError> {
  return Result.gen(function* () {
    if (input.version !== undefined && input.version !== 1)
      return yield* Result.fail(canonicalError());
    if (typeof input.workspaceId !== 'string') return yield* Result.fail(canonicalError());
    const workspaceIdUtf8 = utf8Encoder.encode(input.workspaceId);
    if (workspaceIdUtf8.byteLength < 1 || workspaceIdUtf8.byteLength > MAX_WORKSPACE_ID_BYTES)
      return yield* Result.fail(canonicalError());
    if (
      typeof input.conflictPosition !== 'number' ||
      !Number.isSafeInteger(input.conflictPosition) ||
      input.conflictPosition < 0
    )
      return yield* Result.fail(canonicalError());
    const genesis = yield* Bytes.genesisHash(input.genesis?.toBytes());
    const targetMachineDeviceId = yield* Bytes.deviceId(input.targetMachineDeviceId?.toBytes());
    const resolverDeviceId = yield* Bytes.deviceId(input.resolverDeviceId?.toBytes());
    const conflictSignerDeviceId = yield* Bytes.deviceId(input.conflictSignerDeviceId?.toBytes());
    const localHead = yield* Bytes.recordHash(input.localHead?.toBytes());
    const claimedHead = yield* Bytes.recordHash(input.claimedHead?.toBytes());
    const requestId = yield* Bytes.requestId(input.requestId?.toBytes());
    return yield* encodeCbor([
      1,
      workspaceIdUtf8,
      genesis.toBytes(),
      targetMachineDeviceId.toBytes(),
      resolverDeviceId.toBytes(),
      conflictSignerDeviceId.toBytes(),
      input.conflictPosition,
      localHead.toBytes(),
      claimedHead.toBytes(),
      requestId.toBytes(),
    ]);
  });
}

/**
 * Decode a `ForkClaimResolutionV1` CBOR envelope `[bodyBytes, deviceSignature(96)]`
 * without verifying the signature. Callers must verify the signature against an
 * active `kind = 0` personal device of the machine owner's membership on a fresh
 * verified ledger.
 */
export function decodeForkClaimResolution(
  envelopeBytes: Uint8Array
): Result.Result<DecodedForkClaimResolutionV1, ValidationError> {
  return Result.gen(function* () {
    if (!(envelopeBytes instanceof Uint8Array) || envelopeBytes.byteLength === 0)
      return yield* Result.fail(canonicalError());
    const outer = yield* decodeCbor(envelopeBytes);
    if (!Array.isArray(outer) || outer.length !== 2) return yield* Result.fail(canonicalError());
    const [bodyBytes, signature] = outer;
    if (
      !(bodyBytes instanceof Uint8Array) ||
      !(signature instanceof Uint8Array) ||
      signature.byteLength !== P384_SIGNATURE_BYTES
    )
      return yield* Result.fail(canonicalError());
    const fields = yield* decodeCbor(bodyBytes);
    if (!Array.isArray(fields) || fields.length !== 10) return yield* Result.fail(canonicalError());
    const [
      version,
      workspaceIdBytes,
      genesisBytes,
      targetMachineBytes,
      resolverBytes,
      conflictSignerBytes,
      conflictPosition,
      localHeadBytes,
      claimedHeadBytes,
      requestIdBytes,
    ] = fields;
    if (
      version !== 1 ||
      !(workspaceIdBytes instanceof Uint8Array) ||
      workspaceIdBytes.byteLength < 1 ||
      workspaceIdBytes.byteLength > MAX_WORKSPACE_ID_BYTES ||
      !(genesisBytes instanceof Uint8Array) ||
      !(targetMachineBytes instanceof Uint8Array) ||
      !(resolverBytes instanceof Uint8Array) ||
      !(conflictSignerBytes instanceof Uint8Array) ||
      typeof conflictPosition !== 'number' ||
      !Number.isSafeInteger(conflictPosition) ||
      conflictPosition < 0 ||
      !(localHeadBytes instanceof Uint8Array) ||
      !(claimedHeadBytes instanceof Uint8Array) ||
      !(requestIdBytes instanceof Uint8Array)
    )
      return yield* Result.fail(canonicalError());
    let workspaceId: string;
    try {
      workspaceId = utf8Decoder.decode(workspaceIdBytes);
    } catch {
      return yield* Result.fail(canonicalError());
    }
    const genesis = yield* Bytes.genesisHash(genesisBytes);
    const targetMachineDeviceId = yield* Bytes.deviceId(targetMachineBytes);
    const resolverDeviceId = yield* Bytes.deviceId(resolverBytes);
    const conflictSignerDeviceId = yield* Bytes.deviceId(conflictSignerBytes);
    const localHead = yield* Bytes.recordHash(localHeadBytes);
    const claimedHead = yield* Bytes.recordHash(claimedHeadBytes);
    const requestId = yield* Bytes.requestId(requestIdBytes);
    return {
      body: {
        version: 1,
        workspaceId,
        genesis,
        targetMachineDeviceId,
        resolverDeviceId,
        conflictSignerDeviceId,
        conflictPosition,
        localHead,
        claimedHead,
        requestId,
      },
      bodyBytes: new Uint8Array(bodyBytes),
      signature: new Uint8Array(signature),
    };
  });
}

/**
 * Sign one `ForkClaimResolutionV1` envelope with the resolving personal device's
 * P-384 signing key under `lody-e2ee/fork-resolution/v1\0` (formats-v1 §15.1).
 */
export const signForkClaimResolution = Effect.fnUntraced(function* (
  input: Omit<ForkClaimResolutionV1, 'version' | 'resolverDeviceId'> & {
    readonly signer: DeviceKeySigner;
  }
) {
  const resolverDeviceId = yield* Effect.fromResult(Bytes.deviceId(input.signer.deviceId));
  const bodyBytes = yield* Effect.fromResult(
    encodeForkClaimResolutionBody({ ...input, resolverDeviceId })
  );
  const signature = yield* input.signer.signDevice(domain, bodyBytes);
  return yield* Effect.fromResult(encodeCbor([bodyBytes, signature]));
});

/**
 * Decode and strictly verify a `ForkClaimResolutionV1` envelope's low-S ECDSA-P384
 * signature under `resolverSigningPublicKey` (the 97-byte device P-384 key from the
 * verified ledger). Proves authorship only; callers must separately enforce ledger
 * freshness, active `kind = 0` owner-membership eligibility, and exact conflict matching.
 */
export function verifyForkClaimResolution(
  envelopeBytes: Uint8Array,
  resolverSigningPublicKey: Uint8Array
): Result.Result<ForkClaimResolutionV1, ValidationError> {
  return Result.flatMap(decodeForkClaimResolution(envelopeBytes), (decoded) =>
    Result.map(
      verifyDeviceSignature(resolverSigningPublicKey, domain, decoded.bodyBytes, decoded.signature),
      () => decoded.body
    )
  );
}
