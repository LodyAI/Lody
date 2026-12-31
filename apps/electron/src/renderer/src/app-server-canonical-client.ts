import {
  JSONRPC_ERROR_CODES,
  METHOD_AGENT_DELETE,
  METHOD_AGENT_RENAME,
  METHOD_AGENT_SELECT_SESSION_MODEL,
  METHOD_ATTACHMENT_CANCEL,
  METHOD_ATTACHMENT_STAGE,
  METHOD_AUTOMATION_CANCEL,
  METHOD_AUTOMATION_CONFIGURE,
  METHOD_CALL_CANCEL,
  METHOD_CATALOG_CREATE,
  METHOD_CATALOG_DELETE,
  METHOD_CATALOG_UPDATE,
  METHOD_DRAFT_CLEAR,
  METHOD_DRAFT_SAVE,
  METHOD_INPUT_ABANDON,
  METHOD_INPUT_RETRY,
  METHOD_INPUT_SUBMIT,
  METHOD_INTERACTION_RESPOND,
  METHOD_NAVIGATION_MOVE_SECTION,
  METHOD_NAVIGATION_MOVE_SESSION,
  METHOD_PROJECT_ADD,
  METHOD_PROJECT_ARCHIVE,
  METHOD_PROJECT_ENABLE,
  METHOD_PROJECT_REMOVE,
  METHOD_PROJECT_STOP,
  METHOD_PROVIDER_AUTHENTICATE,
  METHOD_PROVIDER_INSTALL,
  METHOD_PROVIDER_PROBE,
  METHOD_QUEUE_EDIT,
  METHOD_QUEUE_MOVE,
  METHOD_QUEUE_PROMOTE,
  METHOD_QUEUE_WITHDRAW,
  METHOD_SCHEDULE_RUN,
  METHOD_SCHEDULE_SAVE,
  METHOD_SCOPE_INVALIDATED,
  METHOD_SESSION_BATCH,
  METHOD_SESSION_CREATE,
  METHOD_SESSION_CREATE_TAB,
  METHOD_SESSION_DELETE,
  METHOD_SESSION_NEW_CHILD,
  METHOD_SESSION_RENAME,
  METHOD_SESSION_SET_ARCHIVED,
  METHOD_SESSION_SET_PINNED,
  METHOD_SETTINGS_CHANGE,
  METHOD_TURN_STOP,
  METHOD_VIEW_ACK,
  METHOD_VIEW_CHANGED,
  METHOD_VIEW_READ,
  METHOD_VIEW_WATCH,
  METHOD_WATCH_CLOSE,
  METHOD_WORKSPACE_ATTACH,
  METHOD_WORKSPACE_DETACH
} from '@lody/shared/app-server-wire'
import { bytesToBase64 } from '@lody/shared/local-loro-data-plane'
import type { AppServerInputReceipt } from '@lody/components/lib/app-server-input-owner'
import type {
  CanonicalNavigationTransport,
  NavGroupRow,
  NavLocateRow,
  NavPage,
  NavSessionRow,
  NavigationList,
  NavigationPart,
  NavigationWatchEvent
} from '@lody/components/hooks/use-navigation-view'
import type {
  CanonicalAgentDeleteCommandResult,
  CanonicalAgentRenameCommandResult,
  CanonicalAgentSelectSessionModelCommandResult,
  CanonicalAutomationCancelCommandResult,
  CanonicalAutomationConfigureCommandResult,
  CanonicalBotRow,
  CanonicalCatalogCreateCommandResult,
  CanonicalAcpCommandSummary,
  CanonicalAcpConfigOption,
  CanonicalAcpConfigOptionChoice,
  CanonicalAcpModelSummary,
  CanonicalAcpSessionModeSummary,
  CanonicalCatalogDeleteCommandResult,
  CanonicalCatalogEntityKind,
  CanonicalCatalogUpdateCommandResult,
  CanonicalCreateSessionParams,
  CanonicalDraftClearResult,
  CanonicalDraftSaveResult,
  CanonicalInputAbandonResult,
  CanonicalInputRetryResult,
  CanonicalInteractionAnswer,
  CanonicalInteractionRespondOutcome,
  CanonicalInteractionRespondResult,
  CanonicalInteractionRow,
  CanonicalMachineFlockRow,
  CanonicalProjectAddCommandResult,
  CanonicalProjectArchiveCommandResult,
  CanonicalProjectEnableCommandResult,
  CanonicalProjectRemoveCommandResult,
  CanonicalProjectStopCommandResult,
  CanonicalProviderAuthenticateCommandResult,
  CanonicalProviderInstallCommandResult,
  CanonicalProviderProbeCommandResult,
  CanonicalQueueEditAction,
  CanonicalQueueEditResult,
  CanonicalQueueMoveResult,
  CanonicalQueuePromoteResult,
  CanonicalQueueWithdrawOutcome,
  CanonicalQueueWithdrawResult,
  CanonicalRuntimeStateRow,
  CanonicalScheduleRow,
  CanonicalScheduleRunCommandResult,
  CanonicalScheduleSaveCommandResult,
  CanonicalSessionBatchCommandResult,
  CanonicalSessionBatchItemOutcome,
  CanonicalSessionBatchOp,
  CanonicalSessionCreateCommandResult,
  CanonicalSessionCreateTabCommandResult,
  CanonicalSessionDeleteCommandResult,
  CanonicalSessionMetaRow,
  CanonicalSessionNewChildCommandResult,
  CanonicalSessionRenameCommandResult,
  CanonicalSessionSetArchivedCommandResult,
  CanonicalSessionSetPinnedCommandResult,
  CanonicalSettingsChangeCommandResult,
  CanonicalTurnRunConfig,
  CanonicalViewWatchEvent,
  CanonicalWorkspaceAttachmentUpload,
  CanonicalWorkspaceCatalogRow,
  CanonicalWorkspaceCommandTransport,
  CanonicalWorkspaceDataTransport,
  CanonicalWorkspaceSendMode
} from '@lody/components/providers/canonical-app-server-registry'
import type {
  CanonicalHistoryTransport,
  CanonicalWatchHandle,
  NextFieldTarget,
  NextHistoryAnchorState,
  NextHistoryCoverage,
  NextHistoryPage,
  NextHistoryPageInfo,
  NextHistoryPosition,
  NextHistoryRowDetail,
  NextHistorySyncKind,
  NextHistoryWatchEvent,
  NextMessageRow,
  NextRangeResult,
  NextRangeStart,
  NextSessionFactsResult,
  NextTurnOrdering
} from '@lody/components/providers/canonical-next-history-reader'
import {
  BridgePortClosedError,
  BridgeRpcClientError,
  type BridgeFenceEvent,
  type BridgeNotificationEvent,
  type BridgeNotifyOptions,
  type BridgeReadyEvent,
  type BridgeRequestOptions
} from './app-server-bridge-client'

const MAX_U32_ID = 0xffff_ffff
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
const DEFAULT_WATCH_PUSH_BYTES = 65_536
const MAX_BUFFERED_NOTICES_PER_WATCH = 128
const DEFAULT_DATA_VIEW_WINDOW_BYTES = 65_536
const DEFAULT_DATA_VIEW_MAX_ROWS = 128
export const ATTACHMENT_STAGE_CHUNK_BYTES = 32_768

export type CanonicalErrorCode =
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

const CANONICAL_ERROR_CODES: ReadonlySet<string> = new Set<string>([
  'unauthorized',
  'unconfirmed',
  'invalidRequest',
  'unsupported',
  'budgetTooSmall',
  'busy',
  'catchingUp',
  'stale',
  'closed',
  'gap'
])

/** Error thrown by the canonical renderer client with a protocol error code. */
export class CanonicalClientError extends Error {
  readonly code: CanonicalErrorCode

  constructor(code: CanonicalErrorCode, message?: string, options?: { cause?: unknown }) {
    super(message ?? code, options)
    this.name = 'CanonicalClientError'
    this.code = code
  }
}

export interface CanonicalAttachCapabilities {
  readonly history: boolean
  readonly inputSubmit: boolean
  readonly inputReceipt: boolean
  readonly turnStop: boolean
  readonly pageReplace?: boolean
  readonly viewDelta?: number | null
}

export interface CanonicalAttachResult {
  readonly scopeId: number
  readonly workspaceId: string
  readonly machineId: string
  readonly userId: string
  readonly capabilities: CanonicalAttachCapabilities
}

export interface CanonicalPushBudget {
  readonly frames: number
  readonly bytes: number
  readonly replace?: boolean
}

export interface CanonicalWindow {
  readonly at: NextHistoryPosition
  readonly rows: number
  readonly bytes: number
}

export interface CanonicalRow {
  readonly id: string
  readonly version: number
  readonly body: string
  readonly detail?: NextHistoryRowDetail | Record<string, unknown> | null
}

export interface CanonicalPage {
  readonly revision: number
  readonly items: readonly CanonicalRow[]
  readonly before: string | null
  readonly after: string | null
  readonly consistency: 'snapshot' | 'live'
  readonly coverage: NextHistoryCoverage
  readonly coverageReason?: string | null
  readonly anchor?: NextHistoryAnchorState | null
  readonly sync: NextHistorySyncKind
  readonly syncDetail?: string | null
}

export interface CanonicalAppendRow {
  readonly id: string
  readonly version: number
  readonly offset: number
  readonly text: string
}

export interface CanonicalAppendOutcome {
  readonly base: number
  readonly revision: number
  readonly info: NextHistoryPageInfo
  readonly rows: readonly CanonicalAppendRow[]
}

export type CanonicalWatchEvent =
  | { readonly kind: 'snapshot'; readonly page: CanonicalPage }
  | {
      readonly kind: 'append'
      readonly append: CanonicalAppendOutcome
      readonly page?: CanonicalPage
    }
  | { readonly kind: 'replaceRow'; readonly revision: number; readonly row: CanonicalRow }
  | { readonly kind: 'replacePage'; readonly page: CanonicalPage }
  | { readonly kind: 'closed'; readonly reason?: string }
  | { readonly kind: 'invalidated'; readonly scopeId: number; readonly reason?: string }

export interface CanonicalTarget {
  readonly workspaceId: string
  readonly sessionId: string
  readonly machineId: string
}

export interface CanonicalInputKey {
  readonly target: CanonicalTarget
  readonly inputId: string
}

export interface CanonicalAttachment {
  readonly kind: 'image' | 'file'
  readonly fileName: string
  readonly mimeType: string
  readonly sizeBytes: number
}

export interface CanonicalQuote {
  readonly id: string
  readonly text: string
}

export type CanonicalSendMode =
  | { readonly mode: 'send' }
  | { readonly mode: 'steer'; readonly expectedTurnId: string }
  | { readonly mode: 'interruptAndSend'; readonly expectedTurnId: string }
  | { readonly mode: 'queue' }

export type CanonicalSubmitRequest = {
  readonly target: CanonicalTarget
  readonly inputId: string
  readonly text: string
  readonly attachments?: readonly CanonicalAttachment[]
  readonly quotes?: readonly CanonicalQuote[]
  readonly runConfig?: CanonicalTurnRunConfig
  readonly createSession?: CanonicalCreateSessionParams
} & CanonicalSendMode

export interface CanonicalInputRetryRequest {
  readonly target: CanonicalTarget
  readonly inputId: string
  readonly requestId?: string
}

export interface CanonicalInputAbandonRequest {
  readonly target: CanonicalTarget
  readonly inputId: string
  readonly acknowledgeRemoteMayRun: boolean
}

export interface CanonicalQueueMoveRequest {
  readonly target: CanonicalTarget
  readonly queueItemId: string
  readonly inputId: string
  readonly beforeQueueItemId?: string | null
}

export type CanonicalQueueEditRequest = {
  readonly target: CanonicalTarget
  readonly queueItemId: string
  readonly inputId: string
} & CanonicalQueueEditAction

export interface CanonicalQueuePromoteRequest {
  readonly target: CanonicalTarget
  readonly queueItemId: string
  readonly inputId: string
  readonly interruptExpectedTurnId?: string
}

export interface CanonicalQueueWithdrawRequest {
  readonly target: CanonicalTarget
  readonly queueItemId: string
  readonly inputId: string
}

export interface CanonicalInteractionRespondRequest {
  readonly target: CanonicalTarget
  readonly requestId: string
  readonly bindingToken: string
  readonly answer: CanonicalInteractionAnswer
  readonly notes?: string
}

export interface CanonicalDraftSaveRequest {
  readonly target: CanonicalTarget
  readonly draftId: string
  readonly expectedVersion?: number
  readonly text: string
  readonly quotes?: readonly CanonicalQuote[]
  readonly attachments?: readonly CanonicalAttachment[]
  readonly runConfig?: CanonicalTurnRunConfig
}

export interface CanonicalDraftClearRequest {
  readonly target: CanonicalTarget
  readonly draftId: string
  readonly expectedVersion?: number
}

export interface CanonicalStopTurnRequest {
  readonly target: CanonicalTarget
  readonly expectedTurnId: string
}

export type CanonicalStopOutcome = 'applied' | 'stale'

export interface CanonicalRangeRequest {
  readonly workspaceId: string
  readonly sessionId: string
  readonly id: string
  readonly version: number
  readonly field: NextFieldTarget
  readonly start: NextRangeStart
  readonly bytes: number
  readonly rows?: number
}

export interface CanonicalTurnOrderRequest {
  readonly workspaceId: string
  readonly sessionId: string
  readonly left: string
  readonly right: string
}

export interface CanonicalSessionFactsRequest {
  readonly workspaceId: string
  readonly sessionId: string
}

export interface CanonicalCallOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export interface CanonicalWatchOptions {
  readonly push?: CanonicalPushBudget | null
}

/**
 * Structural contract matching `lody-next-wasm::NextClient`. Optional methods
 * cover Phase 3B extensions so the client runs on both the current Wasm binary
 * and extended harnesses without parallel wrappers.
 */
export interface CanonicalWasmClientLike {
  watch(json: string): string
  read(json: string): string
  read_range?(json: string): string
  submit(json: string): string
  lookup(json: string): string
  stop(json: string): string
  watch_close?(watchId: number): string
  call_cancel?(id: number): string
  finish(id: number, json: string): string
  receive(json: string): string
  receive_range?(json: string): string
  receive_refresh?(id: number, json: string): string
  notice(json: string): string
  close(watchId: number): void
  fail(id: number): void
  disconnect?(): void
  check_retention?(retentionMs: number): void
  free(): void
}

/** Structural contract matching `lody-next-wasm::NextTransport`. */
export interface CanonicalWasmTransportLike {
  state(): string
  set_network_hint?(online: boolean): void
  watch?(listener: (state: string) => void): () => void
  reconnect(): number | null | undefined
  connected(generation: number): boolean
  disconnect(generation: number, reason: string): boolean
  is_current(generation: number): boolean
  free(): void
}

export interface CanonicalWasmModuleLike {
  createClient(scopeId: number, capabilities: CanonicalAttachCapabilities): CanonicalWasmClientLike
  createTransport?(): CanonicalWasmTransportLike
}

/** Minimal structural subset of `AppServerBridgeClient`. */
export interface CanonicalBridgeLike {
  request<TResult = unknown>(
    method: string,
    params?: unknown,
    options?: BridgeRequestOptions
  ): Promise<TResult>
  notify(method: string, params?: unknown, options?: BridgeNotifyOptions): void
  cancelQueuedRequest(id: number): boolean
  onNotification(listener: (event: BridgeNotificationEvent) => void): () => void
  onReady?(listener: (event: BridgeReadyEvent) => void): () => void
  onFenceUpdated?(listener: (event: BridgeFenceEvent) => void): () => void
  onDisconnected?(listener: (event: { reason?: string }) => void): () => void
}

export interface CreateCanonicalWorkspaceClientOptions {
  readonly bridge: CanonicalBridgeLike
  readonly wasm: CanonicalWasmModuleLike
  readonly workspaceId: string
  readonly requestTimeoutMs?: number
}

export interface CanonicalStageAttachmentsRequest {
  readonly sessionId: string
  readonly inputId: string
  readonly text: string
  readonly mode: CanonicalWorkspaceSendMode
  readonly expectedTurnId?: string
  readonly quotes?: readonly CanonicalQuote[]
  readonly runConfig?: CanonicalTurnRunConfig
  readonly createSession?: CanonicalCreateSessionParams
  readonly attachments: readonly CanonicalWorkspaceAttachmentUpload[]
}

