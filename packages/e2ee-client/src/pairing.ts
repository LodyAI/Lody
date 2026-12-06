import { Result } from 'effect';
import { z } from 'zod';
import {
  Bytes,
  deviceIdOf,
  evidenceKeyBundle,
  hashRecordBytes,
  possessionDigestOf,
  verifyDeviceEvidence,
  verifyLedger,
  verifyDeviceCredentialBinding,
  type DeviceKeyBundle,
  type DeviceKind,
} from '@lody/e2ee-core/protocol';
import { toHex, fromHex } from './bytes';

const hex = toHex;
const raw = fromHex;
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const encryptionKeyHex = z.string().regex(/^[0-9a-f]{2432}$/);
const session = z.string().regex(/^[0-9a-f]{32}$/);
const workspace = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const offerFields = {
  version: z.literal(1),
  workspaceId: workspace,
  genesisHash: hash,
  genesisRecordHex: z
    .string()
    .regex(/^(?:[0-9a-f]{2})+$/)
    .max(16384),
  endorser: hash,
  membershipId: session,
  pairingSessionId: session,
  checkpointPosition: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .refine((position) => position % 129 === 0)
    .optional(),
  checkpointHash: hash.optional(),
};
const checkpointPairValid = (offer: {
  readonly checkpointPosition?: number;
  readonly checkpointHash?: string;
}) => (offer.checkpointPosition === undefined) === (offer.checkpointHash === undefined);
export const PersonalPairingOfferSchema = z
  .object(offerFields)
  .strict()
  .refine(checkpointPairValid);
/** Independently transferred by the approving desktop; mailbox data never chooses these pins. */
export type PersonalPairingOffer = z.infer<typeof PersonalPairingOfferSchema>;
/** Canonical CBOR possession evidence (formats-v1 §5), at most 16 KiB, as hex. */
const evidenceHex = z.string().regex(/^(?:[0-9a-f]{2}){1,16384}$/);
const requestSchema = z
  .object({
    ...offerFields,
    deviceId: hash,
    signingPublicKey: hash,
    encryptionPublicKey: encryptionKeyHex,
    credentialHash: hash,
    possessionEvidence: evidenceHex,
    bindingSignature: z.string().regex(/^[0-9a-f]{192}$/),
    protection: z.enum(['os-keystore', 'web-crypto']),
  })
  .strict()
  .refine(checkpointPairValid);
export type PersonalPairingRequest = z.infer<typeof requestSchema>;
const fail = (code: string): Error & { code: string } =>
  Object.assign(new Error(`e2ee_${code}`), { code });
export function decodePersonalRequest(value: string): PersonalPairingRequest {
  if (typeof value !== 'string' || value.length > 131072 || !/^(?:[0-9a-f]{2})+$/.test(value))
    throw fail('invalid-input');
  const parsed = requestSchema.safeParse(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw(value)))
  );
  if (!parsed.success) throw fail('invalid-input');
  return parsed.data;
}

/** Authenticate the independently transferred genesis bytes before preparing any client identity. */
export function verifyPersonalOffer(source: PersonalPairingOffer) {
  return Result.try({
    try: () => {
      const offer = PersonalPairingOfferSchema.parse(source);
      const genesis = Result.getOrThrow(Bytes.genesisHash(raw(offer.genesisHash)));
      const record = raw(offer.genesisRecordHex);
      if (hex(hashRecordBytes(record).toBytes()) !== offer.genesisHash)
        throw fail('invalid-ledger');
      return Result.getOrThrow(
        verifyLedger({
          anchor: genesis,
          records: [record],
          checkpoint: { head: hashRecordBytes(record), length: 1 },
        })
      );
    },
    catch: () => fail('invalid-ledger'),
  });
}
/** A joining device's admission material once its possession evidence verified. */
export interface VerifiedDevicePossession {
  readonly keyBundle: DeviceKeyBundle;
  readonly possessionDigest: Bytes.PossessionDigest;
  /** The exact evidence bytes, retained and submitted with the admission. */
  readonly evidence: Uint8Array;
}
/**
 * Verify `possess/v3` evidence (formats-v1 §5.3) for a tag 4 admission into
 * `membershipId`: both signatures over the exact body, and a key bundle whose
 * deviceId, transport key and encryption key equal the ones the request names.
 * Proves possession of both signing keys and consent to this admission only.
 */
export function verifyDevicePossession(input: {
  readonly genesis: Bytes.GenesisHash;
  readonly membershipId: Bytes.MembershipId;
  readonly kind: DeviceKind;
  readonly machineId?: string;
  readonly evidence: Uint8Array;
  readonly deviceId: Uint8Array;
  readonly transportPublicKey: Uint8Array;
  readonly encryptionPublicKey: Uint8Array;
}): Result.Result<VerifiedDevicePossession, Error & { code: string }> {
  return Result.gen(function* () {
    const evidence = new Uint8Array(input.evidence);
    const keyBundle = yield* Result.mapError(evidenceKeyBundle(evidence), () =>
      fail('invalid-proof')
    );
    if (
      hex(deviceIdOf(keyBundle)) !== hex(input.deviceId) ||
      hex(keyBundle.transportPublicKey) !== hex(input.transportPublicKey) ||
      hex(keyBundle.encryptionPublicKey) !== hex(input.encryptionPublicKey)
    )
      return yield* Result.fail(fail('invalid-proof'));
    const possessionDigest = possessionDigestOf(evidence);
    yield* Result.mapError(
      verifyDeviceEvidence(evidence, {
        genesis: input.genesis,
        targetMembershipId: input.membershipId,
        kind: input.kind,
        keyBundle,
        ...(input.kind === 'machine' ? { machineId: input.machineId } : {}),
        possessionDigest,
      }),
      (error) =>
        error._tag === 'NativeSignatureError' ? fail('keys-unavailable') : fail('invalid-proof')
    );
    return { keyBundle, possessionDigest, evidence };
  });
}
/** Verify exact offer, possession and credential binding. This proves key ownership, not desktop consent or current ledger permission. */
export function verifyPersonalRequest(offer: PersonalPairingOffer, original: string) {
  return Result.gen(function* () {
    yield* verifyPersonalOffer(offer);
    const request = yield* Result.try({
      try: () => decodePersonalRequest(original),
      catch: () => fail('invalid-input'),
    });
    if (
      (Object.keys(offerFields) as Array<keyof PersonalPairingOffer>).some(
        (key) => offer[key] !== request[key]
      )
    )
      return yield* Result.fail(fail('conflict'));
    const genesis = yield* Bytes.genesisHash(raw(offer.genesisHash));
    const signingPublicKey = yield* Bytes.signingPublicKey(raw(request.signingPublicKey));
    const possession = yield* verifyDevicePossession({
      genesis,
      membershipId: yield* Bytes.membershipId(raw(offer.membershipId)),
      kind: 'personal',
      evidence: raw(request.possessionEvidence),
      deviceId: raw(request.deviceId),
      transportPublicKey: signingPublicKey.toBytes(),
      encryptionPublicKey: raw(request.encryptionPublicKey),
    });
    yield* verifyDeviceCredentialBinding(
      {
        genesis,
        pairingSessionId: raw(offer.pairingSessionId),
        deviceId: yield* Bytes.deviceId(raw(request.deviceId)),
        credentialHash: raw(request.credentialHash),
      },
      possession.keyBundle.signingPublicKey,
      raw(request.bindingSignature)
    );
    return request;
  });
}
