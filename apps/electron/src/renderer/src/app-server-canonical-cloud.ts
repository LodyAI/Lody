import {
  JSONRPC_ERROR_CODES,
  METHOD_ADMISSION_DECIDE,
  METHOD_AUTH_CANCEL,
  METHOD_AUTH_RETRY,
  METHOD_AUTH_SIGN_OUT,
  METHOD_AUTH_START,
  METHOD_LEDGER_AUDIT,
  METHOD_LEDGER_COMPARE,
  METHOD_MACHINE_RESOLVE_CONFLICTS,
  METHOD_PAIRING_START,
  METHOD_WORKSPACE_CREATE,
  METHOD_WORKSPACE_RECONNECT,
  METHOD_WORKSPACE_SELECT
} from '@lody/shared/app-server-wire'
import type {
  CanonicalAccountRecoveryState,
  CanonicalAdmissionDecideParams,
  CanonicalAdmissionDecideResult,
  CanonicalAdmissionDecision,
  CanonicalAuthAttemptState,
  CanonicalAuthCancelParams,
  CanonicalAuthCancelResult,
  CanonicalAuthMethod,
  CanonicalAuthRedemptionOutcome,
  CanonicalAuthRetryParams,
  CanonicalAuthRetryResult,
  CanonicalAuthSignOutParams,
  CanonicalAuthSignOutResult,
  CanonicalAuthSignOutScope,
  CanonicalAuthStartParams,
  CanonicalAuthStartResult,
  CanonicalCloudErrorCode,
  CanonicalCloudRpcErrorOptions,
  CanonicalCloudTransport,
  CanonicalCreationStageState,
  CanonicalCreationSubStage,
  CanonicalKeyDeliveryState,
  CanonicalLedgerAuditParams,
  CanonicalLedgerAuditResult,
  CanonicalLedgerAuditScope,
  CanonicalLedgerAuditStatus,
  CanonicalLedgerCompareParams,
  CanonicalLedgerCompareResult,
  CanonicalLedgerRelationship,
  CanonicalMachineResolveConflictsParams,
  CanonicalMachineResolveConflictsResult,
  CanonicalPairingMode,
  CanonicalPairingStartParams,
  CanonicalPairingStartResult,
  CanonicalReconnectOutcome,
  CanonicalRemoteCleanupState,
  CanonicalWorkspaceAccessKind,
  CanonicalWorkspaceCreateMode,
  CanonicalWorkspaceCreateParams,
  CanonicalWorkspaceCreateResult,
  CanonicalWorkspaceReconnectParams,
  CanonicalWorkspaceReconnectResult,
  CanonicalWorkspaceSelectParams,
  CanonicalWorkspaceSelectResult
} from '@lody/components/providers/canonical-cloud-registry'
import {
  BridgePortClosedError,
  BridgeRpcClientError,
  type AppServerBridgeClient
} from './app-server-bridge-client'

// Keep runtime values local because @lody/components/package.json uses .{ts,tsx}
// brace globs that Node ESM cannot resolve during direct strip-types tests.
const CLOUD_CMD_MAX_ID_BYTES = 256
const CLOUD_CMD_MAX_REQUEST_ID_BYTES = 128
const CLOUD_CMD_MAX_NAME_BYTES = 200
const CLOUD_CMD_MAX_SLUG_BYTES = 128
const CLOUD_CMD_MAX_LABEL_BYTES = 128
const CLOUD_CMD_MAX_GAP_POSITIONS = 64

export class CanonicalCloudRpcError extends Error {
  readonly code: CanonicalCloudErrorCode
  readonly rpcCode: number | undefined
  readonly retryable: boolean