export interface CanonicalInputTransport {
  submit(
    input: CanonicalSubmitRequest,
    options?: CanonicalCallOptions
  ): Promise<AppServerInputReceipt>
  lookupReceipt(
    sessionId: string,
    inputId: string,
    signal?: AbortSignal
  ): Promise<AppServerInputReceipt>
  stopTurn(
    sessionId: string,
    expectedTurnId: string,
    signal?: AbortSignal
  ): Promise<CanonicalStopOutcome>
  stageAttachments(params: CanonicalStageAttachmentsRequest, signal?: AbortSignal): Promise<void>
  cancelAttachmentStaging(sessionId: string, inputId: string): Promise<boolean>
  retryInput(
    params: {
      readonly sessionId: string
      readonly inputId: string
      readonly requestId?: string
    },
    signal?: AbortSignal
  ): Promise<CanonicalInputRetryResult>
  abandonInput(
    params: {
      readonly sessionId: string
      readonly inputId: string
      readonly acknowledgeRemoteMayRun: boolean
    },
    signal?: AbortSignal
  ): Promise<CanonicalInputAbandonResult>
  moveQueuedItem(
    params: {
      readonly sessionId: string
      readonly queueItemId: string
      readonly inputId: string
      readonly beforeQueueItemId?: string | null
    },
    signal?: AbortSignal
  ): Promise<CanonicalQueueMoveResult>
  editQueuedItem(
    params: {
      readonly sessionId: string
      readonly queueItemId: string
      readonly inputId: string
    } & CanonicalQueueEditAction,
    signal?: AbortSignal
  ): Promise<CanonicalQueueEditResult>
  promoteQueuedItem(
    params: {
      readonly sessionId: string
      readonly queueItemId: string
      readonly inputId: string
      readonly interruptExpectedTurnId?: string
    },
    signal?: AbortSignal
  ): Promise<CanonicalQueuePromoteResult>
  withdrawQueuedItem(
    params: {
      readonly sessionId: string
      readonly queueItemId: string
      readonly inputId: string
    },
    signal?: AbortSignal
  ): Promise<CanonicalQueueWithdrawResult>
  respondInteraction(
    params: {
      readonly sessionId: string
      readonly requestId: string
      readonly bindingToken: string
      readonly answer: CanonicalInteractionAnswer
      readonly notes?: string
    },
    signal?: AbortSignal
  ): Promise<CanonicalInteractionRespondResult>
  saveDraft(
    params: {
      readonly sessionId: string
      readonly draftId: string
      readonly expectedVersion?: number
      readonly text: string
      readonly quotes?: readonly CanonicalQuote[]
      readonly attachments?: readonly CanonicalAttachment[]
      readonly runConfig?: CanonicalTurnRunConfig
    },
    signal?: AbortSignal
  ): Promise<CanonicalDraftSaveResult>
  clearDraft(
    params: {
      readonly sessionId: string
      readonly draftId: string
      readonly expectedVersion?: number
    },
    signal?: AbortSignal
  ): Promise<CanonicalDraftClearResult>
}

export interface CanonicalWorkspaceClient {
  readonly workspaceId: string
  getAttachInfo(): CanonicalAttachResult | null
  isAttached(): boolean
  isRevoked(): boolean
  isDetached(): boolean
  attach(): Promise<CanonicalAttachResult>
  detach(): Promise<void>
  watch(
    query: Record<string, unknown>,
    window: CanonicalWindow,
    onEvent: (event: CanonicalWatchEvent) => void,
    options?: CanonicalWatchOptions
  ): Promise<CanonicalWatchHandle>
  readPage(
    query: Record<string, unknown>,
    window: CanonicalWindow,
    options?: CanonicalCallOptions
  ): Promise<CanonicalPage>
  readRange(
    request: CanonicalRangeRequest,
    options?: CanonicalCallOptions
  ): Promise<NextRangeResult>
  readTurnOrder(
    request: CanonicalTurnOrderRequest,
    options?: CanonicalCallOptions
  ): Promise<NextTurnOrdering>
  readSessionFacts(
    request: CanonicalSessionFactsRequest,
    options?: CanonicalCallOptions
  ): Promise<NextSessionFactsResult | null>
  lookupReceipt(
    inputKey: CanonicalInputKey,
    options?: CanonicalCallOptions
  ): Promise<AppServerInputReceipt>
  submit(
    input: CanonicalSubmitRequest,
    options?: CanonicalCallOptions
  ): Promise<AppServerInputReceipt>
  stopTurn(
    request: CanonicalStopTurnRequest,
    options?: CanonicalCallOptions
  ): Promise<CanonicalStopOutcome>
  stageAttachments(
    request: CanonicalStageAttachmentsRequest,
    options?: CanonicalCallOptions
  ): Promise<void>
  cancelAttachmentStaging(
    sessionId: string,
    inputId: string,
    options?: CanonicalCallOptions
  ): Promise<boolean>
  retryInput(
    request: CanonicalInputRetryRequest,
    options?: CanonicalCallOptions
  ): Promise<CanonicalInputRetryResult>
  abandonInput(
    request: CanonicalInputAbandonRequest,
    options?: CanonicalCallOptions
  ): Promise<CanonicalInputAbandonResult>
  moveQueuedItem(
    request: CanonicalQueueMoveRequest,
    options?: CanonicalCallOptions
  ): Promise<CanonicalQueueMoveResult>
  editQueuedItem(
    request: CanonicalQueueEditRequest,
    options?: CanonicalCallOptions
  ): Promise<CanonicalQueueEditResult>
  promoteQueuedItem(
    request: CanonicalQueuePromoteRequest,
    options?: CanonicalCallOptions
  ): Promise<CanonicalQueuePromoteResult>
  withdrawQueuedItem(
    request: CanonicalQueueWithdrawRequest,
    options?: CanonicalCallOptions
  ): Promise<CanonicalQueueWithdrawResult>
  respondInteraction(
    request: CanonicalInteractionRespondRequest,
    options?: CanonicalCallOptions
  ): Promise<CanonicalInteractionRespondResult>
  saveDraft(
    request: CanonicalDraftSaveRequest,
    options?: CanonicalCallOptions
  ): Promise<CanonicalDraftSaveResult>
  clearDraft(
    request: CanonicalDraftClearRequest,
    options?: CanonicalCallOptions
  ): Promise<CanonicalDraftClearResult>
  createHistoryTransport(sessionId: string): CanonicalHistoryTransport
  createInputTransport(sessionId: string, machineId?: string): CanonicalInputTransport
  createNavigationTransport(): CanonicalNavigationTransport
  createWorkspaceDataTransport(): CanonicalWorkspaceDataTransport
  createWorkspaceCommandTransport(): CanonicalWorkspaceCommandTransport
}

interface ParsedCall {
  readonly id: number
  readonly method: string
  readonly params: unknown
}

interface ParsedNoticeOutcome {
  readonly watchId?: number
  readonly page?: CanonicalPage
  readonly append?: CanonicalAppendOutcome
  readonly replaceRow?: { readonly revision: number; readonly row: CanonicalRow }
  readonly ack?: { readonly method: string; readonly params: unknown }
  readonly refresh?: ParsedCall
  readonly closed?: boolean | { readonly reason?: string }
  readonly invalidated?: boolean
}

interface ActiveWatchEntry {
  readonly watchId: number
  readonly onEvent: (event: CanonicalWatchEvent) => void
  initialReceived: boolean
  closed: boolean
  bufferedNotices: string[]
  currentPage: CanonicalPage | null
  pendingRefreshId: number | null
}

interface InFlightRequest {
  readonly reject: (reason: Error) => void
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidU32Id(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_U32_ID
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function createAbortError(message = 'Canonical request aborted'): Error {
  if (typeof DOMException === 'function') {
    return new DOMException(message, 'AbortError')
  }
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x7f) {
      bytes += 1
    } else if (code <= 0x7ff) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i += 1
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

function toCanonicalError(reason: unknown): Error {
  if (reason instanceof CanonicalClientError) return reason
  if (typeof reason === 'string' && CANONICAL_ERROR_CODES.has(reason)) {
    return new CanonicalClientError(reason as CanonicalErrorCode, reason)
  }
  if (reason instanceof BridgeRpcClientError) {
    if (
      reason.code === JSONRPC_ERROR_CODES.UNAUTHORIZED ||
      reason.code === JSONRPC_ERROR_CODES.FORBIDDEN
    ) {
      return new CanonicalClientError('unauthorized', reason.message, { cause: reason })
    }
    if (reason.code === JSONRPC_ERROR_CODES.CANCELLED) {
      return createAbortError(reason.message)
    }
    if (reason.code === JSONRPC_ERROR_CODES.CONFLICT) {
      const wireCode =
        isPlainRecord(reason.data) && typeof reason.data.code === 'string'
          ? reason.data.code
          : reason.message
      const normalized =
        wireCode === 'closed' || wireCode === 'gap' || wireCode === 'stale' ? wireCode : 'stale'
      return new CanonicalClientError(normalized, reason.message, { cause: reason })
    }
    if (reason.code === JSONRPC_ERROR_CODES.METHOD_NOT_FOUND) {
      return new CanonicalClientError('unsupported', reason.message, { cause: reason })
    }
    if (reason.code === JSONRPC_ERROR_CODES.UNAVAILABLE) {
      const wireCode =
        isPlainRecord(reason.data) && typeof reason.data.code === 'string'
          ? reason.data.code
          : reason.message
      const normalized =
        wireCode === 'unsupported' || wireCode === 'unconfirmed' || wireCode === 'catchingUp'
          ? wireCode
          : 'unconfirmed'
      return new CanonicalClientError(normalized, reason.message, { cause: reason })
    }
    if (
      reason.code === JSONRPC_ERROR_CODES.INVALID_PARAMS ||
      reason.code === JSONRPC_ERROR_CODES.INVALID_REQUEST
    ) {
      return new CanonicalClientError('invalidRequest', reason.message, { cause: reason })
    }
    return reason
  }
  if (reason instanceof BridgePortClosedError) {
    return new CanonicalClientError('closed', reason.message, { cause: reason })
  }
  return reason instanceof Error ? reason : new Error(String(reason))
}

function parseJsonCall(raw: string, expectedMethod: string): ParsedCall {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (cause) {
    throw new CanonicalClientError('invalidRequest', `Invalid JSON call for '${expectedMethod}'`, {
      cause
    })
  }
  if (
    !isPlainRecord(parsed) ||
    !isValidU32Id(parsed.id) ||
    typeof parsed.method !== 'string' ||
    parsed.method !== expectedMethod
  ) {
    throw new CanonicalClientError(
      'invalidRequest',
      `Malformed Wasm call envelope for '${expectedMethod}'`
    )
  }
  return {
    id: parsed.id,
    method: parsed.method,
    params: parsed.params
  }
}

function parseAttachResult(raw: unknown, expectedWorkspaceId: string): CanonicalAttachResult {
  if (!isPlainRecord(raw)) {
    throw new CanonicalClientError('invalidRequest', 'workspace/attach returned non-object result')
  }
  if (!isValidU32Id(raw.scopeId)) {
    throw new CanonicalClientError('invalidRequest', 'workspace/attach returned invalid scopeId')
  }
  if (raw.workspaceId !== expectedWorkspaceId) {
    throw new CanonicalClientError(
      'unauthorized',
      `workspace/attach returned mismatched workspaceId`
    )
  }
  if (!isNonEmptyString(raw.machineId)) {
    throw new CanonicalClientError('invalidRequest', 'workspace/attach missing machineId')
  }
  if (!isNonEmptyString(raw.userId)) {
    throw new CanonicalClientError('invalidRequest', 'workspace/attach missing userId')
  }
  if (!isPlainRecord(raw.capabilities)) {
    throw new CanonicalClientError('invalidRequest', 'workspace/attach missing capabilities')
  }
  const caps = raw.capabilities
  const history = Boolean(caps.history)
  const inputReceipt = Boolean(caps.inputReceipt)
  const inputSubmit = Boolean(caps.inputSubmit) && inputReceipt
  const turnStop = Boolean(caps.turnStop)
  return {
    scopeId: raw.scopeId,
    workspaceId: expectedWorkspaceId,
    machineId: raw.machineId,
    userId: raw.userId,
    capabilities: {
      history,
      inputSubmit,
      inputReceipt,
      turnStop,
      ...(typeof caps.pageReplace === 'boolean' ? { pageReplace: caps.pageReplace } : {}),
      ...(typeof caps.viewDelta === 'number' || caps.viewDelta === null
        ? { viewDelta: caps.viewDelta }
        : {})
    }
  }
}

function parseCanonicalPage(raw: unknown): CanonicalPage {
  if (!isPlainRecord(raw)) {
    throw new CanonicalClientError('invalidRequest', 'Malformed canonical page payload')
  }
  // Accept nested `{ info }` if an extended harness emits it, or flattened wire `PageInfo`.
  const info = isPlainRecord(raw.info) ? raw.info : raw
  if (typeof raw.revision !== 'number' || !Number.isInteger(raw.revision) || raw.revision < 0) {
    throw new CanonicalClientError('invalidRequest', 'Canonical page missing valid revision')
  }
  if (!Array.isArray(raw.items)) {
    throw new CanonicalClientError('invalidRequest', 'Canonical page missing items array')
  }
  const before =
    info.before === null ? null : typeof info.before === 'string' ? info.before : undefined
  const after = info.after === null ? null : typeof info.after === 'string' ? info.after : undefined
  if (before === undefined || after === undefined) {
    throw new CanonicalClientError('gap', 'Canonical page missing explicit before/after cursors')
  }
  const consistency = info.consistency === 'live' ? 'live' : 'snapshot'
  const coverage: NextHistoryCoverage =
    info.coverage === 'complete' || info.coverage === 'partial' || info.coverage === 'limited'
      ? info.coverage
      : 'partial'
  const sync: NextHistorySyncKind =
    info.sync === 'local' ||
    info.sync === 'catchingUp' ||
    info.sync === 'pendingUpload' ||
    info.sync === 'failed'
      ? info.sync
      : 'local'
  return {
    revision: raw.revision,
    items: raw.items as CanonicalRow[],
    before,
    after,
    consistency,
    coverage,
    ...(info.coverageReason !== undefined
      ? { coverageReason: info.coverageReason as string | null }
      : {}),
    ...(info.anchor !== undefined ? { anchor: info.anchor as NextHistoryAnchorState | null } : {}),
    sync,
    ...(info.syncDetail !== undefined ? { syncDetail: info.syncDetail as string | null } : {})
  }
}

function applyCanonicalAppend(
  current: CanonicalPage,
  append: CanonicalAppendOutcome
): CanonicalPage {
  if (
    append.base !== current.revision ||
    append.revision === append.base ||
    append.rows.length === 0 ||
    append.rows.length > current.items.length
  ) {
    throw new CanonicalClientError('gap', 'Append baseline mismatch')
  }
  const byId = new Map<string, CanonicalAppendRow>()
  for (const row of append.rows) {
    if (!isNonEmptyString(row.id) || byId.has(row.id)) {
      throw new CanonicalClientError('gap', 'Append row id invalid or duplicated')
    }
    byId.set(row.id, row)
  }
  let applied = 0
  const items = current.items.map((row) => {
    const patch = byId.get(row.id)
    if (!patch) return row
    if (patch.version === row.version || patch.offset !== utf8ByteLength(row.body)) {
      throw new CanonicalClientError('gap', 'Append row version or UTF-8 byte offset mismatch')
    }
    applied += 1
    return {
      ...row,
      version: patch.version,
      body: row.body + patch.text
    }
  })
  if (applied !== byId.size) {
    throw new CanonicalClientError('gap', 'Append referenced unknown row')
  }
  return {
    revision: append.revision,
    items,
    before: append.info.before,
    after: append.info.after,
    consistency: append.info.consistency,
    coverage: append.info.coverage,
    ...(append.info.coverageReason !== undefined
      ? { coverageReason: append.info.coverageReason }
      : {}),
    ...(append.info.anchor !== undefined ? { anchor: append.info.anchor } : {}),
    sync: append.info.sync,
    ...(append.info.syncDetail !== undefined ? { syncDetail: append.info.syncDetail } : {})
  }
}

function applyCanonicalRowReplace(
  current: CanonicalPage,
  revision: number,
  row: CanonicalRow
): CanonicalPage {
  let found = false
  const items = current.items.map((existing) => {
    if (existing.id !== row.id) return existing
    found = true
    return row
  })
  if (!found) {
    items.push(row)
  }
  return { ...current, revision, items }
}

function toNextMessageRow(row: CanonicalRow): NextMessageRow {
  const detail = row.detail
  const normalizedDetail: NextHistoryRowDetail =
    isPlainRecord(detail) &&
    (detail.kind === 'turn' || detail.kind === 'message' || detail.kind === 'unavailable')
      ? (detail as unknown as NextHistoryRowDetail)
      : { kind: 'unavailable' }
  return {
    id: row.id,
    version: row.version,
    body: row.body,
    detail: normalizedDetail
  }
}

function toNextHistoryPage(page: CanonicalPage): NextHistoryPage {
  return {
    revision: page.revision,
    items: page.items.map(toNextMessageRow),
    info: {
      before: page.before,
      after: page.after,
      consistency: page.consistency,
      coverage: page.coverage,
      ...(page.coverageReason !== undefined ? { coverageReason: page.coverageReason } : {}),
      ...(page.anchor !== undefined ? { anchor: page.anchor } : {}),
      sync: page.sync,
      ...(page.syncDetail !== undefined ? { syncDetail: page.syncDetail } : {})
    }
  }
}

const DEFAULT_NAVIGATION_WINDOW_BYTES = 65_536
const NAVIGATION_MAX_PAGE_LIMIT = 128

function clampNavigationRows(limit: number): number {
  if (!Number.isFinite(limit)) return NAVIGATION_MAX_PAGE_LIMIT
  return Math.max(1, Math.min(NAVIGATION_MAX_PAGE_LIMIT, Math.floor(limit)))
}

function buildWireNavigationList(list: NavigationList): Record<string, unknown> {
  if (list.kind === 'active') {
    const wire: Record<string, unknown> = {
      kind: 'active',
      scope: list.scope,
      groupBy: list.groupBy,
      zone: list.zone
    }
    if (list.owners !== undefined) wire.owners = list.owners
    if (list.machines !== undefined) wire.machines = list.machines
    if (list.projects !== undefined) wire.projects = list.projects
    if (list.search !== undefined) wire.search = list.search
    return wire
  }
  const wire: Record<string, unknown> = {
    kind: 'archive',
    scope: list.scope,
    projectGroup: list.projectGroup,
    sort: list.sort
  }
  if (list.search !== undefined) wire.search = list.search
  return wire
}

function buildWireNavigationPart(part: NavigationPart): Record<string, unknown> {
  switch (part.kind) {
    case 'groups':
      return { kind: 'groups' }
    case 'roots':
      return { kind: 'roots', group: part.group, layout: part.layout }
    case 'children':
      return { kind: 'children', parent: part.parent, layout: part.layout }
    case 'locate':
      return {
        kind: 'locate',
        sessionId: part.sessionId,
        ...(part.layout !== undefined ? { layout: part.layout } : {})
      }
  }
}

function buildNavigationQuery(
  workspaceId: string,
  list: NavigationList,
  part: NavigationPart
): Record<string, unknown> {
  return {
    kind: 'navigation',
    workspaceId,
    list: buildWireNavigationList(list),
    part: buildWireNavigationPart(part)
  }
}

function unwrapNavGroupRow(row: CanonicalRow): NavGroupRow | null {
  const detail = row.detail
  if (!isPlainRecord(detail) || detail.kind === 'unavailable') return null
  if (detail.kind !== 'navGroup' || !isPlainRecord(detail.group)) return null
  return detail.group as unknown as NavGroupRow
}

function unwrapNavSessionRow(row: CanonicalRow): NavSessionRow | null {
  const detail = row.detail
  if (!isPlainRecord(detail) || detail.kind === 'unavailable') return null
  if (detail.kind !== 'navSession' || !isPlainRecord(detail.session)) return null
  return detail.session as unknown as NavSessionRow
}

function unwrapNavLocateRow(row: CanonicalRow): NavLocateRow | null {
  const detail = row.detail
  if (!isPlainRecord(detail) || detail.kind === 'unavailable') return null
  if (detail.kind !== 'navLocate' || !isPlainRecord(detail.locate)) return null
  return detail.locate as unknown as NavLocateRow
}

function unwrapRuntimeStateRow(row: CanonicalRow): CanonicalRuntimeStateRow | null {
  const detail = row.detail
  if (!isPlainRecord(detail) || detail.kind === 'unavailable') return null
  if (detail.kind !== 'runtimeState' || !isPlainRecord(detail.state)) return null
  const s = detail.state
  if (
    typeof s.agent !== 'string' ||
    typeof s.access !== 'string' ||
    typeof s.meta !== 'string' ||
    typeof s.permissions !== 'string' ||
    typeof s.cloud !== 'string'
  ) {
    return null
  }
  return s as unknown as CanonicalRuntimeStateRow
}

function unwrapInteractionRow(row: CanonicalRow): CanonicalInteractionRow | null {
  const detail = row.detail
  if (!isPlainRecord(detail) || detail.kind === 'unavailable') return null
  if (detail.kind !== 'interaction' || !isPlainRecord(detail.interaction)) return null
  const item = detail.interaction
  if (
    !isNonEmptyString(item.requestId) ||
    !isNonEmptyString(item.bindingToken) ||
    !Array.isArray(item.options) ||
    typeof item.requestedAtMs !== 'number'
  ) {
    return null
  }
  return item as unknown as CanonicalInteractionRow
}

function unwrapWorkspaceCatalogRow(row: CanonicalRow): CanonicalWorkspaceCatalogRow | null {
  const detail = row.detail
  if (!isPlainRecord(detail) || detail.kind === 'unavailable') return null
  if (detail.kind !== 'workspaceCatalog' || !isPlainRecord(detail.entry)) return null
  const entry = detail.entry
  if (!isNonEmptyString(entry.id) || typeof entry.kind !== 'string') return null
  if (
    entry.kind !== 'pinSection' &&
    entry.kind !== 'mcpServer' &&
    entry.kind !== 'agentRole' &&
    entry.kind !== 'bot' &&
    entry.kind !== 'projectGroup' &&
    entry.kind !== 'gitCommitIdentity'
  ) {
    return null
  }
  return entry as unknown as CanonicalWorkspaceCatalogRow
}

function parseOptionalString(
  value: unknown
): { ok: true; value: string | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined }
  if (typeof value !== 'string') return { ok: false }
  return { ok: true, value }
}

function parseOptionalBool(
  value: unknown
): { ok: true; value: boolean | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined }
  if (typeof value !== 'boolean') return { ok: false }
  return { ok: true, value }
}

