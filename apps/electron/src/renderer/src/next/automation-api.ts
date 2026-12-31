export interface ActivityCursor {
  updatedAt: number
  id: string
}

export interface ActivityItem {
  id: string
  kind?: string
  ruleId?: string
  ruleRevision?: number
  scope?: string
  state?: string
  reason?: string
  event?: string
  intent?: string
  sessionId?: string
  turnId?: string
  attempts?: number
  retryAt?: number
  createdAt?: number
  updatedAt: number
}

export interface ActivityPage {
  op: 'activities'
  items: ActivityItem[]
  nextCursor?: ActivityCursor
}

export interface SafeWaitRecord {
  id: string
  sessionId?: string
  workspaceId?: string
  ownerUserId?: string
  ownerMachineId?: string
  key?: string
  reason?: string
  intervalMs?: number
  expiresAt?: number
  createdAt?: number
  updatedAt?: number
  nextCheckAt?: number
  checks?: number
  consecutiveErrors?: number
  state?: string
  lastError?: string
  invocationId?: string
  continuation?: string
}

export interface SafeWaitResponse {
  op: 'show'
  item: SafeWaitRecord
}

export interface SafeCancelResponse {
  op: 'cancel'
  item: SafeWaitRecord
}

export interface CancelWaitPayload {
  op: 'cancel'
  itemId: string
  sessionId: string
  expectedState: 'waiting' | 'checking' | 'matched' | 'failed'
  expectedUpdatedAt: number
  expectedInvocationId?: string
}

export type AutomationFlag = 'recoverCapacity' | 'archiveAfterMerge'

export const AUTOMATION_FLAGS: readonly AutomationFlag[] = ['recoverCapacity', 'archiveAfterMerge']

export interface AutomationFlagRevisions {
  recoverCapacity: number
  archiveAfterMerge: number
}

export interface ConfigureFlagPayload {
  op: 'configure'
  sessionId: string
  key: AutomationFlag
  expected: boolean
  expectedRevision: number
  enabled: boolean
}

export interface SafeSettingEntry {
  key: string
  value: string
}

export interface AutomationSettingsResponse {
  op: 'settings'
  sessionId: string
  settings: SafeSettingEntry[]
  revisions: AutomationFlagRevisions
}

export type AutomationCall = <T>(data: unknown) => Promise<T>

export interface AutomationApi {
  activities: (opts?: {
    sessionId?: string
    limit?: number
    before?: ActivityCursor
  }) => Promise<ActivityPage>
  show: (itemId: string) => Promise<SafeWaitResponse>
  settings: (sessionId: string) => Promise<AutomationSettingsResponse>
  configure: (
    sessionId: string,
    key: AutomationFlag,
    expected: boolean,
    expectedRevision: number
  ) => Promise<AutomationSettingsResponse>
  cancel: (item: SafeWaitRecord) => Promise<SafeCancelResponse>
}

export const AUTOMATION_DEFAULT_LIMIT = 20
export const AUTOMATION_MAX_LIMIT = 50
export const AUTOMATION_MAX_CACHED_ACTIVITIES = 100
export const AUTOMATION_MAX_ITEM_ID_BYTES = 128
export const AUTOMATION_MAX_SETTINGS_ENTRIES = 32
const MAX_SESSION_ID_BYTES = 256
const MAX_TEXT_BYTES = 256
const MAX_SETTING_VALUE_BYTES = 192
const SENSITIVE_KEY_RE = /(?:secret|token|password|api[_-]?key|authorization|cookie|credential)/i

const encoder = new TextEncoder()

function hasControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function isValidId(raw: unknown, maxBytes = AUTOMATION_MAX_ITEM_ID_BYTES): raw is string {
  return (
    typeof raw === 'string' &&
    raw.length > 0 &&
    raw.trim() === raw &&
    !hasControlChars(raw) &&
    encoder.encode(raw).length <= maxBytes
  )
}

