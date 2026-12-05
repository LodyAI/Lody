import { Effect, Result, Schema } from 'effect';
import * as Bytes from '../internal/foundation/bytes';
import { keyId } from '../internal/foundation/identifiers';
import { verifyCompositeSync } from '../internal/crypto/composite-signature';
import { deviceIdOf, type DeviceKeyBundle } from '../internal/crypto/device-keys';
import type { DeviceKeySigner } from '../internal/crypto/device-signer';
import { verifyP384Sync } from '../internal/crypto/p384';
import { ContentError, ValidationError } from '../internal/foundation/errors';
import { authenticateEpochEnvelopeSignature } from '../internal/keys/envelope';
import { fromHex } from '../internal/keys/reports';
import {
  EpochStagingError,
  ownEpochStagedGroup,
  ownEpochStagedGroupKey,
  type EpochStagedGroup,
  type EpochStagedGroupKey,
} from '../internal/keys/staging';
import { decodeRecord, RECORD_SIGNATURE_CONTEXT } from '../internal/ledger';

const Hash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const Hex = (maxBytes: number) =>
  Schema.String.check(Schema.isPattern(new RegExp(`^(?:[0-9a-f]{2}){1,${maxBytes}}$`)));

/**
 * Wire form of an {@link EpochStagedGroupKey}: which workspace, epoch,
 * commitment and record a staged group belongs to. All hex is lowercase.
 *
 * @category Staging wire contract
 */
export const EpochStagedGroupKeyDto = Schema.Struct({
  genesis: Hash,
  epoch: Schema.Int,
  commitment: Hash,
  recordHash: Hash,
});
export type EpochStagedGroupKeyDto = typeof EpochStagedGroupKeyDto.Type;

/** Wire form of one staged envelope; `recipient` is the recipient deviceId. @category Staging wire contract */
export const EpochStagedEnvelopeDto = Schema.Struct({ recipient: Hash, frameHex: Hex(2048) });
export type EpochStagedEnvelopeDto = typeof EpochStagedEnvelopeDto.Type;

/**
 * Wire form of an {@link EpochStagedGroup}: the signed rotation record and one
 * envelope per recipient. Opaque encrypted originals, not ledger authority.
 *
 * @category Staging wire contract
 */
export const EpochStagedGroupDto = Schema.Struct({
  ...EpochStagedGroupKeyDto.fields,
  recordHex: Hex(8192),
  envelopes: Schema.Array(EpochStagedEnvelopeDto).check(Schema.isMaxLength(4096)),
});
export type EpochStagedGroupDto = typeof EpochStagedGroupDto.Type;

/**
 * A request's device-possession proof (not an account or ledger authorization):
 * the signer's deviceId and its 96-byte P-384 signature as lowercase hex.
 *
 * @category Staging wire contract
 */
export const EpochStagingRequestProofDto = Schema.Struct({
  signer: Hash,
  signature: Schema.String.check(Schema.isPattern(/^[0-9a-f]{192}$/)),
});
export type EpochStagingRequestProofDto = typeof EpochStagingRequestProofDto.Type;

/** Encode a staged group for the wire. @category Staging wire contract */
export const encodeEpochStagedGroup = (group: EpochStagedGroup): EpochStagedGroupDto => ({
  genesis: group.genesis,
  epoch: group.epoch,
  commitment: group.commitment,
  recordHash: group.recordHash,
  recordHex: keyId(group.record),
  envelopes: group.envelopes.map((row) => ({
    recipient: row.recipient,
    frameHex: keyId(row.frame),
  })),
});

/** Decode and structurally validate a staged group from the wire. @category Staging wire contract */
export const decodeEpochStagedGroup = (
  value: unknown
): Result.Result<EpochStagedGroup, EpochStagingError> =>
  Result.gen(function* () {
    const dto = yield* Result.mapError(
      Schema.decodeUnknownResult(EpochStagedGroupDto)(value),
      () => new EpochStagingError({ code: 'invalid-group' })
    );
    return yield* ownEpochStagedGroup({
      genesis: dto.genesis,
      epoch: dto.epoch,
      commitment: dto.commitment,
      recordHash: dto.recordHash,
      record: fromHex(dto.recordHex),
      envelopes: dto.envelopes.map((row) => ({
        recipient: row.recipient,
        frame: fromHex(row.frameHex),
      })),
    });
  });