function parseOptionalNonNegativeInt(
  value: unknown
): { ok: true; value: number | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined }
  if (!isNonNegativeInt(value)) return { ok: false }
  return { ok: true, value }
}

function parseAcpSessionModes(value: unknown): readonly CanonicalAcpSessionModeSummary[] | null {
  if (!Array.isArray(value)) return null
  const out: CanonicalAcpSessionModeSummary[] = []
  for (const item of value) {
    if (!isPlainRecord(item) || !isNonEmptyString(item.id) || typeof item.name !== 'string') {
      return null
    }
    const desc = parseOptionalString(item.description)
    if (!desc.ok) return null
    out.push({
      id: item.id,
      name: item.name,
      ...(desc.value !== undefined ? { description: desc.value } : {})
    })
  }
  return out
}

function parseAcpModels(value: unknown): readonly CanonicalAcpModelSummary[] | null {
  if (!Array.isArray(value)) return null
  const out: CanonicalAcpModelSummary[] = []
  for (const item of value) {
    if (!isPlainRecord(item) || !isNonEmptyString(item.modelId) || typeof item.name !== 'string') {
      return null
    }
    const desc = parseOptionalString(item.description)
    if (!desc.ok) return null
    out.push({
      modelId: item.modelId,
      name: item.name,
      ...(desc.value !== undefined ? { description: desc.value } : {})
    })
  }
  return out
}

function parseAcpConfigOptionChoices(
  value: unknown
): readonly CanonicalAcpConfigOptionChoice[] | null {
  if (!Array.isArray(value)) return null
  const out: CanonicalAcpConfigOptionChoice[] = []
  for (const item of value) {
    if (!isPlainRecord(item) || !isNonEmptyString(item.value) || typeof item.name !== 'string') {
      return null
    }
    const desc = parseOptionalString(item.description)
    if (!desc.ok) return null
    out.push({
      value: item.value,
      name: item.name,
      ...(desc.value !== undefined ? { description: desc.value } : {})
    })
  }
  return out
}

function parseAcpConfigOptions(value: unknown): readonly CanonicalAcpConfigOption[] | null {
  if (!Array.isArray(value)) return null
  const out: CanonicalAcpConfigOption[] = []
  for (const item of value) {
    if (!isPlainRecord(item) || !isNonEmptyString(item.id) || typeof item.name !== 'string') {
      return null
    }
    const category = parseOptionalString(item.category)
    const currentValue = parseOptionalString(item.currentValue)
    if (!category.ok || !currentValue.ok) return null
    let options: readonly CanonicalAcpConfigOptionChoice[] | undefined
    if (item.options !== undefined) {
      const parsedOptions = parseAcpConfigOptionChoices(item.options)
      if (!parsedOptions) return null
      options = parsedOptions
    }
    out.push({
      id: item.id,
      name: item.name,
      ...(category.value !== undefined ? { category: category.value } : {}),
      ...(currentValue.value !== undefined ? { currentValue: currentValue.value } : {}),
      ...(options !== undefined ? { options } : {})
    })
  }
  return out
}

function parseAcpCommands(value: unknown): readonly CanonicalAcpCommandSummary[] | null {
  if (!Array.isArray(value)) return null
  const out: CanonicalAcpCommandSummary[] = []
  for (const item of value) {
    if (!isPlainRecord(item) || !isNonEmptyString(item.name)) return null
    const desc = parseOptionalString(item.description)
    if (!desc.ok) return null
    out.push({
      name: item.name,
      ...(desc.value !== undefined ? { description: desc.value } : {})
    })
  }
  return out
}

function parseCanonicalMachineFlockRow(entry: unknown): CanonicalMachineFlockRow | null {
  if (!isPlainRecord(entry) || !isNonEmptyString(entry.id) || typeof entry.kind !== 'string') {
    return null
  }
  switch (entry.kind) {
    case 'agentConfig':
    case 'localProject':
    case 'dotlodyPath':
    case 'capability':
      return entry as unknown as CanonicalMachineFlockRow
    case 'acpCapability': {
      if (
        !isNonEmptyString(entry.machineId) ||
        !isNonEmptyString(entry.cliType) ||
        !isNonEmptyString(entry.agentType) ||
        !isNonNegativeInt(entry.fetchedAt) ||
        !isNonNegativeInt(entry.revision)
      ) {
        return null
      }
      const cacheVersion = parseOptionalNonNegativeInt(entry.cacheVersion)
      const provenance = parseOptionalString(entry.provenance)
      const sourceVersion = parseOptionalString(entry.sourceVersion)
      const acknowledgedSteer = parseOptionalBool(entry.acknowledgedSteer)
      const sessionFork = parseOptionalBool(entry.sessionFork)
      const sessionTitle = parseOptionalBool(entry.sessionTitle)
      const systemPrompt = parseOptionalBool(entry.systemPrompt)
      const sessionForkWorktree = parseOptionalBool(entry.sessionForkWorktree)
      if (
        !cacheVersion.ok ||
        !provenance.ok ||
        !sourceVersion.ok ||
        !acknowledgedSteer.ok ||
        !sessionFork.ok ||
        !sessionTitle.ok ||
        !systemPrompt.ok ||
        !sessionForkWorktree.ok
      ) {
        return null
      }
      let goalActions: readonly string[] | undefined
      if (entry.goalActions !== undefined) {
        if (!Array.isArray(entry.goalActions) || !entry.goalActions.every(isNonEmptyString)) {
          return null
        }
        goalActions = [...entry.goalActions]
      }
      let modes: readonly CanonicalAcpSessionModeSummary[] | undefined
      if (entry.modes !== undefined) {
        const parsed = parseAcpSessionModes(entry.modes)
        if (!parsed) return null
        modes = parsed
      }
      let models: readonly CanonicalAcpModelSummary[] | undefined
      if (entry.models !== undefined) {
        const parsed = parseAcpModels(entry.models)
        if (!parsed) return null
        models = parsed
      }
      let configOptions: readonly CanonicalAcpConfigOption[] | undefined
      if (entry.configOptions !== undefined) {
        const parsed = parseAcpConfigOptions(entry.configOptions)
        if (!parsed) return null
        configOptions = parsed
      }
      let availableCommands: readonly CanonicalAcpCommandSummary[] | undefined
      if (entry.availableCommands !== undefined) {
        const parsed = parseAcpCommands(entry.availableCommands)
        if (!parsed) return null
        availableCommands = parsed
      }
      return {
        kind: 'acpCapability',
        id: entry.id,
        machineId: entry.machineId,
        cliType: entry.cliType,
        agentType: entry.agentType,
        ...(cacheVersion.value !== undefined ? { cacheVersion: cacheVersion.value } : {}),
        ...(provenance.value !== undefined ? { provenance: provenance.value } : {}),
        ...(sourceVersion.value !== undefined ? { sourceVersion: sourceVersion.value } : {}),
        ...(acknowledgedSteer.value !== undefined
          ? { acknowledgedSteer: acknowledgedSteer.value }
          : {}),
        ...(sessionFork.value !== undefined ? { sessionFork: sessionFork.value } : {}),
        ...(sessionTitle.value !== undefined ? { sessionTitle: sessionTitle.value } : {}),
        ...(systemPrompt.value !== undefined ? { systemPrompt: systemPrompt.value } : {}),
        ...(sessionForkWorktree.value !== undefined
          ? { sessionForkWorktree: sessionForkWorktree.value }
          : {}),
        ...(goalActions !== undefined ? { goalActions } : {}),
        ...(modes !== undefined ? { modes } : {}),
        ...(models !== undefined ? { models } : {}),
        ...(configOptions !== undefined ? { configOptions } : {}),
        ...(availableCommands !== undefined ? { availableCommands } : {}),
        fetchedAt: entry.fetchedAt,
        revision: entry.revision
      }
    }
    case 'providerSetup': {
      if (
        !isNonEmptyString(entry.machineId) ||
        !isNonEmptyString(entry.provider) ||
        !isNonEmptyString(entry.status) ||
        !isNonNegativeInt(entry.updatedAtMs) ||
        !isNonNegativeInt(entry.revision)
      ) {
        return null
      }
      return {
        kind: 'providerSetup',
        id: entry.id,
        machineId: entry.machineId,
        provider: entry.provider,
        status: entry.status,
        updatedAtMs: entry.updatedAtMs,
        revision: entry.revision
      }
    }
    case 'rateLimit': {
      if (
        !isNonEmptyString(entry.machineId) ||
        !isNonEmptyString(entry.limitId) ||
        !isNonEmptyString(entry.status) ||
        !isNonNegativeInt(entry.updatedAtMs) ||
        !isNonNegativeInt(entry.revision)
      ) {
        return null
      }
      const agentConfigId = parseOptionalString(entry.agentConfigId)
      const cliType = parseOptionalString(entry.cliType)
      const resetAtMs = parseOptionalNonNegativeInt(entry.resetAtMs)
      if (!agentConfigId.ok || !cliType.ok || !resetAtMs.ok) return null
      return {
        kind: 'rateLimit',
        id: entry.id,
        machineId: entry.machineId,
        ...(agentConfigId.value !== undefined ? { agentConfigId: agentConfigId.value } : {}),
        ...(cliType.value !== undefined ? { cliType: cliType.value } : {}),
        limitId: entry.limitId,
        status: entry.status,
        ...(resetAtMs.value !== undefined ? { resetAtMs: resetAtMs.value } : {}),
        updatedAtMs: entry.updatedAtMs,
        revision: entry.revision
      }
    }
    default:
      return null
  }
}

function unwrapMachineFlockRow(row: CanonicalRow): CanonicalMachineFlockRow | null {
  const detail = row.detail
  if (!isPlainRecord(detail) || detail.kind === 'unavailable') return null
  if (detail.kind !== 'machineFlock' || !isPlainRecord(detail.entry)) return null
  return parseCanonicalMachineFlockRow(detail.entry)
}

function unwrapScheduleRow(row: CanonicalRow): CanonicalScheduleRow | null {
  const detail = row.detail
  if (!isPlainRecord(detail) || detail.kind === 'unavailable') return null
  if (detail.kind !== 'schedule' || !isPlainRecord(detail.schedule)) return null
  const sched = detail.schedule
  if (!isNonEmptyString(sched.scheduleId) || typeof sched.title !== 'string') return null
  return sched as unknown as CanonicalScheduleRow
}

function unwrapBotRow(row: CanonicalRow): CanonicalBotRow | null {
  const detail = row.detail
  if (!isPlainRecord(detail) || detail.kind === 'unavailable') return null
  if (detail.kind !== 'bot' || !isPlainRecord(detail.bot)) return null
  const bot = detail.bot
  if (!isNonEmptyString(bot.id) || typeof bot.name !== 'string') return null
  return bot as unknown as CanonicalBotRow
}

function unwrapSessionMetaRow(row: CanonicalRow): CanonicalSessionMetaRow | null {
  const detail = row.detail
  if (!isPlainRecord(detail) || detail.kind === 'unavailable') return null
  if (detail.kind !== 'session' || !isNonEmptyString(detail.machineId)) return null
  return {
    id: row.id,
    title: row.body,
    machineId: detail.machineId,
    ...(typeof detail.projectId === 'string' ? { projectId: detail.projectId } : {}),
    ...(typeof detail.projectName === 'string' ? { projectName: detail.projectName } : {}),
    updatedAt: typeof detail.updatedAt === 'number' ? detail.updatedAt : 0,
    createdAt: typeof detail.createdAt === 'number' ? detail.createdAt : 0,
    status: typeof detail.status === 'string' ? detail.status : 'idle',
    archived: detail.archived === true,
    ...(typeof detail.activeTurnId === 'string' ? { activeTurnId: detail.activeTurnId } : {}),
    isPinned: detail.isPinned === true,
    unread: detail.unread === true,
    ...(typeof detail.failedUserMsgId === 'string'
      ? { failedUserMsgId: detail.failedUserMsgId }
      : {}),
    readOnly: detail.readOnly === true
  }
}

function mapWatchEventToCanonicalData<T>(
  event: CanonicalWatchEvent,
  unwrap: (row: CanonicalRow) => T | null
): CanonicalViewWatchEvent<T> | null {
  const unwrapAll = (page: CanonicalPage): T[] => {
    const items: T[] = []
    for (const row of page.items) {
      const item = unwrap(row)
      if (item !== null) items.push(item)
    }
    return items
  }
  switch (event.kind) {
    case 'snapshot':
      return {
        kind: 'snapshot',
        items: unwrapAll(event.page),
        revision: event.page.revision,
        consistency: event.page.consistency
      }
    case 'replacePage':
      return {
        kind: 'replace',
        items: unwrapAll(event.page),
        revision: event.page.revision,
        consistency: event.page.consistency
      }
    case 'replaceRow': {
      const item = unwrap(event.row)
      if (item === null) {
        return { kind: 'remove', ids: [event.row.id], revision: event.revision }
      }
      return { kind: 'upsert', items: [item], revision: event.revision }
    }
    case 'append':
      return null
    case 'closed':
      return {
        kind: 'closed',
        ...(event.reason !== undefined ? { reason: event.reason } : {})
      }
    case 'invalidated':
      return {
        kind: 'invalidated',
        scopeId: event.scopeId,
        ...(event.reason !== undefined ? { reason: event.reason } : {})
      }
  }
}

