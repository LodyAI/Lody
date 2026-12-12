import { Effect } from 'effect';
import { z } from 'zod';
import {
  checkpointPosition,
  machineId,
  LocalE2eePrepareResponseSchema,
  LocalE2eePrepareResponseV2Schema,
} from './e2ee-local-pairing';
import {
  fromHex,
  signDeviceObject,
  toHex,
  verifyDeviceObject,
  type E2eeDeviceObjectSigner,
} from './e2ee-device-signature';
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
/** Normalize a configured deployment or ingress endpoint to a canonical HTTPS origin. */
export function normalizeHttpsOrigin(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' || url.username || url.password) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}
const endpoint = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash
    );
  });
/** @deprecated v1 command; the hosted relay's remaining reader. Clients use
 * {@link RemoteMachineOfferV2Schema}. */
export const RemoteMachineOfferSchema = z
  .object({
    version: z.literal(1),
    accountId: id,
    workspaceId: id,
    genesisHash: hash,
    genesisRecordHex: z.string().regex(/^(?:[0-9a-f]{2}){1,8192}$/),
    membershipId: z.string().regex(/^[0-9a-f]{32}$/),
    frontendSigningPublicKey: hash,
    pairingSessionId: z.string().regex(/^[0-9a-f]{32}$/),
    deploymentUrl: endpoint,
    ingressUrl: endpoint,
    expiresAt: z.number().int().positive().safe(),
    token: hash,
    signature: z.string().regex(/^[0-9a-f]{128}$/),
  })
  .strict();
export type RemoteMachineOffer = z.infer<typeof RemoteMachineOfferSchema>;
/** @deprecated v1 signing bytes, for the hosted relay only. */
export function remoteMachineOfferBytes(offer: Omit<RemoteMachineOffer, 'signature'>) {
  return new TextEncoder().encode(
    JSON.stringify([
      'lody-e2ee-machine-offer-v1',
      offer.accountId,
      offer.workspaceId,
      offer.genesisHash,
      offer.genesisRecordHex,
      offer.membershipId,
      offer.frontendSigningPublicKey,
      offer.pairingSessionId,
      offer.deploymentUrl,
      offer.ingressUrl,
      offer.expiresAt,
      offer.token,
    ])
  );
}
/** @deprecated v1 status; the hosted relay's remaining reader. Clients use
 * {@link RemoteMachineStatusV2Schema}. */
export const RemoteMachineStatusSchema = z
  .object({
    pairingSessionId: z.string().regex(/^[0-9a-f]{32}$/),
    status: z.enum([
      'pending',
      'claimed',
      'admitting',
      'admitted',
      'conflict',
      'cancelled',
      'expired',
      'ready',
    ]),
    expiresAt: z.number().int().positive().safe(),
    material: LocalE2eePrepareResponseSchema.nullable(),
    /** True when the session ended before any admission was reserved. With `conflict`
     * it means another machine claimed the same command first, so it was cancelled. */
    noAdmissionReserved: z.boolean().optional(),
    location: z
      .object({ country: z.string().max(80).nullable(), city: z.string().max(80).nullable() })
      .strict()
      .nullable(),
  })
  .strict();
export type RemoteMachineStatus = z.infer<typeof RemoteMachineStatusSchema>;
/** formats-v1 §5.1: `possessionDigest = SHA-256(domain || evidence)`. */
const POSSESS_EVIDENCE_DOMAIN = new TextEncoder().encode('lody-e2ee/possess-evidence/v1\0');
const hex16 = z.string().regex(/^[0-9a-f]{32}$/);
const deviceSignature = z.string().regex(/^[0-9a-f]{192}$/);
const OFFER_V2_DOMAIN = new TextEncoder().encode('lody-e2ee/machine-offer/v2\0');
const BOOTSTRAP_V2_DOMAIN = new TextEncoder().encode('lody-e2ee/machine-bootstrap/v2\0');
const CLAIM_MAC_V1_DOMAIN = 'lody-e2ee/remote-machine-claim-mac/v1\0';

/**
 * Remote machine pairing command (formats-v1 §16.1, `version: 2`). It carries the genesis
 * hash instead of the genesis record, the approving personal device's deviceId and P-384
 * key, so the machine verifies the command before any network step, and the latest
 * checkpoint that device verified. The command is the machine's independent trust input:
 * a relay reply never replaces its pins.
 */
