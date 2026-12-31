/**
 * Pure, dependency-free Desktop Next adapter for the authorized `nextCloud`
 * command only. Never transports credentials, tokens, cookies, crypto state,
 * account IDs, or arbitrary RPC methods.
 */

import type { CloudAccountRequest } from './cloud-account-api'

export const CLOUD_LIST_LIMIT = 25
export const CLOUD_SESSION_LIMIT = 25
export const CLOUD_HISTORY_LIMIT = 25
export const CLOUD_HISTORY_BYTES = 32_768
export const CLOUD_HISTORY_MIN_BYTES = 1_024
export const CLOUD_HISTORY_MAX_BYTES = 49_152
export const CLOUD_MAX_LIMIT = 40
export const CLOUD_MAX_CATALOG_ROWS = 4096

export type CloudCall = <T>(payload: CloudRequest) => Promise<T>

export type CloudErrorCode =
  | 'unauthorized'
  | 'unconfirmed'
  | 'invalidRequest'
  | 'unsupported'
  | 'budgetTooSmall'
  | 'busy'
  | 'stale'
  | 'closed'
  | 'gap'

const CLOUD_ERROR_CODES = new Set<CloudErrorCode>([
  'unauthorized',
  'unconfirmed',
  'invalidRequest',
  'unsupported',
  'budgetTooSmall',
  'busy',
  'stale',
  'closed',
  'gap'
])

export type CloudHistoryAt = 'tail' | { before: string } | { after: string }

export type CloudEncryptedState =
  | 'locked'
  | 'ready'
  | 'keysPending'
  | 'missingBinding'
  | 'upgradeRequired'
  | 'accessLost'
  | 'unavailable'

export type CloudRequest =
  | { op: 'list'; after?: string; before?: string; limit?: number; refresh?: boolean }
  | { op: 'status'; workspaceId?: string; wait?: boolean }
  | { op: 'reconnect'; workspaceId: string }
  | { op: 'open'; workspaceId: string; limit?: number }
  | {
      op: 'sessions'
      workspaceId: string
      scopeId: string
      after?: string
      before?: string
      limit?: number
    }
  | { op: 'close'; scopeId: string }
  | { op: 'encryptedStatus'; workspaceId: string }
  | { op: 'encryptedOpen'; workspaceId: string; limit?: number }
  | { op: 'encryptedReceive'; workspaceId: string }
  | { op: 'encryptedWait'; workspaceId: string; scopeId: string }
  | { op: 'sessionsWait'; workspaceId: string; scopeId: string }
  | { op: 'pairStart'; workspaceId: string }
  | { op: 'pairCheck'; workspaceId: string; attemptId: string }
  | { op: 'pairCancel'; workspaceId: string; attemptId: string }
  | { op: 'pairInspect'; workspaceId: string; scopeId: string }
  | CloudAccountRequest
  | {
      op: 'history'
      workspaceId: string
      scopeId: string
      sessionId: string
      at: CloudHistoryAt
      limit: number
      bytes: number
    }
  | {
      op: 'historyWait'
      workspaceId: string
      scopeId: string
      sessionId: string
      historyId: string
    }
  | { op: 'historyClose'; scopeId: string; historyId: string }
  | { op: 'inputState'; workspaceId: string; scopeId: string; sessionId: string; historyId: string }
  | {
      op: 'inputSubmit'
      workspaceId: string
      scopeId: string
      sessionId: string
      historyId: string
      targetId: string
      inputId: string
      text: string
    }
  | {
      op: 'inputReceipt'
      workspaceId: string
      scopeId: string
      sessionId: string
      historyId: string
      targetId: string
      inputId: string
    }
  | {
      op: 'turnStop'
      workspaceId: string
      scopeId: string
      sessionId: string
      historyId: string
      targetId: string
      expectedTurnId: string
    }

export type CloudAccountState = 'verified' | 'signedOut' | 'unverified'
export type CloudLinkState = 'online' | 'connecting' | 'unknown'
export type CloudDirectoryState = 'ready' | 'expired' | 'checking' | 'unavailable' | 'idle'

export type CloudAccountStatus = {
  account: CloudAccountState
  cloud: CloudLinkState
  directory: CloudDirectoryState
  verifiedAt: number | null
}

export type CloudWorkspaceItem = {
  workspaceId: string
  name: string
  mode: 'encrypted' | 'unverified'
}