function parseNavigationMoveResult(raw: unknown, idField: 'sessionId' | 'sectionId'): void {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw[idField]) ||
    typeof raw.layoutRevision !== 'number' ||
    !Number.isInteger(raw.layoutRevision) ||
    raw.layoutRevision < 0
  ) {
    throw new CanonicalClientError(
      'invalidRequest',
      `Malformed navigation move result for '${idField}'`
    )
  }
}

function toNavPage<T>(page: CanonicalPage, unwrap: (row: CanonicalRow) => T | null): NavPage<T> {
  const items: T[] = []
  for (const row of page.items) {
    const item = unwrap(row)
    if (item !== null) items.push(item)
  }
  return {
    layoutRevision: page.revision,
    items,
    after: page.after,
    hasAfter: page.after !== null,
    consistency: page.consistency
  }
}

function mapWatchEventToNavigation<T>(
  event: CanonicalWatchEvent,
  unwrap: (row: CanonicalRow) => T | null
): NavigationWatchEvent<T> | null {
  switch (event.kind) {
    case 'snapshot':
      return { kind: 'snapshot', page: toNavPage(event.page, unwrap) }
    case 'replacePage':
      return { kind: 'replace', page: toNavPage(event.page, unwrap) }
    case 'replaceRow': {
      const item = unwrap(event.row)
      if (item === null) {
        return { kind: 'remove', layoutRevision: event.revision, ids: [event.row.id] }
      }
      return { kind: 'upsert', layoutRevision: event.revision, items: [item] }
    }
    case 'append':
      return null
    case 'closed':
      return {
        kind: 'closed',
        ...(event.reason !== undefined ? { reason: event.reason } : {})
      }
    case 'invalidated':
      return {
        kind: 'invalidated',
        scopeId: event.scopeId,
        ...(event.reason !== undefined ? { reason: event.reason } : {})
      }
  }
}

function parseRefreshOutcome(
  rawJson: string
): { kind: 'unchanged' } | { kind: 'snapshot'; page: CanonicalPage } {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (cause) {
    throw new CanonicalClientError('invalidRequest', 'Invalid JSON from receive_refresh', { cause })
  }
  if (parsed === null || parsed === 'unchanged') {
    return { kind: 'unchanged' }
  }
  if (isPlainRecord(parsed)) {
    if (parsed.kind === 'unchanged' || parsed.state === 'unchanged' || parsed.unchanged === true) {
      return { kind: 'unchanged' }
    }
    if (isPlainRecord(parsed.page)) {
      return { kind: 'snapshot', page: parseCanonicalPage(parsed.page) }
    }
  }
  return { kind: 'snapshot', page: parseCanonicalPage(parsed) }
}

function parseStopOutcome(rawJson: string): CanonicalStopOutcome {
  const parsed = JSON.parse(rawJson) as unknown
  if (parsed === 'applied' || parsed === 'stale') return parsed
  throw new CanonicalClientError(
    'invalidRequest',
    `Unexpected turn/stop outcome: ${String(parsed)}`
  )
}

const QUEUE_WITHDRAW_OUTCOMES: ReadonlySet<string> = new Set<string>([
  'withdrawn',
  'started',
  'unconfirmed',
  'missing'
])

const INTERACTION_RESPOND_OUTCOMES: ReadonlySet<string> = new Set<string>([
  'accepted',
  'alreadyAnswered',
  'expired',
  'stale',
  'withdrawn'
])

function isReceiptValue(value: unknown): value is AppServerInputReceipt {
  return (
    value === 'unknown' ||
    value === 'accepted' ||
    value === 'savedInOrder' ||
    value === 'taken' ||
    value === 'rejected' ||
    value === 'abandoned'
  )
}

function parseReceipt(rawJson: string): AppServerInputReceipt {
  const parsed = JSON.parse(rawJson) as unknown
  if (isReceiptValue(parsed)) {
    return parsed
  }
  throw new CanonicalClientError('invalidRequest', `Unexpected receipt outcome: ${String(parsed)}`)
}

function parseInputKey(raw: unknown, label: string): CanonicalInputKey {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.inputId) ||
    !isPlainRecord(raw.target) ||
    !isNonEmptyString(raw.target.workspaceId) ||
    !isNonEmptyString(raw.target.sessionId) ||
    !isNonEmptyString(raw.target.machineId)
  ) {
    throw new CanonicalClientError('invalidRequest', `Malformed ${label} key`)
  }
  return {
    target: {
      workspaceId: raw.target.workspaceId,
      sessionId: raw.target.sessionId,
      machineId: raw.target.machineId
    },
    inputId: raw.inputId
  }
}

function parseInputRetryResult(raw: unknown): CanonicalInputRetryResult {
  if (!isPlainRecord(raw) || !isReceiptValue(raw.receipt) || typeof raw.retried !== 'boolean') {
    throw new CanonicalClientError('invalidRequest', 'Malformed input/retry result')
  }
  return {
    key: parseInputKey(raw.key, 'input/retry'),
    receipt: raw.receipt,
    retried: raw.retried
  }
}

function parseInputAbandonResult(raw: unknown): CanonicalInputAbandonResult {
  if (!isPlainRecord(raw) || !isReceiptValue(raw.receipt) || typeof raw.abandoned !== 'boolean') {
    throw new CanonicalClientError('invalidRequest', 'Malformed input/abandon result')
  }
  return {
    key: parseInputKey(raw.key, 'input/abandon'),
    abandoned: raw.abandoned,
    receipt: raw.receipt
  }
}

function parseQueueMoveResult(raw: unknown): CanonicalQueueMoveResult {
  if (
    !isPlainRecord(raw) ||
    typeof raw.moved !== 'boolean' ||
    !isNonEmptyString(raw.queueItemId) ||
    !isNonEmptyString(raw.inputId)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed queue/move result')
  }
  return {
    moved: raw.moved,
    queueItemId: raw.queueItemId,
    inputId: raw.inputId
  }
}

function parseQueueEditResult(raw: unknown): CanonicalQueueEditResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.queueItemId) ||
    !isNonEmptyString(raw.inputId) ||
    typeof raw.editing !== 'boolean' ||
    typeof raw.paused !== 'boolean'
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed queue/edit result')
  }
  return {
    queueItemId: raw.queueItemId,
    inputId: raw.inputId,
    editing: raw.editing,
    paused: raw.paused,
    ...(typeof raw.text === 'string' ? { text: raw.text } : {}),
    ...(typeof raw.editToken === 'string' ? { editToken: raw.editToken } : {}),
    ...(typeof raw.editingStartedAt === 'number' ? { editingStartedAt: raw.editingStartedAt } : {}),
    ...(typeof raw.version === 'string' ? { version: raw.version } : {}),
    ...(typeof raw.operationId === 'string' ? { operationId: raw.operationId } : {}),
    ...(typeof raw.hasAttachments === 'boolean' ? { hasAttachments: raw.hasAttachments } : {}),
    ...(typeof raw.hasQuotes === 'boolean' ? { hasQuotes: raw.hasQuotes } : {}),
    ...(typeof raw.replayed === 'boolean' ? { replayed: raw.replayed } : {})
  }
}

function parseQueuePromoteResult(raw: unknown): CanonicalQueuePromoteResult {
  if (
    !isPlainRecord(raw) ||
    typeof raw.promoted !== 'boolean' ||
    !isNonEmptyString(raw.queueItemId) ||
    !isNonEmptyString(raw.inputId) ||
    typeof raw.queuePaused !== 'boolean'
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed queue/promote result')
  }
  return {
    promoted: raw.promoted,
    queueItemId: raw.queueItemId,
    inputId: raw.inputId,
    ...(typeof raw.interruptedTurnId === 'string'
      ? { interruptedTurnId: raw.interruptedTurnId }
      : {}),
    queuePaused: raw.queuePaused
  }
}

function parseQueueWithdrawResult(raw: unknown): CanonicalQueueWithdrawResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.queueItemId) ||
    !isNonEmptyString(raw.inputId) ||
    typeof raw.outcome !== 'string' ||
    !QUEUE_WITHDRAW_OUTCOMES.has(raw.outcome)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed queue/withdraw result')
  }
  return {
    queueItemId: raw.queueItemId,
    inputId: raw.inputId,
    outcome: raw.outcome as CanonicalQueueWithdrawOutcome
  }
}

function parseInteractionRespondResult(raw: unknown): CanonicalInteractionRespondResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.requestId) ||
    typeof raw.outcome !== 'string' ||
    !INTERACTION_RESPOND_OUTCOMES.has(raw.outcome)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed interaction/respond result')
  }
  return {
    requestId: raw.requestId,
    outcome: raw.outcome as CanonicalInteractionRespondOutcome
  }
}

function parseDraftSaveResult(raw: unknown): CanonicalDraftSaveResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.draftId) ||
    typeof raw.version !== 'number' ||
    !Number.isInteger(raw.version) ||
    raw.version < 0
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed draft/save result')
  }
  return {
    draftId: raw.draftId,
    version: raw.version,
    ...(typeof raw.updatedAtMs === 'number' ? { updatedAtMs: raw.updatedAtMs } : {})
  }
}

function parseDraftClearResult(raw: unknown): CanonicalDraftClearResult {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.draftId) || typeof raw.cleared !== 'boolean') {
    throw new CanonicalClientError('invalidRequest', 'Malformed draft/clear result')
  }
  return {
    draftId: raw.draftId,
    cleared: raw.cleared
  }
}

const SESSION_BATCH_OPS: ReadonlySet<string> = new Set<string>([
  'archive',
  'unarchive',
  'pin',
  'unpin',
  'delete',
  'markRead',
  'markUnread'
])

const CATALOG_ENTITY_KINDS: ReadonlySet<string> = new Set<string>([
  'mcp',
  'role',
  'shortcut',
  'pinSection',
  'projectGroup',
  'gitCommitIdentity'
])

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function parseSessionCreateResult(raw: unknown): CanonicalSessionCreateCommandResult {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.sessionId) || typeof raw.created !== 'boolean') {
    throw new CanonicalClientError('invalidRequest', 'Malformed session/create result')
  }
  return { sessionId: raw.sessionId, created: raw.created }
}

function parseSessionRenameResult(raw: unknown): CanonicalSessionRenameCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.sessionId) ||
    typeof raw.title !== 'string' ||
    !isNonNegativeInt(raw.revision)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed session/rename result')
  }
  return { sessionId: raw.sessionId, title: raw.title, revision: raw.revision }
}

function parseSessionSetArchivedResult(raw: unknown): CanonicalSessionSetArchivedCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.sessionId) ||
    typeof raw.archived !== 'boolean' ||
    !isNonNegativeInt(raw.revision)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed session/setArchived result')
  }
  return { sessionId: raw.sessionId, archived: raw.archived, revision: raw.revision }
}

function parseSessionSetPinnedResult(raw: unknown): CanonicalSessionSetPinnedCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.sessionId) ||
    typeof raw.pinned !== 'boolean' ||
    !isNonNegativeInt(raw.revision) ||
    (raw.pinSectionId !== undefined && typeof raw.pinSectionId !== 'string')
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed session/setPinned result')
  }
  return {
    sessionId: raw.sessionId,
    pinned: raw.pinned,
    ...(typeof raw.pinSectionId === 'string' ? { pinSectionId: raw.pinSectionId } : {}),
    revision: raw.revision
  }
}

function parseSessionDeleteResult(raw: unknown): CanonicalSessionDeleteCommandResult {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.sessionId) || typeof raw.deleted !== 'boolean') {
    throw new CanonicalClientError('invalidRequest', 'Malformed session/delete result')
  }
  return { sessionId: raw.sessionId, deleted: raw.deleted }
}

function parseSessionBatchResult(raw: unknown): CanonicalSessionBatchCommandResult {
  if (
    !isPlainRecord(raw) ||
    typeof raw.op !== 'string' ||
    !SESSION_BATCH_OPS.has(raw.op) ||
    !Array.isArray(raw.outcomes)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed session/batch result')
  }
  const outcomes: CanonicalSessionBatchItemOutcome[] = []
  for (const item of raw.outcomes) {
    if (
      !isPlainRecord(item) ||
      !isNonEmptyString(item.sessionId) ||
      typeof item.applied !== 'boolean' ||
      (item.errorCode !== undefined && typeof item.errorCode !== 'string')
    ) {
      throw new CanonicalClientError('invalidRequest', 'Malformed session/batch outcome')
    }
    outcomes.push({
      sessionId: item.sessionId,
      applied: item.applied,
      ...(typeof item.errorCode === 'string' ? { errorCode: item.errorCode } : {})
    })
  }
  return { op: raw.op as CanonicalSessionBatchOp, outcomes }
}

function parseSessionCreateTabResult(raw: unknown): CanonicalSessionCreateTabCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.parentSessionId) ||
    !isNonEmptyString(raw.tabSessionId) ||
    typeof raw.created !== 'boolean'
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed session/createTab result')
  }
  return {
    parentSessionId: raw.parentSessionId,
    tabSessionId: raw.tabSessionId,
    created: raw.created
  }
}

function parseSessionNewChildResult(raw: unknown): CanonicalSessionNewChildCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.parentSessionId) ||
    !isNonEmptyString(raw.childSessionId) ||
    typeof raw.created !== 'boolean'
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed session/newChild result')
  }
  return {
    parentSessionId: raw.parentSessionId,
    childSessionId: raw.childSessionId,
    created: raw.created
  }
}

function parseSettingsChangeResult(raw: unknown): CanonicalSettingsChangeCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.scope) ||
    !isNonEmptyString(raw.version) ||
    typeof raw.applied !== 'boolean' ||
    (raw.targetId !== undefined && typeof raw.targetId !== 'string')
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed settings/change result')
  }
  return {
    scope: raw.scope,
    ...(typeof raw.targetId === 'string' ? { targetId: raw.targetId } : {}),
    version: raw.version,
    applied: raw.applied
  }
}

function parseScheduleSaveResult(raw: unknown): CanonicalScheduleSaveCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.scheduleId) ||
    !isNonNegativeInt(raw.contentRevision) ||
    !isNonEmptyString(raw.activationId) ||
    typeof raw.saved !== 'boolean'
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed schedule/save result')
  }
  return {
    scheduleId: raw.scheduleId,
    contentRevision: raw.contentRevision,
    activationId: raw.activationId,
    saved: raw.saved
  }
}

function parseScheduleRunResult(raw: unknown): CanonicalScheduleRunCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.scheduleId) ||
    !isNonEmptyString(raw.runId) ||
    typeof raw.accepted !== 'boolean'
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed schedule/run result')
  }
  return {
    scheduleId: raw.scheduleId,
    runId: raw.runId,
    accepted: raw.accepted
  }
}

function parseAutomationConfigureResult(raw: unknown): CanonicalAutomationConfigureCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.sessionId) ||
    !isNonEmptyString(raw.optionKey) ||
    !isNonNegativeInt(raw.revision)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed automation/configure result')
  }
  return {
    sessionId: raw.sessionId,
    optionKey: raw.optionKey,
    revision: raw.revision
  }
}

function parseAutomationCancelResult(raw: unknown): CanonicalAutomationCancelCommandResult {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.waitId) || typeof raw.canceled !== 'boolean') {
    throw new CanonicalClientError('invalidRequest', 'Malformed automation/cancel result')
  }
  return { waitId: raw.waitId, canceled: raw.canceled }
}

function parseProviderInstallResult(raw: unknown): CanonicalProviderInstallCommandResult {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.jobId) || !isNonEmptyString(raw.stage)) {
    throw new CanonicalClientError('invalidRequest', 'Malformed provider/install result')
  }
  return { jobId: raw.jobId, stage: raw.stage }
}

function parseProviderProbeResult(raw: unknown): CanonicalProviderProbeCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.agentConfigId) ||
    !isNonEmptyString(raw.stage) ||
    (raw.version !== undefined && typeof raw.version !== 'string')
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed provider/probe result')
  }
  return {
    agentConfigId: raw.agentConfigId,
    stage: raw.stage,
    ...(typeof raw.version === 'string' ? { version: raw.version } : {})
  }
}

function parseProviderAuthenticateResult(raw: unknown): CanonicalProviderAuthenticateCommandResult {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.attemptId) || !isNonEmptyString(raw.stage)) {
    throw new CanonicalClientError('invalidRequest', 'Malformed provider/authenticate result')
  }
  return { attemptId: raw.attemptId, stage: raw.stage }
}

function parseCatalogCreateResult(raw: unknown): CanonicalCatalogCreateCommandResult {
  if (
    !isPlainRecord(raw) ||
    typeof raw.kind !== 'string' ||
    !CATALOG_ENTITY_KINDS.has(raw.kind) ||
    !isNonEmptyString(raw.id) ||
    !isNonEmptyString(raw.version)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed catalog/create result')
  }
  return { kind: raw.kind as CanonicalCatalogEntityKind, id: raw.id, version: raw.version }
}

function parseCatalogUpdateResult(raw: unknown): CanonicalCatalogUpdateCommandResult {
  if (
    !isPlainRecord(raw) ||
    typeof raw.kind !== 'string' ||
    !CATALOG_ENTITY_KINDS.has(raw.kind) ||
    !isNonEmptyString(raw.id) ||
    !isNonEmptyString(raw.version)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed catalog/update result')
  }
  return { kind: raw.kind as CanonicalCatalogEntityKind, id: raw.id, version: raw.version }
}

