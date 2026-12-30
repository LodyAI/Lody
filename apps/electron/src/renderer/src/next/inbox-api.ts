import { canCancelWait, type SafeWaitRecord } from './automation-api'

export type InboxCall = (data: unknown) => Promise<unknown>

export type OperationStateFilter = 'active' | 'finished'

export interface OperationItemTarget {
  sessionId?: string
  userTurnId?: string
}

export interface OperationItemError {
  code?: string
  message?: string
  retryable?: boolean
}

export interface OperationItem {
  status?: string
  target?: OperationItemTarget
  inputDurable?: boolean
  standalone?: boolean
  assistantTurnId?: string
  output?: { text?: string }
  error?: OperationItemError
}

export interface OperationRecord {
  id?: string
  kind?: string
  state?: string
  createdAt?: string
  deadlineAt?: string
  finishedAt?: string
  items?: OperationItem[]
  completion?: {
    type?: string
    value?: { items?: OperationItem[] }
  }
}

export interface InboxBackendError {
  op: 'operationsList' | 'operationGet' | 'operationCancel'
  ok: false
  errorCode: string
  error: string
  retryable: boolean
}

export type OperationsListResult =
  | {
      op: 'operationsList'
      ok: true
      operations: OperationRecord[]
      nextCursor?: string
    }
  | InboxBackendError

export type OperationSingleResult =
  | {
      op: 'operationGet' | 'operationCancel'
      ok: true
      operation: OperationRecord
    }
  | InboxBackendError

export interface ActivityCursor {
  updatedAt: number
  id: string
}

export type AutomationRecord = Record<string, unknown> & {
  id?: string
  waitId?: string
  sessionId?: string
  targetSessionId?: string
  state?: string
  status?: string
  reason?: string
  kind?: string
  updatedAt?: number
  createdAt?: number
  expiresAt?: number | null
  lastError?: string
}

export interface ActivitiesListResult {
  op: 'activitiesList'
  items: AutomationRecord[]
  nextCursor?: ActivityCursor
}

export type LinkedWaitActivity = AutomationRecord & {
  kind: 'action'
  id: string
  waitId: string
  sessionId: string
}

export interface AutomationShowResult {
  op: 'automationShow'
  item: AutomationRecord
}

export interface AutomationSettingsResult {
  op: 'automationSettings'
  sessionId: string
  settings: Record<string, unknown>
}

export const INBOX_DEFAULT_LIMIT = 20
export const INBOX_MAX_LIMIT = 50
export const INBOX_MAX_CURSOR_HISTORY = 16

const MAX_ID_BYTES = 128
const MAX_CURSOR_BYTES = 512
const MAX_STATUS_BYTES = 64
const MAX_ERROR_BYTES = 256
const MAX_OP_ITEMS = 20
const encoder = new TextEncoder()

function isControlCode(code: number): boolean {
  return (code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)
}

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (isControlCode(text.charCodeAt(i))) return true
  }
  return false
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function byteLength(text: string): number {
  return encoder.encode(text).length
}

function sanitizeLine(raw: unknown, maxBytes: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  let normalized = ''
  let prevSpace = true
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    const code = raw.charCodeAt(i)
    const isSpace = isControlCode(code) || /\s/.test(ch)
    if (isSpace) {
      if (prevSpace) continue
      normalized += ' '
      prevSpace = true
    } else {
      normalized += ch
      prevSpace = false
    }
  }
  const collapsed = normalized.trimEnd()
  if (!collapsed) return undefined
  if (byteLength(collapsed) <= maxBytes) return collapsed
  let out = ''
  for (const ch of collapsed) {
    if (byteLength(out + ch) > maxBytes) break
    out += ch
  }
  return out.trimEnd()
}

export function validateInboxId(raw: unknown, maxBytes = MAX_ID_BYTES): string {
  if (
    typeof raw !== 'string' ||
    !raw ||
    raw.trim() !== raw ||
    byteLength(raw) > maxBytes ||
    hasControlChar(raw)
  ) {
    throw new Error('invalidRequest')
  }
  return raw
}