export type CloudDirectoryPage = {
  items: CloudWorkspaceItem[]
  previousCursor: string | null
  nextCursor: string | null
  verifiedAt: number
}

export type CloudWorkspaceReason =
  | 'checkRequired'
  | 'refreshRequired'
  | 'readOnly'
  | 'detached'
  | 'modeUnverified'
  | 'encrypted'
  | 'membershipUnverified'
  | 'unconfirmed'

export type CloudWorkspaceStatus = {
  cloud: 'online' | 'unknown'
  cloudVerifiedAt: number
  meta: 'unknown' | 'idle'
  access: 'authorized' | 'unverified'
  recovery: 'idle' | 'checking' | 'finished' | 'failed'
  checkedAt: number | null
  reason: CloudWorkspaceReason
  actions: {
    open: boolean
    edit: false
    sync: false
    reconnect: boolean
  }
}

export type CloudReconnectResult =
  | { result: 'started' | 'joined' }
  | { result: 'blocked'; reason: 'refreshRequired' | 'encrypted' | 'busy' }

export type CloudSessionItem = {
  sessionId: string
  title: string
}

export type CloudScopePage = {
  workspaceId: string
  scopeId: string
  readOnly: true
  items: CloudSessionItem[]
  previousCursor: string | null
  nextCursor: string | null
}

export type CloudCloseResult = {
  closed: true
}

export type CloudHistoryRowDetail =
  | { kind: 'message'; role: string; turnId?: string | null; truncated: boolean }
  | { kind: 'unavailable' }

export type CloudHistoryRow = {
  id: string
  body: string
  version: number
  detail?: CloudHistoryRowDetail
}

export type CloudHistoryPage = {
  revision: number
  items: CloudHistoryRow[]
  before: string | null
  after: string | null
  coverage: 'complete' | 'partial'
  consistency: 'snapshot'
  sync: 'local'
}

export type CloudHistoryResult = {
  workspaceId: string
  scopeId: string
  sessionId: string
  historyId: string
} & ({ page: CloudHistoryPage } | { page: null; catchingUp: Exclude<CloudHistoryAt, 'tail'> })

export type CloudHistoryWaitResult = {
  changed: boolean
}

export type CloudEncryptedStatus = {
  workspaceId: string
  readOnly: true
  state: CloudEncryptedState
}

export type CloudEncryptedScopePage = {
  workspaceId: string
  scopeId: string
  readOnly: true
  encrypted: true
  historyAvailable: boolean
  items: CloudSessionItem[]
  previousCursor: string | null
  nextCursor: string | null
}

export type CloudListWaitResult = {
  changed: boolean
}

export type CloudEncryptedReceiveResult = {
  workspaceId: string
  readOnly: true
  state: 'ready' | 'keysPending'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

export function isCloudErrorCode(value: unknown): value is CloudErrorCode {
  return typeof value === 'string' && CLOUD_ERROR_CODES.has(value as CloudErrorCode)
}

export function normalizeCloudError(reason: unknown): CloudErrorCode {
  if (isCloudErrorCode(reason)) return reason
  if (reason instanceof Error && isCloudErrorCode(reason.message)) return reason.message
  if (typeof reason === 'string' && isCloudErrorCode(reason.trim())) {
    return reason.trim() as CloudErrorCode
  }
  return 'unconfirmed'
}

export function isRevocationError(code: CloudErrorCode): boolean {
  return code === 'unauthorized' || code === 'stale' || code === 'closed'
}

/**
 * Only retain in-memory pending tickets on `stale` when a live probe on the
 * pinned connection confirms the exact same verified account/deployment AND
 * active authorization for the workspace. Every other case fails closed.
 */
export function shouldRetainTicketsOnStale(params: {
  code: CloudErrorCode
  account: CloudAccountStatus | null
  encrypted: boolean
  workspaceStatus?: CloudWorkspaceStatus | null
  encryptedStatus?: CloudEncryptedStatus | null
}): boolean {
  if (params.code !== 'stale') return false
  if (params.account?.account !== 'verified') return false
  if (params.encrypted) {
    return params.encryptedStatus?.state === 'ready' || params.encryptedStatus?.state === 'locked'
  }
  return (
    params.workspaceStatus?.access === 'authorized' && params.workspaceStatus.actions.open === true
  )
}

export function clampCloudLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined || !Number.isInteger(limit)) return fallback
  if (limit < 1) return 1
  if (limit > CLOUD_MAX_LIMIT) return CLOUD_MAX_LIMIT
  return limit
}