function parseCatalogDeleteResult(raw: unknown): CanonicalCatalogDeleteCommandResult {
  if (
    !isPlainRecord(raw) ||
    typeof raw.kind !== 'string' ||
    !CATALOG_ENTITY_KINDS.has(raw.kind) ||
    !isNonEmptyString(raw.id) ||
    typeof raw.deleted !== 'boolean'
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed catalog/delete result')
  }
  return { kind: raw.kind as CanonicalCatalogEntityKind, id: raw.id, deleted: raw.deleted }
}

function parseProjectAddResult(raw: unknown): CanonicalProjectAddCommandResult {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.projectId) || typeof raw.added !== 'boolean') {
    throw new CanonicalClientError('invalidRequest', 'Malformed project/add result')
  }
  return { projectId: raw.projectId, added: raw.added }
}

function parseProjectRemoveResult(raw: unknown): CanonicalProjectRemoveCommandResult {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.projectId) || typeof raw.removed !== 'boolean') {
    throw new CanonicalClientError('invalidRequest', 'Malformed project/remove result')
  }
  return { projectId: raw.projectId, removed: raw.removed }
}

function parseProjectArchiveResult(raw: unknown): CanonicalProjectArchiveCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.projectId) ||
    typeof raw.archived !== 'boolean'
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed project/archive result')
  }
  return { projectId: raw.projectId, archived: raw.archived }
}

function parseProjectEnableResult(raw: unknown): CanonicalProjectEnableCommandResult {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.projectId) || typeof raw.enabled !== 'boolean') {
    throw new CanonicalClientError('invalidRequest', 'Malformed project/enable result')
  }
  return { projectId: raw.projectId, enabled: raw.enabled }
}

function parseProjectStopResult(raw: unknown): CanonicalProjectStopCommandResult {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.projectId) || typeof raw.stopped !== 'boolean') {
    throw new CanonicalClientError('invalidRequest', 'Malformed project/stop result')
  }
  return { projectId: raw.projectId, stopped: raw.stopped }
}

function parseAgentRenameResult(raw: unknown): CanonicalAgentRenameCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.agentConfigId) ||
    typeof raw.name !== 'string' ||
    !isNonNegativeInt(raw.revision)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed agent/rename result')
  }
  return { agentConfigId: raw.agentConfigId, name: raw.name, revision: raw.revision }
}

function parseAgentDeleteResult(raw: unknown): CanonicalAgentDeleteCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.agentConfigId) ||
    typeof raw.deleted !== 'boolean'
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed agent/delete result')
  }
  return { agentConfigId: raw.agentConfigId, deleted: raw.deleted }
}

function parseAgentSelectSessionModelResult(
  raw: unknown
): CanonicalAgentSelectSessionModelCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.sessionId) ||
    (raw.agentConfigId !== undefined && typeof raw.agentConfigId !== 'string') ||
    (raw.modelId !== undefined && typeof raw.modelId !== 'string') ||
    (raw.modeId !== undefined && typeof raw.modeId !== 'string')
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed agent/selectSessionModel result')
  }
  return {
    sessionId: raw.sessionId,
    ...(typeof raw.agentConfigId === 'string' ? { agentConfigId: raw.agentConfigId } : {}),
    ...(typeof raw.modelId === 'string' ? { modelId: raw.modelId } : {}),
    ...(typeof raw.modeId === 'string' ? { modeId: raw.modeId } : {})
  }
}

function assertExpectedScope(result: unknown, expectedScopeId: number): void {
  if (isPlainRecord(result) && 'scopeId' in result && result.scopeId !== undefined) {
    if (result.scopeId !== expectedScopeId) {
      throw new CanonicalClientError('unauthorized', 'Response scopeId does not match attachment')
    }
  }
}

/**
 * Production Electron renderer client speaking exclusively the 11 canonical
 * top-level `lody-app-protocol` methods through `AppServerBridgeClient` and
 * the portable `lody-next-wasm` state machine.
 */
