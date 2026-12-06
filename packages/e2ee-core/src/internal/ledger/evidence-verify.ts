import { Result } from 'effect';
import * as Bytes from '../foundation/bytes';
import {
  bytesEqual,
  decodeEvidenceCbor,
  encodeEvidenceCbor,
  type CborValue,
} from '../foundation/cbor';
import type { NativeSignatureError } from '../foundation/signature';
import { verifyCompositeSync } from '../crypto/composite-signature';
import type { DeviceKeyBundle } from '../crypto/device-keys';
import { verifyDeviceSignature } from '../crypto/p384';
import { LedgerError } from './errors';
import {
  CLOUD_MACHINE_EVIDENCE_DOMAIN,
  DEVICE_EVIDENCE_DOMAIN,
  JOIN_EVIDENCE_DOMAIN,
  cloudMachineBody,
  deviceBody,
  lift,
  memberBody,
  possessionDigestOf,
  proofFailure,
  type CloudMachineEvidenceFields,
  type DeviceEvidenceFields,
  type MemberEvidenceFields,
} from './evidence-core';
import { parseKeyBundle, type MemberAdmission } from './records';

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