/** Decode and structurally validate a staged group key from the wire. @category Staging wire contract */
export const decodeEpochStagedGroupKey = (
  value: unknown
): Result.Result<EpochStagedGroupKey, EpochStagingError> =>
  Result.gen(function* () {
    const dto = yield* Result.mapError(
      Schema.decodeUnknownResult(EpochStagedGroupKeyDto)(value),
      () => new EpochStagingError({ code: 'invalid-group' })
    );
    return yield* ownEpochStagedGroupKey(dto);
  });

/** A stage or delete request a device signs; see {@link epochStagingRequestSigningBytes}. @category Staging wire contract */
export type EpochStagingRequest =
  | {
      readonly operation: 'stage';
      readonly workspaceId: string;
      readonly group: EpochStagedGroupDto;
    }
  | {
      readonly operation: 'delete';
      readonly workspaceId: string;
      readonly key: EpochStagedGroupKeyDto;
      readonly occupied: { readonly epoch: number; readonly commitment: string };
    };

const STAGING_REQUEST_DOMAIN = new TextEncoder().encode('lody-e2ee/epoch-staging-request/v2\0');

/**
 * Exact bytes a device signs to stage or delete a group (formats-v1 §15):
 * `"lody-e2ee/epoch-staging-request/v2\0" || utf8(JSON.stringify(tuple))`.
 * `workspaceId` is the backend's own identifier for the workspace (for Lody
 * Cloud, the workspace id). Fixed tuples avoid property-order and separator
 * aliases; credentials and the signature itself are excluded. Stage binds every
 * original byte, with rows sorted by recipient deviceId.
 *
 * Throws `TypeError` on malformed input.
 *
 * @category Staging wire contract
 */
export function epochStagingRequestSigningBytes(input: EpochStagingRequest): Uint8Array {
  const encoding = epochStagingRequestEncoding(input);
  const out = new Uint8Array(STAGING_REQUEST_DOMAIN.length + encoding.length);
  out.set(STAGING_REQUEST_DOMAIN);
  out.set(encoding, STAGING_REQUEST_DOMAIN.length);
  return out;
}

/**
 * Sign a staging request with the device's P-384 key; the proof names the
 * signer by deviceId. Fails `invalid-operation` on a malformed request.
 *
 * @category Staging wire contract
 */
export const signEpochStagingRequest = (signer: DeviceKeySigner, request: EpochStagingRequest) =>
  Effect.gen(function* () {
    const encoding = yield* Effect.try({
      try: () => epochStagingRequestEncoding(request),
      catch: () => new ValidationError({ code: 'invalid-operation' }),
    });
    const signature = yield* signer.signDevice(STAGING_REQUEST_DOMAIN, encoding);
    return {
      signer: keyId(signer.deviceId),
      signature: keyId(signature),
    } satisfies EpochStagingRequestProofDto;
  });

/**
 * Whether `proof` is `principal`'s device signature of `request`. The host
 * takes `principal` from its verified ledger state; the proof grants nothing else.
 *
 * @category Host rules
 */
export function verifyEpochStagingRequest(input: {
  readonly principal: DeviceKeyBundle;
  readonly request: EpochStagingRequest;
  readonly proof: EpochStagingRequestProofDto;
}): Result.Result<void, ContentError> {
  const unauthorized = () => Result.fail(new ContentError({ code: 'unauthorized' }));
  if (
    !input.proof ||
    typeof input.proof.signer !== 'string' ||
    typeof input.proof.signature !== 'string' ||
    !/^[0-9a-f]{192}$/.test(input.proof.signature) ||
    input.proof.signer !== keyId(deviceIdOf(input.principal))
  )
    return unauthorized();
  let bytes: Uint8Array;
  try {
    bytes = epochStagingRequestSigningBytes(input.request);
  } catch {
    return unauthorized();
  }
  return Result.mapError(
    verifyP384Sync(input.principal.signingPublicKey, bytes, fromHex(input.proof.signature)),
    () => new ContentError({ code: 'unauthorized' })
  );
}