function parseCursorEdges(raw: Record<string, unknown>): {
  previousCursor: string | null
  nextCursor: string | null
} | null {
  const previousCursor =
    raw.previousCursor === null
      ? null
      : isNonEmptyString(raw.previousCursor)
        ? raw.previousCursor
        : undefined
  const nextCursor =
    raw.nextCursor === null ? null : isNonEmptyString(raw.nextCursor) ? raw.nextCursor : undefined
  if (previousCursor === undefined || nextCursor === undefined) return null
  if (previousCursor !== null && previousCursor === nextCursor) return null
  return { previousCursor, nextCursor }
}

function validateCursorArg(value: string | null | undefined): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('invalidRequest')
  }
  return value
}

/**
 * Matches Rust `cloud.rs`: `after` and `before` are mutually exclusive, both
 * are mutually exclusive with `refresh`, and `limit` must stay within `1..=40`.
 */
export function buildCloudListRequest(
  options: {
    after?: string | null
    before?: string | null
    limit?: number
    refresh?: boolean
  } = {}
): Extract<CloudRequest, { op: 'list' }> {
  const after = validateCursorArg(options.after)
  const before = validateCursorArg(options.before)
  if (after && before) throw new Error('invalidRequest')
  if ((after || before) && options.refresh) throw new Error('invalidRequest')
  const limit = clampCloudLimit(options.limit, CLOUD_LIST_LIMIT)
  if (after) return { op: 'list', after, limit }
  if (before) return { op: 'list', before, limit }
  return options.refresh ? { op: 'list', limit, refresh: true } : { op: 'list', limit }
}

/**
 * Matches Rust `cloud_open.rs`: `after` and `before` are mutually exclusive,
 * and `limit` must stay within `1..=40`.
 */
export function buildCloudSessionsRequest(options: {
  workspaceId: string
  scopeId: string
  after?: string | null
  before?: string | null
  limit?: number
}): Extract<CloudRequest, { op: 'sessions' }> {
  const after = validateCursorArg(options.after)
  const before = validateCursorArg(options.before)
  if (after && before) throw new Error('invalidRequest')
  const limit = clampCloudLimit(options.limit, CLOUD_SESSION_LIMIT)
  const payload: Extract<CloudRequest, { op: 'sessions' }> = {
    op: 'sessions',
    workspaceId: options.workspaceId,
    scopeId: options.scopeId,
    limit
  }
  if (after) payload.after = after
  if (before) payload.before = before
  return payload
}

export function parseCloudAccountStatus(raw: unknown): CloudAccountStatus {
  const fail: CloudAccountStatus = {
    account: 'unverified',
    cloud: 'unknown',
    directory: 'unavailable',
    verifiedAt: null
  }
  if (!isRecord(raw)) return fail
  const account = raw.account
  if (account !== 'verified' && account !== 'signedOut' && account !== 'unverified') {
    return fail
  }
  if (account !== 'verified') {
    return { account, cloud: 'unknown', directory: 'unavailable', verifiedAt: null }
  }
  const cloud = raw.cloud
  const directory = raw.directory
  if (cloud !== 'online' && cloud !== 'connecting' && cloud !== 'unknown') return fail
  if (
    directory !== 'ready' &&
    directory !== 'expired' &&
    directory !== 'checking' &&
    directory !== 'unavailable' &&
    directory !== 'idle'
  ) {
    return fail
  }
  const verifiedAt = isFiniteNonNegative(raw.verifiedAt) ? raw.verifiedAt : null
  return { account, cloud, directory, verifiedAt }
}

export function parseCloudDirectoryPage(
  raw: unknown,
  maxItems = CLOUD_MAX_LIMIT
): CloudDirectoryPage | null {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return null
  const cap = clampCloudLimit(maxItems, CLOUD_MAX_LIMIT)
  if (raw.items.length > cap) return null
  if (!isFiniteNonNegative(raw.verifiedAt)) return null
  const edges = parseCursorEdges(raw)
  if (!edges) return null
  const items: CloudWorkspaceItem[] = []
  const seen = new Set<string>()
  for (const entry of raw.items) {
    if (!isRecord(entry)) return null
    if (!isNonEmptyString(entry.workspaceId) || !isNonEmptyString(entry.name)) return null
    if (entry.mode !== 'encrypted' && entry.mode !== 'unverified') return null
    if (seen.has(entry.workspaceId)) return null
    seen.add(entry.workspaceId)
    // Drop any unexpected fields so only sanitized projections enter UI state.
    items.push({
      workspaceId: entry.workspaceId,
      name: entry.name,
      mode: entry.mode
    })
  }
  return {
    items,
    previousCursor: edges.previousCursor,
    nextCursor: edges.nextCursor,
    verifiedAt: raw.verifiedAt
  }
}

