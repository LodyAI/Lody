/**
 * Platform-neutral canonical cloud, account, pairing, governance, and ledger
 * transport contracts mirroring `lody-app-protocol::cloud_commands` (Spec §3.2).
 *
 * Security boundary: DTOs carry only public status metadata and identifiers —
 * never private keys, KEKs, DEKs, raw tokens, passphrases, passwords, pairing
 * strings, verification codes, recovery secrets, signed envelopes, or raw
 * ledger record bytes.
 */

export const CLOUD_CMD_MAX_ID_BYTES = 256 as const;
export const CLOUD_CMD_MAX_REQUEST_ID_BYTES = 128 as const;
export const CLOUD_CMD_MAX_NAME_BYTES = 200 as const;
export const CLOUD_CMD_MAX_SLUG_BYTES = 128 as const;
export const CLOUD_CMD_MAX_LABEL_BYTES = 128 as const;
export const CLOUD_CMD_MAX_GAP_POSITIONS = 64 as const;

export type CanonicalCloudErrorCode =
  | 'unauthorized'
  | 'unconfirmed'
  | 'invalidRequest'
  | 'unsupported'
  | 'budgetTooSmall'
  | 'busy'
  | 'catchingUp'
  | 'stale'
  | 'closed'
  | 'gap'
  | 'cancelled'
  | 'notFound';

export interface CanonicalCloudRpcErrorOptions {
  readonly rpcCode?: number;
  readonly retryable?: boolean;
  readonly cause?: unknown;
}

/**
 * Typed error raised by canonical cloud/E2EE transports carrying the stable
 * camelCase `lody-app-protocol::next::Error` wire code, optional JSON-RPC
 * error code, and whether the rejection is safe to retry automatically.
 */
export class CanonicalCloudRpcError extends Error {
  readonly code: CanonicalCloudErrorCode;
  readonly rpcCode: number | undefined;
  readonly retryable: boolean;