function sanitizeText(raw: unknown, maxBytes = MAX_TEXT_BYTES): string | undefined {
  if (typeof raw !== 'string') return undefined
  const collapsed = raw.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim()
  if (!collapsed) return undefined
  let out = ''
  let bytes = 0
  for (const ch of collapsed) {
    const chBytes = encoder.encode(ch).length
    if (bytes + chBytes > maxBytes) break
    out += ch
    bytes += chBytes
  }
  const trimmed = out.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function sanitizeFiniteNumber(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined
}

function sanitizeNonNegInt(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined
}

function sanitizeCursor(raw: unknown): ActivityCursor | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>
  const updatedAt = sanitizeNonNegInt(obj.updatedAt)
  const id = obj.id
  if (updatedAt === undefined || !isValidId(id)) return undefined
  return { updatedAt, id }
}

function sanitizeSummaryValue(raw: unknown, maxBytes = MAX_TEXT_BYTES): string | undefined {
  if (typeof raw === 'string') return sanitizeText(raw, maxBytes)
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
  if (typeof raw === 'boolean') return raw ? 'true' : 'false'
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    return sanitizeText(obj.type ?? obj.kind ?? obj.status ?? obj.id, maxBytes)
  }
  return undefined
}

export function sanitizeActivityPage(raw: unknown): ActivityPage {
  if (!raw || typeof raw !== 'object') throw new Error('unconfirmed')
  const obj = raw as Record<string, unknown>
  if (obj.op !== 'activities' || !Array.isArray(obj.items)) throw new Error('unconfirmed')

  const items: ActivityItem[] = []
  for (const entry of obj.items.slice(0, AUTOMATION_MAX_LIMIT)) {
    if (!entry || typeof entry !== 'object') continue
    const row = entry as Record<string, unknown>
    if (!isValidId(row.id)) continue
    const updatedAt = sanitizeNonNegInt(row.updatedAt)
    if (updatedAt === undefined) continue

    const item: ActivityItem = { id: row.id, updatedAt }
    const kind = sanitizeText(row.kind, 64)
    const ruleId = sanitizeText(row.ruleId, AUTOMATION_MAX_ITEM_ID_BYTES)
    const ruleRevision = sanitizeNonNegInt(row.ruleRevision)
    const scope = sanitizeSummaryValue(row.scope, 64)
    const state = sanitizeSummaryValue(row.state, 64)
    const reason = sanitizeText(row.reason)
    const event = sanitizeSummaryValue(row.event, 128)
    const intent = sanitizeSummaryValue(row.intent, 128)
    const sessionId = sanitizeText(row.sessionId, MAX_SESSION_ID_BYTES)
    const turnId = sanitizeText(row.turnId, MAX_SESSION_ID_BYTES)
    const attempts = sanitizeNonNegInt(row.attempts)
    const retryAt = sanitizeNonNegInt(row.retryAt)
    const createdAt = sanitizeNonNegInt(row.createdAt)

    if (kind !== undefined) item.kind = kind
    if (ruleId !== undefined) item.ruleId = ruleId
    if (ruleRevision !== undefined) item.ruleRevision = ruleRevision
    if (scope !== undefined) item.scope = scope
    if (state !== undefined) item.state = state
    if (reason !== undefined) item.reason = reason
    if (event !== undefined) item.event = event
    if (intent !== undefined) item.intent = intent
    if (sessionId !== undefined) item.sessionId = sessionId
    if (turnId !== undefined) item.turnId = turnId
    if (attempts !== undefined) item.attempts = attempts
    if (retryAt !== undefined) item.retryAt = retryAt
    if (createdAt !== undefined) item.createdAt = createdAt
    items.push(item)
  }

  const nextCursor = sanitizeCursor(obj.nextCursor)
  return nextCursor ? { op: 'activities', items, nextCursor } : { op: 'activities', items }
}

export function appendActivityItems(
  prev: readonly ActivityItem[],
  incoming: readonly ActivityItem[],
  maxItems = AUTOMATION_MAX_CACHED_ACTIVITIES
): ActivityItem[] {
  const byId = new Map<string, ActivityItem>()
  for (const item of prev) byId.set(item.id, item)
  for (const item of incoming) byId.set(item.id, item)
  const merged = [...byId.values()]
  merged.sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))
  return merged.slice(0, Math.max(1, maxItems))
}

