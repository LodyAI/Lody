export type OrganizeCall = <T>(data: unknown) => Promise<T>

export const MAX_SESSION_ID_BYTES = 128
export const MAX_BATCH_ITEMS = 20
export const MAX_RELATED_ITEMS = 64

export type OrganizeErrorCode =
  | 'unauthorized'
  | 'unconfirmed'
  | 'invalidRequest'
  | 'unsupported'
  | 'budgetTooSmall'
  | 'busy'
  | 'stale'
  | 'closed'
  | 'gap'

const KNOWN_ERRORS = new Set<string>([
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

export type BatchChoice = 'markRead' | 'markUnread' | 'pin' | 'unpin' | 'archive' | 'restore'

export type BatchOperation =
  | { kind: 'archive'; archived: boolean }
  | { kind: 'markRead' }
  | { kind: 'markUnread' }
  | { kind: 'pin'; pinned: boolean }

export interface OrganizeCandidate {
  id: string
  title: string
}

export interface BatchItemResult {
  sessionId: string
  ok: boolean
  error?: string
}

export interface BatchResponse {
  total: number
  succeeded: number
  failed: number
  results: BatchItemResult[]
}

export type RelationKind =
  | 'parentTabOwner'
  | 'logicalParent'
  | 'openedBy'
  | 'containedTab'
  | 'subConversation'
  | 'sibling'

export interface RelatedItem {
  sessionId: string
  relation: RelationKind
  title: string
  status: string
  archived: boolean
  isPinned: boolean
  unread: boolean
  updatedAt: number
  createdAt: number
  projectId: string | null
  projectName: string | null
  childSessionPlacement: string | null
}

export interface RelatedResponse {
  sessionId: string
  parentTabOwner: RelatedItem | null
  logicalParent: RelatedItem | null
  openedBy: RelatedItem | null
  openedByRootSessionId: string | null
  items: RelatedItem[]
  truncated: boolean
}

const encoder = new TextEncoder()

export function isKnownErrorCode(code: string): code is OrganizeErrorCode {
  return KNOWN_ERRORS.has(code)
}

export function validSessionId(id: string): boolean {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    id === id.trim() &&
    !id.includes('\0') &&
    encoder.encode(id).byteLength <= MAX_SESSION_ID_BYTES
  )
}

export type ParsedBatchIds =
  | { ok: true; ids: string[] }
  | { ok: false; reason: 'empty' | 'tooMany' | 'invalidId' }

export function parseBatchIds(raw: string): ParsedBatchIds {
  const parts = raw
    .split(/[\s,;]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  if (parts.length === 0) return { ok: false, reason: 'empty' }
  if (parts.length > MAX_BATCH_ITEMS) return { ok: false, reason: 'tooMany' }
  const seen = new Set<string>()
  const ids: string[] = []
  for (const id of parts) {
    if (!validSessionId(id)) return { ok: false, reason: 'invalidId' }
    if (!seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  return { ok: true, ids }
}

export function buildBatchOperation(choice: BatchChoice): BatchOperation {
  switch (choice) {
    case 'markRead':
      return { kind: 'markRead' }
    case 'markUnread':
      return { kind: 'markUnread' }
    case 'pin':
      return { kind: 'pin', pinned: true }
    case 'unpin':
      return { kind: 'pin', pinned: false }
    case 'archive':
      return { kind: 'archive', archived: true }
    case 'restore':
      return { kind: 'archive', archived: false }
  }
}

export function failedBatchIds(response: BatchResponse): string[] {
  return response.results.filter((item) => !item.ok).map((item) => item.sessionId)
}

export function normalizeOrganizeCandidates(
  candidates: readonly OrganizeCandidate[] | undefined
): OrganizeCandidate[] {
  if (!candidates || candidates.length === 0) return []
  const seen = new Set<string>()
  const out: OrganizeCandidate[] = []
  for (const item of candidates) {
    if (!validSessionId(item.id) || seen.has(item.id)) continue
    seen.add(item.id)
    out.push({ id: item.id, title: typeof item.title === 'string' ? item.title : '' })
  }
  return out
}

export function selectedBatchIdsSet(raw: string): Set<string> {
  const seen = new Set<string>()
  for (const item of raw.split(/[\s,;]+/)) {
    const id = item.trim()
    if (validSessionId(id)) seen.add(id)
  }
  return seen
}

export function toggleBatchCandidateId(
  existingRaw: string,
  id: string
): { value: string; added: boolean; capped: boolean } {
  if (!validSessionId(id)) return { value: existingRaw, added: false, capped: false }
  const seen = new Set<string>()
  const next: string[] = []
  let removed = false
  for (const part of existingRaw.split(/[\s,;]+/)) {
    const item = part.trim()
    if (!item || seen.has(item)) continue
    seen.add(item)
    if (item === id) {
      removed = true
      continue
    }
    next.push(item)
  }
  if (removed) {
    return { value: next.join('\n'), added: false, capped: false }
  }
  if (next.length >= MAX_BATCH_ITEMS) {
    return { value: existingRaw, added: false, capped: true }
  }
  next.push(id)
  return { value: next.join('\n'), added: true, capped: false }
}

export function mergeBatchIds(
  existingRaw: string,
  candidates: readonly string[]
): { value: string; added: number; capped: boolean } {
  const current = existingRaw
    .split(/[\s,;]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  const seen = new Set<string>()
  const merged: string[] = []
  for (const id of current) {
    if (!seen.has(id)) {
      seen.add(id)
      merged.push(id)
    }
  }
  let added = 0
  let capped = false
  for (const id of candidates) {
    if (!validSessionId(id) || seen.has(id)) continue
    if (merged.length >= MAX_BATCH_ITEMS) {
      capped = true
      break
    }
    seen.add(id)
    merged.push(id)
    added += 1
  }
  return { value: merged.join('\n'), added, capped }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const VALID_RELATIONS = new Set<string>([
  'parentTabOwner',
  'logicalParent',
  'openedBy',
  'containedTab',
  'subConversation',
  'sibling'
])

function isRelatedItem(value: unknown): value is RelatedItem {
  return (
    isObject(value) &&
    typeof value.sessionId === 'string' &&
    typeof value.relation === 'string' &&
    VALID_RELATIONS.has(value.relation) &&
    typeof value.title === 'string' &&
    typeof value.status === 'string' &&
    typeof value.archived === 'boolean' &&
    typeof value.isPinned === 'boolean' &&
    typeof value.unread === 'boolean' &&
    typeof value.updatedAt === 'number' &&
    typeof value.createdAt === 'number'
  )
}

function requireAck(value: unknown): true {
  if (value !== true) throw new Error('unconfirmed')
  return true
}

function requireBatchResponse(value: unknown): BatchResponse {
  if (
    !isObject(value) ||
    typeof value.total !== 'number' ||
    typeof value.succeeded !== 'number' ||
    typeof value.failed !== 'number' ||
    !Array.isArray(value.results)
  ) {
    throw new Error('unconfirmed')
  }
  if (value.total !== value.results.length || value.succeeded + value.failed !== value.total) {
    throw new Error('unconfirmed')
  }
  let okCount = 0
  let failCount = 0
  const results: BatchItemResult[] = []
  for (const raw of value.results) {
    if (!isObject(raw) || typeof raw.sessionId !== 'string' || typeof raw.ok !== 'boolean') {
      throw new Error('unconfirmed')
    }
    if (raw.ok) {
      okCount += 1
      results.push({ sessionId: raw.sessionId, ok: true })
    } else {
      failCount += 1
      results.push({
        sessionId: raw.sessionId,
        ok: false,
        error: typeof raw.error === 'string' ? raw.error : 'unconfirmed'
      })
    }
  }
  if (okCount !== value.succeeded || failCount !== value.failed) {
    throw new Error('unconfirmed')
  }
  return { total: value.total, succeeded: value.succeeded, failed: value.failed, results }
}

function requireRelatedResponse(sessionId: string, value: unknown): RelatedResponse {
  if (
    !isObject(value) ||
    value.sessionId !== sessionId ||
    typeof value.truncated !== 'boolean' ||
    !Array.isArray(value.items)
  ) {
    throw new Error('unconfirmed')
  }
  const optionalItem = (raw: unknown): RelatedItem | null => {
    if (raw === null || raw === undefined) return null
    if (!isRelatedItem(raw)) throw new Error('unconfirmed')
    return raw
  }
  const items: RelatedItem[] = []
  for (const raw of value.items) {
    if (!isRelatedItem(raw)) throw new Error('unconfirmed')
    items.push(raw)
  }
  const openedByRoot = value.openedByRootSessionId
  if (openedByRoot !== null && openedByRoot !== undefined && typeof openedByRoot !== 'string') {
    throw new Error('unconfirmed')
  }
  return {
    sessionId: value.sessionId,
    parentTabOwner: optionalItem(value.parentTabOwner),
    logicalParent: optionalItem(value.logicalParent),
    openedBy: optionalItem(value.openedBy),
    openedByRootSessionId: typeof openedByRoot === 'string' ? openedByRoot : null,
    items,
    truncated: value.truncated
  }
}

export function organizeApi(call: OrganizeCall) {
  function requireId(sessionId: string): string {
    if (!validSessionId(sessionId)) throw new Error('invalidRequest')
    return sessionId
  }

  return {
    async markRead(sessionId: string): Promise<true> {
      const id = requireId(sessionId)
      return requireAck(await call<unknown>({ action: 'markRead', sessionId: id }))
    },
    async markUnread(sessionId: string): Promise<true> {
      const id = requireId(sessionId)
      return requireAck(await call<unknown>({ action: 'markUnread', sessionId: id }))
    },
    async pin(sessionId: string, pinned: boolean): Promise<true> {
      const id = requireId(sessionId)
      return requireAck(await call<unknown>({ action: 'pin', sessionId: id, pinned }))
    },
    async archive(sessionId: string, archived: boolean): Promise<true> {
      const id = requireId(sessionId)
      return requireAck(await call<unknown>({ action: 'archive', sessionId: id, archived }))
    },
    async batch(sessionIds: readonly string[], operation: BatchOperation): Promise<BatchResponse> {
      if (sessionIds.length === 0 || sessionIds.length > MAX_BATCH_ITEMS) {
        throw new Error('invalidRequest')
      }
      const unique: string[] = []
      const seen = new Set<string>()
      for (const raw of sessionIds) {
        const id = requireId(raw)
        if (!seen.has(id)) {
          seen.add(id)
          unique.push(id)
        }
      }
      const response = await call<unknown>({
        action: 'batch',
        sessionIds: unique,
        operation
      })
      return requireBatchResponse(response)
    },
    async related(sessionId: string): Promise<RelatedResponse> {
      const id = requireId(sessionId)
      const response = await call<unknown>({ action: 'related', sessionId: id })
      return requireRelatedResponse(id, response)
    }
  }
}

export type OrganizeApi = ReturnType<typeof organizeApi>