const WORKSPACE_REASONS = new Set<CloudWorkspaceReason>([
  'checkRequired',
  'refreshRequired',
  'readOnly',
  'detached',
  'modeUnverified',
  'encrypted',
  'membershipUnverified',
  'unconfirmed'
])

export function parseCloudWorkspaceStatus(raw: unknown): CloudWorkspaceStatus | null {
  if (!isRecord(raw) || !isRecord(raw.actions)) return null
  if (raw.cloud !== 'online' && raw.cloud !== 'unknown') return null
  if (!isFiniteNonNegative(raw.cloudVerifiedAt)) return null
  if (raw.meta !== 'unknown' && raw.meta !== 'idle') return null
  if (raw.access !== 'authorized' && raw.access !== 'unverified') return null
  if (
    raw.recovery !== 'idle' &&
    raw.recovery !== 'checking' &&
    raw.recovery !== 'finished' &&
    raw.recovery !== 'failed'
  ) {
    return null
  }
  if (
    typeof raw.reason !== 'string' ||
    !WORKSPACE_REASONS.has(raw.reason as CloudWorkspaceReason)
  ) {
    return null
  }
  const checkedAt =
    raw.checkedAt === null || raw.checkedAt === undefined
      ? null
      : isFiniteNonNegative(raw.checkedAt)
        ? raw.checkedAt
        : undefined
  if (checkedAt === undefined) return null
  if (typeof raw.actions.open !== 'boolean' || typeof raw.actions.reconnect !== 'boolean') {
    return null
  }
  const encrypted = raw.reason === 'encrypted'
  const authorized = !encrypted && raw.access === 'authorized'
  return {
    cloud: raw.cloud,
    cloudVerifiedAt: raw.cloudVerifiedAt,
    meta: raw.meta,
    access: authorized ? 'authorized' : 'unverified',
    recovery: raw.recovery,
    checkedAt,
    reason: raw.reason as CloudWorkspaceReason,
    // Fail closed: edit/sync stay disabled here; ordinary owner send/stop uses the
    // separate T2 history handle, and encrypted workspaces stay read-only.
    actions: {
      open: authorized && raw.actions.open,
      edit: false,
      sync: false,
      reconnect: !encrypted && raw.actions.reconnect
    }
  }
}

export function parseCloudReconnectResult(raw: unknown): CloudReconnectResult | null {
  if (!isRecord(raw)) return null
  if (raw.result === 'started' || raw.result === 'joined') {
    return { result: raw.result }
  }
  if (
    raw.result === 'blocked' &&
    (raw.reason === 'refreshRequired' || raw.reason === 'encrypted' || raw.reason === 'busy')
  ) {
    return { result: 'blocked', reason: raw.reason }
  }
  return null
}

export function parseCloudScopePage(
  raw: unknown,
  expectedWorkspaceId: string,
  expectedScopeId?: string,
  maxItems = CLOUD_MAX_LIMIT
): CloudScopePage | null {
  if (!isRecord(raw) || raw.readOnly !== true || !Array.isArray(raw.items)) return null
  const cap = clampCloudLimit(maxItems, CLOUD_MAX_LIMIT)
  if (raw.items.length > cap) return null
  if (raw.workspaceId !== expectedWorkspaceId) return null
  if (!isNonEmptyString(raw.scopeId)) return null
  if (expectedScopeId !== undefined && raw.scopeId !== expectedScopeId) return null
  const edges = parseCursorEdges(raw)
  if (!edges) return null
  const items: CloudSessionItem[] = []
  const seen = new Set<string>()
  for (const entry of raw.items) {
    if (!isRecord(entry)) return null
    if (!isNonEmptyString(entry.sessionId) || typeof entry.title !== 'string') return null
    if (seen.has(entry.sessionId)) return null
    seen.add(entry.sessionId)
    items.push({ sessionId: entry.sessionId, title: entry.title })
  }
  return {
    workspaceId: raw.workspaceId,
    scopeId: raw.scopeId,
    readOnly: true,
    items,
    previousCursor: edges.previousCursor,
    nextCursor: edges.nextCursor
  }
}

