export type BranchClient = {
  branch: <T>(data: unknown) => Promise<T>
}

export type RelationRef = {
  id: string
  exists: boolean
  accessible: boolean
  archived?: boolean
  title?: string
}

export type SessionRelations = {
  sessionId: string
  archived: boolean
  isTabClosed: boolean | null
  parentSessionId: RelationRef | null
  parentConversationId: RelationRef | null
  openedBySessionId: RelationRef | null
  openedByRootSessionId: RelationRef | null
  children: null
  childrenAvailable: false
  childrenReason: string
}

export type ForkTargetContext =
  | { kind: 'shared' }
  | { kind: 'new-session' }
  | { kind: 'new-worktree'; acknowledgeDirtySource?: boolean }

export type ForkPlacement = 'side-panel'

export type ForkRequestInput = {
  sourceSessionId: string
  sourceTurnId: string
  targetSessionId: string
  targetContext?: ForkTargetContext
  targetPlacement?: ForkPlacement
}

export type ForkDisposition = 'accepted' | 'confirmation-required' | 'completed' | 'failed'

export type ForkWarning = {
  code: string
  message: string
}

export type ForkError = {
  code: string
  message: string
}

export type ForkResponse = {
  type: 'session/fork_response'
  sourceSessionId: string
  targetSessionId: string
  success: boolean
  disposition?: ForkDisposition
  operationId?: string
  reason?: string
  partial: boolean
  warnings: ForkWarning[]
  error?: ForkError
}

export type SetParentResult = {
  sessionId: string
  parentConversationId: string | null
}

export type CreateTabInput = {
  parentSessionId: string
  sessionId: string
  title: string
}

export type CreateTabResult = {
  sessionId: string
  parentSessionId: string
  title: string
  isTabClosed: boolean
  created: boolean
}

export type SetTabClosedResult = {
  sessionId: string
  parentSessionId: string
  isTabClosed: boolean
}

export type BranchCall = <T>(data: unknown) => Promise<T>

export const MAX_BRANCH_SESSION_ID_BYTES = 128
export const MAX_BRANCH_TURN_ID_BYTES = 256
export const MAX_BRANCH_TAB_TITLE_BYTES = 256

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const DISPOSITIONS = new Set<ForkDisposition>([
  'accepted',
  'confirmation-required',
  'completed',
  'failed'
])
const encoder = new TextEncoder()

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isCanonicalUuidV4(raw: string): boolean {
  return typeof raw === 'string' && UUID_V4_RE.test(raw)
}

export function validateBranchSessionId(sessionId: string): string {
  if (
    typeof sessionId !== 'string' ||
    !sessionId ||
    sessionId !== sessionId.trim() ||
    encoder.encode(sessionId).byteLength > MAX_BRANCH_SESSION_ID_BYTES ||
    hasControlChars(sessionId)
  ) {
    throw new Error('invalidRequest')
  }
  return sessionId
}

export function validateTurnId(turnId: string): string {
  if (typeof turnId !== 'string') throw new Error('invalidRequest')
  const trimmed = turnId.trim()
  if (
    !trimmed ||
    encoder.encode(trimmed).byteLength > MAX_BRANCH_TURN_ID_BYTES ||
    hasControlChars(trimmed)
  ) {
    throw new Error('invalidRequest')
  }
  return trimmed
}

export function buildForkPayload(input: ForkRequestInput): Record<string, unknown> {
  const sourceSessionId = validateBranchSessionId(input.sourceSessionId)
  const targetSessionId = validateBranchSessionId(input.targetSessionId)
  if (sourceSessionId.startsWith('ps1_') || targetSessionId.startsWith('ps1_')) {
    throw new Error('unauthorized')
  }
  if (sourceSessionId === targetSessionId || !isCanonicalUuidV4(targetSessionId)) {
    throw new Error('invalidRequest')
  }
  const sourceTurnId = validateTurnId(input.sourceTurnId)

  let targetContext: ForkTargetContext | undefined
  if (input.targetContext !== undefined) {
    if (input.targetContext.kind === 'shared') {
      targetContext = { kind: 'shared' }
    } else if (input.targetContext.kind === 'new-session') {
      targetContext = { kind: 'new-session' }
    } else if (input.targetContext.kind === 'new-worktree') {
      targetContext = input.targetContext.acknowledgeDirtySource
        ? { kind: 'new-worktree', acknowledgeDirtySource: true }
        : { kind: 'new-worktree' }
    } else {
      throw new Error('invalidRequest')
    }
  }

  let targetPlacement: ForkPlacement | undefined
  if (input.targetPlacement !== undefined) {
    if (input.targetPlacement !== 'side-panel') throw new Error('invalidRequest')
    if (targetContext && targetContext.kind !== 'shared') {
      throw new Error('invalidRequest')
    }
    targetPlacement = 'side-panel'
  }

  const payload: Record<string, unknown> = {
    op: 'fork',
    sourceSessionId,
    sourceTurnId,
    targetSessionId
  }
  if (targetContext) payload.targetContext = targetContext
  if (targetPlacement) payload.targetPlacement = targetPlacement
  return payload
}

