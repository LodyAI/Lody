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

/** `RemoteMachineStatus` carrying v2 machine material. */
export const RemoteMachineStatusV2Schema = RemoteMachineStatusSchema.extend({
  material: LocalE2eePrepareResponseV2Schema.nullable(),
}).strict();
export type RemoteMachineStatusV2 = z.infer<typeof RemoteMachineStatusV2Schema>;

const sha256Hex = async (bytes: Uint8Array) =>
  toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))));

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