  constructor(
    code: CanonicalCloudErrorCode,
    message?: string,
    options?: CanonicalCloudRpcErrorOptions
  ) {
    super(message ?? code, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'CanonicalCloudRpcError'
    this.code = code
    this.rpcCode = options?.rpcCode
    this.retryable = options?.retryable ?? (code === 'busy' || code === 'catchingUp')
  }
}

const textEncoder = new TextEncoder()
// Matches Rust char::is_control for ASCII and Latin-1 control ranges.
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const LOWER_HEX_RE = /^[0-9a-f]+$/

const CANONICAL_ERROR_CODES: ReadonlySet<CanonicalCloudErrorCode> = new Set([
  'unauthorized',
  'unconfirmed',
  'invalidRequest',
  'unsupported',
  'budgetTooSmall',
  'busy',
  'catchingUp',
  'stale',
  'closed',
  'gap',
  'cancelled',
  'notFound'
])

const AUTH_METHODS: ReadonlySet<CanonicalAuthMethod> = new Set([
  'browser',
  'emailOtp',
  'emailMagicLink',
  'passwordReset',
  'resendVerification'
])

const AUTH_ATTEMPT_STATES: ReadonlySet<CanonicalAuthAttemptState> = new Set([
  'pending',
  'verificationRequired',
  'completed',
  'denied',
  'throttled',
  'unsupported',
  'unknown'
])

const AUTH_REDEMPTION_OUTCOMES: ReadonlySet<CanonicalAuthRedemptionOutcome> = new Set([
  'notRedeemed',
  'redeemed',
  'unknown'
])

const ACCOUNT_RECOVERY_STATES: ReadonlySet<CanonicalAccountRecoveryState> = new Set([
  'restoring',
  'cacheOnly',
  'verified',
  'temporarilyUnverifiable',
  'confirmedInvalid',
  'signedOut'
])

const AUTH_SIGN_OUT_SCOPES: ReadonlySet<CanonicalAuthSignOutScope> = new Set([
  'currentAccount',
  'thisDevice'
])

const REMOTE_CLEANUP_STATES: ReadonlySet<CanonicalRemoteCleanupState> = new Set([
  'completed',
  'pending',
  'failed',
  'notApplicable',
  'unknown'
])

const WORKSPACE_ACCESS_KINDS: ReadonlySet<CanonicalWorkspaceAccessKind> = new Set([
  'authorized',
  'locked',
  'pendingApproval',
  'unverified',
  'denied',
  'revoked',
  'localOnly'
])

const WORKSPACE_CREATE_MODES: ReadonlySet<CanonicalWorkspaceCreateMode> = new Set([
  'ordinary',
  'encrypted'
])

const CREATION_STAGE_STATES: ReadonlySet<CanonicalCreationStageState> = new Set([
  'prepared',
  'pending',
  'created',
  'failed',
  'unknown'
])

const CREATION_SUB_STAGES: ReadonlySet<CanonicalCreationSubStage> = new Set([
  'notApplicable',
  'prepared',
  'pending',
  'completed',
  'failed',
  'unknown'
])

const RECONNECT_OUTCOMES: ReadonlySet<CanonicalReconnectOutcome> = new Set([
  'started',
  'joined',
  'blocked',
  'notApplicable'
])

const PAIRING_MODES: ReadonlySet<CanonicalPairingMode> = new Set([
  'showCode',
  'autoRequest',
  'reverseScan'
])

const ADMISSION_DECISIONS: ReadonlySet<CanonicalAdmissionDecision> = new Set(['approve', 'reject'])

const KEY_DELIVERY_STATES: ReadonlySet<CanonicalKeyDeliveryState> = new Set([
  'pending',
  'delivered',
  'failed',
  'notApplicable'
])

const LEDGER_AUDIT_SCOPES: ReadonlySet<CanonicalLedgerAuditScope> = new Set([
  'fromGenesis',
  'recentWindow',
  'integrityCheck'
])

const LEDGER_AUDIT_STATUSES: ReadonlySet<CanonicalLedgerAuditStatus> = new Set([
  'complete',
  'inProgress',
  'gapDetected',
  'unavailable'
])

const LEDGER_RELATIONSHIPS: ReadonlySet<CanonicalLedgerRelationship> = new Set([
  'match',
  'newer',
  'olderWithProvenPrefix',
  'olderWithoutProvenPrefix',
  'mismatch',
  'unknown'
])

const FORBIDDEN_SECRET_KEYS: ReadonlySet<string> = new Set([
  'genesisRecordHex',
  'stateHex',
  'recordsHex',
  'pairingString',
  'token',
  'accessToken',
  'refreshToken',
  'idToken',
  'password',
  'passphrase',
  'kek',
  'dek',
  'privateKey',
  'secret',
  'verificationCode',
  'recoverySecret',
  'credential',
  'deviceCredentialHash',
  'signedEnvelope',
  'signature'
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength
}

function invalidRequest(message: string): CanonicalCloudRpcError {
  return new CanonicalCloudRpcError('invalidRequest', message, {
    rpcCode: JSONRPC_ERROR_CODES.INVALID_PARAMS,
    retryable: false
  })
}

function unconfirmedReply(message: string): CanonicalCloudRpcError {
  return new CanonicalCloudRpcError('unconfirmed', message, {
    rpcCode: JSONRPC_ERROR_CODES.UNAVAILABLE,
    retryable: false
  })
}

function assertValidId(value: unknown, maxBytes: number, field: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.trim() !== value ||
    utf8ByteLength(value) > maxBytes ||
    CONTROL_CHAR_RE.test(value)
  ) {
    throw invalidRequest(`Invalid ${field}`)
  }
  return value
}

function assertOptionalId(value: unknown, maxBytes: number, field: string): string | undefined {
  if (value === undefined) return undefined
  return assertValidId(value, maxBytes, field)
}

function assertNonEmptyText(value: unknown, maxBytes: number, field: string): string {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    utf8ByteLength(value) > maxBytes ||
    CONTROL_CHAR_RE.test(value)
  ) {
    throw invalidRequest(`Invalid ${field}`)
  }
  return value
}

