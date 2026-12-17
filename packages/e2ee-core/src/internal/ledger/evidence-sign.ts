import { Effect } from 'effect';
import type * as Bytes from '../foundation/bytes';
import { encodeEvidenceCbor, type CborValue } from '../foundation/cbor';
import type { ContentError } from '../foundation/errors';
import type { DeviceKeySigner } from '../crypto/device-signer';
import type { LedgerError } from './errors';
import {
  CLOUD_MACHINE_EVIDENCE_DOMAIN,
  DEVICE_EVIDENCE_DOMAIN,
  JOIN_EVIDENCE_DOMAIN,
  cloudMachineBody,
  deviceBody,
  lift,
  memberBody,
  possessionDigestOf,
  type CloudMachineEvidenceFields,
  type DeviceEvidenceFields,
  type MemberEvidenceFields,
} from './evidence-core';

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
