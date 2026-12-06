import { sha256 } from '@noble/hashes/sha2.js';
import { Effect, Result } from 'effect';
import * as Bytes from '../foundation/bytes';
import {
  bytesEqual,
  decodeEvidenceCbor,
  encodeEvidenceCbor,
  MAX_EVIDENCE_BYTES,
  type CborValue,
} from '../foundation/cbor';
import type { ContentError } from '../foundation/errors';
import type { NativeSignatureError } from '../foundation/signature';
import { verifyCompositeSync } from '../crypto/composite-signature';
import type { DeviceKeyBundle } from '../crypto/device-keys';
import type { DeviceKeySigner } from '../crypto/device-signer';
import { verifyDeviceSignature } from '../crypto/p384';
import { LedgerError } from './errors';
import { encodeMachineId } from './machine-id';
import {
  decodeRecord,
  domain,
  keyBundleCbor,
  kindTag,
  parseKeyBundle,
  type DeviceKind,
  type MemberAdmission,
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

const lift = <A>(result: Result.Result<A, { readonly code: LedgerError['code'] }>) =>
  Result.mapError(result, (error) => new LedgerError({ code: error.code }));
const proofFailure = () => new LedgerError({ code: 'bad-proof' });

function memberBody(fields: MemberEvidenceFields): Result.Result<CborValue, LedgerError> {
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
function deviceBody(fields: DeviceEvidenceFields): Result.Result<CborValue, LedgerError> {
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

function cloudMachineBody(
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

const sign = Effect.fnUntraced(function* (
  signer: DeviceKeySigner,
  evidenceDomain: Uint8Array,
  body: CborValue
) {
  const bodyBytes = yield* Effect.fromResult(lift(encodeEvidenceCbor(body)));
  const deviceSignature = yield* signer.signDevice(evidenceDomain, bodyBytes);
  const controlSignature = yield* signer.signControl(evidenceDomain, bodyBytes);
  const evidence = yield* Effect.fromResult(
    lift(encodeEvidenceCbor([body, deviceSignature, controlSignature]))
  );
  return Object.freeze({ evidence, possessionDigest: possessionDigestOf(evidence) });
});

/**
 * The joining device's tag 1 evidence over its own key bundle. Returns the
 * exact evidence bytes to retain and submit, and the digest the admission
 * record carries.
 */
export const signMemberEvidence = (
  signer: DeviceKeySigner,
  fields: Omit<MemberEvidenceFields, 'keyBundle'>
): Effect.Effect<
  { readonly evidence: Uint8Array; readonly possessionDigest: Bytes.PossessionDigest },
  LedgerError | ContentError
> =>
  Effect.flatMap(
    Effect.fromResult(memberBody({ ...fields, keyBundle: signer.keyBundle })),
    (body) => sign(signer, JOIN_EVIDENCE_DOMAIN, body)
  );

/** The joining device's tag 4 evidence over its own key bundle. */
export const signDeviceEvidence = (
  signer: DeviceKeySigner,
  fields: Omit<DeviceEvidenceFields, 'keyBundle'>
): Effect.Effect<
  { readonly evidence: Uint8Array; readonly possessionDigest: Bytes.PossessionDigest },
  LedgerError | ContentError
> =>
  Effect.flatMap(
    Effect.fromResult(deviceBody({ ...fields, keyBundle: signer.keyBundle })),
    (body) => sign(signer, DEVICE_EVIDENCE_DOMAIN, body)
  );

/** The cloud machine's own tag 14 evidence (`possess-cloud/v1`) over its key bundle. */
export const signCloudMachineEvidence = (
  signer: DeviceKeySigner,
  fields: Omit<CloudMachineEvidenceFields, 'keyBundle'>
): Effect.Effect<
  { readonly evidence: Uint8Array; readonly possessionDigest: Bytes.PossessionDigest },
  LedgerError | ContentError
> =>
  Effect.flatMap(
    Effect.fromResult(cloudMachineBody({ ...fields, keyBundle: signer.keyBundle })),
    (body) => sign(signer, CLOUD_MACHINE_EVIDENCE_DOMAIN, body)
  );

function verify(
  evidence: unknown,
  evidenceDomain: Uint8Array,
  expectedBody: CborValue,
  keyBundle: DeviceKeyBundle,
  digest: Bytes.PossessionDigest
): Result.Result<void, LedgerError | NativeSignatureError> {
  return Result.gen(function* () {
    if (!(evidence instanceof Uint8Array)) return yield* Result.fail(proofFailure());
    if (!possessionDigestOf(evidence).equals(digest)) return yield* Result.fail(proofFailure());
    const root = yield* Result.mapError(decodeEvidenceCbor(evidence), () => proofFailure());
    if (!Array.isArray(root) || root.length !== 3) return yield* Result.fail(proofFailure());
    const bodyBytes = yield* Result.mapError(encodeEvidenceCbor(root[0]!), () => proofFailure());
    const expectedBytes = yield* lift(encodeEvidenceCbor(expectedBody));
    if (!bytesEqual(bodyBytes, expectedBytes)) return yield* Result.fail(proofFailure());
    yield* Result.mapError(
      verifyDeviceSignature(keyBundle.signingPublicKey, evidenceDomain, bodyBytes, root[1]),
      () => proofFailure()
    );
    yield* Result.mapError(
      verifyCompositeSync(keyBundle.controlPublicKey, evidenceDomain, bodyBytes, root[2]),
      (error) => (error._tag === 'NativeSignatureError' ? error : proofFailure())
    );
    return undefined;
  });
}

/**
 * Verifies tag 1 evidence against the admission record's fields and
 * `possessionDigest`: digest, exact body, device signature and composite
 * signature. `bad-proof` on any mismatch; `native-unavailable` gives no verdict.
 */
export function verifyMemberEvidence(
  evidence: unknown,
  expected: MemberEvidenceFields & { readonly possessionDigest: Bytes.PossessionDigest }
): Result.Result<void, LedgerError | NativeSignatureError> {
  return Result.flatMap(memberBody(expected), (body) =>
    verify(evidence, JOIN_EVIDENCE_DOMAIN, body, expected.keyBundle, expected.possessionDigest)
  );
}

/** Verifies tag 4 evidence against the admission record's fields and `possessionDigest`. */
export function verifyDeviceEvidence(
  evidence: unknown,
  expected: DeviceEvidenceFields & { readonly possessionDigest: Bytes.PossessionDigest }
): Result.Result<void, LedgerError | NativeSignatureError> {
  return Result.flatMap(deviceBody(expected), (body) =>
    verify(evidence, DEVICE_EVIDENCE_DOMAIN, body, expected.keyBundle, expected.possessionDigest)
  );
}

/**
 * Verifies tag 14 evidence byte for byte against the workspace genesis and the record's
 * `keyBundle`, `machineId` and `possessionDigest`, plus both signatures. The approving
 * Owner/Admin and the hosted backend both run it before admission.
 */
export function verifyCloudMachineEvidence(
  evidence: unknown,
  expected: CloudMachineEvidenceFields & { readonly possessionDigest: Bytes.PossessionDigest }
): Result.Result<void, LedgerError | NativeSignatureError> {
  return Result.flatMap(cloudMachineBody(expected), (body) =>
    verify(
      evidence,
      CLOUD_MACHINE_EVIDENCE_DOMAIN,
      body,
      expected.keyBundle,
      expected.possessionDigest
    )
  );
}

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
 * Reads the tag 1 admission fields a member's `join-evidence/v1` names and
 * checks both of its signatures against that bundle, for a member key package
 * the approving device received. Self-consistency only: the approver still
 * checks the genesis, request identity and its own permission before admitting.
 */
export function decodeMemberEvidence(evidence: unknown): Result.Result<
  {
    readonly genesis: Bytes.GenesisHash;
    readonly request: MemberAdmission;
  },
  LedgerError | NativeSignatureError
> {
  return Result.gen(function* () {
    if (!(evidence instanceof Uint8Array)) return yield* Result.fail(proofFailure());
    const root = yield* Result.mapError(decodeEvidenceCbor(evidence), () => proofFailure());
    if (!Array.isArray(root) || root.length !== 3) return yield* Result.fail(proofFailure());
    const body = root[0];
    if (!Array.isArray(body) || body.length !== 5) return yield* Result.fail(proofFailure());
    const expiresAt = body[4];
    if (expiresAt !== null && (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)))
      return yield* Result.fail(proofFailure());
    const genesis = yield* Result.mapError(Bytes.genesisHash(body[0]), () => proofFailure());
    const requestId = yield* Result.mapError(Bytes.requestId(body[1]), () => proofFailure());
    const userId = yield* Result.mapError(Bytes.userId(body[2]), () => proofFailure());
    const keyBundle = yield* parseKeyBundle(body[3]!);
    const possessionDigest = possessionDigestOf(evidence);
    const fields = { genesis, requestId, userId, keyBundle, expiresAt };
    yield* verifyMemberEvidence(evidence, { ...fields, possessionDigest });
    return {
      genesis,
      request: Object.freeze({ requestId, userId, keyBundle, expiresAt, possessionDigest }),
    };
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
