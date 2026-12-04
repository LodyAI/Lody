import { z } from 'zod';

/** This route is served exclusively on the same-user local control socket, never a network listener. */
export const LOCAL_E2EE_PAIRING_PATH = '/e2ee/pairing';
const identifier = z.string().min(1).max(128);
/** A machine identifier: 1..256 bytes of well-formed UTF-8, never normalized. */
export const machineId = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => {
    const bytes = new TextEncoder().encode(value);
    return (
      bytes.length <= 256 &&
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) === value
    );
  });
/** Ledger handoff bounds: past either, the desktop omits the handoff and the CLI reads history. */
export const LOCAL_E2EE_LEDGER_HANDOFF_MAX_RECORDS = 2048;
export const LOCAL_E2EE_LEDGER_HANDOFF_MAX_HEX_CHARS = 512 * 1024;
const hex32 = z.string().regex(/^[0-9a-f]{64}$/);
const hex1216 = z.string().regex(/^[0-9a-f]{2432}$/);
const hex16 = z.string().regex(/^[0-9a-f]{32}$/);
const common = {
  machineId,
  accountId: identifier,
  workspaceId: identifier,
  genesisHash: hex32,
  frontendSigningPublicKey: hex32,
};
export const LocalE2eePrepareRequestSchema = z
  .object({
    ...common,
    type: z.literal('prepare'),
    genesisRecordHex: z.string().regex(/^(?:[0-9a-f]{2}){1,8192}$/),
    membershipId: hex16,
    pairingSessionId: hex16,
  })
  .strict();
export const LocalE2eeActivateRequestSchema = z
  .object({
    ...common,
    type: z.literal('activate'),
    pairingSessionId: hex16,
    signingPublicKey: hex32,
    /** Optional untrusted transport of the desktop's verified ledger originals from
     * genesis, with that ledger's own resume position. The CLI verifies them from its
     * pinned genesis exactly like history pages; they never confirm live authority. */
    ledgerRecordsHex: z
      .array(z.string().regex(/^(?:[0-9a-f]{2}){1,8192}$/))
      .min(1)
      .max(LOCAL_E2EE_LEDGER_HANDOFF_MAX_RECORDS)
      .optional(),
    ledgerPosition: z
      .string()
      .min(1)
      .max(1024)
      .regex(/^p1:\S+$/)
      .optional(),
  })
  .strict();
export const LocalE2eePairingRequestSchema = z.discriminatedUnion('type', [
  LocalE2eePrepareRequestSchema,
  LocalE2eeActivateRequestSchema,
]);
export const LocalE2eePrepareResponseSchema = z
  .object({
    ok: z.literal(true),
    type: z.literal('prepare'),
    machineId,
    pairingSessionId: hex16,
    /** The machine's deviceId (formats-v1 §3.2); equals the key bundle the evidence names. */
    deviceId: hex32,
    /** Ed25519 transport key; content and credential bindings still name it until phase 4. */
    signingPublicKey: hex32,
    encryptionPublicKey: hex1216,
    /** Canonical CBOR `possess/v3` evidence (formats-v1 §5.3), at most 16 KiB, as hex. */
    possessionEvidenceHex: z.string().regex(/^(?:[0-9a-f]{2}){1,16384}$/),
    credentialHash: hex32,
    bindingSignature: z.string().regex(/^[0-9a-f]{128}$/),
    protection: z.enum(['os-keystore', 'file']),
  })
  .strict();
/** Exact same-user receipt: this request's unpublished generation was superseded. */
export const LocalE2eePrepareSupersededResponseSchema = z
  .object({
    ok: z.literal(true),
    type: z.literal('prepare-superseded'),
    machineId,
    pairingSessionId: hex16,
  })
  .strict();
export const LocalE2eePrepareReplySchema = z.union([
  LocalE2eePrepareResponseSchema,
  LocalE2eePrepareSupersededResponseSchema,
]);
export type LocalE2eePrepareReply = z.infer<typeof LocalE2eePrepareReplySchema>;
export const LocalE2eeActivateResponseSchema = z
  .object({ ok: z.literal(true), type: z.literal('activate') })
  .strict();
export type LocalE2eePrepareRequest = z.infer<typeof LocalE2eePrepareRequestSchema>;
export type LocalE2eeActivateRequest = z.infer<typeof LocalE2eeActivateRequestSchema>;
export type LocalE2eePairingRequest = z.infer<typeof LocalE2eePairingRequestSchema>;
export type LocalE2eePrepareResponse = z.infer<typeof LocalE2eePrepareResponseSchema>;
export type LocalE2eeActivateResponse = z.infer<typeof LocalE2eeActivateResponseSchema>;