function parseRelationRef(raw: unknown): RelationRef | null {
  if (raw === null) return null
  if (!isRecord(raw)) throw new Error('unconfirmed')
  const { id, exists, accessible, archived, title } = raw
  if (
    typeof id !== 'string' ||
    !id ||
    typeof exists !== 'boolean' ||
    typeof accessible !== 'boolean'
  ) {
    throw new Error('unconfirmed')
  }
  const ref: RelationRef = { id, exists, accessible }
  if (exists && accessible) {
    if (archived !== undefined) {
      if (typeof archived !== 'boolean') throw new Error('unconfirmed')
      ref.archived = archived
    }
    if (title !== undefined) {
      if (typeof title !== 'string') throw new Error('unconfirmed')
      ref.title = title
    }
  }
  return ref
}

function parseRelations(raw: unknown, expectedSessionId: string): SessionRelations {
  if (!isRecord(raw)) throw new Error('unconfirmed')
  if (
    raw.sessionId !== expectedSessionId ||
    (raw.archived !== undefined && typeof raw.archived !== 'boolean') ||
    (raw.isTabClosed != null && typeof raw.isTabClosed !== 'boolean') ||
    raw.children !== null ||
    raw.childrenAvailable !== false ||
    typeof raw.childrenReason !== 'string'
  ) {
    throw new Error('unconfirmed')
  }
  return {
    sessionId: expectedSessionId,
    archived: raw.archived === true,
    isTabClosed: typeof raw.isTabClosed === 'boolean' ? raw.isTabClosed : null,
    parentSessionId: parseRelationRef(raw.parentSessionId),
    parentConversationId: parseRelationRef(raw.parentConversationId),
    openedBySessionId: parseRelationRef(raw.openedBySessionId),
    openedByRootSessionId: parseRelationRef(raw.openedByRootSessionId),
    children: null,
    childrenAvailable: false,
    childrenReason: raw.childrenReason
  }
}

function parseSetParent(raw: unknown, expectedSessionId: string): SetParentResult {
  if (!isRecord(raw)) throw new Error('unconfirmed')
  if (
    raw.sessionId !== expectedSessionId ||
    !(raw.parentConversationId === null || typeof raw.parentConversationId === 'string')
  ) {
    throw new Error('unconfirmed')
  }
  return {
    sessionId: expectedSessionId,
    parentConversationId: raw.parentConversationId
  }
}

function parseMessageList(raw: unknown): ForkWarning[] {
  if (!Array.isArray(raw)) throw new Error('unconfirmed')
  return raw.map((item) => {
    if (!isRecord(item) || typeof item.code !== 'string' || typeof item.message !== 'string') {
      throw new Error('unconfirmed')
    }
    return { code: item.code, message: item.message }
  })
}

function parseForkResponse(
  raw: unknown,
  sourceSessionId: string,
  targetSessionId: string
): ForkResponse {
  if (!isRecord(raw)) throw new Error('unconfirmed')
  if (
    raw.type !== 'session/fork_response' ||
    raw.sourceSessionId !== sourceSessionId ||
    raw.targetSessionId !== targetSessionId ||
    typeof raw.success !== 'boolean' ||
    typeof raw.partial !== 'boolean'
  ) {
    throw new Error('unconfirmed')
  }
  const out: ForkResponse = {
    type: 'session/fork_response',
    sourceSessionId,
    targetSessionId,
    success: raw.success,
    partial: raw.partial,
    warnings: parseMessageList(raw.warnings)
  }
  if (raw.disposition !== undefined) {
    if (
      typeof raw.disposition !== 'string' ||
      !DISPOSITIONS.has(raw.disposition as ForkDisposition)
    ) {
      throw new Error('unconfirmed')
    }
    out.disposition = raw.disposition as ForkDisposition
  }
  if (raw.operationId !== undefined) {
    if (typeof raw.operationId !== 'string') throw new Error('unconfirmed')
    out.operationId = raw.operationId
  }
  if (raw.reason !== undefined) {
    if (typeof raw.reason !== 'string') throw new Error('unconfirmed')
    out.reason = raw.reason
  }
  if (raw.error !== undefined) {
    if (
      !isRecord(raw.error) ||
      typeof raw.error.code !== 'string' ||
      typeof raw.error.message !== 'string'
    ) {
      throw new Error('unconfirmed')
    }
    out.error = { code: raw.error.code, message: raw.error.message }
  }
  return out
}