function assertOptionalText(value: unknown, maxBytes: number, field: string): string | undefined {
  if (value === undefined) return undefined
  return assertNonEmptyText(value, maxBytes, field)
}

function assertSlug(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > CLOUD_CMD_MAX_SLUG_BYTES ||
    !SLUG_RE.test(value)
  ) {
    throw invalidRequest(`Invalid ${field}`)
  }
  return value
}

function assertLowerHexLen(value: unknown, expectedLen: number, field: string): string {
  if (typeof value !== 'string' || value.length !== expectedLen || !LOWER_HEX_RE.test(value)) {
    throw invalidRequest(`Invalid ${field}`)
  }
  return value
}

function assertOptionalLowerHexLen(
  value: unknown,
  expectedLen: number,
  field: string
): string | undefined {
  if (value === undefined) return undefined
  return assertLowerHexLen(value, expectedLen, field)
}

function assertNonNegativeSafeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidRequest(`Invalid ${field}`)
  }
  return value
}

function assertOptionalNonNegativeSafeInt(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined
  return assertNonNegativeSafeInt(value, field)
}

function assertOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    throw invalidRequest(`Invalid ${field}`)
  }
  return value
}

function assertEnum<T extends string>(value: unknown, allowed: ReadonlySet<T>, field: string): T {
  if (typeof value !== 'string' || !allowed.has(value as T)) {
    throw invalidRequest(`Invalid ${field}`)
  }
  return value as T
}

function assertOptionalEnum<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
  field: string
): T | undefined {
  if (value === undefined) return undefined
  return assertEnum(value, allowed, field)
}

function assertReplyObject(raw: unknown, method: string): Record<string, unknown> {
  if (!isPlainRecord(raw)) {
    throw unconfirmedReply(`Malformed response for '${method}'`)
  }
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_SECRET_KEYS.has(key)) {
      throw unconfirmedReply(`Forbidden secret field '${key}' in response for '${method}'`)
    }
  }
  return raw
}

function requireReplyString(obj: Record<string, unknown>, field: string, method: string): string {
  const value = obj[field]
  if (typeof value !== 'string' || value.length === 0 || CONTROL_CHAR_RE.test(value)) {
    throw unconfirmedReply(`Invalid '${field}' in response for '${method}'`)
  }
  return value
}

function optionalReplyString(
  obj: Record<string, unknown>,
  field: string,
  method: string
): string | undefined {
  const value = obj[field]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0 || CONTROL_CHAR_RE.test(value)) {
    throw unconfirmedReply(`Invalid '${field}' in response for '${method}'`)
  }
  return value
}

function requireReplyBoolean(obj: Record<string, unknown>, field: string, method: string): boolean {
  const value = obj[field]
  if (typeof value !== 'boolean') {
    throw unconfirmedReply(`Invalid '${field}' in response for '${method}'`)
  }
  return value
}

function requireReplyEnum<T extends string>(
  obj: Record<string, unknown>,
  field: string,
  allowed: ReadonlySet<T>,
  method: string
): T {
  const value = obj[field]
  if (typeof value !== 'string' || !allowed.has(value as T)) {
    throw unconfirmedReply(`Invalid '${field}' in response for '${method}'`)
  }
  return value as T
}

function requireReplyNonNegInt(
  obj: Record<string, unknown>,
  field: string,
  method: string,
  max?: number
): number {
  const value = obj[field]
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    (max !== undefined && value > max)
  ) {
    throw unconfirmedReply(`Invalid '${field}' in response for '${method}'`)
  }
  return value
}

function optionalReplyNonNegInt(
  obj: Record<string, unknown>,
  field: string,
  method: string
): number | undefined {
  const value = obj[field]
  if (value === undefined) return undefined
  return requireReplyNonNegInt(obj, field, method)
}

function optionalReplyLowerHex(
  obj: Record<string, unknown>,
  field: string,
  expectedLen: number,
  method: string
): string | undefined {
  const value = obj[field]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length !== expectedLen || !LOWER_HEX_RE.test(value)) {
    throw unconfirmedReply(`Invalid '${field}' in response for '${method}'`)
  }
  return value
}

function requireReplyGapPositions(obj: Record<string, unknown>, method: string): readonly number[] {
  const value = obj.gapPositions
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > CLOUD_CMD_MAX_GAP_POSITIONS) {
    throw unconfirmedReply(`Invalid 'gapPositions' in response for '${method}'`)
  }
  const positions: number[] = []
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0) {
      throw unconfirmedReply(`Invalid 'gapPositions' entry in response for '${method}'`)
    }
    positions.push(item)
  }
  return positions
}

