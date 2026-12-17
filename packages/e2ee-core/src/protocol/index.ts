/**
 * The pure E2EE protocol: byte types, canonical encodings, signatures, the
 * ledger verifier, epoch-key envelopes and history, and the content format.
 *
 * No I/O, storage or service here; every function is deterministic over its
 * inputs (crypto aside). Workflows in `@lody/e2ee-core` are built on these.
 * Use this entry to interoperate at the byte level: build or inspect records,
 * verify a ledger in another runtime, or write a compatible implementation.
 * The normative description is the whitepaper (`specs/e2ee/whitepaper.md`).
 *
 * @module
 */

// Foundation
/** Validated, copy-owning protocol byte values and their parsers; parsing does not establish authority. */
export * as Bytes from '../internal/foundation/bytes';
/** The frozen, reversible mapping between account IDs and the ledger's 32-byte user IDs. */
export { accountIdFromUserId, accountUserId } from '../internal/foundation/account-user-id';
export {
  ValidationError,
  ContentError,
  type ValidationErrorCode,
} from '../internal/foundation/errors';
export { decodeCbor, encodeCbor, type CborValue } from '../internal/foundation/cbor';
export { verifyContentSignature } from '../internal/foundation/signature';
/** Whether fixed X-Wing HPKE runs in WebAssembly in this isolate (false: unavailable, private-key operations fail closed); for host diagnostics. */
export {
  isWebAssemblyCryptoAvailable,
  xwingHpkeWasmActive,
} from '../internal/crypto/xwing-hpke-wasm';
/** Single-shot X-Wing sealed boxes for arbitrary-length plaintext, WebAssembly only
 * (no JavaScript fallback); used by `rpc-secret` v2 and session-share delivery v2. */
export {
  XWING_SEALED_BOX_SEED_BYTES,
  XWING_SEALED_BOX_PUBLIC_KEY_BYTES,
  XWING_SEALED_BOX_OVERHEAD_BYTES,
  XWingSealedBoxError,
  xwingSealedBoxAvailable,
  generateXWingSealedBoxKey,
  sealXWingSealedBox,
  openXWingSealedBox,
} from '../internal/crypto/xwing-sealed-box';
/** Whether the post-quantum signature-key module runs in this isolate (false: key derivation and signing fail closed); for host diagnostics. */
export { pqSignatureWasmActive } from '../internal/crypto/pq-signature-wasm';
export {
  deriveDeviceKeySet,
  deviceIdOf,
  deviceKeyBundle,
  DEVICE_KEY_BUNDLE_BYTES,
  type DeviceKeyBundle,
  type DeviceKeySet,
} from '../internal/crypto/device-keys';
export { makeDeviceKeySigner, type DeviceKeySigner } from '../internal/crypto/device-signer';

export {
  deviceCredentialBindingBytes,
  signDeviceCredentialBinding,
  verifyDeviceCredentialBinding,
  type DeviceCredentialBinding,
} from '../internal/foundation/device-credential-binding';
export {
  executionIntentBytes,
  signExecutionIntent,
  verifyExecutionIntent,
  type ExecutionIntent,
} from '../internal/foundation/execution-intent';
export {
  FORK_RESOLUTION_DOMAIN,
  encodeForkClaimResolutionBody,
  decodeForkClaimResolution,
  signForkClaimResolution,
  verifyForkClaimResolution,
  type ForkClaimResolutionV1,
  type DecodedForkClaimResolutionV1,
} from '../internal/foundation/fork-resolution';

// Content format and primitives
export {
  encodeDocumentContext,
  encodeContentContext,
  encodeContentHeader,
  contentKeyInfo,
  contentHkdfSalt,
  contentAad,
  contentSigningBytes,
  inspectContentFrame,
  type DocumentScope,
  type ContentScope,
  type ContentPurpose,
  type ContentHeader,
  type ContentMetadata,
} from '../internal/foundation/content-format';
export {
  deriveContentKey,
  disposeContentKey,
  sealContentAead,
  openContentAead,
  type ContentKey,
  type SealedContentAead,
} from '../internal/crypto/content';
export {
  epochHpkeAad,
  sealEpochKeyHpke,
  openEpochKeyHpke,
  HpkePrimitiveError,
  type EpochHpkeContext,
  type SealedEpochHpke,
} from '../internal/crypto/hpke';

// Purpose-specific opaque content primitives; no realtime authority or body profile.
export {
  sealPresenceContent,
  openPresenceContent,
  sealRpcRequestContent,
  openRpcRequestContent,
  sealRpcResponseContent,
  openRpcResponseContent,
  sealNotificationContent,
  openNotificationContent,
} from '../internal/content/realtime';
export {
  encodeNotificationBody,
  decodeNotificationBody,
  notificationBinding,
  notificationScope,
  deriveNotificationKey,
  openNotificationContentWithKey,
  NOTIFICATION_RESOURCE,
  MAX_NOTIFICATION_TITLE_BYTES,
  MAX_NOTIFICATION_BODY_BYTES,
  type NotificationBody,
} from '../internal/content/notification';

// Machine sharing
export {
  verifyMachineSharingGeneration,
  type VerifiedMachineSharingGeneration,
  type MachineSharingAdmission,
} from '../internal/machine-sharing-generation';
export {
  updateMachineSharingState,
  encodeMachineSharingPolicy,
  decodeMachineSharingPolicy,
  machineSharingContentScope,
  machineSharingDigest,
  sealMachineSharingPolicy,
  openMachineSharingPolicy,
  authorizeMachineExecution,
  type MachineSharingBinding,
  type MachineSharingState,
  type MachineSharingChange,
  type MachineSharingPolicy,
  type MachineSharingHead,
  type VerifiedMachineSharingPolicy,
  type MachineExecutionDecision,
} from '../internal/machine-sharing';

