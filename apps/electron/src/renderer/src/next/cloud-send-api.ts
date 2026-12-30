/**
 * Pure, dependency-free Desktop Next T2 plain-text composer contract layered on
 * top of `desktopWorkspace/nextCloud` and an active C1 `history` handle.
 * Never persists plaintext drafts or tickets to disk, and never sends account,
 * machine, deployment, credential, or config fields.
 */

export const CLOUD_SEND_MIN_BYTES = 1
export const CLOUD_SEND_MAX_BYTES = 8192

export type CloudHistoryHandle = {
  workspaceId: string
  scopeId: string
  sessionId: string
  historyId: string
}

export type CloudSendRequest =
  | ({ op: 'inputState' } & CloudHistoryHandle)
  | ({ op: 'inputSubmit'; targetId: string; inputId: string; text: string } & CloudHistoryHandle)
  | ({ op: 'inputReceipt'; targetId: string; inputId: string } & CloudHistoryHandle)
  | ({ op: 'turnStop'; targetId: string; expectedTurnId: string } & CloudHistoryHandle)

export type CloudSendCall = <T>(payload: CloudSendRequest) => Promise<T>

export type CloudInputState = {
  targetId: string
  inputId: string | null
  activeTurnId: string | null
  canSend: boolean
  canStop: boolean
}

export type CloudInputReceiptState = 'accepted' | 'unknown' | 'conflict'

export type CloudInputReceipt = {
  targetId: string
  inputId: string
  state: CloudInputReceiptState
}

export type CloudTurnStopState = 'acknowledged' | 'conflict' | 'unknown'

export type CloudTurnStopResult = {
  state: CloudTurnStopState
}

export type CloudPendingSubmission = {
  sessionId: string
  targetId: string
  inputId: string
  text: string
  state: 'submitting' | 'unknown' | 'conflict'
}

export type CloudSendTextCheck =
  | { ok: true; byteLength: number }
  | { ok: false; reason: 'empty' | 'tooLarge'; byteLength: number }

const utf8Encoder = new TextEncoder()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

export function validateCloudSendText(text: string): CloudSendTextCheck {
  const byteLength = utf8Encoder.encode(text).byteLength
  if (text.trim().length === 0 || byteLength < CLOUD_SEND_MIN_BYTES) {
    return { ok: false, reason: 'empty', byteLength }
  }
  if (byteLength > CLOUD_SEND_MAX_BYTES) {
    return { ok: false, reason: 'tooLarge', byteLength }
  }
  return { ok: true, byteLength }
}

/**
 * Validates `inputState` and enforces fail-closed send/stop capability gates:
 * `canSend` requires a server-issued `inputId`; `canStop` requires an explicit `activeTurnId`.
 */
export function parseCloudInputState(raw: unknown): CloudInputState | null {
  if (!isRecord(raw)) return null
  if (!isNonEmptyString(raw.targetId)) return null
  const inputId =
    raw.inputId === null ? null : isNonEmptyString(raw.inputId) ? raw.inputId : undefined
  const activeTurnId =
    raw.activeTurnId === null
      ? null
      : isNonEmptyString(raw.activeTurnId)
        ? raw.activeTurnId
        : undefined
  if (inputId === undefined || activeTurnId === undefined) return null
  if (typeof raw.canSend !== 'boolean' || typeof raw.canStop !== 'boolean') return null
  return {
    targetId: raw.targetId,
    inputId,
    activeTurnId,
    canSend: raw.canSend && inputId !== null,
    canStop: raw.canStop && activeTurnId !== null
  }
}

/**
 * Validates `inputSubmit` / `inputReceipt` replies strictly against the original
 * `targetId` and `inputId`. Any mismatch fails closed to `null`.
 */
export function parseCloudInputReceipt(
  raw: unknown,
  expected: { targetId: string; inputId: string }
): CloudInputReceipt | null {
  if (!isRecord(raw)) return null
  if (raw.targetId !== expected.targetId || raw.inputId !== expected.inputId) return null
  if (raw.state !== 'accepted' && raw.state !== 'unknown' && raw.state !== 'conflict') return null
  return {
    targetId: raw.targetId,
    inputId: raw.inputId,
    state: raw.state
  }
}

export function parseCloudTurnStopResult(raw: unknown): CloudTurnStopResult | null {
  if (!isRecord(raw)) return null
  if (raw.state !== 'acknowledged' && raw.state !== 'conflict' && raw.state !== 'unknown') {
    return null
  }
  return { state: raw.state }
}

export type HistoryErrorAction = 'revoke' | 'retryTailOnce' | 'probeScope' | 'displayOnly'

/**
 * Classifies `history` / `historyWait` errors without turning explicit auth
 * expiry into a retry or disconnecting the whole window on a rotated `historyId`.
 */
export function classifyHistoryError(
  code: string,
  context: {
    isTail: boolean
    fromWait: boolean
    busyRetryUsed: boolean
  }
): HistoryErrorAction {
  if (code === 'unauthorized') return 'revoke'
  if (code === 'busy') {
    return context.isTail && !context.fromWait && !context.busyRetryUsed
      ? 'retryTailOnce'
      : 'displayOnly'
  }
  if (code === 'stale' || code === 'closed') {
    return 'probeScope'
  }
  return 'displayOnly'
}

/**
 * After reconnect or reopening a session, an old pending ticket may only be
 * checked when the current verified `inputState.targetId` matches exactly.
 */