function epochStagingRequestEncoding(input: EpochStagingRequest): Uint8Array {
  const invalid = () => {
    throw new TypeError('invalid epoch staging request');
  };
  const hash = (value: string) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  const hex = (value: string, max: number) =>
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max * 2 &&
    value.length % 2 === 0 &&
    /^[0-9a-f]+$/.test(value);
  if (
    !input ||
    typeof input.workspaceId !== 'string' ||
    !input.workspaceId.length ||
    input.workspaceId.length > 256
  )
    return invalid();
  const key =
    input.operation === 'stage'
      ? input.group
      : input.operation === 'delete'
        ? input.key
        : invalid();
  if (
    !key ||
    !hash(key.genesis) ||
    !hash(key.commitment) ||
    !hash(key.recordHash) ||
    !Number.isInteger(key.epoch) ||
    key.epoch < 1 ||
    key.epoch > 0xffffffff
  )
    return invalid();
  const tuple: unknown[] = [
    input.operation,
    input.workspaceId,
    key.genesis,
    key.epoch,
    key.commitment,
    key.recordHash,
  ];
  if (input.operation === 'stage') {
    const group = input.group;
    if (
      !hex(group.recordHex, 8192) ||
      !Array.isArray(group.envelopes) ||
      group.envelopes.length < 1 ||
      group.envelopes.length > 4096
    )
      return invalid();
    const seen = new Set<string>();
    const rows: [string, string][] = [];
    const count = group.envelopes.length;
    for (let index = 0; index < count; index++) {
      const row = group.envelopes[index];
      if (!row || !hash(row.recipient) || !hex(row.frameHex, 2048) || seen.has(row.recipient))
        return invalid();
      seen.add(row.recipient);
      rows.push([row.recipient, row.frameHex]);
    }
    if (group.envelopes.length !== count) return invalid();
    rows.sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0));
    tuple.push(group.recordHex, rows);
  } else {
    const occupied = input.occupied;
    if (
      !occupied ||
      occupied.epoch !== key.epoch ||
      !hash(occupied.commitment) ||
      occupied.commitment === key.commitment
    )
      return invalid();
    tuple.push(occupied.epoch, occupied.commitment);
  }
  return new TextEncoder().encode(JSON.stringify(tuple));
}

/**
 * The checks a staging backend must apply before storing `group` for the
 * authenticated device `principal`, besides confirming that `principal` is a
 * current device of the workspace: the group is well formed for `genesis`, its
 * record is an ordinary record signed by `principal`, and every envelope is
 * signed by `principal`'s device key for its recipient deviceId. None of this needs the ledger tail;
 * a stored group stays inert until the ledger commits its exact record.
 *
 * @category Host rules
 */
export function checkEpochStageRequest(input: {
  readonly genesis: Bytes.GenesisHash;
  /** The staging device's key bundle, taken from the host's verified ledger state. */
  readonly principal: DeviceKeyBundle;
  readonly group: EpochStagedGroup;
}) {
  return Result.gen(function* () {
    const unauthorized = () => Result.fail(new EpochStagingError({ code: 'invalid-group' }));
    const group = yield* ownEpochStagedGroup(input.group);
    if (group.genesis !== keyId(input.genesis.toBytes())) return yield* unauthorized();
    const record = yield* decodeRecord(group.record);
    const principalId = yield* Bytes.deviceId(deviceIdOf(input.principal));
    if (record.body.type !== 'ordinary' || !record.body.signer.equals(principalId))
      return yield* unauthorized();
    yield* Result.mapError(
      verifyCompositeSync(
        input.principal.controlPublicKey,
        RECORD_SIGNATURE_CONTEXT,
        record.bodyBytes,
        record.signature.toBytes()
      ),
      () => new EpochStagingError({ code: 'invalid-group' })
    );
    const epoch = yield* Bytes.epochNumber(group.epoch);
    for (const row of group.envelopes)
      yield* authenticateEpochEnvelopeSignature(
        {
          genesis: input.genesis,
          epoch,
          sender: principalId,
          recipient: yield* Bytes.deviceId(fromHex(row.recipient)),
        },
        input.principal.signingPublicKey,
        row.frame
      );
    return group;
  });
}
