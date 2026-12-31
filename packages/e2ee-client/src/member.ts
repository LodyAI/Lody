import { Effect, Result } from 'effect';
import { z } from 'zod';
import {
  Bytes,
  decodeMemberEvidence,
  encodeCbor,
  hashRecordBytes,
  hasVerifiedTip,
  historicalDeviceIdentity,
  latestVerifiedCheckpoint,
  checkLedgerCommand,
  verifyDeviceControlSignature,
  type CborValue,
  type DeviceKeySigner,
  type LedgerView,
  type MemberAdmission,
} from '@lody/e2ee-core/protocol';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { E2eeMemberKeyPackage, E2eeMemberOffer, E2eeMemberReplies } from '@lody/cloud-api';
import { fromHex, toHex } from './bytes';
import type { PersonalPairingOffer } from './pairing';

/** Member invitations and their key packages, shared by the desktop host and the
 * portable runtime so both decode one public format with the same checks. */

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const bytes = z.string().regex(/^(?:[0-9a-f]{2})+$/);
const ok = Result.getOrThrow;
const fail = (code: string) => Object.assign(new Error(`e2ee_${code}`), { code });

const genesisRecord = bytes.max(16384);
/** Offer fields (formats-v1 §18.1, `version: 2`). `endorser` is the inviter's deviceId.
 * `genesisRecordHex` is outside the signed body and absent from links: a joiner adds it
 * through {@link memberOfferWithGenesis}. */
const offerFields = {
  version: z.literal(2),
  workspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  genesisHash: hash,
  genesisRecordHex: genesisRecord.optional(),
  endorser: hash,
  token: hash,
  mode: z.enum(['email', 'link']),
  expiresAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  checkpointPosition: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .refine((position) => position % 129 === 0),
  checkpointHash: hash,
};
/** Composite control signature (formats-v1 §2.3): 3,405 bytes. */
const signature = z.string().regex(/^[0-9a-f]{6810}$/);
/** An invitation as transported, joined or retained. The endorsement is optional here:
 * invitations and joins retained before offers were signed stay readable, and joining
 * never relies on it. Only `verifyAutomaticMemberAdmission` requires it. */
export const MemberOfferSchema = z
  .object({ ...offerFields, signature: signature.optional() })
  .strict();
/** An endorsed invitation; the only form automatic admission accepts. */
export const SignedMemberOfferSchema = z.object({ ...offerFields, signature }).strict();
/** The independently transferred genesis pins of a retained join. Reopening an accepted
 * workspace depends on these alone, never on the invitation's other fields. */
export const MemberOfferPinsSchema = z.object({
  workspaceId: offerFields.workspaceId,
  genesisHash: hash,
  genesisRecordHex: genesisRecord,
});

/** Object domain of the offer's composite signature (formats-v1 §18.1). */
export const MEMBER_OFFER_CONTEXT = new TextEncoder().encode('lody-e2ee/member-offer/v2\0');
/** Canonical CBOR `MemberOfferBodyV2` (formats-v1 §18.1): the exact message the endorsing
 * device signs under {@link MEMBER_OFFER_CONTEXT}. The genesis record is checked against
 * its hash separately. */
export function memberOfferBody(offer: Omit<E2eeMemberOffer, 'signature'>) {
  return ok(
    encodeCbor([
      fromHex(offer.genesisHash),
      new TextEncoder().encode(offer.workspaceId),
      fromHex(offer.endorser),
      fromHex(offer.token),
      offer.mode === 'email' ? 1 : 2,
      offer.expiresAt,
      offer.checkpointPosition,
      fromHex(offer.checkpointHash),
    ] satisfies CborValue[])
  );
}

/**
 * The link's offer completed with the genesis record from the relay preview, which a join
 * needs for its credential binding and ledger origin. The relay is not trusted for it:
 * the record must be canonical and its record hash must equal the link's `genesisHash`,
 * otherwise this throws `invalid-input` and nothing is joined.
 */
export function memberOfferWithGenesis(
  offer: E2eeMemberOffer,
  genesisRecordHex: string | undefined
): E2eeMemberOffer {
  if (genesisRecordHex === undefined || !genesisRecord.safeParse(genesisRecordHex).success)
    throw fail('invalid-input');
  const recordHash = Result.getOrElse(
    Result.try(() => toHex(hashRecordBytes(fromHex(genesisRecordHex)).toBytes())),
    () => null
  );
  if (recordHash !== offer.genesisHash) throw fail('invalid-input');
  return { ...offer, genesisRecordHex };
}