/** Explicit, same-OS-user recovery. This route grants no ledger authority. */
export const LOCAL_E2EE_RESET_PATH = '/e2ee/reset-identity';
export const LocalE2eeResetRequestSchema = z
  .object({
    machineId: identifier,
    accountId: identifier,
    workspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    resetId: z.string().uuid(),
  })
  .strict();
export const LocalE2eeResetResponseSchema = z
  .object({
    ok: z.literal(true),
    resetId: z.string().uuid(),
    archive: z.string().nullable(),
  })
  .strict();
export type LocalE2eeResetRequest = z.infer<typeof LocalE2eeResetRequestSchema>;
export type LocalE2eeResetResponse = z.infer<typeof LocalE2eeResetResponseSchema>;

/** Content-free local recovery failures; raw native/SQLite causes never cross IPC. */
export const LocalE2eeRecoveryFailureSchema = z
  .object({
    ok: z.literal(false),
    error: z.enum([
      'e2ee_permissions',
      'e2ee_identity-lost',
      'e2ee_corrupt',
      'e2ee_conflict',
      'e2ee_unavailable',
      'e2ee_identity-busy',
    ]),
  })
  .strict();

/** Content-free local pairing failures: the recovery codes plus fixed pairing
 * refusals, so the desktop learns the exact reason. Raw causes never cross IPC. */
export const LocalE2eePairingFailureSchema = z
  .object({
    ok: z.literal(false),
    error: z.enum([
      ...LocalE2eeRecoveryFailureSchema.shape.error.options,
      'e2ee_binding_conflict',
      'e2ee_identity_busy',
      'e2ee_account_unavailable',
      'e2ee_device_revoked',
      'e2ee_machine_mismatch',
      'e2ee_invalid_input',
      'e2ee_invalid_response',
      'e2ee_pairing_unavailable',
    ]),
  })
  .strict();

/** formats-v1 §16.2 (`version: 2`): the handoff names the approving device by its
 * deviceId and P-384 key, pins its latest verified checkpoint, and no longer carries the
 * genesis record. Every field is an independent pin the machine checks; none grants
 * ledger authority. */
const p384Key = z.string().regex(/^[0-9a-f]{194}$/);
export const checkpointPosition = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER)
  .refine((position) => position % 129 === 0);
const approverPins = {
  machineId,
  accountId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  workspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  genesisHash: hex32,
  approverDeviceId: hex32,
  approverSigningPublicKey: p384Key,
  checkpointPosition,
  checkpointHash: hex32,
};
/** A checkpoint at position `0` is the genesis itself. */
const genesisCheckpoint = (value: {
  genesisHash: string;
  checkpointPosition: number;
  checkpointHash: string;
}) => value.checkpointPosition !== 0 || value.checkpointHash === value.genesisHash;
export const LocalE2eePrepareRequestV2Schema = z
  .object({
    version: z.literal(2),
    type: z.literal('prepare'),
    ...approverPins,
    membershipId: hex16,
    pairingSessionId: hex16,
  })
  .strict()
  .refine(genesisCheckpoint);
export const LocalE2eeActivateRequestV2Schema = z
  .object({
    version: z.literal(2),
    type: z.literal('activate'),
    ...approverPins,
    pairingSessionId: hex16,
    machineDeviceId: hex32,
  })
  .strict()
  .refine(genesisCheckpoint);
export const LocalE2eePairingRequestV2Schema = z.union([
  LocalE2eePrepareRequestV2Schema,
  LocalE2eeActivateRequestV2Schema,
]);
/** The machine's public material (also `RemoteMachineStatus.material`). Its key bundle is
 * read from the possession evidence, which the approver verifies with the deviceId. */
export const LocalE2eePrepareResponseV2Schema = z
  .object({
    ok: z.literal(true),
    version: z.literal(2),
    type: z.literal('prepare'),
    machineId,
    pairingSessionId: hex16,
    deviceId: hex32,
    /** Canonical CBOR `possess/v3` evidence (formats-v1 §5.3), at most 32,768 hex chars. */
    possessionEvidenceHex: z.string().regex(/^(?:[0-9a-f]{2}){1,16384}$/),
    credentialHash: hex32,
    /** P-384 device credential binding v2 (formats-v1 §15). */
    bindingSignature: z.string().regex(/^[0-9a-f]{192}$/),
    protection: z.enum(['os-keystore', 'file']),
  })
  .strict();
export type LocalE2eePrepareRequestV2 = z.infer<typeof LocalE2eePrepareRequestV2Schema>;
export type LocalE2eeActivateRequestV2 = z.infer<typeof LocalE2eeActivateRequestV2Schema>;
export type LocalE2eePairingRequestV2 = z.infer<typeof LocalE2eePairingRequestV2Schema>;
export type LocalE2eePrepareResponseV2 = z.infer<typeof LocalE2eePrepareResponseV2Schema>;