function sanitizeWaitRecord(raw: unknown): SafeWaitRecord {
  if (!raw || typeof raw !== 'object') {
    throw new Error('unconfirmed')
  }
  const row = raw as Record<string, unknown>
  if (!isValidId(row.id)) throw new Error('unconfirmed')

  // Display strings can be trimmed. Never normalize identities used in a write.
  const item: SafeWaitRecord = { id: row.id }
  const sessionId = row.sessionId
  if (sessionId !== undefined && !isValidId(sessionId, MAX_SESSION_ID_BYTES)) {
    throw new Error('unconfirmed')
  }
  const workspaceId = sanitizeText(row.workspaceId, MAX_SESSION_ID_BYTES)
  const ownerUserId = sanitizeText(row.ownerUserId, MAX_SESSION_ID_BYTES)
  const ownerMachineId = sanitizeText(row.ownerMachineId, MAX_SESSION_ID_BYTES)
  const key = sanitizeText(row.key, MAX_TEXT_BYTES)
  const reason = sanitizeText(row.reason, MAX_TEXT_BYTES)
  const intervalMs = sanitizeFiniteNumber(row.intervalMs)
  const expiresAt = sanitizeNonNegInt(row.expiresAt)
  const createdAt = sanitizeNonNegInt(row.createdAt)
  const updatedAt = sanitizeNonNegInt(row.updatedAt)
  const nextCheckAt = sanitizeNonNegInt(row.nextCheckAt)
  const checks = sanitizeNonNegInt(row.checks)
  const consecutiveErrors = sanitizeNonNegInt(row.consecutiveErrors)
  const state = isValidId(row.state, 64) ? row.state : undefined
  const lastError = sanitizeSummaryValue(row.lastError, MAX_TEXT_BYTES)
  const invocationId = row.invocationId
  if (invocationId !== undefined && !isValidId(invocationId)) throw new Error('unconfirmed')
  if (row.continuation !== undefined) {
    if (!row.continuation || typeof row.continuation !== 'object') throw new Error('unconfirmed')
    const receipt = row.continuation as Record<string, unknown>
    if (!invocationId || receipt.id !== invocationId || !isValidId(receipt.state, 64)) {
      throw new Error('unconfirmed')
    }
    item.continuation = receipt.state
  }

  if (sessionId !== undefined) item.sessionId = sessionId
  if (workspaceId !== undefined) item.workspaceId = workspaceId
  if (ownerUserId !== undefined) item.ownerUserId = ownerUserId
  if (ownerMachineId !== undefined) item.ownerMachineId = ownerMachineId
  if (key !== undefined) item.key = key
  if (reason !== undefined) item.reason = reason
  if (intervalMs !== undefined) item.intervalMs = intervalMs
  if (expiresAt !== undefined) item.expiresAt = expiresAt
  if (createdAt !== undefined) item.createdAt = createdAt
  if (updatedAt !== undefined) item.updatedAt = updatedAt
  if (nextCheckAt !== undefined) item.nextCheckAt = nextCheckAt
  if (checks !== undefined) item.checks = checks
  if (consecutiveErrors !== undefined) item.consecutiveErrors = consecutiveErrors
  if (state !== undefined) item.state = state
  if (lastError !== undefined) item.lastError = lastError
  if (invocationId !== undefined) item.invocationId = invocationId

  return item
}

export function sanitizeWaitDetail(raw: unknown): SafeWaitResponse {
  if (!raw || typeof raw !== 'object') throw new Error('unconfirmed')
  const obj = raw as Record<string, unknown>
  if (obj.op !== 'show') {
    throw new Error('unconfirmed')
  }
  return { op: 'show', item: sanitizeWaitRecord(obj.item) }
}

export function waitPreconditionKey(item: SafeWaitRecord): string {
  return JSON.stringify([
    item.id,
    item.sessionId ?? null,
    item.state ?? null,
    item.updatedAt ?? null,
    item.invocationId ?? null
  ])
}

type InspectedWait = SafeWaitRecord & {
  sessionId: string
  state: CancelWaitPayload['expectedState']
  updatedAt: number
}

export function canCancelWait(item: SafeWaitRecord | null | undefined): item is InspectedWait {
  if (!item) return false
  if (!isValidId(item.id, AUTOMATION_MAX_ITEM_ID_BYTES)) return false
  if (!isValidId(item.sessionId, AUTOMATION_MAX_ITEM_ID_BYTES)) return false
  if (sanitizeNonNegInt(item.updatedAt) === undefined) return false
  if (item.state === 'waiting' || item.state === 'checking') {
    return item.invocationId === undefined && item.continuation === undefined
  }
  return (
    (item.state === 'matched' || item.state === 'failed') &&
    isValidId(item.invocationId) &&
    (item.continuation === 'accepted' ||
      item.continuation === 'waiting' ||
      item.continuation === 'resolved' ||
      item.continuation === 'blocked')
  )
}