/**
 * The checkpoint fields an invitation carries: the inviter's latest verified checkpoint
 * (formats-v1 §18.1), so a joining device knows which state the inviter vouched for.
 */
export function memberOfferCheckpoint(view: LedgerView) {
  const checkpoint = ok(latestVerifiedCheckpoint(view));
  return {
    checkpointPosition: checkpoint.position,
    checkpointHash: toHex(checkpoint.hash.toBytes()),
  };
}

/** Endorse a new invitation with this device's composite control key; only the endorser
 * itself signs. */
export const signMemberOffer = Effect.fnUntraced(function* (
  offer: Omit<E2eeMemberOffer, 'signature'>,
  signer: DeviceKeySigner
) {
  if (offer.endorser !== toHex(signer.deviceId)) return yield* Effect.fail(fail('conflict'));
  const signature = yield* signer.signControl(MEMBER_OFFER_CONTEXT, memberOfferBody(offer));
  return { ...offer, signature: toHex(signature) } satisfies E2eeMemberOffer;
});

/**
 * Whether a verified ledger holds the invitation's genesis and, at `checkpointPosition`,
 * the record hash `checkpointHash` the inviter vouched for (formats-v1 §18.1). A joiner
 * accepts downloaded history only when this holds: a valid history that diverges from
 * the inviter's checkpoint is another ledger. A view that does not reach the position,
 * or no longer retains its hash, does not hold it.
 */
export function memberCheckpointHolds(
  view: LedgerView,
  offer: Pick<E2eeMemberOffer, 'genesisHash' | 'checkpointPosition' | 'checkpointHash'>
): boolean {
  const genesis = toHex(view.inspectState().genesis.toBytes());
  if (offer.genesisHash !== genesis) return false;
  if (offer.checkpointPosition === 0) return offer.checkpointHash === genesis;
  if (!/^[0-9a-f]{64}$/.test(offer.checkpointHash) || offer.checkpointPosition >= view.length)
    return false;
  return Result.getOrElse(
    hasVerifiedTip(view, {
      head: ok(Bytes.recordHash(fromHex(offer.checkpointHash))),
      length: offer.checkpointPosition + 1,
    }),
    () => false
  );
}

/**
 * Verify an endorsed invitation against a verified ledger (formats-v1 §18.1): it names this
 * workspace and genesis, its checkpoint is one this view verified (the genesis at `0`), and
 * its composite signature verifies under the control key the ledger admitted for the
 * endorser's deviceId, which must still be current. Grants nothing by itself.
 */
export function verifyMemberOffer(
  view: LedgerView,
  workspaceId: string,
  input: unknown
): Result.Result<z.infer<typeof SignedMemberOfferSchema>, 'invitation-invalid'> {
  const parsed = SignedMemberOfferSchema.safeParse(input);
  if (!parsed.success) return Result.fail('invitation-invalid');
  const offer = parsed.data;
  const genesis = toHex(view.inspectState().genesis.toBytes());
  if (
    offer.workspaceId !== workspaceId ||
    !memberCheckpointHolds(view, offer) ||
    (offer.genesisRecordHex !== undefined &&
      !Result.getOrElse(
        Result.try(
          () => toHex(hashRecordBytes(fromHex(offer.genesisRecordHex!)).toBytes()) === genesis
        ),
        () => false
      )) ||
    Result.isFailure(
      verifyDeviceControlSignature(
        view,
        ok(Bytes.deviceId(fromHex(offer.endorser))),
        MEMBER_OFFER_CONTEXT,
        memberOfferBody(offer),
        fromHex(offer.signature)
      )
    )
  )
    return Result.fail('invitation-invalid');
  return Result.succeed(offer);
}

/** Why an applicant cannot be admitted without an explicit approval. Each is surfaced as
 * its own error code so an administrator can see why a manual approval is needed. */
export type AutomaticAdmissionRefusal =
  /** Unsigned, malformed, not email-mode, another workspace, or a bad signature. */
  | 'invitation-invalid'
  /** The endorser is no longer an Owner/Admin personal device in the verified ledger. */
  | 'invitation-endorser-ineligible'
  | 'invitation-expired'
  /** The signed request is not the one this invitation derives (e.g. an older join). */
  | 'invitation-mismatch'
  /** The invitation's single membership is already admitted. */
  | 'invitation-used';