export function parseCloudCloseResult(raw: unknown): CloudCloseResult | null {
  if (!isRecord(raw) || raw.closed !== true) return null
  return { closed: true }
}

export function clampCloudHistoryBytes(bytes: number | undefined): number {
  if (bytes === undefined || !Number.isInteger(bytes)) return CLOUD_HISTORY_BYTES
  if (bytes < CLOUD_HISTORY_MIN_BYTES) return CLOUD_HISTORY_MIN_BYTES
  if (bytes > CLOUD_HISTORY_MAX_BYTES) return CLOUD_HISTORY_MAX_BYTES
  return bytes
}

/**
 * Builds a bounded `history` payload matching `c2-history-contract.txt`.
 * Never includes machine, user, role, offset, old local cursor, or historyId.
 */
export function buildCloudHistoryRequest(options: {
  workspaceId: string
  scopeId: string
  sessionId: string
  at?: CloudHistoryAt
  limit?: number
  bytes?: number
}): Extract<CloudRequest, { op: 'history' }> {
  const at: CloudHistoryAt = options.at ?? 'tail'
  return {
    op: 'history',
    workspaceId: options.workspaceId,
    scopeId: options.scopeId,
    sessionId: options.sessionId,
    at,
    limit: clampCloudLimit(options.limit, CLOUD_HISTORY_LIMIT),
    bytes: clampCloudHistoryBytes(options.bytes)
  }
}

export function parseCloudHistoryPage(
  raw: unknown,
  expected: {
    workspaceId: string
    scopeId: string
    sessionId: string
    historyId?: string
    revision?: number
    at?: CloudHistoryAt
  }
): CloudHistoryResult | null {
  if (!isRecord(raw)) return null
  if (raw.workspaceId !== expected.workspaceId) return null
  if (raw.scopeId !== expected.scopeId) return null
  if (raw.sessionId !== expected.sessionId) return null
  if (!isNonEmptyString(raw.historyId)) return null
  if (expected.historyId !== undefined && raw.historyId !== expected.historyId) return null
  if ('catchingUp' in raw) {
    // Only a previously issued, revision-bound edge can keep the current
    // observation alive. Generic busy errors and partial pages cannot.
    const at = expected.at
    if (
      raw.page !== null ||
      !expected.historyId ||
      expected.revision === undefined ||
      !Number.isSafeInteger(expected.revision) ||
      expected.revision < 0 ||
      !at ||
      at === 'tail' ||
      !isRecord(raw.catchingUp) ||
      Object.keys(raw.catchingUp).length !== 1
    ) {
      return null
    }
    if ('before' in at) {
      if (!isNonEmptyString(at.before) || raw.catchingUp.before !== at.before) return null
    } else if (!isNonEmptyString(at.after) || raw.catchingUp.after !== at.after) {
      return null
    }
    return {
      workspaceId: expected.workspaceId,
      scopeId: expected.scopeId,
      sessionId: expected.sessionId,
      historyId: raw.historyId,
      page: null,
      catchingUp: at
    }
  }
  if (!isRecord(raw.page)) return null
  const p = raw.page
  if (typeof p.revision !== 'number' || !Number.isSafeInteger(p.revision) || p.revision < 0) {
    return null
  }
  if (expected.revision !== undefined && p.revision !== expected.revision) return null
  if (p.coverage !== 'complete' && p.coverage !== 'partial') return null
  if (p.consistency !== 'snapshot' || p.sync !== 'local') return null
  const before = p.before === null ? null : isNonEmptyString(p.before) ? p.before : undefined
  const after = p.after === null ? null : isNonEmptyString(p.after) ? p.after : undefined
  if (before === undefined || after === undefined) return null
  if (!Array.isArray(p.items) || p.items.length > CLOUD_MAX_LIMIT) return null
  const items: CloudHistoryRow[] = []
  for (const entry of p.items) {
    if (!isRecord(entry)) return null
    if (!isNonEmptyString(entry.id) || typeof entry.body !== 'string') return null
    if (
      typeof entry.version !== 'number' ||
      !Number.isSafeInteger(entry.version) ||
      entry.version < 0
    ) {
      return null
    }
    let detail: CloudHistoryRowDetail | undefined
    if (entry.detail !== undefined) {
      if (!isRecord(entry.detail)) return null
      if (entry.detail.kind === 'unavailable') {
        detail = { kind: 'unavailable' }
      } else if (
        entry.detail.kind === 'message' &&
        isNonEmptyString(entry.detail.role) &&
        typeof entry.detail.truncated === 'boolean' &&
        (entry.detail.turnId === undefined ||
          entry.detail.turnId === null ||
          typeof entry.detail.turnId === 'string')
      ) {
        detail = {
          kind: 'message',
          role: entry.detail.role,
          truncated: entry.detail.truncated,
          ...(entry.detail.turnId !== undefined ? { turnId: entry.detail.turnId } : {})
        }
      } else {
        return null
      }
    }
    items.push({
      id: entry.id,
      body: entry.body,
      version: entry.version,
      ...(detail ? { detail } : {})
    })
  }
  return {
    workspaceId: raw.workspaceId,
    scopeId: raw.scopeId,
    sessionId: raw.sessionId,
    historyId: raw.historyId,
    page: {
      revision: p.revision,
      items,
      before,
      after,
      coverage: p.coverage,
      consistency: 'snapshot',
      sync: 'local'
    }
  }
}