export function validateInboxLimit(raw: unknown): number {
  if (raw === undefined) return INBOX_DEFAULT_LIMIT
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > INBOX_MAX_LIMIT) {
    throw new Error('invalidRequest')
  }
  return raw
}

function validateCursor(raw: unknown): ActivityCursor {
  if (!isRecord(raw) || typeof raw.updatedAt !== 'number' || !Number.isSafeInteger(raw.updatedAt)) {
    throw new Error('invalidRequest')
  }
  return {
    updatedAt: raw.updatedAt,
    id: validateInboxId(raw.id, MAX_ID_BYTES)
  }
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw)) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

/**
 * Returns true only for known active, unexpired operations with a valid ID.
 * Unknown stored states are preserved verbatim and never treated as cancellable.
 */
export function canCancelOperation(op: OperationRecord, nowMs = Date.now()): boolean {
  try {
    validateInboxId(op.id, MAX_ID_BYTES)
  } catch {
    return false
  }
  if (op.state !== 'active') return false
  if (typeof op.finishedAt === 'string' && op.finishedAt.trim().length > 0) return false
  const deadlineMs = parseTimestampMs(op.deadlineAt)
  if (deadlineMs !== null && nowMs >= deadlineMs) return false
  return true
}

/** A receipt can point to a wait, but its own ID is never a wait ID. */
export function isLinkedWaitActivity(
  item: AutomationRecord,
  expectedSession?: string
): item is LinkedWaitActivity {
  if (item.kind !== 'action' || item.id === item.waitId) return false
  if (expectedSession !== undefined && item.sessionId !== expectedSession) return false
  try {
    validateInboxId(item.id)
    validateInboxId(item.waitId)
    validateInboxId(item.sessionId)
    return true
  } catch {
    return false
  }
}

/**
 * Projects an inbox `AutomationRecord` into the strict `SafeWaitRecord` shape
 * required by `nextAutomation` CAS cancellation. Returns `null` when any
 * required identity or version field is missing or inconsistent.
 */
export function toSafeWaitRecord(item: AutomationRecord): SafeWaitRecord | null {
  if (item.kind === 'action' || item.waitId !== undefined) return null
  let id: string
  let sessionId: string
  try {
    id = validateInboxId(item.id, MAX_ID_BYTES)
    sessionId = validateInboxId(item.sessionId, MAX_ID_BYTES)
  } catch {
    return null
  }
  if (
    typeof item.updatedAt !== 'number' ||
    !Number.isSafeInteger(item.updatedAt) ||
    item.updatedAt < 0
  ) {
    return null
  }
  const wait: SafeWaitRecord = { id, sessionId, updatedAt: item.updatedAt }
  if (typeof item.state === 'string') wait.state = item.state
  if (
    typeof item.expiresAt === 'number' &&
    Number.isSafeInteger(item.expiresAt) &&
    item.expiresAt >= 0
  ) {
    wait.expiresAt = item.expiresAt
  }
  if (item.invocationId !== undefined) {
    try {
      wait.invocationId = validateInboxId(item.invocationId, MAX_ID_BYTES)
    } catch {
      return null
    }
  }
  if (item.continuation !== undefined) {
    if (typeof item.continuation === 'string') {
      if (!wait.invocationId) return null
      wait.continuation = item.continuation
    } else if (isRecord(item.continuation)) {
      if (
        !wait.invocationId ||
        item.continuation.id !== wait.invocationId ||
        typeof item.continuation.state !== 'string'
      ) {
        return null
      }
      wait.continuation = item.continuation.state
    } else {
      return null
    }
  }
  return wait
}

/**
 * Returns true only for inspected, unexpired automation waits whose CAS fields
 * qualify for `nextAutomation` cancellation (never bare `itemId` cancel).
 */
export function canCancelAutomation(item: AutomationRecord, nowMs = Date.now()): boolean {
  const wait = toSafeWaitRecord(item)
  if (!wait || !canCancelWait(wait)) return false
  const expiresMs = parseTimestampMs(item.expiresAt)
  if (expiresMs !== null && nowMs >= expiresMs) return false
  return true
}