/**
 * Whether an email applicant may be admitted unattended. Every fact comes from the
 * endorser's signature and the approver's verified ledger, never from relay labels:
 * the offer must be signed by a device that is, in the current verified state, a
 * personal device of an owner or admin; it must be an unexpired email invitation; and
 * the signed join request must carry the request id derived from that token, which the
 * ledger admits at most once. The relay can still substitute keys for a genuine
 * unexpired invitation that has not been used; that limit is documented, not solved here.
 */
export function verifyAutomaticMemberAdmission(input: {
  view: LedgerView;
  workspaceId: string;
  /** The approving device's deviceId, the signer of the admission record. */
  approver: Bytes.DeviceId;
  offer: unknown;
  request: MemberAdmission;
  now: number;
}): Result.Result<void, AutomaticAdmissionRefusal> {
  const verified = verifyMemberOffer(input.view, input.workspaceId, input.offer);
  if (Result.isFailure(verified) || verified.success.mode !== 'email')
    return Result.fail('invitation-invalid');
  const offer = verified.success;
  const state = input.view.inspectState();
  const endorser = Result.getOrUndefined(
    historicalDeviceIdentity(input.view, ok(Bytes.deviceId(fromHex(offer.endorser))))
  );
  const role = endorser && state.members.get(toHex(endorser.memberInstance.toBytes()))?.role;
  if (endorser?.kind !== 'personal' || (role !== 'owner' && role !== 'admin'))
    return Result.fail('invitation-endorser-ineligible');
  const requestId = toHex(input.request.requestId.toBytes());
  if (
    requestId !== emailMemberRequestId(offer.workspaceId, offer.token) ||
    input.request.expiresAt === null ||
    input.request.expiresAt > offer.expiresAt
  )
    return Result.fail('invitation-mismatch');
  // One token derives one membership id; the ledger never admits a membership id twice.
  if (state.members.has(requestId)) return Result.fail('invitation-used');
  if (offer.expiresAt <= input.now) return Result.fail('invitation-expired');
  const prepared = checkLedgerCommand(input.view, input.approver, {
    _tag: 'AdmitMember',
    membershipId: ok(Bytes.membershipId(input.request.requestId.toBytes())),
    request: input.request,
  });
  if (Result.isFailure(prepared))
    return Result.fail(
      prepared.failure.code === 'replay' ? 'invitation-used' : 'invitation-mismatch'
    );
  return Result.succeed(undefined);
}

/** The single request id an email invitation can admit: derived from the token alone, so a
 * second account presenting the same token collides with the first admission. */
export function emailMemberRequestId(workspaceId: string, token: string) {
  return toHex(
    sha256(
      new TextEncoder().encode(`lody-e2ee/member-join-request/email/v1\0${workspaceId}\0${token}`)
    )
  ).slice(0, 32);
}

/** Largest member key package accepted (formats-v1 §18.1). */
const MAX_KEY_PACKAGE_CHARS = 40960;
const packageSchema = z
  .object({
    version: z.literal(2),
    /** Canonical CBOR `join-evidence/v1` evidence (formats-v1 §5.2), at most 16 KiB. */
    evidenceHex: z.string().regex(/^(?:[0-9a-f]{2}){1,16384}$/),
    credentialHash: hash,
    /** Device credential binding v2 (formats-v1 §15): 96-byte P-384 signature under the joiner's device key. */
    bindingSignature: z.string().regex(/^[0-9a-f]{192}$/),
  })
  .strict();

/**
 * Decode a member key package (formats-v1 §18.1, `version: 2`, one JSON object
 * without an outer hex layer). The evidence's two signatures are checked against
 * the bundle it names; the approver still checks genesis, request id and its own
 * permission, and genuine ledger admission decides.
 */
export function decodeMemberKeyPackage(source: string) {
  if (typeof source !== 'string' || source.length > MAX_KEY_PACKAGE_CHARS)
    throw fail('invalid-input');
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(source);
  } catch {
    throw fail('invalid-input');
  }
  const parsed = packageSchema.safeParse(parsedJson);
  if (!parsed.success) throw fail('invalid-input');
  const value = parsed.data;
  const evidence = fromHex(value.evidenceHex);
  const decoded = decodeMemberEvidence(evidence);
  if (Result.isFailure(decoded)) throw fail('invalid-input');
  const { request, genesis } = decoded.success;
  if (request.expiresAt === null) throw fail('invalid-input');
  return { ...value, evidence, genesis, request };
}

