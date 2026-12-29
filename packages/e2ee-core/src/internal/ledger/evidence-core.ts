import { sha256 } from '@noble/hashes/sha2.js';
import { Result } from 'effect';
import * as Bytes from '../foundation/bytes';
import { decodeEvidenceCbor, MAX_EVIDENCE_BYTES, type CborValue } from '../foundation/cbor';
import type { DeviceKeyBundle } from '../crypto/device-keys';
import { LedgerError } from './errors';
import { encodeMachineId } from './machine-id';
import {
  decodeRecord,
  domain,
  keyBundleCbor,
  kindTag,
  parseKeyBundle,
  type DeviceKind,
} from './records';

/**
 * Off-ledger possession evidence (formats-v1 §5). The joining device signs the
 * evidence body with both its device P-384 key and its composite control key;
 * admission records carry only `possessionDigest`. Evidence proves possession
 * of the two signing keys and consent to this exact admission, never authority.
 */

/** Domain of member-admission evidence (tag 1). */
export const JOIN_EVIDENCE_DOMAIN = domain('join-evidence/v1');
/** Domain of device-admission evidence (tag 4). */
export const DEVICE_EVIDENCE_DOMAIN = domain('possess/v3');
/** Domain of cloud-machine admission evidence (tag 14). */
export const CLOUD_MACHINE_EVIDENCE_DOMAIN = domain('possess-cloud/v1');
const DIGEST_DOMAIN = domain('possess-evidence/v1');

/** Fields of tag 1 evidence, equal field by field to the admission record. */
export interface MemberEvidenceFields {
  readonly genesis: Bytes.GenesisHash;
  readonly requestId: Bytes.RequestId;
  readonly userId: Bytes.UserId;
  readonly keyBundle: DeviceKeyBundle;
  readonly expiresAt: number | null;
}
/** Fields of tag 4 evidence; `targetMembershipId` is the approving signer's membership. */
export interface DeviceEvidenceFields {
  readonly genesis: Bytes.GenesisHash;
  readonly targetMembershipId: Bytes.MembershipId;
  readonly kind: DeviceKind;
  readonly keyBundle: DeviceKeyBundle;
  /** Required exactly for machines. */
  readonly machineId?: string;
}

/** Fields of tag 14 evidence, equal byte for byte to the workspace and the admission record. */
export interface CloudMachineEvidenceFields {
  readonly genesis: Bytes.GenesisHash;
  readonly keyBundle: DeviceKeyBundle;
  /** Strict UTF-8, 1..256 bytes, never normalized. */
  readonly machineId: string;
}

export const lift = <A>(result: Result.Result<A, { readonly code: LedgerError['code'] }>) =>
  Result.mapError(result, (error) => new LedgerError({ code: error.code }));
export const proofFailure = () => new LedgerError({ code: 'bad-proof' });

export function memberBody(fields: MemberEvidenceFields): Result.Result<CborValue, LedgerError> {
  const expires = fields.expiresAt;
  if (expires !== null && (!Number.isSafeInteger(expires) || expires < 0))
    return Result.fail(new LedgerError({ code: 'canonical' }));
  return Result.succeed([
    fields.genesis.toBytes(),
    fields.requestId.toBytes(),
    fields.userId.toBytes(),
    keyBundleCbor(fields.keyBundle),
    expires,
  ]);
}
export function deviceBody(fields: DeviceEvidenceFields): Result.Result<CborValue, LedgerError> {
  return Result.gen(function* () {
    if (fields.kind !== 'machine' && fields.machineId !== undefined)
      return yield* Result.fail(new LedgerError({ code: 'canonical' }));
    const machine = fields.kind === 'machine' ? [yield* encodeMachineId(fields.machineId)] : [];
    return [
      fields.genesis.toBytes(),
      fields.targetMembershipId.toBytes(),
      kindTag(fields.kind),
      keyBundleCbor(fields.keyBundle),
      ...machine,
    ];
  });
}

export function cloudMachineBody(
  fields: CloudMachineEvidenceFields
): Result.Result<CborValue, LedgerError> {
  return Result.map(encodeMachineId(fields.machineId), (machineId) => [
    fields.genesis.toBytes(),
    keyBundleCbor(fields.keyBundle),
    machineId,
  ]);
}

/** `possessionDigest = SHA-256("lody-e2ee/possess-evidence/v1\0" || evidence)`. */
export const possessionDigestOf = (evidence: Uint8Array): Bytes.PossessionDigest =>
  Result.getOrThrow(
    Bytes.possessionDigest(sha256.create().update(DIGEST_DOMAIN).update(evidence).digest())
  );

/** Decodes the key bundle an evidence body names, for callers that learn keys from evidence. */
export function evidenceKeyBundle(evidence: unknown): Result.Result<DeviceKeyBundle, LedgerError> {
  return Result.gen(function* () {
    const root = yield* Result.mapError(decodeEvidenceCbor(evidence), () => proofFailure());
    if (!Array.isArray(root) || root.length !== 3 || !Array.isArray(root[0]))
      return yield* Result.fail(proofFailure());
    const body = root[0];
    return yield* parseKeyBundle(body[3]!);
  });
}

/**
 * Whether `evidence` may accompany `record` on an append: an admission (tag 1,
 * 4 or 14) requires the exact evidence whose digest is its `possessionDigest`;
 * every other record carries none. This checks the binding only; the writer
 * still verifies the evidence signatures and fields.
 */
export function checkAdmissionEvidence(
  record: Uint8Array,
  evidence: Uint8Array | null
): Result.Result<void, LedgerError> {
  return Result.gen(function* () {
    const decoded = yield* decodeRecord(record);
    const op = decoded.body.type === 'ordinary' ? decoded.body.operation : undefined;
    const digest =
      op?.type === 'admitMember'
        ? op.request.possessionDigest
        : op?.type === 'admitDevice' || op?.type === 'admitCloudMachine'
          ? op.possessionDigest
          : undefined;
    if (!digest) return evidence === null ? undefined : yield* Result.fail(proofFailure());
    if (!(evidence instanceof Uint8Array) || evidence.length > MAX_EVIDENCE_BYTES)
      return yield* Result.fail(proofFailure());
    if (!possessionDigestOf(evidence).equals(digest)) return yield* Result.fail(proofFailure());
    return undefined;
  });
}