export const RemoteMachineOfferV2Schema = z
  .object({
    version: z.literal(2),
    accountId: id,
    workspaceId: id,
    genesisHash: hash,
    membershipId: hex16,
    approverDeviceId: hash,
    approverSigningPublicKey: z.string().regex(/^[0-9a-f]{194}$/),
    checkpointPosition,
    checkpointHash: hash,
    pairingSessionId: hex16,
    deploymentUrl: endpoint,
    ingressUrl: endpoint,
    expiresAt: z.number().int().positive().safe(),
    token: hash,
    signature: deviceSignature,
  })
  .strict()
  .refine((offer) => offer.checkpointPosition !== 0 || offer.checkpointHash === offer.genesisHash);
export type RemoteMachineOfferV2 = z.infer<typeof RemoteMachineOfferV2Schema>;

/** The signed encoding after `lody-e2ee/machine-offer/v2\0`: UTF-8 JSON of the ordered fields. */
export function remoteMachineOfferV2Bytes(offer: Omit<RemoteMachineOfferV2, 'signature'>) {
  return new TextEncoder().encode(
    JSON.stringify([
      offer.accountId,
      offer.workspaceId,
      offer.genesisHash,
      offer.membershipId,
      offer.approverDeviceId,
      offer.approverSigningPublicKey,
      offer.checkpointPosition,
      offer.checkpointHash,
      offer.pairingSessionId,
      offer.deploymentUrl,
      offer.ingressUrl,
      offer.expiresAt,
      offer.token,
    ])
  );
}

/** The approving personal device signs the command; it must name that device and its key. */
export const signRemoteMachineOfferV2 = (
  unsigned: Omit<
    RemoteMachineOfferV2,
    'signature' | 'approverDeviceId' | 'approverSigningPublicKey'
  >,
  signer: E2eeDeviceObjectSigner
) =>
  Effect.gen(function* () {
    const fields = {
      ...unsigned,
      approverDeviceId: toHex(signer.deviceId),
      approverSigningPublicKey: toHex(signer.keyBundle.signingPublicKey),
    };
    const signature = yield* signDeviceObject(
      signer,
      OFFER_V2_DOMAIN,
      remoteMachineOfferV2Bytes(fields)
    );
    const offer = RemoteMachineOfferV2Schema.safeParse({ ...fields, signature: toHex(signature) });
    if (!offer.success) return yield* Effect.fail(new Error('e2ee_invalid_input'));
    return offer.data;
  });

/**
 * Parse a command and verify its signature under the approver key it names. This proves
 * only that the named key signed these pins; the machine still requires that the deviceId
 * is a current personal device holding that key in the history it verifies from the
 * genesis, with the pinned checkpoint, before it trusts the command. `null` on any failure.
 */
export const verifyRemoteMachineOfferV2 = (input: unknown) =>
  Effect.gen(function* () {
    const parsed = RemoteMachineOfferV2Schema.safeParse(input);
    if (!parsed.success) return null;
    const { signature, ...fields } = parsed.data;
    const valid = yield* verifyDeviceObject(
      fromHex(fields.approverSigningPublicKey),
      OFFER_V2_DOMAIN,
      remoteMachineOfferV2Bytes(fields),
      fromHex(signature)
    );
    return valid ? parsed.data : null;
  });

export type RemoteMachineCommandV2 = RemoteMachineOfferV2 & {
  readonly claimSecret?: string;
};