/** The member key package a joining device submits; the inverse of decodeMemberKeyPackage. */
export function encodeMemberKeyPackage(input: {
  evidence: Uint8Array;
  credentialHash: string;
  bindingSignature: Uint8Array;
}): string {
  const payload: E2eeMemberKeyPackage = {
    version: 2,
    evidenceHex: toHex(input.evidence),
    credentialHash: input.credentialHash,
    bindingSignature: toHex(input.bindingSignature),
  };
  return JSON.stringify(payload);
}

/** The joining device's identity offer for a member invitation on the portable host.
 * The request id is derived from the workspace and invitation token (email invitations,
 * single-use) or additionally the account (link invitations), so a reopen finds the same
 * identity and its retained request. Core admits the member under
 * `membershipId = requestId`, and the device-credential binding is signed for that id,
 * so both the membership and the pairing session are the request id. The inviter's
 * endorsement key comes from the independently transferred offer, never the relay. */
export function memberPairingOffer(
  accountId: string,
  offer: E2eeMemberOffer
): PersonalPairingOffer {
  const parsed = MemberOfferSchema.parse(offer);
  const requestId =
    parsed.mode === 'email'
      ? emailMemberRequestId(parsed.workspaceId, parsed.token)
      : toHex(
          sha256(
            new TextEncoder().encode(
              `lody-e2ee/member-join-request/v1\0${accountId}\0${parsed.workspaceId}\0${parsed.token}`
            )
          )
        ).slice(0, 32);
  return memberPairingOfferFor(parsed, requestId);
}

/** The identity offer of a join already prepared under `requestId`. A retained join keeps
 * the request id it was signed for, so one prepared before email ids became token-derived
 * stays pending and claimable instead of being re-derived away. */
export function memberPairingOfferFor(
  offer: Pick<E2eeMemberOffer, 'workspaceId' | 'genesisHash' | 'genesisRecordHex' | 'endorser'>,
  requestId: string
): PersonalPairingOffer {
  const parsed = offer;
  // Relay previews omit the genesis record; a join needs the bytes the link carried.
  if (parsed.genesisRecordHex === undefined) throw fail('invalid-input');
  return {
    version: 1,
    workspaceId: parsed.workspaceId,
    genesisHash: parsed.genesisHash,
    genesisRecordHex: parsed.genesisRecordHex,
    endorser: parsed.endorser,
    membershipId: requestId,
    pairingSessionId: requestId,
  };
}

/** Domain separator for out-of-band invitation-link join-request MACs (invitation-trust §2). */
export const MEMBER_JOIN_REQUEST_MAC_DOMAIN = 'lody-e2ee/member-join-request-mac/v1\0';
const SAFETY_NUMBER_DOMAIN = 'lody-e2ee/safety-number/v1\0';
const MEMBER_LINK_SECRET_BYTES = 16;
const MEMBER_LINK_SECRET_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const MEMBER_REQUEST_MAC_PATTERN = /^[0-9a-f]{64}$/;
const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function encodeBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    out += BASE64URL_ALPHABET[a >> 2]!;
    out += BASE64URL_ALPHABET[((a & 0x03) << 4) | (b >> 4)]!;
    if (i + 1 < bytes.length) out += BASE64URL_ALPHABET[((b & 0x0f) << 2) | (c >> 6)]!;
    if (i + 2 < bytes.length) out += BASE64URL_ALPHABET[c & 0x3f]!;
  }
  return out;
}

function decodeBase64Url(value: string): Uint8Array | null {
  if (!MEMBER_LINK_SECRET_PATTERN.test(value)) return null;
  const out = new Uint8Array(MEMBER_LINK_SECRET_BYTES);
  let outOffset = 0;
  for (let i = 0; i < value.length; i += 4) {
    const c0 = BASE64URL_ALPHABET.indexOf(value[i]!);
    const c1 = BASE64URL_ALPHABET.indexOf(value[i + 1]!);
    const c2 = i + 2 < value.length ? BASE64URL_ALPHABET.indexOf(value[i + 2]!) : -1;
    const c3 = i + 3 < value.length ? BASE64URL_ALPHABET.indexOf(value[i + 3]!) : -1;
    if (c0 < 0 || c1 < 0) return null;
    out[outOffset++] = (c0 << 2) | (c1 >> 4);
    if (c2 >= 0) out[outOffset++] = ((c1 & 0x0f) << 4) | (c2 >> 2);
    if (c3 >= 0) out[outOffset++] = ((c2 & 0x03) << 6) | c3;
  }
  if (outOffset !== MEMBER_LINK_SECRET_BYTES) return null;
  return encodeBase64Url(out) === value ? out : null;
}