export function canCheckPendingReceipt(
  pending: CloudPendingSubmission | null,
  sessionId: string,
  state: CloudInputState | null
): boolean {
  if (!pending || !state || pending.state === 'conflict') return false
  return pending.sessionId === sessionId && pending.targetId === state.targetId
}

/**
 * Demotes an in-flight `submitting` ticket to `unknown` whenever its owning
 * history observation retires, unmounts, or disconnects so the UI never traps
 * the user without a `Check receipt` action.
 */
export function demoteSubmittingPending(
  pending: CloudPendingSubmission | null
): CloudPendingSubmission | null {
  if (!pending || pending.state !== 'submitting') return pending
  return { ...pending, state: 'unknown' }
}

/**
 * Applies a late `inputSubmit` / `inputReceipt` outcome strictly to the exact
 * `(sessionId, targetId, inputId)` ticket. Returns `matched: false` if the
 * ticket was already cleared (e.g. after revocation) or superseded, so late
 * replies can never restore cleared text or state.
 */
export function applyTicketOutcome(
  currentPending: CloudPendingSubmission | null,
  ticket: { sessionId: string; targetId: string; inputId: string },
  outcome: CloudInputReceiptState
): {
  matched: boolean
  nextPending: CloudPendingSubmission | null
  clearDraftIfEqual: string | null
} {
  if (
    !currentPending ||
    currentPending.sessionId !== ticket.sessionId ||
    currentPending.targetId !== ticket.targetId ||
    currentPending.inputId !== ticket.inputId
  ) {
    return { matched: false, nextPending: currentPending, clearDraftIfEqual: null }
  }
  // Reject out-of-order regressions or late acceptances once a ticket is in conflict.
  if (currentPending.state === 'conflict') {
    return { matched: false, nextPending: currentPending, clearDraftIfEqual: null }
  }
  if (outcome === 'accepted') {
    return { matched: true, nextPending: null, clearDraftIfEqual: currentPending.text }
  }
  if (outcome === 'conflict') {
    return {
      matched: true,
      nextPending: { ...currentPending, state: 'conflict' },
      clearDraftIfEqual: null
    }
  }
  return {
    matched: true,
    nextPending: { ...currentPending, state: 'unknown' },
    clearDraftIfEqual: null
  }
}

export function buildCloudInputStateRequest(
  handle: CloudHistoryHandle
): Extract<CloudSendRequest, { op: 'inputState' }> {
  return {
    op: 'inputState',
    workspaceId: handle.workspaceId,
    scopeId: handle.scopeId,
    sessionId: handle.sessionId,
    historyId: handle.historyId
  }
}

export function buildCloudInputSubmitRequest(
  handle: CloudHistoryHandle,
  targetId: string,
  inputId: string,
  text: string
): Extract<CloudSendRequest, { op: 'inputSubmit' }> {
  return {
    op: 'inputSubmit',
    workspaceId: handle.workspaceId,
    scopeId: handle.scopeId,
    sessionId: handle.sessionId,
    historyId: handle.historyId,
    targetId,
    inputId,
    text
  }
}

export function buildCloudInputReceiptRequest(
  handle: CloudHistoryHandle,
  targetId: string,
  inputId: string
): Extract<CloudSendRequest, { op: 'inputReceipt' }> {
  return {
    op: 'inputReceipt',
    workspaceId: handle.workspaceId,
    scopeId: handle.scopeId,
    sessionId: handle.sessionId,
    historyId: handle.historyId,
    targetId,
    inputId
  }
}

export function buildCloudTurnStopRequest(
  handle: CloudHistoryHandle,
  targetId: string,
  expectedTurnId: string
): Extract<CloudSendRequest, { op: 'turnStop' }> {
  return {
    op: 'turnStop',
    workspaceId: handle.workspaceId,
    scopeId: handle.scopeId,
    sessionId: handle.sessionId,
    historyId: handle.historyId,
    targetId,
    expectedTurnId
  }
}

export function cloudSendApi(call: CloudSendCall) {
  return {
    async inputState(handle: CloudHistoryHandle): Promise<CloudInputState> {
      const parsed = parseCloudInputState(await call<unknown>(buildCloudInputStateRequest(handle)))
      if (!parsed) throw new Error('unconfirmed')
      return parsed
    },
    async inputSubmit(
      handle: CloudHistoryHandle,
      targetId: string,
      inputId: string,
      text: string
    ): Promise<CloudInputReceipt> {
      const check = validateCloudSendText(text)
      if (!check.ok) throw new Error('invalidRequest')
      const parsed = parseCloudInputReceipt(
        await call<unknown>(buildCloudInputSubmitRequest(handle, targetId, inputId, text)),
        { targetId, inputId }
      )
      if (!parsed) throw new Error('unconfirmed')
      return parsed
    },
    async inputReceipt(
      handle: CloudHistoryHandle,
      targetId: string,
      inputId: string
    ): Promise<CloudInputReceipt> {
      const parsed = parseCloudInputReceipt(
        await call<unknown>(buildCloudInputReceiptRequest(handle, targetId, inputId)),
        { targetId, inputId }
      )
      if (!parsed) throw new Error('unconfirmed')
      return parsed
    },
    async turnStop(
      handle: CloudHistoryHandle,
      targetId: string,
      expectedTurnId: string
    ): Promise<CloudTurnStopResult> {
      const parsed = parseCloudTurnStopResult(
        await call<unknown>(buildCloudTurnStopRequest(handle, targetId, expectedTurnId))
      )
      if (!parsed) throw new Error('unconfirmed')
      return parsed
    }
  }
}

export type CloudSendApi = ReturnType<typeof cloudSendApi>