function mapRpcCodeToCloudCode(rpcCode: number): CanonicalCloudErrorCode {
  switch (rpcCode) {
    case JSONRPC_ERROR_CODES.BUSY:
      return 'busy'
    case JSONRPC_ERROR_CODES.FORBIDDEN:
    case JSONRPC_ERROR_CODES.UNAUTHORIZED:
      return 'unauthorized'
    case JSONRPC_ERROR_CODES.TIMEOUT:
    case JSONRPC_ERROR_CODES.UNAVAILABLE:
      return 'unconfirmed'
    case JSONRPC_ERROR_CODES.CONFLICT:
      return 'stale'
    case JSONRPC_ERROR_CODES.PAYLOAD_TOO_LARGE:
      return 'budgetTooSmall'
    case JSONRPC_ERROR_CODES.NOT_FOUND:
      return 'notFound'
    case JSONRPC_ERROR_CODES.CANCELLED:
      return 'cancelled'
    case JSONRPC_ERROR_CODES.METHOD_NOT_FOUND:
      return 'unsupported'
    case JSONRPC_ERROR_CODES.INVALID_PARAMS:
    case JSONRPC_ERROR_CODES.INVALID_REQUEST:
      return 'invalidRequest'
    default:
      return 'unconfirmed'
  }
}

function toCloudRpcError(reason: unknown): CanonicalCloudRpcError {
  if (reason instanceof CanonicalCloudRpcError) {
    return reason
  }
  if (reason instanceof BridgePortClosedError) {
    return new CanonicalCloudRpcError('closed', reason.message, {
      retryable: false,
      cause: reason
    })
  }
  const rpcRecord =
    reason instanceof BridgeRpcClientError
      ? { code: reason.code, message: reason.message, data: reason.data }
      : isPlainRecord(reason) && typeof reason.code === 'number'
        ? { code: reason.code, message: reason.message, data: reason.data }
        : null
  if (rpcRecord !== null) {
    const rpcCode = rpcRecord.code
    const message =
      typeof rpcRecord.message === 'string' && rpcRecord.message.length > 0
        ? rpcRecord.message
        : String(rpcCode)
    const data = isPlainRecord(rpcRecord.data) ? rpcRecord.data : undefined
    const dataCode = data && typeof data.code === 'string' ? data.code : undefined
    const code =
      dataCode !== undefined && CANONICAL_ERROR_CODES.has(dataCode as CanonicalCloudErrorCode)
        ? (dataCode as CanonicalCloudErrorCode)
        : mapRpcCodeToCloudCode(rpcCode)
    const retryable =
      data && typeof data.retryable === 'boolean'
        ? data.retryable
        : code === 'busy' || code === 'catchingUp'
    return new CanonicalCloudRpcError(code, message, {
      rpcCode,
      retryable,
      cause: reason
    })
  }
  return new CanonicalCloudRpcError(
    'unconfirmed',
    reason instanceof Error ? reason.message : String(reason),
    { retryable: false, cause: reason }
  )
}

export interface CreateCanonicalCloudTransportOptions {
  readonly bridge: Pick<AppServerBridgeClient, 'request'>
  readonly isDisposed?: () => boolean
}

/**
 * Creates a strict, secret-free renderer transport for all 12 Phase 4.1
 * Spec §3.2 canonical cloud & E2EE methods over `AppServerBridgeClient`.
 */