/** Generate a 128-bit out-of-band link secret (22 unpadded base64url chars) for `#fragment`. */
export function generateMemberLinkSecret(): string {
  return encodeBase64Url(
    globalThis.crypto.getRandomValues(new Uint8Array(MEMBER_LINK_SECRET_BYTES))
  );
}

/** Validate and decode a 128-bit base64url `#fragment` link secret; returns `null` if malformed. */
export function parseMemberLinkSecret(raw: string | null | undefined): Uint8Array | null {
  if (typeof raw !== 'string') return null;
  return decodeBase64Url(raw.trim());
}

function requestMacMessage(input: {
  workspaceId: string;
  genesisHash: string;
  token: string;
  keyPackageHex: string;
}): Uint8Array {
  const encoder = new TextEncoder();
  const domain = encoder.encode(MEMBER_JOIN_REQUEST_MAC_DOMAIN);
  const workspace = encoder.encode(input.workspaceId);
  const genesis = encoder.encode(input.genesisHash);
  const tokenHash = sha256(encoder.encode(input.token));
  const keyPackageHash = sha256(encoder.encode(input.keyPackageHex));
  const total =
    domain.length +
    workspace.length +
    1 +
    genesis.length +
    1 +
    tokenHash.length +
    keyPackageHash.length;
  const message = new Uint8Array(total);
  let offset = 0;
  message.set(domain, offset);
  offset += domain.length;
  message.set(workspace, offset);
  offset += workspace.length;
  message[offset++] = 0;
  message.set(genesis, offset);
  offset += genesis.length;
  message[offset++] = 0;
  message.set(tokenHash, offset);
  offset += tokenHash.length;
  message.set(keyPackageHash, offset);
  return message;
}

/**
 * Compute `HMAC-SHA256(linkSecret, "lody-e2ee/member-join-request-mac/v1\0" || workspaceId || "\0" || genesisHash || "\0" || sha256(token) || sha256(keyPackageHex))`
 * as 64 lowercase hex characters. Throws `e2ee_invalid-input` if `linkSecret` is malformed.
 */
export function computeMemberJoinRequestMac(input: {
  linkSecret: string;
  workspaceId: string;
  genesisHash: string;
  token: string;
  keyPackageHex: string;
}): string {
  const secretBytes = parseMemberLinkSecret(input.linkSecret);
  if (!secretBytes) throw fail('invalid-input');
  return toHex(hmac(sha256, secretBytes, requestMacMessage(input)));
}

/** Constant-time verification of `requestMac` against the creating device's local `linkSecret`. */
export function verifyMemberJoinRequestMac(input: {
  linkSecret: string;
  workspaceId: string;
  genesisHash: string;
  token: string;
  keyPackageHex: string;
  requestMac: string | null | undefined;
}): boolean {
  if (typeof input.requestMac !== 'string' || !MEMBER_REQUEST_MAC_PATTERN.test(input.requestMac)) {
    return false;
  }
  const secretBytes = parseMemberLinkSecret(input.linkSecret);
  if (!secretBytes) return false;
  const expected = hmac(sha256, secretBytes, requestMacMessage(input));
  const actual = fromHex(input.requestMac);
  if (expected.length !== actual.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected[i]! ^ actual[i]!;
  }
  return diff === 0;
}

/** The safety number of a join request: the applicant reads it out to an approver whose
 * device cannot check the request. Every client derives these digits from the package. */
export function memberSafetyNumber(keyPackageHex: string): string {
  const digest = sha256(new TextEncoder().encode(SAFETY_NUMBER_DOMAIN + keyPackageHex));
  const words = new DataView(digest.buffer, digest.byteOffset);
  return Array.from({ length: 6 }, (_, i) =>
    String(words.getUint32(i * 4) % 100_000).padStart(5, '0')
  ).join(' ');
}

/** Whether the relay says that it would not admit this waiting request now: the free plan is
 * full, or a payment is due. */
export const memberAdmissionBlocked = (
  { items, seatPreview }: Pick<E2eeMemberReplies['pending'], 'items' | 'seatPreview'>,
  requestId: string
): boolean =>
  items.some(
    (item) =>
      item.requestId === requestId &&
      item.state === 'pending' &&
      (item.memberLimitReached === true ||
        (seatPreview?.status === 'billed' && seatPreview.paymentAction !== undefined))
  );