export function parseCloudHistoryWaitResult(raw: unknown): CloudHistoryWaitResult | null {
  if (!isRecord(raw) || typeof raw.changed !== 'boolean') return null
  return { changed: raw.changed }
}

const ENCRYPTED_STATES = new Set<CloudEncryptedState>([
  'locked',
  'ready',
  'keysPending',
  'missingBinding',
  'upgradeRequired',
  'accessLost',
  'unavailable'
])

/**
 * Validates `encryptedStatus` strictly, stripping any unexpected/sensitive fields.
 * Fails closed to `null` on malformed payloads so revocation is never inferred from noise.
 */
export function parseCloudEncryptedStatus(
  raw: unknown,
  expectedWorkspaceId: string
): CloudEncryptedStatus | null {
  if (!isRecord(raw) || raw.readOnly !== true) return null
  if (raw.workspaceId !== expectedWorkspaceId) return null
  if (typeof raw.state !== 'string' || !ENCRYPTED_STATES.has(raw.state as CloudEncryptedState)) {
    return null
  }
  return {
    workspaceId: raw.workspaceId,
    readOnly: true,
    state: raw.state as CloudEncryptedState
  }
}

/**
 * Validates `encryptedOpen` strictly: requires `readOnly: true`, `encrypted: true`,
 * boolean `historyAvailable`, exact `workspaceId`, and sanitized `{ sessionId, title }` items.
 */
export function parseCloudEncryptedOpenPage(
  raw: unknown,
  expectedWorkspaceId: string,
  maxItems = CLOUD_MAX_LIMIT
): CloudEncryptedScopePage | null {
  if (!isRecord(raw) || raw.readOnly !== true || raw.encrypted !== true) return null
  if (typeof raw.historyAvailable !== 'boolean') return null
  if (raw.workspaceId !== expectedWorkspaceId) return null
  if (!isNonEmptyString(raw.scopeId)) return null
  const cap = clampCloudLimit(maxItems, CLOUD_MAX_LIMIT)
  if (!Array.isArray(raw.items) || raw.items.length > cap) return null
  const edges = parseCursorEdges(raw)
  if (!edges) return null
  const items: CloudSessionItem[] = []
  const seen = new Set<string>()
  for (const entry of raw.items) {
    if (!isRecord(entry)) return null
    if (!isNonEmptyString(entry.sessionId) || typeof entry.title !== 'string') return null
    if (seen.has(entry.sessionId)) return null
    seen.add(entry.sessionId)
    // Drop any extra properties so sensitive fields can never enter renderer state.
    items.push({ sessionId: entry.sessionId, title: entry.title })
  }
  return {
    workspaceId: raw.workspaceId,
    scopeId: raw.scopeId,
    readOnly: true,
    encrypted: true,
    historyAvailable: raw.historyAvailable,
    items,
    previousCursor: edges.previousCursor,
    nextCursor: edges.nextCursor
  }
}