export function operationGuardKey(op: OperationRecord): string {
  return JSON.stringify([op.id ?? '', op.state ?? '', op.deadlineAt ?? '', op.finishedAt ?? ''])
}

export function automationGuardKey(item: AutomationRecord): string {
  const contState =
    typeof item.continuation === 'string'
      ? item.continuation
      : isRecord(item.continuation) && typeof item.continuation.state === 'string'
        ? item.continuation.state
        : ''
  return JSON.stringify([
    item.id ?? '',
    item.sessionId ?? '',
    item.state ?? '',
    item.updatedAt ?? '',
    item.expiresAt ?? '',
    item.invocationId ?? '',
    contState
  ])
}

export function isGuardMatch(expectedKey: string, currentKey: string | null): boolean {
  return currentKey !== null && expectedKey === currentKey
}

export function operationItems(op: OperationRecord): OperationItem[] {
  const direct = Array.isArray(op.items) ? op.items : []
  const completed = Array.isArray(op.completion?.value?.items) ? op.completion.value.items : []
  const source = direct.length > 0 ? direct : completed
  return source.slice(0, MAX_OP_ITEMS)
}

export function formatInboxStatus(raw: unknown): string {
  return sanitizeLine(raw, MAX_STATUS_BYTES) ?? '—'
}

export function formatInboxTimestamp(raw: unknown): string | null {
  const ms = parseTimestampMs(raw)
  if (ms === null) return null
  return new Date(ms).toLocaleString()
}

function normalizeBackendError(
  op: InboxBackendError['op'],
  raw: Record<string, unknown>
): InboxBackendError {
  return {
    op,
    ok: false,
    errorCode: sanitizeLine(raw.errorCode, MAX_STATUS_BYTES) ?? 'ERROR',
    error: sanitizeLine(raw.error, MAX_ERROR_BYTES) ?? 'Request failed',
    retryable: raw.retryable === true
  }
}

function normalizeOperation(raw: unknown): OperationRecord {
  if (!isRecord(raw)) throw new Error('unconfirmed')
  return raw as OperationRecord
}

function normalizeAutomation(raw: unknown): AutomationRecord {
  if (!isRecord(raw)) throw new Error('unconfirmed')
  return raw as AutomationRecord
}

function optionalNextCursor(raw: unknown): ActivityCursor | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.updatedAt !== 'number' || !Number.isSafeInteger(raw.updatedAt)) {
    return undefined
  }
  try {
    return {
      updatedAt: raw.updatedAt,
      id: validateInboxId(raw.id, MAX_ID_BYTES)
    }
  } catch {
    return undefined
  }
}