export function encodeRemoteMachineCommandPayload(
  offer: RemoteMachineOfferV2,
  claimSecret?: string
): string {
  const payload = claimSecret !== undefined ? { ...offer, claimSecret } : offer;
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export const verifyRemoteMachineCommandV2 = (
  input: unknown
): Effect.Effect<RemoteMachineCommandV2 | null, Error> =>
  Effect.gen(function* () {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const record = input as Record<string, unknown>;
    let claimSecret: string | undefined;
    if ('claimSecret' in record && record.claimSecret !== undefined) {
      const parsedSecret = hash.safeParse(record.claimSecret);
      if (!parsedSecret.success) return null;
      claimSecret = parsedSecret.data;
    }
    const { claimSecret: _secret, ...offerInput } = record;
    const offer = yield* verifyRemoteMachineOfferV2(offerInput);
    if (!offer) return null;
    return (
      claimSecret !== undefined ? { ...offer, claimSecret } : offer
    ) satisfies RemoteMachineCommandV2;
  });

/** A command is signed to expire this long after the approving device creates it, so that
 * device recovers the creation time from its own signed `expiresAt`. */
export const REMOTE_MACHINE_OFFER_LIFETIME_MS = 30 * 60_000;
const REPORTED_MAX_LENGTH = 64;
/** C0, DEL and C1 controls: the relay drops them from what a machine reports. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
/** Bidirectional overrides and isolates, which can make displayed text read backwards. */
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const reportedText = z
  .string()
  .min(1)
  .max(REPORTED_MAX_LENGTH)
  .refine((value) => !CONTROL_CHARACTERS.test(value));
/**
 * Hostname and operating system as the claiming machine describes itself. Sent beside the
 * claim and not covered by claim MAC v1, so the machine chooses them and the relay could
 * alter them: they help a person recognise their own machine and never decide anything.
 */
export const RemoteMachineReportedSchema = z
  .object({ hostname: reportedText.nullable(), os: reportedText.nullable() })
  .strict();
export type RemoteMachineReported = z.infer<typeof RemoteMachineReportedSchema>;
/** Text a peer or the relay chose, made safe to print: no control characters (so no terminal
 * escape sequences) and no bidirectional formatting characters. */
export function removeDisplayControls(value: string): string {
  return value.replace(new RegExp(CONTROL_CHARACTERS.source, 'gu'), '').replace(BIDI_CONTROLS, '');
}
/** Removes control and bidirectional formatting characters and trims to the relay's bound,
 * never splitting a character. `null` when nothing printable remains. */
export function boundRemoteMachineReportedText(value: string | undefined): string | null {
  if (value === undefined) return null;
  let bounded = '';
  for (const character of removeDisplayControls(value).trim()) {
    if (bounded.length + character.length > REPORTED_MAX_LENGTH) break;
    bounded += character;
  }
  bounded = bounded.trim();
  return bounded === '' ? null : bounded;
}
/**
 * Who the command will join, as the Lody service reports it before the machine claims:
 * the email of the account that created the command and the workspace name. The machine
 * asks with the command's own pairing session and one-time token. These names come from
 * the service, not from the signed command, so they only warn a person who was handed
 * someone else's command; they authorize nothing.
 */
export const RemoteMachinePairingDescriptionSchema = z
  .object({
    pairingSessionId: hex16,
    accountEmail: z.string().min(1).max(320).nullable(),
    workspaceName: z.string().min(1).max(200).nullable(),
  })
  .strict();
export type RemoteMachinePairingDescription = z.infer<typeof RemoteMachinePairingDescriptionSchema>;
/** Approximate location of the claiming request, from the edge's own metadata; never an IP. */
export const RemoteMachineLocationV2Schema = z
  .object({
    country: z.string().max(80).nullable(),
    region: z.string().max(80).nullable().optional(),
    city: z.string().max(80).nullable(),
  })
  .strict();

/** `RemoteMachineStatus` carrying v2 machine material and optional out-of-band claim MAC.
 * `location.region` and `reported` reach only callers that sent `includeDetails`. */
export const RemoteMachineStatusV2Schema = RemoteMachineStatusSchema.extend({
  material: LocalE2eePrepareResponseV2Schema.nullable(),
  claimMac: hash.nullable().optional(),
  location: RemoteMachineLocationV2Schema.nullable(),
  reported: RemoteMachineReportedSchema.nullable().optional(),
}).strict();
export type RemoteMachineStatusV2 = z.infer<typeof RemoteMachineStatusV2Schema>;

const sha256Hex = async (bytes: Uint8Array) =>
  toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))));

export async function remoteMachineClaimMacV1(input: {
  readonly claimSecret: string;
  readonly pairingSessionId: string;
  readonly genesisHash: string;
  readonly material: z.infer<typeof LocalE2eePrepareResponseV2Schema>;
}): Promise<string> {
  const secretBytes = fromHex(input.claimSecret);
  const materialDigest = await sha256Hex(
    new TextEncoder().encode(
      JSON.stringify([
        input.material.version,
        input.material.pairingSessionId,
        input.material.machineId,
        input.material.deviceId,
        input.material.possessionEvidenceHex,
        input.material.credentialHash,
        input.material.bindingSignature,
        input.material.protection,
      ])
    )
  );
  const payload = new TextEncoder().encode(
    `${CLAIM_MAC_V1_DOMAIN}${input.pairingSessionId}\0${input.genesisHash}\0${materialDigest}`
  );
  const key = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(secretBytes),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await crypto.subtle.sign('HMAC', key, payload);
  return toHex(new Uint8Array(mac));
}