export function validateTabTitle(title: string): string {
  if (typeof title !== 'string') throw new Error('invalidRequest')
  const trimmed = title.trim()
  if (
    !trimmed ||
    encoder.encode(trimmed).byteLength > MAX_BRANCH_TAB_TITLE_BYTES ||
    hasControlChars(trimmed)
  ) {
    throw new Error('invalidRequest')
  }
  return trimmed
}

export function buildCreateTabPayload(input: CreateTabInput): {
  op: 'createTab'
  parentSessionId: string
  sessionId: string
  title: string
} {
  const parentSessionId = validateBranchSessionId(input.parentSessionId)
  const sessionId = validateBranchSessionId(input.sessionId)
  if (parentSessionId.startsWith('ps1_') || sessionId.startsWith('ps1_')) {
    throw new Error('unauthorized')
  }
  if (parentSessionId === sessionId || !isCanonicalUuidV4(sessionId)) {
    throw new Error('invalidRequest')
  }
  const title = validateTabTitle(input.title)
  return { op: 'createTab', parentSessionId, sessionId, title }
}

function parseCreateTabResult(
  raw: unknown,
  expectedSessionId: string,
  title: string
): CreateTabResult {
  if (!isRecord(raw)) throw new Error('unconfirmed')
  if (
    raw.sessionId !== expectedSessionId ||
    typeof raw.parentSessionId !== 'string' ||
    !raw.parentSessionId ||
    raw.title !== title ||
    raw.parentSessionId === expectedSessionId ||
    raw.parentSessionId.startsWith('ps1_') ||
    (raw.created === true && raw.isTabClosed === true) ||
    typeof raw.isTabClosed !== 'boolean' ||
    typeof raw.created !== 'boolean'
  ) {
    throw new Error('unconfirmed')
  }
  return {
    sessionId: raw.sessionId,
    parentSessionId: raw.parentSessionId,
    title: raw.title,
    isTabClosed: raw.isTabClosed,
    created: raw.created
  }
}

function parseSetTabClosedResult(
  raw: unknown,
  expectedSessionId: string,
  expectedClosed: boolean
): SetTabClosedResult {
  if (!isRecord(raw)) throw new Error('unconfirmed')
  if (
    raw.sessionId !== expectedSessionId ||
    typeof raw.parentSessionId !== 'string' ||
    !raw.parentSessionId ||
    raw.parentSessionId === expectedSessionId ||
    raw.parentSessionId.startsWith('ps1_') ||
    raw.isTabClosed !== expectedClosed
  ) {
    throw new Error('unconfirmed')
  }
  return {
    sessionId: raw.sessionId,
    parentSessionId: raw.parentSessionId,
    isTabClosed: raw.isTabClosed
  }
}

export function branchApi(call: BranchCall) {
  return {
    relations: async (sessionId: string): Promise<SessionRelations> => {
      const id = validateBranchSessionId(sessionId)
      const raw = await call<unknown>({ op: 'relations', sessionId: id })
      return parseRelations(raw, id)
    },
    setParent: async (
      sessionId: string,
      parentConversationId: string | null
    ): Promise<SetParentResult> => {
      const id = validateBranchSessionId(sessionId)
      const parent =
        parentConversationId === null ? null : validateBranchSessionId(parentConversationId)
      const raw = await call<unknown>({
        op: 'setParent',
        sessionId: id,
        parentConversationId: parent
      })
      return parseSetParent(raw, id)
    },
    createTab: async (input: CreateTabInput): Promise<CreateTabResult> => {
      const payload = buildCreateTabPayload(input)
      const raw = await call<unknown>(payload)
      return parseCreateTabResult(raw, payload.sessionId, payload.title)
    },
    setTabClosed: async (sessionId: string, closed: boolean): Promise<SetTabClosedResult> => {
      const id = validateBranchSessionId(sessionId)
      if (id.startsWith('ps1_')) throw new Error('unauthorized')
      if (typeof closed !== 'boolean') throw new Error('invalidRequest')
      const raw = await call<unknown>({ op: 'setTabClosed', sessionId: id, closed })
      return parseSetTabClosedResult(raw, id, closed)
    },
    fork: async (input: ForkRequestInput): Promise<ForkResponse> => {
      const payload = buildForkPayload(input)
      const sourceSessionId = payload.sourceSessionId as string
      const targetSessionId = payload.targetSessionId as string
      const raw = await call<unknown>(payload)
      return parseForkResponse(raw, sourceSessionId, targetSessionId)
    }
  }
}

export type BranchApi = ReturnType<typeof branchApi>