  constructor(
    code: CanonicalCloudErrorCode,
    message?: string,
    options?: CanonicalCloudRpcErrorOptions
  ) {
    super(message ?? code, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'CanonicalCloudRpcError';
    this.code = code;
    this.rpcCode = options?.rpcCode;
    this.retryable = options?.retryable ?? (code === 'busy' || code === 'catchingUp');
  }
}

// ============================================================================
// 1. Account Lifecycle (`auth/*`)
// ============================================================================

export type CanonicalAuthMethod =
  | 'browser'
  | 'emailOtp'
  | 'emailMagicLink'
  | 'passwordReset'
  | 'resendVerification';

export type CanonicalAuthAttemptState =
  | 'pending'
  | 'verificationRequired'
  | 'completed'
  | 'denied'
  | 'throttled'
  | 'unsupported'
  | 'unknown';

export interface CanonicalAuthStartParams {
  readonly attemptId: string;
  readonly method: CanonicalAuthMethod;
  readonly installationId?: string;
  readonly redirectPurpose?: string;
}

export interface CanonicalAuthStartResult {
  readonly attemptId: string;
  readonly state: CanonicalAuthAttemptState;
  readonly nextStep?: string;
}

export type CanonicalAuthRedemptionOutcome = 'notRedeemed' | 'redeemed' | 'unknown';

export interface CanonicalAuthCancelParams {
  readonly attemptId: string;
}

export interface CanonicalAuthCancelResult {
  readonly attemptId: string;
  readonly cancelled: boolean;
  readonly redemptionOutcome: CanonicalAuthRedemptionOutcome;
}

export type CanonicalAccountRecoveryState =
  | 'restoring'
  | 'cacheOnly'
  | 'verified'
  | 'temporarilyUnverifiable'
  | 'confirmedInvalid'
  | 'signedOut';

export interface CanonicalAuthRetryParams {
  readonly attemptId?: string;
  readonly accountGeneration?: number;
}

export interface CanonicalAuthRetryResult {
  readonly accountState: CanonicalAccountRecoveryState;
  readonly cloudState: string;
  readonly directoryState: string;
  readonly verifiedAtMs?: number;
}

export type CanonicalAuthSignOutScope = 'currentAccount' | 'thisDevice';

export type CanonicalRemoteCleanupState =
  | 'completed'
  | 'pending'
  | 'failed'
  | 'notApplicable'
  | 'unknown';

export interface CanonicalAuthSignOutParams {
  readonly expectedAccountGeneration?: number;
  readonly scope?: CanonicalAuthSignOutScope;
}

export interface CanonicalAuthSignOutResult {
  readonly localSignedOut: boolean;
  readonly credentialsCleared: boolean;
  readonly remoteCleanup: CanonicalRemoteCleanupState;
}

// ============================================================================
// 2. Cloud Workspace Lifecycle (`workspace/{select,create,reconnect}`)
// ============================================================================

export type CanonicalWorkspaceAccessKind =
  | 'authorized'
  | 'locked'
  | 'pendingApproval'
  | 'unverified'
  | 'denied'
  | 'revoked'
  | 'localOnly';

export interface CanonicalWorkspaceSelectParams {
  readonly workspaceId: string;
  readonly windowId?: string;
  readonly targetSessionId?: string;
  readonly waitForUnlock?: boolean;
}

export interface CanonicalWorkspaceSelectResult {
  readonly workspaceId: string;
  readonly selected: boolean;
  readonly accessState: CanonicalWorkspaceAccessKind;
  readonly encrypted: boolean;
}

export type CanonicalWorkspaceCreateMode = 'ordinary' | 'encrypted';

export type CanonicalCreationStageState = 'prepared' | 'pending' | 'created' | 'failed' | 'unknown';

export type CanonicalCreationSubStage =
  | 'notApplicable'
  | 'prepared'
  | 'pending'
  | 'completed'
  | 'failed'
  | 'unknown';

export interface CanonicalWorkspaceCreateParams {
  readonly requestId: string;
  readonly name: string;
  readonly slug: string;
  readonly mode: CanonicalWorkspaceCreateMode;
  readonly accountId?: string;
  readonly resume?: boolean;
}

export interface CanonicalWorkspaceCreateResult {
  readonly requestId: string;
  readonly creationState: CanonicalCreationStageState;
  readonly paymentState: CanonicalCreationSubStage;
  readonly deviceSetupState: CanonicalCreationSubStage;
  readonly backupState: CanonicalCreationSubStage;
  readonly workspaceId?: string;
  readonly genesisHash?: string;
}

export type CanonicalReconnectOutcome = 'started' | 'joined' | 'blocked' | 'notApplicable';

export interface CanonicalWorkspaceReconnectParams {
  readonly workspaceId: string;
}

export interface CanonicalWorkspaceReconnectResult {
  readonly workspaceId: string;
  readonly result: CanonicalReconnectOutcome;
  readonly reason?: string;
}

// ============================================================================
// 3. E2EE Pairing, Governance & Ledger
// ============================================================================

export type CanonicalPairingMode = 'showCode' | 'autoRequest' | 'reverseScan';

export interface CanonicalPairingStartParams {
  readonly workspaceId?: string;
  readonly attemptId: string;
  readonly mode?: CanonicalPairingMode;
}

export interface CanonicalPairingStartResult {
  readonly workspaceId?: string;
  readonly attemptId: string;
  readonly state: string;
  readonly expiresAtMs?: number;
}

export type CanonicalAdmissionDecision = 'approve' | 'reject';

export type CanonicalKeyDeliveryState = 'pending' | 'delivered' | 'failed' | 'notApplicable';

export interface CanonicalAdmissionDecideParams {
  readonly workspaceId: string;
  readonly requestId: string;
  readonly deviceId: string;
  readonly observedKeyPackageVersion: string;
  readonly decision: CanonicalAdmissionDecision;
}

export interface CanonicalAdmissionDecideResult {
  readonly workspaceId: string;
  readonly requestId: string;
  readonly decision: CanonicalAdmissionDecision;
  readonly admitted: boolean;
  readonly keyDelivery: CanonicalKeyDeliveryState;
}

export interface CanonicalMachineResolveConflictsParams {
  readonly workspaceId: string;
  readonly targetMachineDeviceIdHex: string;
  readonly conflictSignerDeviceIdHex: string;
  readonly conflictPosition: number;
  readonly localHeadHex: string;
  readonly claimedHeadHex: string;
  readonly requestIdHex?: string;
}

export interface CanonicalMachineResolveConflictsResult {
  readonly workspaceId: string;
  readonly resolved: boolean;
  readonly remainingConflicts: number;
  readonly executionEligible: boolean;
}

export type CanonicalLedgerAuditScope = 'fromGenesis' | 'recentWindow' | 'integrityCheck';

export type CanonicalLedgerAuditStatus = 'complete' | 'inProgress' | 'gapDetected' | 'unavailable';

export interface CanonicalLedgerAuditParams {
  readonly workspaceId: string;
  readonly scope?: CanonicalLedgerAuditScope;
  readonly expectedGenesisHash?: string;
}

export interface CanonicalLedgerAuditResult {
  readonly workspaceId: string;
  readonly status: CanonicalLedgerAuditStatus;
  readonly verifiedPosition?: number;
  readonly recordCount: number;
  readonly hasGaps: boolean;
  readonly gapPositions: readonly number[];
  readonly genesisHash?: string;
}

export type CanonicalLedgerRelationship =
  | 'match'
  | 'newer'
  | 'olderWithProvenPrefix'
  | 'olderWithoutProvenPrefix'
  | 'mismatch'
  | 'unknown';

export interface CanonicalLedgerCompareParams {
  readonly workspaceId: string;
  readonly leftPosition: number;
  readonly rightPosition: number;
  readonly expectedGenesisHash?: string;
}

export interface CanonicalLedgerCompareResult {
  readonly workspaceId: string;
  readonly relationship: CanonicalLedgerRelationship;
  readonly provenPrefixPosition?: number;
  readonly leftPosition: number;
  readonly rightPosition: number;
}

// ============================================================================
// Transport Interface & Registry
// ============================================================================

/**
 * Renderer/client transport exposing all 12 canonical Spec §3.2 cloud & E2EE
 * methods over `lody-app-protocol`.
 */
export interface CanonicalCloudTransport {
  authStart(params: CanonicalAuthStartParams): Promise<CanonicalAuthStartResult>;
  authCancel(params: CanonicalAuthCancelParams): Promise<CanonicalAuthCancelResult>;
  authRetry(params?: CanonicalAuthRetryParams): Promise<CanonicalAuthRetryResult>;
  authSignOut(params?: CanonicalAuthSignOutParams): Promise<CanonicalAuthSignOutResult>;
  workspaceSelect(params: CanonicalWorkspaceSelectParams): Promise<CanonicalWorkspaceSelectResult>;
  workspaceCreate(params: CanonicalWorkspaceCreateParams): Promise<CanonicalWorkspaceCreateResult>;
  workspaceReconnect(
    params: CanonicalWorkspaceReconnectParams
  ): Promise<CanonicalWorkspaceReconnectResult>;
  pairingStart(params: CanonicalPairingStartParams): Promise<CanonicalPairingStartResult>;
  admissionDecide(params: CanonicalAdmissionDecideParams): Promise<CanonicalAdmissionDecideResult>;
  machineResolveConflicts(
    params: CanonicalMachineResolveConflictsParams
  ): Promise<CanonicalMachineResolveConflictsResult>;
  ledgerAudit(params: CanonicalLedgerAuditParams): Promise<CanonicalLedgerAuditResult>;
  ledgerCompare(params: CanonicalLedgerCompareParams): Promise<CanonicalLedgerCompareResult>;
}

/**
 * Returns true when an error explicitly indicates the canonical cloud/E2EE
 * method is unsupported (`'unsupported'`, JSON-RPC `-32601`, or `-32005`
 * without a conflicting `'unconfirmed'` / `'catchingUp'` wire code).
 */
export function isCanonicalCloudUnsupportedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; rpcCode?: unknown; data?: unknown };
  if (candidate.code === 'unsupported') return true;
  if (candidate.code === -32601 || candidate.rpcCode === -32601) return true;
  const dataCode =
    typeof candidate.data === 'object' && candidate.data !== null
      ? (candidate.data as { code?: unknown }).code
      : undefined;
  if (dataCode === 'unsupported') return true;
  if (candidate.code === -32005) {
    return dataCode === undefined || dataCode === 'unsupported';
  }
  if (candidate.rpcCode === -32005) {
    return (
      candidate.code !== 'unconfirmed' &&
      candidate.code !== 'catchingUp' &&
      (dataCode === undefined || dataCode === 'unsupported')
    );
  }
  return false;
}

let canonicalCloudTransport: CanonicalCloudTransport | null = null;

/** Registers (or clears) the active canonical cloud/E2EE renderer transport. */
export function setCanonicalCloudTransport(transport: CanonicalCloudTransport | null): void {
  canonicalCloudTransport = transport;
}

export function getCanonicalCloudTransport(): CanonicalCloudTransport | null {
  return canonicalCloudTransport;
}