export function createCanonicalWorkspaceClient(
  options: CreateCanonicalWorkspaceClientOptions
): CanonicalWorkspaceClient {
  const { bridge, wasm, workspaceId } = options
  const defaultTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS

  let attachInfo: CanonicalAttachResult | null = null
  let attachPromise: Promise<CanonicalAttachResult> | null = null
  let detachPromise: Promise<void> | null = null
  let wasmClient: CanonicalWasmClientLike | null = null
  let stopNotifications: (() => void) | null = null
  let stopDisconnected: (() => void) | null = null
  let revoked = false
  let detached = false
  let disconnected = false

  const watches = new Map<number, ActiveWatchEntry>()
  const inFlight = new Map<number, InFlightRequest>()
  const commandInFlight = new Set<InFlightRequest>()

  const getAliveError = (): CanonicalClientError | null => {
    if (revoked) return new CanonicalClientError('unauthorized', 'Canonical scope invalidated')
    if (detached) return new CanonicalClientError('closed', 'Canonical workspace client detached')
    if (disconnected) {
      return new CanonicalClientError('closed', 'Canonical workspace client disconnected')
    }
    return null
  }

  const requireOpenClient = (): {
    client: CanonicalWasmClientLike
    info: CanonicalAttachResult
  } => {
    const err = getAliveError()
    if (err) throw err
    if (!wasmClient || !attachInfo) {
      throw new CanonicalClientError('closed', 'Canonical workspace client is not attached')
    }
    return { client: wasmClient, info: attachInfo }
  }

  const cleanupSubscriptions = (): void => {
    stopNotifications?.()
    stopNotifications = null
    stopDisconnected?.()
    stopDisconnected = null
  }

  const freeWasmClient = (): void => {
    const handle = wasmClient
    wasmClient = null
    if (!handle) return
    try {
      handle.free()
    } catch {
      // Idempotent teardown must not mask the primary revocation/detach reason.
    }
  }

  const cancelQueuedSafely = (id: number): boolean => {
    try {
      return bridge.cancelQueuedRequest(id)
    } catch {
      return false
    }
  }

  const rejectAllInFlight = (error: Error): void => {
    const pending = [...inFlight.entries()]
    inFlight.clear()
    for (const [id, entry] of pending) {
      cancelQueuedSafely(id)
      entry.reject(error)
    }
    const pendingCommands = [...commandInFlight]
    commandInFlight.clear()
    for (const entry of pendingCommands) {
      entry.reject(error)
    }
  }

  const closeWatchLocally = (entry: ActiveWatchEntry): void => {
    entry.closed = true
    entry.bufferedNotices.length = 0
    watches.delete(entry.watchId)
    if (entry.pendingRefreshId !== null) {
      const refreshId = entry.pendingRefreshId
      entry.pendingRefreshId = null
      cancelQueuedSafely(refreshId)
    }
  }

  const poisonRevoked = (reason?: string): void => {
    if (revoked) return
    revoked = true
    const scopeId = attachInfo?.scopeId ?? 0
    const activeWatches = [...watches.values()]
    watches.clear()
    for (const entry of activeWatches) {
      closeWatchLocally(entry)
    }
    cleanupSubscriptions()
    freeWasmClient()
    const error = new CanonicalClientError('unauthorized', reason ?? 'Canonical scope invalidated')
    rejectAllInFlight(error)
    for (const entry of activeWatches) {
      try {
        entry.onEvent({
          kind: 'invalidated',
          scopeId,
          ...(reason !== undefined ? { reason } : {})
        })
      } catch {
        // Subscriber errors must not prevent clearing remaining watches.
      }
    }
  }

  const handleDisconnected = (reason?: string): void => {
    if (disconnected || revoked || detached) return
    disconnected = true
    const handle = wasmClient
    try {
      handle?.disconnect?.()
    } catch {
      // Ignore disconnect hook failures during teardown.
    }
    const activeWatches = [...watches.values()]
    watches.clear()
    for (const entry of activeWatches) {
      closeWatchLocally(entry)
    }
    cleanupSubscriptions()
    freeWasmClient()
    const error = new CanonicalClientError('closed', reason ?? 'Canonical transport disconnected')
    rejectAllInFlight(error)
    for (const entry of activeWatches) {
      try {
        entry.onEvent({ kind: 'closed', reason: reason ?? 'disconnected' })
      } catch {
        // Subscriber errors must not break teardown.
      }
    }
  }

  const sendCallCancel = (targetId: number): void => {
    if (getAliveError()) return
    const handle = wasmClient
    if (!handle) return
    try {
      if (typeof handle.call_cancel === 'function') {
        const call = parseJsonCall(handle.call_cancel(targetId), METHOD_CALL_CANCEL)
        void bridge
          .request(METHOD_CALL_CANCEL, call.params, {
            id: call.id,
            control: true,
            timeoutMs: defaultTimeoutMs
          })
          .catch(() => {})
        return
      }
      void bridge
        .request(
          METHOD_CALL_CANCEL,
          { id: targetId },
          { control: true, timeoutMs: defaultTimeoutMs }
        )
        .catch(() => {})
    } catch {
      // Best-effort cancel; the original read remains responsible for settling.
    }
  }

  const executeCancelableRead = async <T>(
    call: ParsedCall,
    options: CanonicalCallOptions | undefined,
    decodeResult: (result: unknown) => T
  ): Promise<T> => {
    const signal = options?.signal
    if (signal?.aborted) {
      wasmClient?.fail(call.id)
      throw createAbortError()
    }

    let aborted = false
    let settled = false
    let rejectAbort: ((err: Error) => void) | null = null

    const onAbort = (): void => {
      if (settled || aborted) return
      aborted = true
      if (cancelQueuedSafely(call.id)) {
        wasmClient?.fail(call.id)
        settled = true
        inFlight.delete(call.id)
        rejectAbort?.(createAbortError())
        return
      }
      sendCallCancel(call.id)
    }

    return new Promise<T>((resolve, reject) => {
      rejectAbort = reject
      inFlight.set(call.id, {
        reject: (err) => {
          if (settled) return
          settled = true
          signal?.removeEventListener('abort', onAbort)
          reject(err)
        }
      })
      signal?.addEventListener('abort', onAbort, { once: true })

      void bridge
        .request(call.method, call.params, {
          id: call.id,
          timeoutMs: options?.timeoutMs ?? defaultTimeoutMs
        })
        .then(
          (rawResult) => {
            if (settled) return
            settled = true
            signal?.removeEventListener('abort', onAbort)
            inFlight.delete(call.id)
            const aliveErr = getAliveError()
            if (aliveErr) {
              reject(aliveErr)
              return
            }
            try {
              resolve(decodeResult(rawResult))
            } catch (err) {
              reject(toCanonicalError(err))
            }
          },
          (rawError) => {
            if (settled) return
            settled = true
            signal?.removeEventListener('abort', onAbort)
            inFlight.delete(call.id)
            wasmClient?.fail(call.id)
            const aliveErr = getAliveError()
            if (aliveErr) {
              reject(aliveErr)
              return
            }
            if (aborted) {
              reject(createAbortError())
              return
            }
            reject(toCanonicalError(rawError))
          }
        )
    })
  }

  const runWatchRefresh = (entry: ActiveWatchEntry, refresh: ParsedCall): void => {
    const aliveErr = getAliveError()
    if (aliveErr || entry.closed) return
    if (entry.pendingRefreshId !== null && entry.pendingRefreshId !== refresh.id) {
      cancelQueuedSafely(entry.pendingRefreshId)
    }
    entry.pendingRefreshId = refresh.id

    void bridge
      .request(METHOD_VIEW_READ, refresh.params, {
        id: refresh.id,
        timeoutMs: defaultTimeoutMs
      })
      .then(
        (rawResult) => {
          if (entry.pendingRefreshId === refresh.id) {
            entry.pendingRefreshId = null
          }
          if (entry.closed || getAliveError()) return
          const handle = wasmClient
          if (!handle) return
          const replyJson = JSON.stringify({ id: refresh.id, result: rawResult })
          try {
            if (typeof handle.receive_refresh === 'function') {
              const outcome = parseRefreshOutcome(handle.receive_refresh(refresh.id, replyJson))
              if (outcome.kind === 'unchanged') {
                return
              }
              entry.currentPage = outcome.page
              entry.onEvent({ kind: 'replacePage', page: outcome.page })
              return
            }
            const page = parseCanonicalPage(JSON.parse(handle.receive(replyJson)))
            entry.currentPage = page
            entry.onEvent({ kind: 'replacePage', page })
          } catch (err) {
            const normalized = toCanonicalError(err)
            closeWatchLocally(entry)
            try {
              handle.close(entry.watchId)
            } catch {
              // Ignore close error on malformed refresh.
            }
            entry.onEvent({ kind: 'closed', reason: normalized.message })
          }
        },
        (rawError) => {
          if (entry.pendingRefreshId === refresh.id) {
            entry.pendingRefreshId = null
          }
          if (entry.closed || getAliveError()) return
          const handle = wasmClient
          closeWatchLocally(entry)
          try {
            handle?.fail(refresh.id)
          } catch {
            // Ignore cleanup failure after transport error.
          }
          entry.onEvent({ kind: 'closed', reason: toCanonicalError(rawError).message })
        }
      )
  }

  const processWatchNoticeJson = (entry: ActiveWatchEntry, noticeJson: string): void => {
    if (entry.closed || getAliveError()) return
    const handle = wasmClient
    if (!handle) return

    let rawOutcome: string
    try {
      rawOutcome = handle.notice(noticeJson)
    } catch (err) {
      const normalized = toCanonicalError(err)
      closeWatchLocally(entry)
      try {
        handle.close(entry.watchId)
      } catch {
        // Ignore close error after failed notice.
      }
      entry.onEvent({ kind: 'closed', reason: normalized.message })
      return
    }

    let outcome: ParsedNoticeOutcome
    try {
      outcome = JSON.parse(rawOutcome) as ParsedNoticeOutcome
    } catch (err) {
      closeWatchLocally(entry)
      try {
        handle.close(entry.watchId)
      } catch {
        // Ignore close error on invalid outcome JSON.
      }
      entry.onEvent({ kind: 'closed', reason: toCanonicalError(err).message })
      return
    }

    if (outcome.closed) {
      closeWatchLocally(entry)
      try {
        handle.close(entry.watchId)
      } catch {
        // Ignore close error when server already closed watch.
      }
      const reason =
        typeof outcome.closed === 'object' && outcome.closed !== null
          ? outcome.closed.reason
          : undefined
      entry.onEvent({
        kind: 'closed',
        ...(reason !== undefined ? { reason } : {})
      })
      return
    }

    if (outcome.ack && outcome.ack.method === METHOD_VIEW_ACK) {
      try {
        bridge.notify(METHOD_VIEW_ACK, outcome.ack.params, { control: true })
      } catch {
        // Port closure will trigger disconnect/cleanup separately.
      }
    }

    if (outcome.append) {
      let updatedPage: CanonicalPage | undefined
      if (entry.currentPage) {
        try {
          updatedPage = applyCanonicalAppend(entry.currentPage, outcome.append)
          entry.currentPage = updatedPage
        } catch (err) {
          closeWatchLocally(entry)
          try {
            handle.close(entry.watchId)
          } catch {
            // Ignore close error on append gap.
          }
          entry.onEvent({ kind: 'closed', reason: toCanonicalError(err).message })
          return
        }
      }
      entry.onEvent({
        kind: 'append',
        append: outcome.append,
        ...(updatedPage ? { page: updatedPage } : {})
      })
    }

    if (outcome.replaceRow) {
      if (entry.currentPage) {
        entry.currentPage = applyCanonicalRowReplace(
          entry.currentPage,
          outcome.replaceRow.revision,
          outcome.replaceRow.row
        )
      }
      entry.onEvent({
        kind: 'replaceRow',
        revision: outcome.replaceRow.revision,
        row: outcome.replaceRow.row
      })
    }

    if (outcome.page) {
      const page = parseCanonicalPage(outcome.page)
      entry.currentPage = page
      entry.onEvent({ kind: 'replacePage', page })
    }

    if (outcome.refresh) {
      runWatchRefresh(entry, outcome.refresh)
    }
  }

  const handleNotification = (event: BridgeNotificationEvent): void => {
    if (getAliveError()) return
    const handle = wasmClient
    if (!handle) return

    if (event.method === METHOD_SCOPE_INVALIDATED) {
      const noticeJson = JSON.stringify({
        method: METHOD_SCOPE_INVALIDATED,
        params: event.params
      })
      try {
        const outcome = JSON.parse(handle.notice(noticeJson)) as { invalidated?: boolean }
        if (outcome.invalidated === true) {
          poisonRevoked()
        }
      } catch (err) {
        if (
          isPlainRecord(event.params) &&
          attachInfo &&
          event.params.scopeId === attachInfo.scopeId
        ) {
          poisonRevoked(toCanonicalError(err).message)
        }
      }
      return
    }

    if (event.method !== METHOD_VIEW_CHANGED || !isPlainRecord(event.params)) {
      return
    }
    const watchId = event.params.watchId
    if (!isValidU32Id(watchId)) return
    const entry = watches.get(watchId)
    if (!entry || entry.closed) return

    const noticeJson = JSON.stringify({
      method: METHOD_VIEW_CHANGED,
      params: event.params
    })
    if (!entry.initialReceived) {
      if (entry.bufferedNotices.length >= MAX_BUFFERED_NOTICES_PER_WATCH) {
        closeWatchLocally(entry)
        try {
          handle.close(watchId)
        } catch {
          // Ignore close error on buffer overflow.
        }
        entry.onEvent({ kind: 'closed', reason: 'notice_buffer_overflow' })
        return
      }
      entry.bufferedNotices.push(noticeJson)
      return
    }
    processWatchNoticeJson(entry, noticeJson)
  }

  const sendWatchClose = async (entry: ActiveWatchEntry): Promise<void> => {
    if (entry.closed) return
    const { watchId } = entry
    closeWatchLocally(entry)

    const handle = wasmClient
    if (!handle || getAliveError()) return

    if (cancelQueuedSafely(watchId)) {
      try {
        handle.close(watchId)
      } catch {
        // Ignore close error for withdrawn queued watch.
      }
      return
    }

    try {
      if (typeof handle.watch_close === 'function') {
        const call = parseJsonCall(handle.watch_close(watchId), METHOD_WATCH_CLOSE)
        await bridge.request(METHOD_WATCH_CLOSE, call.params, {
          id: call.id,
          control: true,
          timeoutMs: defaultTimeoutMs
        })
        return
      }
      handle.close(watchId)
      await bridge.request(
        METHOD_WATCH_CLOSE,
        { watchId },
        { control: true, timeoutMs: defaultTimeoutMs }
      )
    } catch {
      // Best-effort server watch release on teardown/disconnect.
    }
  }

  const attach = async (): Promise<CanonicalAttachResult> => {
    const aliveErr = getAliveError()
    if (aliveErr) throw aliveErr
    if (attachInfo && wasmClient) return attachInfo
    if (attachPromise) return attachPromise

    const pending = (async (): Promise<CanonicalAttachResult> => {
      const raw = await bridge.request(
        METHOD_WORKSPACE_ATTACH,
        { workspaceId },
        { timeoutMs: defaultTimeoutMs }
      )
      const postErr = getAliveError()
      if (postErr) throw postErr

      const parsed = parseAttachResult(raw, workspaceId)
      const client = wasm.createClient(parsed.scopeId, parsed.capabilities)
      const afterCreateErr = getAliveError()
      if (afterCreateErr) {
        try {
          client.free()
        } catch {
          // Ignore teardown error.
        }
        throw afterCreateErr
      }

      attachInfo = parsed
      wasmClient = client
      stopNotifications = bridge.onNotification(handleNotification)
      if (typeof bridge.onDisconnected === 'function') {
        stopDisconnected = bridge.onDisconnected((ev) => {
          handleDisconnected(ev?.reason)
        })
      }
      return parsed
    })().finally(() => {
      attachPromise = null
    })

    attachPromise = pending
    return pending
  }

  const detach = async (): Promise<void> => {
    if (detachPromise) return detachPromise
    if (detached) return

    detachPromise = (async () => {
      detached = true
      const info = attachInfo
      const activeWatches = [...watches.values()]
      watches.clear()
      for (const entry of activeWatches) {
        closeWatchLocally(entry)
      }
      rejectAllInFlight(new CanonicalClientError('closed', 'Canonical workspace client detached'))
      cleanupSubscriptions()

      if (info && !revoked && !disconnected) {
        try {
          await bridge.request(
            METHOD_WORKSPACE_DETACH,
            { scopeId: info.scopeId },
            { control: true, timeoutMs: defaultTimeoutMs }
          )
        } catch {
          // Detach must complete local handle cleanup even if the bridge already closed.
        }
      }

      freeWasmClient()
      attachInfo = null
      for (const entry of activeWatches) {
        try {
          entry.onEvent({ kind: 'closed', reason: 'detached' })
        } catch {
          // Subscriber errors must not prevent detach completion.
        }
      }
    })()

    return detachPromise
  }

  const watch = async (
    query: Record<string, unknown>,
    window: CanonicalWindow,
    onEvent: (event: CanonicalWatchEvent) => void,
    watchOptions?: CanonicalWatchOptions
  ): Promise<CanonicalWatchHandle> => {
    const { client, info } = requireOpenClient()
    const push =
      watchOptions?.push !== undefined
        ? watchOptions.push
        : {
            frames: 2,
            bytes: Math.min(Math.max(1, window.bytes), DEFAULT_WATCH_PUSH_BYTES),
            ...(info.capabilities.pageReplace ? { replace: true } : {})
          }

    let call: ParsedCall
    try {
      call = parseJsonCall(client.watch(JSON.stringify({ query, window, push })), METHOD_VIEW_WATCH)
    } catch (err) {
      throw toCanonicalError(err)
    }

    const entry: ActiveWatchEntry = {
      watchId: call.id,
      onEvent,
      initialReceived: false,
      closed: false,
      bufferedNotices: [],
      currentPage: null,
      pendingRefreshId: null
    }
    // Register listener BEFORE awaiting the bridge RPC so early notifications buffer in order.
    watches.set(entry.watchId, entry)

    let rawResult: unknown
    try {
      rawResult = await bridge.request(METHOD_VIEW_WATCH, call.params, {
        id: call.id,
        timeoutMs: defaultTimeoutMs
      })
    } catch (err) {
      if (!entry.closed) {
        closeWatchLocally(entry)
        try {
          wasmClient?.fail(entry.watchId)
        } catch {
          // Ignore cleanup failure after watch open error.
        }
      }
      throw getAliveError() ?? toCanonicalError(err)
    }

    const aliveErr = getAliveError()
    if (aliveErr) {
      closeWatchLocally(entry)
      throw aliveErr
    }
    if (entry.closed) {
      throw new CanonicalClientError('closed', 'Watch closed before initial snapshot arrived')
    }

    const activeClient = wasmClient
    if (!activeClient) {
      closeWatchLocally(entry)
      throw new CanonicalClientError('closed', 'Canonical workspace client closed')
    }

    let initialPage: CanonicalPage
    try {
      const replyJson = JSON.stringify({ id: entry.watchId, result: rawResult })
      initialPage = parseCanonicalPage(JSON.parse(activeClient.receive(replyJson)))
    } catch (err) {
      closeWatchLocally(entry)
      try {
        activeClient.close(entry.watchId)
      } catch {
        // Ignore close failure on invalid snapshot.
      }
      const normalized = toCanonicalError(err)
      onEvent({ kind: 'closed', reason: normalized.message })
      throw normalized
    }

    entry.initialReceived = true
    entry.currentPage = initialPage
    onEvent({ kind: 'snapshot', page: initialPage })

    // Drain any notifications buffered before the initial snapshot arrived, strictly in order.
    const pendingNotices = entry.bufferedNotices.splice(0, entry.bufferedNotices.length)
    for (const noticeJson of pendingNotices) {
      if (entry.closed || getAliveError()) break
      processWatchNoticeJson(entry, noticeJson)
    }

    let closePromise: Promise<void> | null = null
    return {
      close(): Promise<void> {
        if (!closePromise) {
          closePromise = sendWatchClose(entry)
        }
        return closePromise
      }
    }
  }

  const readPage = async (
    query: Record<string, unknown>,
    window: CanonicalWindow,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalPage> => {
    const { client } = requireOpenClient()
    if (callOptions?.signal?.aborted) {
      throw createAbortError()
    }
    let call: ParsedCall
    try {
      call = parseJsonCall(client.read(JSON.stringify({ query, window })), METHOD_VIEW_READ)
    } catch (err) {
      throw toCanonicalError(err)
    }
    return executeCancelableRead(call, callOptions, (rawResult) => {
      const handle = wasmClient
      if (!handle) {
        throw new CanonicalClientError('closed', 'Canonical workspace client closed')
      }
      const replyJson = JSON.stringify({ id: call.id, result: rawResult })
      return parseCanonicalPage(JSON.parse(handle.receive(replyJson)))
    })
  }

  const readRange = async (
    request: CanonicalRangeRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<NextRangeResult> => {
    const { client, info } = requireOpenClient()
    if (typeof client.read_range !== 'function') {
      throw new CanonicalClientError('unsupported', 'Wasm client does not support read_range')
    }
    if (callOptions?.signal?.aborted) {
      throw createAbortError()
    }
    let call: ParsedCall
    try {
      const wireRangeRead = {
        query: {
          workspaceId: request.workspaceId,
          sessionId: request.sessionId,
          id: request.id,
          version: request.version,
          field: request.field
        },
        range: {
          start: request.start,
          bytes: request.bytes,
          ...(request.rows !== undefined ? { rows: request.rows } : {})
        }
      }
      call = parseJsonCall(client.read_range(JSON.stringify(wireRangeRead)), METHOD_VIEW_READ)
    } catch (err) {
      throw toCanonicalError(err)
    }
    return executeCancelableRead(call, callOptions, (rawResult) => {
      const handle = wasmClient
      if (!handle) {
        throw new CanonicalClientError('closed', 'Canonical workspace client closed')
      }
      const decoded =
        typeof handle.receive_range === 'function'
          ? (JSON.parse(
              handle.receive_range(JSON.stringify({ id: call.id, result: rawResult }))
            ) as NextRangeResult)
          : (() => {
              assertExpectedScope(rawResult, info.scopeId)
              return rawResult as NextRangeResult
            })()
      return decoded
    })
  }

  const executeDirectPointRead = async <T>(
    params: Record<string, unknown>,
    callOptions: CanonicalCallOptions | undefined,
    onResult: (rawResult: unknown) => T
  ): Promise<T> => {
    const signal = callOptions?.signal
    if (signal?.aborted) {
      throw createAbortError()
    }
    let rawResult: unknown
    try {
      rawResult = await bridge.request(METHOD_VIEW_READ, params, {
        timeoutMs: callOptions?.timeoutMs ?? defaultTimeoutMs
      })
    } catch (err) {
      if (signal?.aborted) throw createAbortError()
      throw getAliveError() ?? toCanonicalError(err)
    }
    if (signal?.aborted) throw createAbortError()
    const aliveErr = getAliveError()
    if (aliveErr) throw aliveErr
    return onResult(rawResult)
  }

  const wrapCommandReply = (id: number, rawResult: unknown): string =>
    JSON.stringify(
      isPlainRecord(rawResult) && 'result' in rawResult && 'key' in rawResult
        ? 'id' in rawResult
          ? rawResult
          : { id, ...rawResult }
        : { id, result: rawResult }
    )

  const readTurnOrder = async (
    request: CanonicalTurnOrderRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<NextTurnOrdering> => {
    const { info } = requireOpenClient()
    return executeDirectPointRead(
      {
        query: {
          kind: 'turnOrder',
          workspaceId: request.workspaceId,
          sessionId: request.sessionId,
          left: request.left,
          right: request.right
        }
      },
      callOptions,
      (rawResult) => {
        assertExpectedScope(rawResult, info.scopeId)
        if (
          rawResult === 'before' ||
          rawResult === 'equal' ||
          rawResult === 'after' ||
          rawResult === 'unknown'
        ) {
          return rawResult
        }
        if (
          isPlainRecord(rawResult) &&
          (rawResult.ordering === 'before' ||
            rawResult.ordering === 'equal' ||
            rawResult.ordering === 'after' ||
            rawResult.ordering === 'unknown')
        ) {
          return rawResult.ordering
        }
        throw new CanonicalClientError('invalidRequest', 'Unexpected turnOrder response')
      }
    )
  }

  const readSessionFacts = async (
    request: CanonicalSessionFactsRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<NextSessionFactsResult | null> => {
    const { info } = requireOpenClient()
    return executeDirectPointRead(
      {
        query: {
          kind: 'sessionFacts',
          workspaceId: request.workspaceId,
          sessionId: request.sessionId
        }
      },
      callOptions,
      (rawResult) => {
        if (rawResult === null || rawResult === undefined) return null
        assertExpectedScope(rawResult, info.scopeId)
        if (isPlainRecord(rawResult) && 'facts' in rawResult) {
          return (rawResult.facts as NextSessionFactsResult | null) ?? null
        }
        return rawResult as NextSessionFactsResult
      }
    )
  }

  const lookupReceipt = async (
    inputKey: CanonicalInputKey,
    callOptions?: CanonicalCallOptions
  ): Promise<AppServerInputReceipt> => {
    const { client } = requireOpenClient()
    if (callOptions?.signal?.aborted) {
      throw createAbortError()
    }
    let call: ParsedCall
    try {
      call = parseJsonCall(client.lookup(JSON.stringify(inputKey)), METHOD_VIEW_READ)
    } catch (err) {
      throw toCanonicalError(err)
    }
    return executeCancelableRead(call, callOptions, (rawResult) => {
      const handle = wasmClient
      if (!handle) {
        throw new CanonicalClientError('closed', 'Canonical workspace client closed')
      }
      return parseReceipt(handle.finish(call.id, wrapCommandReply(call.id, rawResult)))
    })
  }

  const submit = async (
    input: CanonicalSubmitRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<AppServerInputReceipt> => {
    const { client } = requireOpenClient()
    let call: ParsedCall
    try {
      call = parseJsonCall(client.submit(JSON.stringify(input)), METHOD_INPUT_SUBMIT)
    } catch (err) {
      throw toCanonicalError(err)
    }

    return new Promise<AppServerInputReceipt>((resolve, reject) => {
      inFlight.set(call.id, { reject })
      void bridge
        .request(METHOD_INPUT_SUBMIT, call.params, {
          id: call.id,
          timeoutMs: callOptions?.timeoutMs ?? defaultTimeoutMs
        })
        .then(
          (rawResult) => {
            inFlight.delete(call.id)
            const aliveErr = getAliveError()
            if (aliveErr) {
              reject(aliveErr)
              return
            }
            const handle = wasmClient
            if (!handle) {
              reject(new CanonicalClientError('closed', 'Canonical workspace client closed'))
              return
            }
            try {
              resolve(parseReceipt(handle.finish(call.id, wrapCommandReply(call.id, rawResult))))
            } catch (err) {
              reject(toCanonicalError(err))
            }
          },
          (rawError) => {
            inFlight.delete(call.id)
            wasmClient?.fail(call.id)
            reject(getAliveError() ?? toCanonicalError(rawError))
          }
        )
    })
  }

  const stopTurn = async (
    request: CanonicalStopTurnRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalStopOutcome> => {
    const { client } = requireOpenClient()
    let call: ParsedCall
    try {
      call = parseJsonCall(client.stop(JSON.stringify(request)), METHOD_TURN_STOP)
    } catch (err) {
      throw toCanonicalError(err)
    }

    return new Promise<CanonicalStopOutcome>((resolve, reject) => {
      inFlight.set(call.id, { reject })
      void bridge
        .request(METHOD_TURN_STOP, call.params, {
          id: call.id,
          control: true,
          timeoutMs: callOptions?.timeoutMs ?? defaultTimeoutMs
        })
        .then(
          (rawResult) => {
            inFlight.delete(call.id)
            const aliveErr = getAliveError()
            if (aliveErr) {
              reject(aliveErr)
              return
            }
            const handle = wasmClient
            if (!handle) {
              reject(new CanonicalClientError('closed', 'Canonical workspace client closed'))
              return
            }
            try {
              resolve(
                parseStopOutcome(handle.finish(call.id, wrapCommandReply(call.id, rawResult)))
              )
            } catch (err) {
              reject(toCanonicalError(err))
            }
          },
          (rawError) => {
            inFlight.delete(call.id)
            wasmClient?.fail(call.id)
            reject(getAliveError() ?? toCanonicalError(rawError))
          }
        )
    })
  }

  const stageAttachments = async (
    request: CanonicalStageAttachmentsRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<void> => {
    requireOpenClient()
    const signal = callOptions?.signal
    const timeoutMs = callOptions?.timeoutMs ?? defaultTimeoutMs
    if (signal?.aborted) {
      throw createAbortError()
    }
    const beginParams: Record<string, unknown> = {
      workspaceId,
      sessionId: request.sessionId,
      inputId: request.inputId,
      op: 'begin',
      text: request.text,
      mode: request.mode,
      attachments: request.attachments.map(({ kind, fileName, mimeType, sizeBytes }) => ({
        kind,
        fileName,
        mimeType,
        sizeBytes
      }))
    }
    if (request.expectedTurnId !== undefined) {
      beginParams.expectedTurnId = request.expectedTurnId
    }
    if (request.quotes && request.quotes.length > 0) {
      beginParams.quotes = request.quotes.map(({ id, text }) => ({ id, text }))
    }
    if (request.runConfig !== undefined) {
      beginParams.runConfig = request.runConfig
    }
    if (request.createSession !== undefined) {
      beginParams.createSession = request.createSession
    }
    try {
      await bridge.request(METHOD_ATTACHMENT_STAGE, beginParams, { timeoutMs })
      for (let index = 0; index < request.attachments.length; index += 1) {
        const attachment = request.attachments[index]!
        const bytes = attachment.bytes
        for (let offset = 0; offset < bytes.byteLength; offset += ATTACHMENT_STAGE_CHUNK_BYTES) {
          if (signal?.aborted) {
            throw createAbortError()
          }
          const chunk = bytes.subarray(
            offset,
            Math.min(offset + ATTACHMENT_STAGE_CHUNK_BYTES, bytes.byteLength)
          )
          await bridge.request(
            METHOD_ATTACHMENT_STAGE,
            {
              workspaceId,
              sessionId: request.sessionId,
              inputId: request.inputId,
              op: 'chunk',
              index,
              offset,
              base64: bytesToBase64(chunk)
            },
            { timeoutMs }
          )
        }
      }
    } catch (err) {
      throw getAliveError() ?? toCanonicalError(err)
    }
  }

  const cancelAttachmentStaging = async (
    sessionId: string,
    inputId: string,
    callOptions?: CanonicalCallOptions
  ): Promise<boolean> => {
    requireOpenClient()
    if (callOptions?.signal?.aborted) {
      throw createAbortError()
    }
    try {
      const result = await bridge.request<boolean | { canceled?: boolean }>(
        METHOD_ATTACHMENT_CANCEL,
        { workspaceId, sessionId, inputId },
        { control: true, timeoutMs: callOptions?.timeoutMs ?? defaultTimeoutMs }
      )
      return isPlainRecord(result) && typeof result.canceled === 'boolean'
        ? result.canceled
        : Boolean(result)
    } catch (err) {
      throw getAliveError() ?? toCanonicalError(err)
    }
  }

  const assertTargetWorkspace = (target: CanonicalTarget): void => {
    if (target.workspaceId !== workspaceId) {
      throw new CanonicalClientError(
        'unauthorized',
        `Target workspaceId '${target.workspaceId}' does not match attached workspace '${workspaceId}'`
      )
    }
  }

  const executeCanonicalCommand = async <T>(
    method: string,
    params: Record<string, unknown>,
    callOptions: CanonicalCallOptions | undefined,
    decode: (raw: unknown) => T,
    requestOptions?: { readonly control?: boolean }
  ): Promise<T> => {
    requireOpenClient()
    const signal = callOptions?.signal
    if (signal?.aborted) {
      throw createAbortError()
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const entry: InFlightRequest = {
        reject: (err) => {
          if (settled) return
          settled = true
          signal?.removeEventListener('abort', onAbort)
          commandInFlight.delete(entry)
          reject(err)
        }
      }
      const onAbort = (): void => {
        entry.reject(createAbortError())
      }
      commandInFlight.add(entry)
      signal?.addEventListener('abort', onAbort, { once: true })

      void bridge
        .request(method, params, {
          ...(requestOptions?.control ? { control: true } : {}),
          timeoutMs: callOptions?.timeoutMs ?? defaultTimeoutMs
        })
        .then(
          (rawResult) => {
            if (settled) return
            settled = true
            signal?.removeEventListener('abort', onAbort)
            commandInFlight.delete(entry)
            const aliveErr = getAliveError()
            if (aliveErr) {
              reject(aliveErr)
              return
            }
            try {
              resolve(decode(rawResult))
            } catch (err) {
              reject(toCanonicalError(err))
            }
          },
          (rawError) => {
            if (settled) return
            settled = true
            signal?.removeEventListener('abort', onAbort)
            commandInFlight.delete(entry)
            reject(getAliveError() ?? toCanonicalError(rawError))
          }
        )
    })
  }

  const retryInput = async (
    request: CanonicalInputRetryRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalInputRetryResult> => {
    assertTargetWorkspace(request.target)
    return executeCanonicalCommand(
      METHOD_INPUT_RETRY,
      {
        target: request.target,
        inputId: request.inputId,
        ...(request.requestId !== undefined ? { requestId: request.requestId } : {})
      },
      callOptions,
      parseInputRetryResult
    )
  }

  const abandonInput = async (
    request: CanonicalInputAbandonRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalInputAbandonResult> => {
    assertTargetWorkspace(request.target)
    if (request.acknowledgeRemoteMayRun !== true) {
      throw new CanonicalClientError(
        'invalidRequest',
        'input/abandon requires acknowledgeRemoteMayRun: true'
      )
    }
    return executeCanonicalCommand(
      METHOD_INPUT_ABANDON,
      {
        target: request.target,
        inputId: request.inputId,
        acknowledgeRemoteMayRun: true
      },
      callOptions,
      parseInputAbandonResult,
      { control: true }
    )
  }

  const moveQueuedItem = async (
    request: CanonicalQueueMoveRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalQueueMoveResult> => {
    assertTargetWorkspace(request.target)
    if (request.beforeQueueItemId === request.queueItemId) {
      throw new CanonicalClientError(
        'invalidRequest',
        'queue/move beforeQueueItemId cannot equal queueItemId'
      )
    }
    return executeCanonicalCommand(
      METHOD_QUEUE_MOVE,
      {
        target: request.target,
        queueItemId: request.queueItemId,
        inputId: request.inputId,
        ...(request.beforeQueueItemId !== undefined && request.beforeQueueItemId !== null
          ? { beforeQueueItemId: request.beforeQueueItemId }
          : {})
      },
      callOptions,
      parseQueueMoveResult
    )
  }

  const editQueuedItem = async (
    request: CanonicalQueueEditRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalQueueEditResult> => {
    assertTargetWorkspace(request.target)
    const params: Record<string, unknown> = {
      target: request.target,
      queueItemId: request.queueItemId,
      inputId: request.inputId,
      action: request.action
    }
    switch (request.action) {
      case 'start':
        if (request.requestId !== undefined) params.requestId = request.requestId
        break
      case 'renew':
      case 'cancel':
        params.editToken = request.editToken
        break
      case 'save':
        params.editToken = request.editToken
        params.expectedVersion = request.expectedVersion
        params.operationId = request.operationId
        params.text = request.text
        if (request.quotes !== undefined) params.quotes = request.quotes
        if (request.inputBlocks !== undefined) params.inputBlocks = request.inputBlocks
        if (request.runConfig !== undefined) params.runConfig = request.runConfig
        break
    }
    return executeCanonicalCommand(METHOD_QUEUE_EDIT, params, callOptions, parseQueueEditResult)
  }

  const promoteQueuedItem = async (
    request: CanonicalQueuePromoteRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalQueuePromoteResult> => {
    assertTargetWorkspace(request.target)
    return executeCanonicalCommand(
      METHOD_QUEUE_PROMOTE,
      {
        target: request.target,
        queueItemId: request.queueItemId,
        inputId: request.inputId,
        ...(request.interruptExpectedTurnId !== undefined
          ? { interruptExpectedTurnId: request.interruptExpectedTurnId }
          : {})
      },
      callOptions,
      parseQueuePromoteResult
    )
  }

  const withdrawQueuedItem = async (
    request: CanonicalQueueWithdrawRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalQueueWithdrawResult> => {
    assertTargetWorkspace(request.target)
    return executeCanonicalCommand(
      METHOD_QUEUE_WITHDRAW,
      {
        target: request.target,
        queueItemId: request.queueItemId,
        inputId: request.inputId
      },
      callOptions,
      parseQueueWithdrawResult
    )
  }

  const respondInteraction = async (
    request: CanonicalInteractionRespondRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalInteractionRespondResult> => {
    assertTargetWorkspace(request.target)
    if (!isNonEmptyString(request.bindingToken)) {
      throw new CanonicalClientError(
        'invalidRequest',
        'interaction/respond requires a non-empty bindingToken'
      )
    }
    return executeCanonicalCommand(
      METHOD_INTERACTION_RESPOND,
      {
        target: request.target,
        requestId: request.requestId,
        bindingToken: request.bindingToken,
        answer: request.answer,
        ...(request.notes !== undefined ? { notes: request.notes } : {})
      },
      callOptions,
      parseInteractionRespondResult
    )
  }

  const saveDraft = async (
    request: CanonicalDraftSaveRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalDraftSaveResult> => {
    assertTargetWorkspace(request.target)
    return executeCanonicalCommand(
      METHOD_DRAFT_SAVE,
      {
        target: request.target,
        draftId: request.draftId,
        ...(request.expectedVersion !== undefined
          ? { expectedVersion: request.expectedVersion }
          : {}),
        text: request.text,
        ...(request.quotes !== undefined ? { quotes: request.quotes } : {}),
        ...(request.attachments !== undefined ? { attachments: request.attachments } : {}),
        ...(request.runConfig !== undefined ? { runConfig: request.runConfig } : {})
      },
      callOptions,
      parseDraftSaveResult
    )
  }

  const clearDraft = async (
    request: CanonicalDraftClearRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalDraftClearResult> => {
    assertTargetWorkspace(request.target)
    return executeCanonicalCommand(
      METHOD_DRAFT_CLEAR,
      {
        target: request.target,
        draftId: request.draftId,
        ...(request.expectedVersion !== undefined
          ? { expectedVersion: request.expectedVersion }
          : {})
      },
      callOptions,
      parseDraftClearResult
    )
  }

  const createHistoryTransport = (defaultSessionId: string): CanonicalHistoryTransport => ({
    watchHistory(params, onEvent) {
      const targetSessionId = params.sessionId || defaultSessionId
      return watch(
        {
          kind: 'history',
          workspaceId: params.workspaceId || workspaceId,
          sessionId: targetSessionId,
          projection: params.projection
        },
        { at: 'tail', rows: params.rows, bytes: params.bytes },
        (event) => {
          onEvent(mapWatchEventToHistory(event))
        }
      )
    },
    async readHistoryPage(params) {
      const page = await readPage(
        {
          kind: 'history',
          workspaceId: params.workspaceId || workspaceId,
          sessionId: params.sessionId || defaultSessionId,
          projection: params.projection
        },
        { at: params.at, rows: params.rows, bytes: params.bytes }
      )
      return toNextHistoryPage(page)
    },
    readRange(params) {
      return readRange({
        workspaceId: params.workspaceId || workspaceId,
        sessionId: params.sessionId || defaultSessionId,
        id: params.id,
        version: params.version,
        field: params.field,
        start: params.start,
        bytes: params.bytes,
        ...(params.rows !== undefined ? { rows: params.rows } : {})
      })
    },
    readTurnOrder(params) {
      return readTurnOrder({
        workspaceId: params.workspaceId || workspaceId,
        sessionId: params.sessionId || defaultSessionId,
        left: params.left,
        right: params.right
      })
    },
    readSessionFacts(params) {
      return readSessionFacts({
        workspaceId: params.workspaceId || workspaceId,
        sessionId: params.sessionId || defaultSessionId
      })
    }
  })

  const createInputTransport = (
    defaultSessionId: string,
    explicitMachineId?: string
  ): CanonicalInputTransport => {
    const resolveTarget = (targetSessionId: string): CanonicalTarget => {
      const machineId = explicitMachineId ?? attachInfo?.machineId
      if (!machineId) {
        throw (
          getAliveError() ??
          new CanonicalClientError('closed', 'Canonical workspace client is not attached')
        )
      }
      return {
        workspaceId,
        sessionId: targetSessionId || defaultSessionId,
        machineId
      }
    }

    return {
      submit(input, callOptions) {
        return submit(input, callOptions)
      },
      lookupReceipt(targetSessionId, inputId, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(targetSessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return lookupReceipt({ target, inputId }, signal ? { signal } : undefined)
      },
      stopTurn(targetSessionId, expectedTurnId, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(targetSessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return stopTurn({ target, expectedTurnId }, signal ? { signal } : undefined)
      },
      stageAttachments(params, signal) {
        return stageAttachments(params, signal ? { signal } : undefined)
      },
      cancelAttachmentStaging(targetSessionId, inputId) {
        return cancelAttachmentStaging(targetSessionId || defaultSessionId, inputId)
      },
      retryInput(params, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(params.sessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return retryInput(
          {
            target,
            inputId: params.inputId,
            ...(params.requestId !== undefined ? { requestId: params.requestId } : {})
          },
          signal ? { signal } : undefined
        )
      },
      abandonInput(params, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(params.sessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return abandonInput(
          {
            target,
            inputId: params.inputId,
            acknowledgeRemoteMayRun: params.acknowledgeRemoteMayRun
          },
          signal ? { signal } : undefined
        )
      },
      moveQueuedItem(params, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(params.sessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return moveQueuedItem(
          {
            target,
            queueItemId: params.queueItemId,
            inputId: params.inputId,
            ...(params.beforeQueueItemId !== undefined
              ? { beforeQueueItemId: params.beforeQueueItemId }
              : {})
          },
          signal ? { signal } : undefined
        )
      },
      editQueuedItem(params, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(params.sessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        const { sessionId: _sessionId, ...rest } = params
        return editQueuedItem({ target, ...rest }, signal ? { signal } : undefined)
      },
      promoteQueuedItem(params, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(params.sessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return promoteQueuedItem(
          {
            target,
            queueItemId: params.queueItemId,
            inputId: params.inputId,
            ...(params.interruptExpectedTurnId !== undefined
              ? { interruptExpectedTurnId: params.interruptExpectedTurnId }
              : {})
          },
          signal ? { signal } : undefined
        )
      },
      withdrawQueuedItem(params, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(params.sessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return withdrawQueuedItem(
          {
            target,
            queueItemId: params.queueItemId,
            inputId: params.inputId
          },
          signal ? { signal } : undefined
        )
      },
      respondInteraction(params, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(params.sessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return respondInteraction(
          {
            target,
            requestId: params.requestId,
            bindingToken: params.bindingToken,
            answer: params.answer,
            ...(params.notes !== undefined ? { notes: params.notes } : {})
          },
          signal ? { signal } : undefined
        )
      },
      saveDraft(params, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(params.sessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return saveDraft(
          {
            target,
            draftId: params.draftId,
            ...(params.expectedVersion !== undefined
              ? { expectedVersion: params.expectedVersion }
              : {}),
            text: params.text,
            ...(params.quotes !== undefined ? { quotes: params.quotes } : {}),
            ...(params.attachments !== undefined ? { attachments: params.attachments } : {}),
            ...(params.runConfig !== undefined ? { runConfig: params.runConfig } : {})
          },
          signal ? { signal } : undefined
        )
      },
      clearDraft(params, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(params.sessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return clearDraft(
          {
            target,
            draftId: params.draftId,
            ...(params.expectedVersion !== undefined
              ? { expectedVersion: params.expectedVersion }
              : {})
          },
          signal ? { signal } : undefined
        )
      }
    }
  }

  const createNavigationTransport = (): CanonicalNavigationTransport => ({
    watchGroups(params, onEvent) {
      return watch(
        buildNavigationQuery(workspaceId, params.list, { kind: 'groups' }),
        {
          at: 'head',
          rows: clampNavigationRows(params.limit),
          bytes: DEFAULT_NAVIGATION_WINDOW_BYTES
        },
        (event) => {
          const mapped = mapWatchEventToNavigation(event, unwrapNavGroupRow)
          if (mapped) onEvent(mapped)
        }
      )
    },
    watchRoots(params, onEvent) {
      return watch(
        buildNavigationQuery(workspaceId, params.list, params.part),
        {
          at: 'head',
          rows: clampNavigationRows(params.limit),
          bytes: DEFAULT_NAVIGATION_WINDOW_BYTES
        },
        (event) => {
          const mapped = mapWatchEventToNavigation(event, unwrapNavSessionRow)
          if (mapped) onEvent(mapped)
        }
      )
    },
    watchChildren(params, onEvent) {
      return watch(
        buildNavigationQuery(workspaceId, params.list, params.part),
        {
          at: 'head',
          rows: clampNavigationRows(params.limit),
          bytes: DEFAULT_NAVIGATION_WINDOW_BYTES
        },
        (event) => {
          const mapped = mapWatchEventToNavigation(event, unwrapNavSessionRow)
          if (mapped) onEvent(mapped)
        }
      )
    },
    async readMoreGroups(params) {
      const page = await readPage(
        buildNavigationQuery(workspaceId, params.list, { kind: 'groups' }),
        {
          at: { after: params.after },
          rows: clampNavigationRows(params.limit),
          bytes: DEFAULT_NAVIGATION_WINDOW_BYTES
        }
      )
      return toNavPage(page, unwrapNavGroupRow)
    },
    async readMoreRoots(params) {
      const page = await readPage(buildNavigationQuery(workspaceId, params.list, params.part), {
        at: { after: params.after },
        rows: clampNavigationRows(params.limit),
        bytes: DEFAULT_NAVIGATION_WINDOW_BYTES
      })
      return toNavPage(page, unwrapNavSessionRow)
    },
    async readMoreChildren(params) {
      const page = await readPage(buildNavigationQuery(workspaceId, params.list, params.part), {
        at: { after: params.after },
        rows: clampNavigationRows(params.limit),
        bytes: DEFAULT_NAVIGATION_WINDOW_BYTES
      })
      return toNavPage(page, unwrapNavSessionRow)
    },
    async locate(params) {
      const page = await readPage(buildNavigationQuery(workspaceId, params.list, params.part), {
        at: 'tail',
        rows: 1,
        bytes: DEFAULT_NAVIGATION_WINDOW_BYTES
      })
      const first = page.items[0]
      if (!first) return null
      return unwrapNavLocateRow(first)
    },
    async moveSession(sessionId, to, beforeId) {
      if (!isNonEmptyString(sessionId)) {
        throw new CanonicalClientError(
          'invalidRequest',
          'navigation/moveSession requires sessionId'
        )
      }
      if (beforeId !== null && beforeId === sessionId) {
        throw new CanonicalClientError(
          'invalidRequest',
          'navigation/moveSession beforeSessionId cannot equal sessionId'
        )
      }
      const targetGroup =
        to.area === 'focus' ? 'focus' : to.sectionId ? `pinned:${to.sectionId}` : 'pinned'
      await executeCanonicalCommand(
        METHOD_NAVIGATION_MOVE_SESSION,
        {
          workspaceId,
          sessionId,
          targetGroup,
          ...(beforeId !== null ? { beforeSessionId: beforeId } : {})
        },
        undefined,
        (raw) => parseNavigationMoveResult(raw, 'sessionId')
      )
    },
    async moveSection(sectionId, beforeId) {
      if (!isNonEmptyString(sectionId)) {
        throw new CanonicalClientError(
          'invalidRequest',
          'navigation/moveSection requires sectionId'
        )
      }
      if (beforeId !== null && beforeId === sectionId) {
        throw new CanonicalClientError(
          'invalidRequest',
          'navigation/moveSection beforeSectionId cannot equal sectionId'
        )
      }
      await executeCanonicalCommand(
        METHOD_NAVIGATION_MOVE_SECTION,
        {
          workspaceId,
          sectionId,
          ...(beforeId !== null ? { beforeSectionId: beforeId } : {})
        },
        undefined,
        (raw) => parseNavigationMoveResult(raw, 'sectionId')
      )
    }
  })

  const createWorkspaceDataTransport = (): CanonicalWorkspaceDataTransport => ({
    async readRuntimeState(signal) {
      const page = await readPage(
        { kind: 'runtimeState', workspaceId },
        { at: 'tail', rows: 1, bytes: DEFAULT_DATA_VIEW_WINDOW_BYTES },
        signal ? { signal } : undefined
      )
      const first = page.items[0]
      return first ? unwrapRuntimeStateRow(first) : null
    },
    watchWorkspaceCatalog(onEvent) {
      return watch(
        { kind: 'workspaceCatalog', workspaceId },
        { at: 'head', rows: DEFAULT_DATA_VIEW_MAX_ROWS, bytes: DEFAULT_DATA_VIEW_WINDOW_BYTES },
        (event) => {
          const mapped = mapWatchEventToCanonicalData(event, unwrapWorkspaceCatalogRow)
          if (mapped) onEvent(mapped)
        }
      )
    },
    watchMachineFlock(machineId, families, onEvent) {
      const query: Record<string, unknown> = {
        kind: 'machineFlock',
        workspaceId,
        machineId
      }
      if (families && families.length > 0) {
        query.families = [...families]
      }
      return watch(
        query,
        { at: 'head', rows: DEFAULT_DATA_VIEW_MAX_ROWS, bytes: DEFAULT_DATA_VIEW_WINDOW_BYTES },
        (event) => {
          const mapped = mapWatchEventToCanonicalData(event, unwrapMachineFlockRow)
          if (mapped) onEvent(mapped)
        }
      )
    },
    watchSchedules(onEvent) {
      return watch(
        { kind: 'schedules', workspaceId },
        { at: 'head', rows: DEFAULT_DATA_VIEW_MAX_ROWS, bytes: DEFAULT_DATA_VIEW_WINDOW_BYTES },
        (event) => {
          const mapped = mapWatchEventToCanonicalData(event, unwrapScheduleRow)
          if (mapped) onEvent(mapped)
        }
      )
    },
    watchBots(onEvent) {
      return watch(
        { kind: 'bots', workspaceId },
        { at: 'head', rows: DEFAULT_DATA_VIEW_MAX_ROWS, bytes: DEFAULT_DATA_VIEW_WINDOW_BYTES },
        (event) => {
          const mapped = mapWatchEventToCanonicalData(event, unwrapBotRow)
          if (mapped) onEvent(mapped)
        }
      )
    },
    watchInteractions(sessionId, onEvent) {
      return watch(
        { kind: 'interactions', workspaceId, sessionId },
        { at: 'tail', rows: DEFAULT_DATA_VIEW_MAX_ROWS, bytes: DEFAULT_DATA_VIEW_WINDOW_BYTES },
        (event) => {
          const mapped = mapWatchEventToCanonicalData(event, unwrapInteractionRow)
          if (mapped) onEvent(mapped)
        }
      )
    },
    async readSessionMeta(sessionId, signal) {
      const page = await readPage(
        { kind: 'session', workspaceId, sessionId },
        { at: 'tail', rows: 1, bytes: DEFAULT_DATA_VIEW_WINDOW_BYTES },
        signal ? { signal } : undefined
      )
      const first = page.items[0]
      return first ? unwrapSessionMetaRow(first) : null
    }
  })

  const createWorkspaceCommandTransport = (): CanonicalWorkspaceCommandTransport => ({
    createSession(params, signal) {
      return executeCanonicalCommand(
        METHOD_SESSION_CREATE,
        {
          workspaceId,
          machineId: params.machineId,
          sessionId: params.sessionId,
          title: params.title,
          ...(params.projectId !== undefined ? { projectId: params.projectId } : {}),
          ...(params.agentConfigId !== undefined ? { agentConfigId: params.agentConfigId } : {}),
          ...(params.baseBranch !== undefined ? { baseBranch: params.baseBranch } : {})
        },
        signal ? { signal } : undefined,
        parseSessionCreateResult
      )
    },
    renameSession(params, signal) {
      return executeCanonicalCommand(
        METHOD_SESSION_RENAME,
        {
          workspaceId,
          sessionId: params.sessionId,
          title: params.title,
          ...(params.expectedRevision !== undefined
            ? { expectedRevision: params.expectedRevision }
            : {})
        },
        signal ? { signal } : undefined,
        parseSessionRenameResult
      )
    },
    setSessionArchived(params, signal) {
      return executeCanonicalCommand(
        METHOD_SESSION_SET_ARCHIVED,
        {
          workspaceId,
          sessionId: params.sessionId,
          archived: params.archived,
          ...(params.expectedRevision !== undefined
            ? { expectedRevision: params.expectedRevision }
            : {})
        },
        signal ? { signal } : undefined,
        parseSessionSetArchivedResult
      )
    },
    setSessionPinned(params, signal) {
      return executeCanonicalCommand(
        METHOD_SESSION_SET_PINNED,
        {
          workspaceId,
          sessionId: params.sessionId,
          pinned: params.pinned,
          ...(params.pinSectionId !== undefined ? { pinSectionId: params.pinSectionId } : {}),
          ...(params.expectedRevision !== undefined
            ? { expectedRevision: params.expectedRevision }
            : {})
        },
        signal ? { signal } : undefined,
        parseSessionSetPinnedResult
      )
    },
    deleteSession(params, signal) {
      return executeCanonicalCommand(
        METHOD_SESSION_DELETE,
        {
          workspaceId,
          sessionId: params.sessionId,
          ...(params.expectedRevision !== undefined
            ? { expectedRevision: params.expectedRevision }
            : {})
        },
        signal ? { signal } : undefined,
        parseSessionDeleteResult
      )
    },
    batchSessions(params, signal) {
      if (params.sessionIds.length === 0 || params.sessionIds.length > 128) {
        return Promise.reject(
          new CanonicalClientError(
            'invalidRequest',
            'session/batch requires between 1 and 128 sessionIds'
          )
        )
      }
      if (new Set(params.sessionIds).size !== params.sessionIds.length) {
        return Promise.reject(
          new CanonicalClientError('invalidRequest', 'session/batch requires unique sessionIds')
        )
      }
      return executeCanonicalCommand(
        METHOD_SESSION_BATCH,
        {
          workspaceId,
          op: params.op,
          sessionIds: [...params.sessionIds],
          ...(params.requestId !== undefined ? { requestId: params.requestId } : {})
        },
        signal ? { signal } : undefined,
        parseSessionBatchResult
      )
    },
    createSessionTab(params, signal) {
      if (params.parentSessionId === params.tabSessionId) {
        return Promise.reject(
          new CanonicalClientError(
            'invalidRequest',
            'session/createTab tabSessionId cannot equal parentSessionId'
          )
        )
      }
      return executeCanonicalCommand(
        METHOD_SESSION_CREATE_TAB,
        {
          workspaceId,
          parentSessionId: params.parentSessionId,
          tabSessionId: params.tabSessionId,
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.agentConfigId !== undefined ? { agentConfigId: params.agentConfigId } : {})
        },
        signal ? { signal } : undefined,
        parseSessionCreateTabResult
      )
    },
    createChildSession(params, signal) {
      if (params.parentSessionId === params.childSessionId) {
        return Promise.reject(
          new CanonicalClientError(
            'invalidRequest',
            'session/newChild childSessionId cannot equal parentSessionId'
          )
        )
      }
      return executeCanonicalCommand(
        METHOD_SESSION_NEW_CHILD,
        {
          workspaceId,
          parentSessionId: params.parentSessionId,
          childSessionId: params.childSessionId,
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.agentConfigId !== undefined ? { agentConfigId: params.agentConfigId } : {})
        },
        signal ? { signal } : undefined,
        parseSessionNewChildResult
      )
    },
    changeSettings(params, signal) {
      return executeCanonicalCommand(
        METHOD_SETTINGS_CHANGE,
        {
          workspaceId,
          scope: params.scope,
          ...(params.targetId !== undefined ? { targetId: params.targetId } : {}),
          ...(params.expectedVersion !== undefined
            ? { expectedVersion: params.expectedVersion }
            : {}),
          changes: params.changes
        },
        signal ? { signal } : undefined,
        parseSettingsChangeResult
      )
    },
    saveSchedule(params, signal) {
      return executeCanonicalCommand(
        METHOD_SCHEDULE_SAVE,
        {
          workspaceId,
          scheduleId: params.scheduleId,
          requestId: params.requestId,
          ...(params.expectedContentRevision !== undefined
            ? { expectedContentRevision: params.expectedContentRevision }
            : {}),
          ...(params.expectedActivationId !== undefined
            ? { expectedActivationId: params.expectedActivationId }
            : {}),
          draft: params.draft
        },
        signal ? { signal } : undefined,
        parseScheduleSaveResult
      )
    },
    runSchedule(params, signal) {
      return executeCanonicalCommand(
        METHOD_SCHEDULE_RUN,
        {
          workspaceId,
          scheduleId: params.scheduleId,
          requestId: params.requestId,
          ...(params.expectedContentRevision !== undefined
            ? { expectedContentRevision: params.expectedContentRevision }
            : {})
        },
        signal ? { signal } : undefined,
        parseScheduleRunResult
      )
    },
    configureAutomation(params, signal) {
      return executeCanonicalCommand(
        METHOD_AUTOMATION_CONFIGURE,
        {
          workspaceId,
          sessionId: params.sessionId,
          optionKey: params.optionKey,
          value: params.value,
          ...(params.expectedRevision !== undefined
            ? { expectedRevision: params.expectedRevision }
            : {})
        },
        signal ? { signal } : undefined,
        parseAutomationConfigureResult
      )
    },
    cancelAutomation(params, signal) {
      return executeCanonicalCommand(
        METHOD_AUTOMATION_CANCEL,
        {
          workspaceId,
          waitId: params.waitId,
          ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {})
        },
        signal ? { signal } : undefined,
        parseAutomationCancelResult,
        { control: true }
      )
    },
    installProvider(params, signal) {
      return executeCanonicalCommand(
        METHOD_PROVIDER_INSTALL,
        {
          workspaceId,
          machineId: params.machineId,
          providerKind: params.providerKind,
          ...(params.targetVersion !== undefined ? { targetVersion: params.targetVersion } : {}),
          requestId: params.requestId
        },
        signal ? { signal } : undefined,
        parseProviderInstallResult
      )
    },
    probeProvider(params, signal) {
      return executeCanonicalCommand(
        METHOD_PROVIDER_PROBE,
        {
          workspaceId,
          machineId: params.machineId,
          agentConfigId: params.agentConfigId,
          ...(params.requestId !== undefined ? { requestId: params.requestId } : {})
        },
        signal ? { signal } : undefined,
        parseProviderProbeResult
      )
    },
    authenticateProvider(params, signal) {
      return executeCanonicalCommand(
        METHOD_PROVIDER_AUTHENTICATE,
        {
          workspaceId,
          machineId: params.machineId,
          agentConfigId: params.agentConfigId,
          flow: params.flow,
          requestId: params.requestId
        },
        signal ? { signal } : undefined,
        parseProviderAuthenticateResult
      )
    },
    createCatalogEntity(params, signal) {
      return executeCanonicalCommand(
        METHOD_CATALOG_CREATE,
        {
          workspaceId,
          kind: params.kind,
          id: params.id,
          fields: params.fields
        },
        signal ? { signal } : undefined,
        parseCatalogCreateResult
      )
    },
    updateCatalogEntity(params, signal) {
      return executeCanonicalCommand(
        METHOD_CATALOG_UPDATE,
        {
          workspaceId,
          kind: params.kind,
          id: params.id,
          expectedVersion: params.expectedVersion,
          fields: params.fields
        },
        signal ? { signal } : undefined,
        parseCatalogUpdateResult
      )
    },
    deleteCatalogEntity(params, signal) {
      return executeCanonicalCommand(
        METHOD_CATALOG_DELETE,
        {
          workspaceId,
          kind: params.kind,
          id: params.id,
          expectedVersion: params.expectedVersion
        },
        signal ? { signal } : undefined,
        parseCatalogDeleteResult
      )
    },
    addProject(params, signal) {
      return executeCanonicalCommand(
        METHOD_PROJECT_ADD,
        {
          workspaceId,
          machineId: params.machineId,
          ...(params.projectId !== undefined ? { projectId: params.projectId } : {}),
          ...(params.displayName !== undefined ? { displayName: params.displayName } : {}),
          ...(params.selectionToken !== undefined ? { selectionToken: params.selectionToken } : {})
        },
        signal ? { signal } : undefined,
        parseProjectAddResult
      )
    },
    removeProject(params, signal) {
      return executeCanonicalCommand(
        METHOD_PROJECT_REMOVE,
        {
          workspaceId,
          machineId: params.machineId,
          projectId: params.projectId
        },
        signal ? { signal } : undefined,
        parseProjectRemoveResult
      )
    },
    archiveProject(params, signal) {
      return executeCanonicalCommand(
        METHOD_PROJECT_ARCHIVE,
        {
          workspaceId,
          machineId: params.machineId,
          projectId: params.projectId,
          archived: params.archived
        },
        signal ? { signal } : undefined,
        parseProjectArchiveResult
      )
    },
    enableProject(params, signal) {
      return executeCanonicalCommand(
        METHOD_PROJECT_ENABLE,
        {
          workspaceId,
          machineId: params.machineId,
          projectId: params.projectId,
          enabled: params.enabled
        },
        signal ? { signal } : undefined,
        parseProjectEnableResult
      )
    },
    stopProject(params, signal) {
      return executeCanonicalCommand(
        METHOD_PROJECT_STOP,
        {
          workspaceId,
          machineId: params.machineId,
          projectId: params.projectId
        },
        signal ? { signal } : undefined,
        parseProjectStopResult
      )
    },
    renameAgent(params, signal) {
      return executeCanonicalCommand(
        METHOD_AGENT_RENAME,
        {
          workspaceId,
          machineId: params.machineId,
          agentConfigId: params.agentConfigId,
          name: params.name,
          ...(params.expectedRevision !== undefined
            ? { expectedRevision: params.expectedRevision }
            : {})
        },
        signal ? { signal } : undefined,
        parseAgentRenameResult
      )
    },
    deleteAgent(params, signal) {
      return executeCanonicalCommand(
        METHOD_AGENT_DELETE,
        {
          workspaceId,
          machineId: params.machineId,
          agentConfigId: params.agentConfigId,
          ...(params.expectedRevision !== undefined
            ? { expectedRevision: params.expectedRevision }
            : {})
        },
        signal ? { signal } : undefined,
        parseAgentDeleteResult
      )
    },
    selectSessionModel(params, signal) {
      return executeCanonicalCommand(
        METHOD_AGENT_SELECT_SESSION_MODEL,
        {
          workspaceId,
          sessionId: params.sessionId,
          runConfig: params.runConfig
        },
        signal ? { signal } : undefined,
        parseAgentSelectSessionModelResult
      )
    }
  })

  return {
    workspaceId,
    getAttachInfo: () => attachInfo,
    isAttached: () => attachInfo !== null && wasmClient !== null && getAliveError() === null,
    isRevoked: () => revoked,
    isDetached: () => detached,
    attach,
    detach,
    watch,
    readPage,
    readRange,
    readTurnOrder,
    readSessionFacts,
    lookupReceipt,
    submit,
    stopTurn,
    stageAttachments,
    cancelAttachmentStaging,
    retryInput,
    abandonInput,
    moveQueuedItem,
    editQueuedItem,
    promoteQueuedItem,
    withdrawQueuedItem,
    respondInteraction,
    saveDraft,
    clearDraft,
    createHistoryTransport,
    createInputTransport,
    createNavigationTransport,
    createWorkspaceDataTransport,
    createWorkspaceCommandTransport
  }
}

function mapWatchEventToHistory(event: CanonicalWatchEvent): NextHistoryWatchEvent {
  switch (event.kind) {
    case 'snapshot':
      return { kind: 'snapshot', page: toNextHistoryPage(event.page) }
    case 'replacePage':
      return { kind: 'replacePage', page: toNextHistoryPage(event.page) }
    case 'replaceRow':
      return {
        kind: 'replaceRow',
        revision: event.revision,
        row: toNextMessageRow(event.row)
      }
    case 'append': {
      const updatedIds = new Set(event.append.rows.map((r) => r.id))
      const items = event.page
        ? event.page.items.filter((row) => updatedIds.has(row.id)).map(toNextMessageRow)
        : event.append.rows.map((row) => ({
            id: row.id,
            version: row.version,
            body: row.text,
            detail: { kind: 'unavailable' as const }
          }))
      return {
        kind: 'append',
        revision: event.append.revision,
        items,
        info: event.append.info
      }
    }
    case 'closed':
      return {
        kind: 'closed',
        ...(event.reason !== undefined ? { reason: event.reason } : {})
      }
    case 'invalidated':
      return {
        kind: 'invalidated',
        scopeId: event.scopeId,
        ...(event.reason !== undefined ? { reason: event.reason } : {})
      }
  }
}