export function parseCloudListWaitResult(raw: unknown): CloudListWaitResult | null {
  if (!isRecord(raw) || typeof raw.changed !== 'boolean') return null
  return { changed: raw.changed }
}

export function parseCloudEncryptedReceiveResult(
  raw: unknown,
  expectedWorkspaceId: string
): CloudEncryptedReceiveResult | null {
  if (!isRecord(raw) || raw.readOnly !== true) return null
  if (raw.workspaceId !== expectedWorkspaceId) return null
  if (raw.state !== 'ready' && raw.state !== 'keysPending') return null
  return {
    workspaceId: raw.workspaceId,
    readOnly: true,
    state: raw.state
  }
}

/**
 * Monotonic generation fences guarantee that late replies from a superseded
 * account, revoked connection, previous workspace, or closed scope can never
 * repopulate UI state.
 */
export function createCloudRequestGuard() {
  let connectionGen = 0
  let directoryGen = 0
  let workspaceGen = 0
  let scopeGen = 0
  let historyGen = 0
  return {
    nextConnection(): number {
      connectionGen += 1
      directoryGen += 1
      workspaceGen += 1
      scopeGen += 1
      historyGen += 1
      return connectionGen
    },
    connectionToken(): number {
      return connectionGen
    },
    isConnectionCurrent(token: number): boolean {
      return token === connectionGen
    },
    nextDirectory(): { conn: number; dir: number } {
      directoryGen += 1
      workspaceGen += 1
      scopeGen += 1
      historyGen += 1
      return { conn: connectionGen, dir: directoryGen }
    },
    isDirectoryCurrent(token: { conn: number; dir: number }): boolean {
      return token.conn === connectionGen && token.dir === directoryGen
    },
    nextWorkspace(): { conn: number; ws: number } {
      workspaceGen += 1
      scopeGen += 1
      historyGen += 1
      return { conn: connectionGen, ws: workspaceGen }
    },
    isWorkspaceCurrent(token: { conn: number; ws: number }): boolean {
      return token.conn === connectionGen && token.ws === workspaceGen
    },
    nextScope(): { conn: number; ws: number; scope: number } {
      scopeGen += 1
      historyGen += 1
      return { conn: connectionGen, ws: workspaceGen, scope: scopeGen }
    },
    scopeToken(): { conn: number; ws: number; scope: number } {
      return { conn: connectionGen, ws: workspaceGen, scope: scopeGen }
    },
    isScopeCurrent(token: { conn: number; ws: number; scope: number }): boolean {
      return token.conn === connectionGen && token.ws === workspaceGen && token.scope === scopeGen
    },
    nextHistory(): { conn: number; ws: number; scope: number; history: number } {
      historyGen += 1
      return { conn: connectionGen, ws: workspaceGen, scope: scopeGen, history: historyGen }
    },
    isHistoryCurrent(token: { conn: number; ws: number; scope: number; history: number }): boolean {
      return (
        token.conn === connectionGen &&
        token.ws === workspaceGen &&
        token.scope === scopeGen &&
        token.history === historyGen
      )
    },
    invalidateAll(): void {
      connectionGen += 1
      directoryGen += 1
      workspaceGen += 1
      scopeGen += 1
      historyGen += 1
    }
  }
}