export function createCanonicalCloudTransport(
  options: CreateCanonicalCloudTransportOptions
): CanonicalCloudTransport {
  const { bridge, isDisposed } = options

  const assertOpen = (method: string): void => {
    if (isDisposed?.()) {
      throw new CanonicalCloudRpcError('closed', `Canonical cloud transport disposed (${method})`, {
        retryable: false
      })
    }
  }

  const call = async <TResult>(
    method: string,
    payload: Record<string, unknown>,
    control: boolean,
    parse: (reply: Record<string, unknown>) => TResult
  ): Promise<TResult> => {
    assertOpen(method)
    let raw: unknown
    try {
      raw = await bridge.request(method, payload, { control })
    } catch (reason) {
      assertOpen(method)
      throw toCloudRpcError(reason)
    }
    assertOpen(method)
    return parse(assertReplyObject(raw, method))
  }

  return {
    authStart(params: CanonicalAuthStartParams): Promise<CanonicalAuthStartResult> {
      if (!isPlainRecord(params)) {
        return Promise.reject(invalidRequest('Invalid auth/start params'))
      }
      let payload: Record<string, unknown>
      try {
        const attemptId = assertValidId(
          params.attemptId,
          CLOUD_CMD_MAX_REQUEST_ID_BYTES,
          'attemptId'
        )
        const method = assertEnum(params.method, AUTH_METHODS, 'method')
        const installationId = assertOptionalId(
          params.installationId,
          CLOUD_CMD_MAX_ID_BYTES,
          'installationId'
        )
        const redirectPurpose = assertOptionalText(
          params.redirectPurpose,
          CLOUD_CMD_MAX_LABEL_BYTES,
          'redirectPurpose'
        )
        payload = {
          attemptId,
          method,
          ...(installationId !== undefined ? { installationId } : {}),
          ...(redirectPurpose !== undefined ? { redirectPurpose } : {})
        }
      } catch (err) {
        return Promise.reject(toCloudRpcError(err))
      }
      return call(METHOD_AUTH_START, payload, false, (reply) => {
        const nextStep = optionalReplyString(reply, 'nextStep', METHOD_AUTH_START)
        return {
          attemptId: requireReplyString(reply, 'attemptId', METHOD_AUTH_START),
          state: requireReplyEnum(reply, 'state', AUTH_ATTEMPT_STATES, METHOD_AUTH_START),
          ...(nextStep !== undefined ? { nextStep } : {})
        }
      })
    },

    authCancel(params: CanonicalAuthCancelParams): Promise<CanonicalAuthCancelResult> {
      if (!isPlainRecord(params)) {
        return Promise.reject(invalidRequest('Invalid auth/cancel params'))
      }
      let payload: Record<string, unknown>
      try {
        payload = {
          attemptId: assertValidId(params.attemptId, CLOUD_CMD_MAX_REQUEST_ID_BYTES, 'attemptId')
        }
      } catch (err) {
        return Promise.reject(toCloudRpcError(err))
      }
      return call(METHOD_AUTH_CANCEL, payload, true, (reply) => ({
        attemptId: requireReplyString(reply, 'attemptId', METHOD_AUTH_CANCEL),
        cancelled: requireReplyBoolean(reply, 'cancelled', METHOD_AUTH_CANCEL),
        redemptionOutcome: requireReplyEnum(
          reply,
          'redemptionOutcome',
          AUTH_REDEMPTION_OUTCOMES,
          METHOD_AUTH_CANCEL
        )
      }))
    },

    authRetry(params?: CanonicalAuthRetryParams): Promise<CanonicalAuthRetryResult> {
      if (params !== undefined && !isPlainRecord(params)) {
        return Promise.reject(invalidRequest('Invalid auth/retry params'))
      }
      let payload: Record<string, unknown>
      try {
        const attemptId = assertOptionalId(
          params?.attemptId,
          CLOUD_CMD_MAX_REQUEST_ID_BYTES,
          'attemptId'
        )
        const accountGeneration = assertOptionalNonNegativeSafeInt(
          params?.accountGeneration,
          'accountGeneration'
        )
        payload = {
          ...(attemptId !== undefined ? { attemptId } : {}),
          ...(accountGeneration !== undefined ? { accountGeneration } : {})
        }
      } catch (err) {
        return Promise.reject(toCloudRpcError(err))
      }
      return call(METHOD_AUTH_RETRY, payload, false, (reply) => {
        const verifiedAtMs = optionalReplyNonNegInt(reply, 'verifiedAtMs', METHOD_AUTH_RETRY)
        return {
          accountState: requireReplyEnum(
            reply,
            'accountState',
            ACCOUNT_RECOVERY_STATES,
            METHOD_AUTH_RETRY
          ),
          cloudState: requireReplyString(reply, 'cloudState', METHOD_AUTH_RETRY),
          directoryState: requireReplyString(reply, 'directoryState', METHOD_AUTH_RETRY),
          ...(verifiedAtMs !== undefined ? { verifiedAtMs } : {})
        }
      })
    },

    authSignOut(params?: CanonicalAuthSignOutParams): Promise<CanonicalAuthSignOutResult> {
      if (params !== undefined && !isPlainRecord(params)) {
        return Promise.reject(invalidRequest('Invalid auth/signOut params'))
      }
      let payload: Record<string, unknown>
      try {
        const expectedAccountGeneration = assertOptionalNonNegativeSafeInt(
          params?.expectedAccountGeneration,
          'expectedAccountGeneration'
        )
        const scope = assertOptionalEnum(params?.scope, AUTH_SIGN_OUT_SCOPES, 'scope')
        payload = {
          ...(expectedAccountGeneration !== undefined ? { expectedAccountGeneration } : {}),
          ...(scope !== undefined ? { scope } : {})
        }
      } catch (err) {
        return Promise.reject(toCloudRpcError(err))
      }
      return call(METHOD_AUTH_SIGN_OUT, payload, true, (reply) => ({
        localSignedOut: requireReplyBoolean(reply, 'localSignedOut', METHOD_AUTH_SIGN_OUT),
        credentialsCleared: requireReplyBoolean(reply, 'credentialsCleared', METHOD_AUTH_SIGN_OUT),
        remoteCleanup: requireReplyEnum(
          reply,
          'remoteCleanup',
          REMOTE_CLEANUP_STATES,
          METHOD_AUTH_SIGN_OUT
        )
      }))
    },

    workspaceSelect(
      params: CanonicalWorkspaceSelectParams
    ): Promise<CanonicalWorkspaceSelectResult> {
      if (!isPlainRecord(params)) {
        return Promise.reject(invalidRequest('Invalid workspace/select params'))
      }
      let payload: Record<string, unknown>
      try {
        const workspaceId = assertValidId(params.workspaceId, CLOUD_CMD_MAX_ID_BYTES, 'workspaceId')
        const windowId = assertOptionalId(params.windowId, CLOUD_CMD_MAX_ID_BYTES, 'windowId')
        const targetSessionId = assertOptionalId(
          params.targetSessionId,
          CLOUD_CMD_MAX_ID_BYTES,
          'targetSessionId'
        )
        const waitForUnlock = assertOptionalBoolean(params.waitForUnlock, 'waitForUnlock')
        payload = {
          workspaceId,
          ...(windowId !== undefined ? { windowId } : {}),
          ...(targetSessionId !== undefined ? { targetSessionId } : {}),
          ...(waitForUnlock !== undefined ? { waitForUnlock } : {})
        }
      } catch (err) {
        return Promise.reject(toCloudRpcError(err))
      }
      return call(METHOD_WORKSPACE_SELECT, payload, false, (reply) => ({
        workspaceId: requireReplyString(reply, 'workspaceId', METHOD_WORKSPACE_SELECT),
        selected: requireReplyBoolean(reply, 'selected', METHOD_WORKSPACE_SELECT),
        accessState: requireReplyEnum(
          reply,
          'accessState',
          WORKSPACE_ACCESS_KINDS,
          METHOD_WORKSPACE_SELECT
        ),
        encrypted: requireReplyBoolean(reply, 'encrypted', METHOD_WORKSPACE_SELECT)
      }))
    },

    workspaceCreate(
      params: CanonicalWorkspaceCreateParams
    ): Promise<CanonicalWorkspaceCreateResult> {
      if (!isPlainRecord(params)) {
        return Promise.reject(invalidRequest('Invalid workspace/create params'))
      }
      let payload: Record<string, unknown>
      try {
        const requestId = assertValidId(
          params.requestId,
          CLOUD_CMD_MAX_REQUEST_ID_BYTES,
          'requestId'
        )
        const name = assertNonEmptyText(params.name, CLOUD_CMD_MAX_NAME_BYTES, 'name')
        const slug = assertSlug(params.slug, 'slug')
        const mode = assertEnum(params.mode, WORKSPACE_CREATE_MODES, 'mode')
        const accountId = assertOptionalId(params.accountId, CLOUD_CMD_MAX_ID_BYTES, 'accountId')
        const resume = assertOptionalBoolean(params.resume, 'resume')
        payload = {
          requestId,
          name,
          slug,
          mode,
          ...(accountId !== undefined ? { accountId } : {}),
          ...(resume !== undefined ? { resume } : {})
        }
      } catch (err) {
        return Promise.reject(toCloudRpcError(err))
      }
      return call(METHOD_WORKSPACE_CREATE, payload, false, (reply) => {
        const workspaceId = optionalReplyString(reply, 'workspaceId', METHOD_WORKSPACE_CREATE)
        const genesisHash = optionalReplyLowerHex(reply, 'genesisHash', 64, METHOD_WORKSPACE_CREATE)
        return {
          requestId: requireReplyString(reply, 'requestId', METHOD_WORKSPACE_CREATE),
          creationState: requireReplyEnum(
            reply,
            'creationState',
            CREATION_STAGE_STATES,
            METHOD_WORKSPACE_CREATE
          ),
          paymentState: requireReplyEnum(
            reply,
            'paymentState',
            CREATION_SUB_STAGES,
            METHOD_WORKSPACE_CREATE
          ),
          deviceSetupState: requireReplyEnum(
            reply,
            'deviceSetupState',
            CREATION_SUB_STAGES,
            METHOD_WORKSPACE_CREATE
          ),
          backupState: requireReplyEnum(
            reply,
            'backupState',
            CREATION_SUB_STAGES,
            METHOD_WORKSPACE_CREATE
          ),
          ...(workspaceId !== undefined ? { workspaceId } : {}),
          ...(genesisHash !== undefined ? { genesisHash } : {})
        }
      })
    },

    workspaceReconnect(
      params: CanonicalWorkspaceReconnectParams
    ): Promise<CanonicalWorkspaceReconnectResult> {
      if (!isPlainRecord(params)) {
        return Promise.reject(invalidRequest('Invalid workspace/reconnect params'))
      }
      let payload: Record<string, unknown>
      try {
        payload = {
          workspaceId: assertValidId(params.workspaceId, CLOUD_CMD_MAX_ID_BYTES, 'workspaceId')
        }
      } catch (err) {
        return Promise.reject(toCloudRpcError(err))
      }
      return call(METHOD_WORKSPACE_RECONNECT, payload, false, (reply) => {
        const reason = optionalReplyString(reply, 'reason', METHOD_WORKSPACE_RECONNECT)
        return {
          workspaceId: requireReplyString(reply, 'workspaceId', METHOD_WORKSPACE_RECONNECT),
          result: requireReplyEnum(reply, 'result', RECONNECT_OUTCOMES, METHOD_WORKSPACE_RECONNECT),
          ...(reason !== undefined ? { reason } : {})
        }
      })
    },

    pairingStart(params: CanonicalPairingStartParams): Promise<CanonicalPairingStartResult> {
      if (!isPlainRecord(params)) {
        return Promise.reject(invalidRequest('Invalid pairing/start params'))
      }
      let payload: Record<string, unknown>
      try {
        const workspaceId = assertOptionalId(
          params.workspaceId,
          CLOUD_CMD_MAX_ID_BYTES,
          'workspaceId'
        )
        const attemptId = assertValidId(
          params.attemptId,
          CLOUD_CMD_MAX_REQUEST_ID_BYTES,
          'attemptId'
        )
        const mode = assertOptionalEnum(params.mode, PAIRING_MODES, 'mode')
        payload = {
          ...(workspaceId !== undefined ? { workspaceId } : {}),
          attemptId,
          ...(mode !== undefined ? { mode } : {})
        }
      } catch (err) {
        return Promise.reject(toCloudRpcError(err))
      }
      return call(METHOD_PAIRING_START, payload, false, (reply) => {
        const workspaceId = optionalReplyString(reply, 'workspaceId', METHOD_PAIRING_START)
        const expiresAtMs = optionalReplyNonNegInt(reply, 'expiresAtMs', METHOD_PAIRING_START)
        return {
          ...(workspaceId !== undefined ? { workspaceId } : {}),
          attemptId: requireReplyString(reply, 'attemptId', METHOD_PAIRING_START),
          state: requireReplyString(reply, 'state', METHOD_PAIRING_START),
          ...(expiresAtMs !== undefined ? { expiresAtMs } : {})
        }
      })
    },

    admissionDecide(
      params: CanonicalAdmissionDecideParams
    ): Promise<CanonicalAdmissionDecideResult> {
      if (!isPlainRecord(params)) {
        return Promise.reject(invalidRequest('Invalid admission/decide params'))
      }
      let payload: Record<string, unknown>
      try {
        payload = {
          workspaceId: assertValidId(params.workspaceId, CLOUD_CMD_MAX_ID_BYTES, 'workspaceId'),
          requestId: assertValidId(params.requestId, CLOUD_CMD_MAX_REQUEST_ID_BYTES, 'requestId'),
          deviceId: assertValidId(params.deviceId, CLOUD_CMD_MAX_ID_BYTES, 'deviceId'),
          observedKeyPackageVersion: assertValidId(
            params.observedKeyPackageVersion,
            CLOUD_CMD_MAX_ID_BYTES,
            'observedKeyPackageVersion'
          ),
          decision: assertEnum(params.decision, ADMISSION_DECISIONS, 'decision')
        }
      } catch (err) {
        return Promise.reject(toCloudRpcError(err))
      }
      return call(METHOD_ADMISSION_DECIDE, payload, false, (reply) => ({
        workspaceId: requireReplyString(reply, 'workspaceId', METHOD_ADMISSION_DECIDE),
        requestId: requireReplyString(reply, 'requestId', METHOD_ADMISSION_DECIDE),
        decision: requireReplyEnum(reply, 'decision', ADMISSION_DECISIONS, METHOD_ADMISSION_DECIDE),
        admitted: requireReplyBoolean(reply, 'admitted', METHOD_ADMISSION_DECIDE),
        keyDelivery: requireReplyEnum(
          reply,
          'keyDelivery',
          KEY_DELIVERY_STATES,
          METHOD_ADMISSION_DECIDE
        )
      }))
    },

    machineResolveConflicts(
      params: CanonicalMachineResolveConflictsParams
    ): Promise<CanonicalMachineResolveConflictsResult> {
      if (!isPlainRecord(params)) {
        return Promise.reject(invalidRequest('Invalid machine/resolveConflicts params'))
      }
      let payload: Record<string, unknown>
      try {
        const workspaceId = assertValidId(params.workspaceId, CLOUD_CMD_MAX_ID_BYTES, 'workspaceId')
        const targetMachineDeviceIdHex = assertLowerHexLen(
          params.targetMachineDeviceIdHex,
          64,
          'targetMachineDeviceIdHex'
        )
        const conflictSignerDeviceIdHex = assertLowerHexLen(
          params.conflictSignerDeviceIdHex,
          64,
          'conflictSignerDeviceIdHex'
        )
        const conflictPosition = assertNonNegativeSafeInt(
          params.conflictPosition,
          'conflictPosition'
        )
        const localHeadHex = assertLowerHexLen(params.localHeadHex, 64, 'localHeadHex')
        const claimedHeadHex = assertLowerHexLen(params.claimedHeadHex, 64, 'claimedHeadHex')
        const requestIdHex = assertOptionalLowerHexLen(params.requestIdHex, 32, 'requestIdHex')
        payload = {
          workspaceId,
          targetMachineDeviceIdHex,
          conflictSignerDeviceIdHex,
          conflictPosition,
          localHeadHex,
          claimedHeadHex,
          ...(requestIdHex !== undefined ? { requestIdHex } : {})
        }
      } catch (err) {
        return Promise.reject(toCloudRpcError(err))
      }
      return call(METHOD_MACHINE_RESOLVE_CONFLICTS, payload, false, (reply) => ({
        workspaceId: requireReplyString(reply, 'workspaceId', METHOD_MACHINE_RESOLVE_CONFLICTS),
        resolved: requireReplyBoolean(reply, 'resolved', METHOD_MACHINE_RESOLVE_CONFLICTS),
        remainingConflicts: requireReplyNonNegInt(
          reply,
          'remainingConflicts',
          METHOD_MACHINE_RESOLVE_CONFLICTS,
          0xffff_ffff
        ),
        executionEligible: requireReplyBoolean(
          reply,
          'executionEligible',
          METHOD_MACHINE_RESOLVE_CONFLICTS
        )
      }))
    },

    ledgerAudit(params: CanonicalLedgerAuditParams): Promise<CanonicalLedgerAuditResult> {
      if (!isPlainRecord(params)) {
        return Promise.reject(invalidRequest('Invalid ledger/audit params'))
      }
      let payload: Record<string, unknown>
      try {
        const workspaceId = assertValidId(params.workspaceId, CLOUD_CMD_MAX_ID_BYTES, 'workspaceId')
        const scope = assertOptionalEnum(params.scope, LEDGER_AUDIT_SCOPES, 'scope')
        const expectedGenesisHash = assertOptionalLowerHexLen(
          params.expectedGenesisHash,
          64,
          'expectedGenesisHash'
        )
        payload = {
          workspaceId,
          ...(scope !== undefined ? { scope } : {}),
          ...(expectedGenesisHash !== undefined ? { expectedGenesisHash } : {})
        }
      } catch (err) {
        return Promise.reject(toCloudRpcError(err))
      }
      return call(METHOD_LEDGER_AUDIT, payload, false, (reply) => {
        const verifiedPosition = optionalReplyNonNegInt(
          reply,
          'verifiedPosition',
          METHOD_LEDGER_AUDIT
        )
        const genesisHash = optionalReplyLowerHex(reply, 'genesisHash', 64, METHOD_LEDGER_AUDIT)
        return {
          workspaceId: requireReplyString(reply, 'workspaceId', METHOD_LEDGER_AUDIT),
          status: requireReplyEnum(reply, 'status', LEDGER_AUDIT_STATUSES, METHOD_LEDGER_AUDIT),
          ...(verifiedPosition !== undefined ? { verifiedPosition } : {}),
          recordCount: requireReplyNonNegInt(reply, 'recordCount', METHOD_LEDGER_AUDIT),
          hasGaps: requireReplyBoolean(reply, 'hasGaps', METHOD_LEDGER_AUDIT),
          gapPositions: requireReplyGapPositions(reply, METHOD_LEDGER_AUDIT),
          ...(genesisHash !== undefined ? { genesisHash } : {})
        }
      })
    },

    ledgerCompare(params: CanonicalLedgerCompareParams): Promise<CanonicalLedgerCompareResult> {
      if (!isPlainRecord(params)) {
        return Promise.reject(invalidRequest('Invalid ledger/compare params'))
      }
      let payload: Record<string, unknown>
      try {
        const workspaceId = assertValidId(params.workspaceId, CLOUD_CMD_MAX_ID_BYTES, 'workspaceId')
        const leftPosition = assertNonNegativeSafeInt(params.leftPosition, 'leftPosition')
        const rightPosition = assertNonNegativeSafeInt(params.rightPosition, 'rightPosition')
        const expectedGenesisHash = assertOptionalLowerHexLen(
          params.expectedGenesisHash,
          64,
          'expectedGenesisHash'
        )
        payload = {
          workspaceId,
          leftPosition,
          rightPosition,
          ...(expectedGenesisHash !== undefined ? { expectedGenesisHash } : {})
        }
      } catch (err) {
        return Promise.reject(toCloudRpcError(err))
      }
      return call(METHOD_LEDGER_COMPARE, payload, false, (reply) => {
        const provenPrefixPosition = optionalReplyNonNegInt(
          reply,
          'provenPrefixPosition',
          METHOD_LEDGER_COMPARE
        )
        return {
          workspaceId: requireReplyString(reply, 'workspaceId', METHOD_LEDGER_COMPARE),
          relationship: requireReplyEnum(
            reply,
            'relationship',
            LEDGER_RELATIONSHIPS,
            METHOD_LEDGER_COMPARE
          ),
          ...(provenPrefixPosition !== undefined ? { provenPrefixPosition } : {}),
          leftPosition: requireReplyNonNegInt(reply, 'leftPosition', METHOD_LEDGER_COMPARE),
          rightPosition: requireReplyNonNegInt(reply, 'rightPosition', METHOD_LEDGER_COMPARE)
        }
      })
    }
  }
}
