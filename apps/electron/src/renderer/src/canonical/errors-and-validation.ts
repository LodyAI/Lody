import { JSONRPC_ERROR_CODES } from '@lody/shared/app-server-wire'
import type { AppServerInputReceipt } from '@lody/components/lib/app-server-input-owner'
import type {
  CanonicalCreateSessionParams,
  CanonicalDraftClearResult,
  CanonicalDraftSaveResult,
  CanonicalInputAbandonResult,
  CanonicalInputRetryResult,
  CanonicalInteractionAnswer,
  CanonicalInteractionHoldResult,
  CanonicalInteractionRespondResult,
  CanonicalQueueEditAction,
  CanonicalQueueEditResult,
  CanonicalQueueMoveResult,
  CanonicalQueuePromoteResult,
  CanonicalQueueWithdrawResult,
  CanonicalTurnRunConfig,
  CanonicalWorkspaceAttachmentUpload,
  CanonicalWorkspaceCommandTransport,
  CanonicalWorkspaceDataTransport,
  CanonicalWorkspaceSendMode
} from '@lody/components/providers/canonical-app-server-registry'
import type { CanonicalNavigationTransport } from '@lody/components/hooks/use-navigation-view'
import type {
  CanonicalHistoryTransport,
  CanonicalWatchHandle,
  NextFieldTarget,
  NextHistoryAnchorState,
  NextHistoryCoverage,
  NextHistoryPageInfo,
  NextHistoryPosition,
  NextHistoryRowDetail,
  NextHistorySyncKind,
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
} from '../app-server-bridge-client'

export const MAX_U32_ID = 0xffff_ffff
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
export const DEFAULT_WATCH_PUSH_BYTES = 65_536
export const MAX_BUFFERED_NOTICES_PER_WATCH = 128
export const DEFAULT_DATA_VIEW_WINDOW_BYTES = 65_536
export const DEFAULT_DATA_VIEW_MAX_ROWS = 128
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
  readonly prompt?: string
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
  readonly meta?: Readonly<Record<string, unknown>>
}

export interface CanonicalInteractionHoldRequest {
  readonly target: CanonicalTarget
  readonly requestId: string
  readonly bindingToken: string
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
  readonly prompt?: string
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
      readonly meta?: Readonly<Record<string, unknown>>
    },
    signal?: AbortSignal
  ): Promise<CanonicalInteractionRespondResult>
  holdInteraction(
    params: {
      readonly sessionId: string
      readonly requestId: string
      readonly bindingToken: string
    },
    signal?: AbortSignal
  ): Promise<CanonicalInteractionHoldResult>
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
  holdInteraction(
    request: CanonicalInteractionHoldRequest,
    options?: CanonicalCallOptions
  ): Promise<CanonicalInteractionHoldResult>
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

export interface ParsedCall {
  readonly id: number
  readonly method: string
  readonly params: unknown
}

export interface ParsedNoticeOutcome {
  readonly watchId?: number
  readonly page?: CanonicalPage
  readonly append?: CanonicalAppendOutcome
  readonly replaceRow?: { readonly revision: number; readonly row: CanonicalRow }
  readonly ack?: { readonly method: string; readonly params: unknown }
  readonly refresh?: ParsedCall
  readonly closed?: boolean | { readonly reason?: string }
  readonly invalidated?: boolean
}

export interface ActiveWatchEntry {
  readonly watchId: number
  readonly onEvent: (event: CanonicalWatchEvent) => void
  initialReceived: boolean
  closed: boolean
  bufferedNotices: string[]
  currentPage: CanonicalPage | null
  pendingRefreshId: number | null
}

export interface InFlightRequest {
  readonly reject: (reason: Error) => void
}

export type ExecuteCanonicalCommandFn = <T>(
  method: string,
  params: Record<string, unknown>,
  callOptions: CanonicalCallOptions | undefined,
  decode: (raw: unknown) => T,
  requestOptions?: { readonly control?: boolean }
) => Promise<T>

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isValidU32Id(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_U32_ID
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

export function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

export function parseOptionalString(
  value: unknown
): { ok: true; value: string | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined }
  if (typeof value !== 'string') return { ok: false }
  return { ok: true, value }
}

export function parseOptionalBool(
  value: unknown
): { ok: true; value: boolean | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined }
  if (typeof value !== 'boolean') return { ok: false }
  return { ok: true, value }
}

export function parseOptionalNonNegativeInt(
  value: unknown
): { ok: true; value: number | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined }
  if (!isNonNegativeInt(value)) return { ok: false }
  return { ok: true, value }
}

export function createAbortError(message = 'Canonical request aborted'): Error {
  if (typeof DOMException === 'function') {
    return new DOMException(message, 'AbortError')
  }
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

export function utf8ByteLength(text: string): number {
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

export function toCanonicalError(reason: unknown): Error {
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
    if (reason.code === JSONRPC_ERROR_CODES.BUSY) {
      return new CanonicalClientError('busy', reason.message, { cause: reason })
    }
    if (reason.code === JSONRPC_ERROR_CODES.TIMEOUT) {
      return new CanonicalClientError('unconfirmed', reason.message, { cause: reason })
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

export function parseJsonCall(raw: string, expectedMethod: string): ParsedCall {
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

export function assertExpectedScope(result: unknown, expectedScopeId: number): void {
  if (isPlainRecord(result) && 'scopeId' in result && result.scopeId !== undefined) {
    if (result.scopeId !== expectedScopeId) {
      throw new CanonicalClientError('unauthorized', 'Response scopeId does not match attachment')
    }
  }
}