// Documents
export {
  sealDocument,
  authenticateDocument,
  openDocument,
  admitDocument,
  deriveDocumentKey,
  disposeDocumentKey,
  scopedDocumentKey,
  importDocumentKey,
  exportDocumentKey,
  type DocumentKey,
} from '../internal/content';

// Ledger
export * from '../internal/ledger/index';
export {
  prepareLedgerRecord,
  signLedgerRecord,
  type PreparedLedgerRecord,
} from '../internal/ledger/signing';
export * from '../internal/ledger/snapshot';
export {
  prepareMemberJoin,
  prepareDeviceAdmission,
  prepareLedgerCommand,
  checkLedgerCommand,
  signGenesisRecord,
  type LedgerCommand,
} from '../internal/ledger/admission';
export { signWriterPrefix, isWriterPrefixDue } from '../internal/submission/checkpoint';
export {
  LedgerFeedError,
  validLedgerOffset,
  frameLedgerRecord,
  frameLedgerAppend,
  parseLedgerAppend,
  prepareLedgerPage,
  prepareLedgerPageEffect,
  type LedgerReadPage,
  type LedgerFeedState,
} from '../internal/ledger/feed-page';

// Epoch keys
export {
  EpochKeyError,
  commitEpochKey,
  sealHistoryPacket,
  openHistoryPacket,
  recoverLedgerHistory,
} from '../internal/keys/history';
export {
  authenticateEpochEnvelope,
  authenticateEpochEnvelopeSignature,
  type EpochEnvelopeContext,
} from '../internal/keys/envelope-auth';
export { prepareEpochEnvelope, openEpochEnvelope } from '../internal/keys/envelope';
export {
  EpochStagingError,
  ownEpochStagedGroup,
  ownEpochStagedGroupKey,
  sameEpochStagedGroup,
  authenticateEpochStagedGroup,
  obsoleteEpochStagedGroup,
  getCommittedEpochStagingKey,
  type EpochStagedGroup,
  type EpochStagedGroupKey,
} from '../internal/keys/staging-core';
export {
  mailboxDigest,
  slotId,
  installationBody,
  INSTALLATION_REPORT_DOMAIN,
  encodeInstallationReport,
  decodeInstallationReport,
  envelopeRouting,
  checkLocalPublication,
  checkInstallationContext,
  authenticateInstallationReport,
  type MailboxSlot,
  type InstallationSource,
  type InstallationContext,
} from '../internal/keys/reports';
export { epochDeliveryId } from '../internal/keys/delivery';

// Account-wide personal device pairing
export {
  PAIRING_STRING_LENGTH,
  PAIRING_URL_PREFIX,
  PAIRING_REQUEST_MAX_LIFETIME_MS,
  PAIRING_CLOCK_SKEW_MS,
  PAIRING_MAX_WORKSPACES,
  PAIRING_MAX_EVIDENCE_BYTES,
  PairingError,
  encodePairingSecret,
  formatPairingString,
  pairingQrPayload,
  parsePairingString,
  derivePairingKeys,
  disposePairingKeys,
  encodePairingRequest,
  encodePairingApproval,
  decodePairingRequest,
  decodePairingApproval,
  pairingRequestDigest,
  pairingRequestTag,
  verifyPairingRequestTag,
  pairingApprovalTag,
  verifyPairingApprovalTag,
  checkPairingRequestLifetime,
  type PairingKeys,
  type PairingRequest,
  type PairingRequestRow,
  type PairingApproval,
  type PairingApprovalRow,
} from '../internal/pairing';

// Recovery
export {
  deriveRecoveryAccessCredential,
  generateRecoveryPackage,
  importRecoveryIdentity,
  parseRecoveryFile,
  wipeRecoveryPackage,
  MIN_RECOVERY_PASSWORD_LENGTH,
  MAX_RECOVERY_PASSWORD_BYTES,
  DEFAULT_PASSWORD_KDF,
  MIN_PASSWORD_KDF,
  MAX_PASSWORD_KDF,
  MAX_VAULT_PASSWORD_GENERATIONS,
  normalizeRecoveryPassword,
  passwordWrapEntryId,
  generateRecoveryVaultId,
  verifiedPasskeyPrf,
  verifiedPasskeyRegistration,
  vaultPrfInput,
  passkeyUserHandle,
  vaultIdFromPasskeyUserHandle,
  disposePrf,
  ownVaultCiphertext,
  vaultCiphertextDigest,
  sameVaultCiphertext,
  RecoveryVaultError,
  type PasswordKdfParams,
  type RecoveryAccessCredential,
  type RecoveryIdentity,
  type RecoveryPasskeyReference,
  type RecoveryPasswordReference,
  type RecoveryPrivatePackage,
  type VerifiedPasskeyPrf,
  type VerifiedPasskeyRegistration,
  type VaultCiphertext,
} from '../internal/recovery';
export {
  authenticateBackwardChain,
  joinAnchorOf,
  resolveAdmissionAnchor,
  verifyCheckpointJoin,
  type CheckpointJoinInput,
  type JoinAnchor,
  type JoinAnchorState,
  type ResolvedAdmissionAnchor,
} from '../internal/ledger/checkpoint-join';
