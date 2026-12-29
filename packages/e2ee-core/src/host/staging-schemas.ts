import { Schema } from 'effect';

const Hash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const Hex = (maxBytes: number) =>
  Schema.String.check(Schema.isPattern(new RegExp(`^(?:[0-9a-f]{2}){1,${maxBytes}}$`)));

/**
 * Wire form of an `EpochStagedGroupKey`: which workspace, epoch,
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
 * Wire form of an `EpochStagedGroup`: the signed rotation record and one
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