export function buildCancelWaitPayload(item: SafeWaitRecord): CancelWaitPayload {
  if (!canCancelWait(item)) {
    throw new Error('invalidRequest')
  }
  const payload: CancelWaitPayload = {
    op: 'cancel',
    itemId: item.id,
    sessionId: item.sessionId,
    expectedState: item.state,
    expectedUpdatedAt: item.updatedAt
  }
  if (item.invocationId !== undefined) {
    payload.expectedInvocationId = item.invocationId
  }
  return payload
}

export function sanitizeCancelResponse(
  raw: unknown,
  expected: CancelWaitPayload
): SafeCancelResponse {
  if (!raw || typeof raw !== 'object') throw new Error('unconfirmed')
  const obj = raw as Record<string, unknown>
  if (obj.op !== 'cancel') throw new Error('unconfirmed')
  const item = sanitizeWaitRecord(obj.item)
  if (
    item.id !== expected.itemId ||
    item.sessionId !== expected.sessionId ||
    item.invocationId !== expected.expectedInvocationId
  ) {
    throw new Error('stale')
  }
  if (item.updatedAt === undefined) throw new Error('unconfirmed')
  if (expected.expectedInvocationId !== undefined) {
    if (
      item.state !== expected.expectedState ||
      item.updatedAt !== expected.expectedUpdatedAt ||
      item.continuation !== 'cancelled'
    ) {
      throw new Error('unconfirmed')
    }
  } else if (item.state !== 'cancelled') {
    throw new Error('unconfirmed')
  }
  return { op: 'cancel', item }
}

function formatSettingValue(raw: unknown): string {
  if (raw === null) return 'null'
  if (typeof raw === 'boolean') return raw ? 'true' : 'false'
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
  if (typeof raw === 'string') return sanitizeText(raw, MAX_SETTING_VALUE_BYTES) ?? ''
  if (Array.isArray(raw)) return `[${raw.length}]`
  if (typeof raw === 'object') {
    const summary = sanitizeSummaryValue(raw, MAX_SETTING_VALUE_BYTES)
    return summary ?? `{${Object.keys(raw).length}}`
  }
  return ''
}

function sanitizeFlagRevisions(raw: unknown): AutomationFlagRevisions {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('unconfirmed')
  }
  const obj = raw as Record<string, unknown>
  if (
    !Object.prototype.hasOwnProperty.call(obj, 'recoverCapacity') ||
    !Object.prototype.hasOwnProperty.call(obj, 'archiveAfterMerge')
  ) {
    throw new Error('unconfirmed')
  }
  const recoverCapacity = sanitizeNonNegInt(obj.recoverCapacity)
  const archiveAfterMerge = sanitizeNonNegInt(obj.archiveAfterMerge)
  if (recoverCapacity === undefined || archiveAfterMerge === undefined) {
    throw new Error('unconfirmed')
  }
  return {
    recoverCapacity: recoverCapacity === 0 ? 0 : recoverCapacity,
    archiveAfterMerge: archiveAfterMerge === 0 ? 0 : archiveAfterMerge
  }
}

export function sanitizeSettingsResponse(
  raw: unknown,
  expectedSessionId: string
): AutomationSettingsResponse {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('unconfirmed')
  const obj = raw as Record<string, unknown>
  if (obj.op !== 'settings' || obj.sessionId !== expectedSessionId) {
    throw new Error('stale')
  }
  if (!obj.settings || typeof obj.settings !== 'object' || Array.isArray(obj.settings)) {
    throw new Error('unconfirmed')
  }
  const rawSettings = obj.settings as Record<string, unknown>
  for (const flag of AUTOMATION_FLAGS) {
    if (
      Object.prototype.hasOwnProperty.call(rawSettings, flag) &&
      typeof rawSettings[flag] !== 'boolean'
    ) {
      throw new Error('unconfirmed')
    }
  }
  const revisions = sanitizeFlagRevisions(obj.revisions)
  const settings: SafeSettingEntry[] = []
  const keys = Object.keys(rawSettings).sort()
  for (const rawKey of keys) {
    if (settings.length >= AUTOMATION_MAX_SETTINGS_ENTRIES) break
    const key = sanitizeText(rawKey, 64)
    if (!key) continue
    const value = SENSITIVE_KEY_RE.test(key)
      ? '[redacted]'
      : formatSettingValue(rawSettings[rawKey])
    settings.push({ key, value })
  }
  return { op: 'settings', sessionId: expectedSessionId, settings, revisions }
}