export function cloudApi(call: CloudCall) {
  const listWait =
    (op: 'encryptedWait' | 'sessionsWait') =>
    async (workspaceId: string, scopeId: string): Promise<CloudListWaitResult> => {
      const result = parseCloudListWaitResult(await call<unknown>({ op, workspaceId, scopeId }))
      if (!result) throw new Error('unconfirmed')
      return result
    }
  return {
    async status(): Promise<CloudAccountStatus> {
      return parseCloudAccountStatus(await call<unknown>({ op: 'status' }))
    },
    async list(
      options: {
        after?: string | null
        before?: string | null
        limit?: number
        refresh?: boolean
      } = {}
    ): Promise<CloudDirectoryPage> {
      const req = buildCloudListRequest(options)
      const page = parseCloudDirectoryPage(await call<unknown>(req), req.limit)
      if (!page) throw new Error('unconfirmed')
      return page
    },
    async workspaceStatus(workspaceId: string, wait = false): Promise<CloudWorkspaceStatus> {
      const status = parseCloudWorkspaceStatus(
        await call<unknown>(
          wait ? { op: 'status', workspaceId, wait: true } : { op: 'status', workspaceId }
        )
      )
      if (!status) throw new Error('unconfirmed')
      return status
    },
    async reconnect(workspaceId: string): Promise<CloudReconnectResult> {
      const result = parseCloudReconnectResult(
        await call<unknown>({ op: 'reconnect', workspaceId })
      )
      if (!result) throw new Error('unconfirmed')
      return result
    },
    async open(workspaceId: string, limit = CLOUD_SESSION_LIMIT): Promise<CloudScopePage> {
      const bounded = clampCloudLimit(limit, CLOUD_SESSION_LIMIT)
      const page = parseCloudScopePage(
        await call<unknown>({
          op: 'open',
          workspaceId,
          limit: bounded
        }),
        workspaceId,
        undefined,
        bounded
      )
      if (!page) throw new Error('unconfirmed')
      return page
    },
    async sessions(
      workspaceId: string,
      scopeId: string,
      cursor?: string | { after?: string | null; before?: string | null } | null,
      limit = CLOUD_SESSION_LIMIT
    ): Promise<CloudScopePage> {
      const req = buildCloudSessionsRequest({
        workspaceId,
        scopeId,
        after: typeof cursor === 'string' ? cursor : cursor?.after,
        before: typeof cursor === 'object' && cursor !== null ? cursor.before : undefined,
        limit
      })
      const page = parseCloudScopePage(await call<unknown>(req), workspaceId, scopeId, req.limit)
      if (!page) throw new Error('unconfirmed')
      return page
    },
    async close(scopeId: string): Promise<CloudCloseResult> {
      const res = parseCloudCloseResult(await call<unknown>({ op: 'close', scopeId }))
      if (!res) throw new Error('unconfirmed')
      return res
    },
    async history(options: {
      workspaceId: string
      scopeId: string
      sessionId: string
      at?: CloudHistoryAt
      limit?: number
      bytes?: number
      expectedHistoryId?: string
      expectedRevision?: number
    }): Promise<CloudHistoryResult> {
      const req = buildCloudHistoryRequest(options)
      const parsed = parseCloudHistoryPage(await call<unknown>(req), {
        workspaceId: options.workspaceId,
        scopeId: options.scopeId,
        sessionId: options.sessionId,
        historyId: options.expectedHistoryId,
        revision: options.expectedRevision,
        at: req.at
      })
      if (!parsed) throw new Error('stale')
      return parsed
    },
    async historyWait(
      workspaceId: string,
      scopeId: string,
      sessionId: string,
      historyId: string
    ): Promise<CloudHistoryWaitResult> {
      const parsed = parseCloudHistoryWaitResult(
        await call<unknown>({ op: 'historyWait', workspaceId, scopeId, sessionId, historyId })
      )
      if (!parsed) throw new Error('unconfirmed')
      return parsed
    },
    async historyClose(scopeId: string, historyId: string): Promise<CloudCloseResult> {
      const res = parseCloudCloseResult(
        await call<unknown>({ op: 'historyClose', scopeId, historyId })
      )
      if (!res) throw new Error('unconfirmed')
      return res
    },
    async encryptedStatus(workspaceId: string): Promise<CloudEncryptedStatus> {
      const status = parseCloudEncryptedStatus(
        await call<unknown>({ op: 'encryptedStatus', workspaceId }),
        workspaceId
      )
      if (!status) throw new Error('unconfirmed')
      return status
    },
    async encryptedOpen(
      workspaceId: string,
      limit = CLOUD_SESSION_LIMIT
    ): Promise<CloudEncryptedScopePage> {
      const bounded = clampCloudLimit(limit, CLOUD_SESSION_LIMIT)
      const page = parseCloudEncryptedOpenPage(
        await call<unknown>({
          op: 'encryptedOpen',
          workspaceId,
          limit: bounded
        }),
        workspaceId,
        bounded
      )
      if (!page) throw new Error('unconfirmed')
      return page
    },
    encryptedWait: listWait('encryptedWait'),
    sessionsWait: listWait('sessionsWait'),
    async encryptedReceive(workspaceId: string): Promise<CloudEncryptedReceiveResult> {
      const res = parseCloudEncryptedReceiveResult(
        await call<unknown>({ op: 'encryptedReceive', workspaceId }),
        workspaceId
      )
      if (!res) throw new Error('unconfirmed')
      return res
    }
  }
}

export type CloudApi = ReturnType<typeof cloudApi>