export async function verifyRemoteMachineClaimMacV1(input: {
  readonly claimSecret: string;
  readonly pairingSessionId: string;
  readonly genesisHash: string;
  readonly material: z.infer<typeof LocalE2eePrepareResponseV2Schema>;
  readonly claimMac: string;
}): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(input.claimSecret) || !/^[0-9a-f]{64}$/.test(input.claimMac))
    return false;
  const expected = await remoteMachineClaimMacV1(input);
  const a = fromHex(expected);
  const b = fromHex(input.claimMac);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/**
 * Machine confirmation summary v2 (formats-v1 §16.1): a display-only SHA-256 fingerprint,
 * eight groups of eight lowercase hex chars, that both screens compute from the command
 * and the machine's public material. It is never signed.
 */
export async function remoteMachineSummaryV2(
  offer: Pick<
    RemoteMachineOfferV2,
    | 'accountId'
    | 'workspaceId'
    | 'genesisHash'
    | 'membershipId'
    | 'approverDeviceId'
    | 'pairingSessionId'
  >,
  material: z.infer<typeof LocalE2eePrepareResponseV2Schema>
) {
  const evidence = fromHex(material.possessionEvidenceHex);
  const digestInput = new Uint8Array(POSSESS_EVIDENCE_DOMAIN.length + evidence.length);
  digestInput.set(POSSESS_EVIDENCE_DOMAIN);
  digestInput.set(evidence, POSSESS_EVIDENCE_DOMAIN.length);
  const summary = await sha256Hex(
    new TextEncoder().encode(
      JSON.stringify([
        'lody-e2ee/machine-summary/v2\0',
        offer.accountId,
        offer.workspaceId,
        offer.genesisHash,
        offer.membershipId,
        offer.approverDeviceId,
        offer.pairingSessionId,
        material.machineId,
        material.deviceId,
        await sha256Hex(digestInput),
        material.credentialHash,
        material.bindingSignature,
        material.protection,
      ])
    )
  );
  return summary.match(/.{8}/g)!.join(' ');
}

/**
 * Machine bootstrap record v2 (formats-v1 §15): the machine's own routing metadata for a
 * workspace, signed by its P-384 device key after it installed the current key. It
 * authenticates the routing; it grants nothing.
 */
export const MachineBootstrapV2DataSchema = z
  .object({
    accountId: id,
    workspaceId: id,
    genesisHash: hash,
    deviceId: hash,
    machineId,
    deploymentUrl: endpoint,
    ingressUrl: endpoint.optional(),
  })
  .strict();
export const MachineBootstrapV2Schema = MachineBootstrapV2DataSchema.extend({
  signature: deviceSignature,
}).strict();
export type MachineBootstrapV2 = z.infer<typeof MachineBootstrapV2Schema>;
/** The signed encoding after `lody-e2ee/machine-bootstrap/v2\0`; `ingressUrl` only when set. */
export function machineBootstrapV2Bytes(value: z.infer<typeof MachineBootstrapV2DataSchema>) {
  return new TextEncoder().encode(
    JSON.stringify([
      value.accountId,
      value.workspaceId,
      value.genesisHash,
      value.deviceId,
      value.machineId,
      value.deploymentUrl,
      ...(value.ingressUrl !== undefined ? [value.ingressUrl] : []),
    ])
  );
}
/** The machine signs its own bootstrap record; `deviceId` is the signer's. */
export const signMachineBootstrapV2 = (
  data: Omit<z.infer<typeof MachineBootstrapV2DataSchema>, 'deviceId'>,
  signer: E2eeDeviceObjectSigner
) =>
  Effect.gen(function* () {
    const parsed = MachineBootstrapV2DataSchema.safeParse({
      ...data,
      deviceId: toHex(signer.deviceId),
    });
    if (!parsed.success) return yield* Effect.fail(new Error('e2ee_invalid_input'));
    const signature = yield* signDeviceObject(
      signer,
      BOOTSTRAP_V2_DOMAIN,
      machineBootstrapV2Bytes(parsed.data)
    );
    return { ...parsed.data, signature: toHex(signature) } satisfies MachineBootstrapV2;
  });
/** Parse a bootstrap record and verify it under the machine's own P-384 device key, which
 * the caller holds for `deviceId`. `null` on any failure. */
export const verifyMachineBootstrapV2 = (input: unknown, signingPublicKey: Uint8Array) =>
  Effect.gen(function* () {
    const parsed = MachineBootstrapV2Schema.safeParse(input);
    if (!parsed.success) return null;
    const { signature, ...data } = parsed.data;
    const valid = yield* verifyDeviceObject(
      signingPublicKey,
      BOOTSTRAP_V2_DOMAIN,
      machineBootstrapV2Bytes(data),
      fromHex(signature)
    );
    return valid ? parsed.data : null;
  });