export function inboxApi(call: InboxCall) {
  return {
    async listOperations(params: {
      sessionId: string
      state?: OperationStateFilter
      limit?: number
      cursor?: string
    }): Promise<OperationsListResult> {
      const payload: Record<string, unknown> = {
        op: 'operationsList',
        sessionId: validateInboxId(params.sessionId, MAX_ID_BYTES),
        limit: validateInboxLimit(params.limit)
      }
      if (params.state !== undefined) {
        if (params.state !== 'active' && params.state !== 'finished') {
          throw new Error('invalidRequest')
        }
        payload.state = params.state
      }
      if (params.cursor !== undefined) {
        payload.cursor = validateInboxId(params.cursor, MAX_CURSOR_BYTES)
      }
      const res = await call(payload)
      if (!isRecord(res) || res.op !== 'operationsList') throw new Error('unconfirmed')
      if (res.ok === false) return normalizeBackendError('operationsList', res)
      if (res.ok !== true || !Array.isArray(res.operations)) throw new Error('unconfirmed')
      const nextCursor =
        typeof res.nextCursor === 'string' &&
        res.nextCursor.length > 0 &&
        byteLength(res.nextCursor) <= MAX_CURSOR_BYTES
          ? res.nextCursor
          : undefined
      return {
        op: 'operationsList',
        ok: true,
        operations: res.operations.slice(0, INBOX_MAX_LIMIT).map(normalizeOperation),
        ...(nextCursor ? { nextCursor } : {})
      }
    },

    async getOperation(sessionId: string, operationId: string): Promise<OperationSingleResult> {
      const sid = validateInboxId(sessionId, MAX_ID_BYTES)
      const opId = validateInboxId(operationId, MAX_ID_BYTES)
      const res = await call({ op: 'operationGet', sessionId: sid, operationId: opId })
      if (!isRecord(res) || res.op !== 'operationGet') throw new Error('unconfirmed')
      if (res.ok === false) return normalizeBackendError('operationGet', res)
      if (res.ok !== true) throw new Error('unconfirmed')
      const operation = normalizeOperation(res.operation)
      if (operation.id !== undefined && operation.id !== opId) throw new Error('unconfirmed')
      return { op: 'operationGet', ok: true, operation }
    },

    async cancelOperation(
      sessionId: string,
      target: OperationRecord,
      nowMs = Date.now()
    ): Promise<OperationSingleResult> {
      const sid = validateInboxId(sessionId, MAX_ID_BYTES)
      if (!canCancelOperation(target, nowMs)) throw new Error('stale')
      const opId = validateInboxId(target.id, MAX_ID_BYTES)
      const res = await call({ op: 'operationCancel', sessionId: sid, operationId: opId })
      if (!isRecord(res) || res.op !== 'operationCancel') throw new Error('unconfirmed')
      if (res.ok === false) return normalizeBackendError('operationCancel', res)
      if (res.ok !== true) throw new Error('unconfirmed')
      const operation = normalizeOperation(res.operation)
      if (operation.id !== undefined && operation.id !== opId) throw new Error('unconfirmed')
      return { op: 'operationCancel', ok: true, operation }
    },

    async listActivities(
      params: {
        sessionId?: string
        limit?: number
        before?: ActivityCursor
      } = {}
    ): Promise<ActivitiesListResult> {
      const payload: Record<string, unknown> = {
        op: 'activitiesList',
        limit: validateInboxLimit(params.limit)
      }
      if (params.sessionId !== undefined) {
        payload.sessionId = validateInboxId(params.sessionId, MAX_ID_BYTES)
      }
      if (params.before !== undefined) {
        payload.before = validateCursor(params.before)
      }
      const res = await call(payload)
      if (!isRecord(res) || res.op !== 'activitiesList' || !Array.isArray(res.items)) {
        throw new Error('unconfirmed')
      }
      const nextCursor = optionalNextCursor(res.nextCursor)
      return {
        op: 'activitiesList',
        items: res.items.slice(0, INBOX_MAX_LIMIT).map(normalizeAutomation),
        ...(nextCursor ? { nextCursor } : {})
      }
    },

    async showAutomation(activity: AutomationRecord): Promise<AutomationShowResult> {
      if (!isLinkedWaitActivity(activity)) throw new Error('invalidRequest')
      const res = await call({ op: 'automationShow', itemId: activity.waitId })
      if (!isRecord(res) || res.op !== 'automationShow') throw new Error('unconfirmed')
      const item = normalizeAutomation(res.item)
      const wait = toSafeWaitRecord(item)
      if (
        !wait ||
        wait.id !== activity.waitId ||
        wait.sessionId !== activity.sessionId ||
        wait.invocationId !== activity.id ||
        !isRecord(item.continuation) ||
        !wait.continuation
      ) {
        throw new Error('unconfirmed')
      }
      return { op: 'automationShow', item }
    },

    async getAutomationSettings(sessionId: string): Promise<AutomationSettingsResult> {
      const sid = validateInboxId(sessionId, MAX_ID_BYTES)
      const res = await call({ op: 'automationSettings', sessionId: sid })
      if (!isRecord(res) || res.op !== 'automationSettings' || !isRecord(res.settings)) {
        throw new Error('unconfirmed')
      }
      if (typeof res.sessionId === 'string' && res.sessionId !== sid) {
        throw new Error('unconfirmed')
      }
      return {
        op: 'automationSettings',
        sessionId: sid,
        settings: res.settings
      }
    }
  }
}

export type InboxApi = ReturnType<typeof inboxApi>