export function isAutomationFlag(raw: unknown): raw is AutomationFlag {
  return raw === 'recoverCapacity' || raw === 'archiveAfterMerge'
}

export function buildConfigureFlagPayload(
  sessionId: string,
  key: AutomationFlag,
  expected: boolean,
  expectedRevision: number
): ConfigureFlagPayload {
  const rev = sanitizeNonNegInt(expectedRevision)
  if (
    !isValidId(sessionId, MAX_SESSION_ID_BYTES) ||
    !isAutomationFlag(key) ||
    typeof expected !== 'boolean' ||
    rev === undefined
  ) {
    throw new Error('invalidRequest')
  }
  return {
    op: 'configure',
    sessionId,
    key,
    expected,
    expectedRevision: rev === 0 ? 0 : rev,
    enabled: !expected
  }
}

export function sanitizeConfigureResponse(
  raw: unknown,
  payload: ConfigureFlagPayload
): AutomationSettingsResponse {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('unconfirmed')
  }
  const obj = raw as Record<string, unknown>
  if (obj.op !== 'settings') {
    throw new Error('unconfirmed')
  }
  if (obj.sessionId !== payload.sessionId) {
    throw new Error('stale')
  }
  if (!obj.settings || typeof obj.settings !== 'object' || Array.isArray(obj.settings)) {
    throw new Error('unconfirmed')
  }
  const settings = obj.settings as Record<string, unknown>
  if (
    !Object.prototype.hasOwnProperty.call(settings, payload.key) ||
    typeof settings[payload.key] !== 'boolean' ||
    settings[payload.key] !== payload.enabled
  ) {
    throw new Error('unconfirmed')
  }
  return sanitizeSettingsResponse(raw, payload.sessionId)
}

export function validateItemId(raw: string): string {
  const trimmed = raw.trim()
  if (!isValidId(trimmed, AUTOMATION_MAX_ITEM_ID_BYTES)) {
    throw new Error('invalidRequest')
  }
  return trimmed
}

export function automationApi(call: AutomationCall): AutomationApi {
  return {
    async activities(opts = {}) {
      const limit = opts.limit ?? AUTOMATION_DEFAULT_LIMIT
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > AUTOMATION_MAX_LIMIT) {
        throw new Error('invalidRequest')
      }
      if (opts.sessionId !== undefined && !isValidId(opts.sessionId, MAX_SESSION_ID_BYTES)) {
        throw new Error('invalidRequest')
      }
      if (opts.before !== undefined && !sanitizeCursor(opts.before)) {
        throw new Error('invalidRequest')
      }
      const payload = {
        op: 'activities',
        limit,
        ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
        ...(opts.before !== undefined ? { before: opts.before } : {})
      }
      return sanitizeActivityPage(await call<unknown>(payload))
    },

    async show(itemId: string) {
      const valid = validateItemId(itemId)
      const response = sanitizeWaitDetail(await call<unknown>({ op: 'show', itemId: valid }))
      if (response.item.id !== valid) throw new Error('stale')
      return response
    },

    async settings(sessionId: string) {
      if (!isValidId(sessionId, MAX_SESSION_ID_BYTES)) {
        throw new Error('invalidRequest')
      }
      return sanitizeSettingsResponse(await call<unknown>({ op: 'settings', sessionId }), sessionId)
    },

    async configure(
      sessionId: string,
      key: AutomationFlag,
      expected: boolean,
      expectedRevision: number
    ) {
      const payload = buildConfigureFlagPayload(sessionId, key, expected, expectedRevision)
      const res = await call<unknown>(payload)
      return sanitizeConfigureResponse(res, payload)
    },

    async cancel(item: SafeWaitRecord) {
      const payload = buildCancelWaitPayload(item)
      const res = await call<unknown>(payload)
      return sanitizeCancelResponse(res, payload)
    }
  }
}
