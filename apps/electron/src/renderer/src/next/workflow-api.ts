export type WorkflowResourceKind = 'role' | 'prompt' | 'schedule'

export interface WorkflowResourceItem {
  id: string
  name: string
  description?: string
  slug?: string
  state?: string
  enabled?: boolean
  triggerKind?: string
}

export interface WorkflowResourcesResponse {
  op: 'resources'
  kind: WorkflowResourceKind
  readOnly: true
  items: WorkflowResourceItem[]
  nextCursor?: string
  nextOffset?: number
}

export type WorkflowCall = <T>(data: unknown) => Promise<T>

export interface WorkflowApi {
  resources(opts: {
    kind: WorkflowResourceKind
    after?: string
    offset?: number
    limit?: number
  }): Promise<WorkflowResourcesResponse>
}

export const WORKFLOW_DEFAULT_LIMIT = 20
export const WORKFLOW_MAX_LIMIT = 50
export const WORKFLOW_MAX_CURSOR_HISTORY = 64

export type WorkflowPageCursor = string | number | undefined

export interface WorkflowPageState {
  kind: WorkflowResourceKind
  items: WorkflowResourceItem[]
  cursor: WorkflowPageCursor
  history: WorkflowPageCursor[]
  nextCursor?: string
  nextOffset?: number
}

export function emptyWorkflowPageState(kind: WorkflowResourceKind): WorkflowPageState {
  return { kind, items: [], cursor: undefined, history: [] }
}

export function applyWorkflowPageResult(
  kind: WorkflowResourceKind,
  cursor: WorkflowPageCursor,
  history: readonly WorkflowPageCursor[],
  res: WorkflowResourcesResponse,
  limit = WORKFLOW_DEFAULT_LIMIT
): WorkflowPageState {
  const safeLimit = Math.max(1, Math.min(WORKFLOW_MAX_LIMIT, limit))
  const items = res.items.slice(0, safeLimit)
  const boundedHistory = history.slice(0, WORKFLOW_MAX_CURSOR_HISTORY)
  const state: WorkflowPageState = {
    kind,
    items,
    cursor,
    history: boundedHistory
  }
  const canPushMore = boundedHistory.length < WORKFLOW_MAX_CURSOR_HISTORY
  if (kind === 'schedule') {
    const candidate = res.nextOffset
    if (
      canPushMore &&
      candidate !== undefined &&
      candidate !== cursor &&
      (typeof cursor !== 'number' || candidate > cursor) &&
      !boundedHistory.includes(candidate)
    ) {
      state.nextOffset = candidate
    }
  } else {
    const candidate = res.nextCursor
    if (
      canPushMore &&
      candidate !== undefined &&
      candidate !== cursor &&
      !boundedHistory.includes(candidate)
    ) {
      state.nextCursor = candidate
    }
  }
  return state
}

export function shouldClearWorkflowOnError(error: unknown): boolean {
  const code = error instanceof Error ? error.message : String(error)
  return (
    code === 'unauthorized' ||
    code === 'stale' ||
    code === 'closed' ||
    code === 'forbidden' ||
    code === 'revoked'
  )
}

const MAX_TEXT_BYTES = 1024
const encoder = new TextEncoder()

function hasControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function isValidKind(raw: unknown): raw is WorkflowResourceKind {
  return raw === 'role' || raw === 'prompt' || raw === 'schedule'
}

function sanitizeText(raw: unknown, maxBytes = MAX_TEXT_BYTES): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  let out = ''
  let bytes = 0
  for (const ch of trimmed) {
    const next = encoder.encode(ch).length
    if (bytes + next > maxBytes) break
    out += ch
    bytes += next
  }
  return out || undefined
}

function asRecord(raw: unknown): Record<string, unknown> | null {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null
}

export function buildResourcesRequest(opts: {
  kind: WorkflowResourceKind
  after?: string
  offset?: number
  limit?: number
}): Record<string, unknown> {
  if (!isValidKind(opts.kind)) throw new Error('invalidRequest')
  const limit = opts.limit ?? WORKFLOW_DEFAULT_LIMIT
  if (!Number.isInteger(limit) || limit < 1 || limit > WORKFLOW_MAX_LIMIT) {
    throw new Error('invalidRequest')
  }
  const req: Record<string, unknown> = { op: 'resources', kind: opts.kind, limit }
  if (opts.kind === 'schedule') {
    if (opts.after !== undefined) throw new Error('invalidRequest')
    if (opts.offset !== undefined) {
      if (!Number.isInteger(opts.offset) || opts.offset < 0) throw new Error('invalidRequest')
      req.offset = opts.offset
    }
  } else {
    if (opts.offset !== undefined) throw new Error('invalidRequest')
    if (opts.after !== undefined) {
      if (
        typeof opts.after !== 'string' ||
        opts.after.length === 0 ||
        opts.after.length > 256 ||
        opts.after.trim() !== opts.after ||
        hasControlChars(opts.after)
      ) {
        throw new Error('invalidRequest')
      }
      req.after = opts.after
    }
  }
  return req
}

function sanitizeResourceItem(
  raw: unknown,
  kind: WorkflowResourceKind
): WorkflowResourceItem | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const id = sanitizeText(rec.id ?? rec.scheduleId, 256)
  const name = sanitizeText(rec.name ?? rec.title, 200)
  if (!id || !name) return null
  const item: WorkflowResourceItem = { id, name }
  const description = sanitizeText(rec.description, 240)
  if (description) item.description = description
  if (kind === 'prompt') {
    const slug = sanitizeText(rec.slug, 64)
    if (slug) item.slug = slug
  }
  if (kind === 'schedule') {
    if (typeof rec.enabled === 'boolean') item.enabled = rec.enabled
    const state = sanitizeText(rec.state ?? rec.status, 32)
    if (state) item.state = state
    const trigger = asRecord(rec.trigger)
    const triggerKind = sanitizeText(rec.triggerKind ?? trigger?.kind, 32)
    if (triggerKind) item.triggerKind = triggerKind
  }
  return item
}

export function sanitizeResourcesResponse(
  raw: unknown,
  expectedKind: WorkflowResourceKind
): WorkflowResourcesResponse {
  const rec = asRecord(raw)
  if (!rec || rec.op !== 'resources' || rec.kind !== expectedKind || rec.readOnly !== true) {
    throw new Error('unconfirmed')
  }
  const page = asRecord(rec.page)
  const list = page?.items
  if (!Array.isArray(list)) throw new Error('unconfirmed')
  const items: WorkflowResourceItem[] = []
  const seen = new Set<string>()
  for (const row of list) {
    if (items.length >= WORKFLOW_MAX_LIMIT) break
    const item = sanitizeResourceItem(row, expectedKind)
    if (!item || seen.has(item.id)) continue
    seen.add(item.id)
    items.push(item)
  }
  const out: WorkflowResourcesResponse = {
    op: 'resources',
    kind: expectedKind,
    readOnly: true,
    items
  }
  if (expectedKind === 'schedule') {
    if (
      typeof page?.nextOffset === 'number' &&
      Number.isInteger(page.nextOffset) &&
      page.nextOffset >= 0
    ) {
      out.nextOffset = page.nextOffset
    } else if (
      page?.hasMore === true &&
      typeof page.offset === 'number' &&
      Number.isInteger(page.offset) &&
      items.length > 0
    ) {
      out.nextOffset = Math.max(0, page.offset) + items.length
    }
  } else {
    const cursor = page?.nextCursor ?? page?.next
    if (
      typeof cursor === 'string' &&
      cursor.length > 0 &&
      cursor.length <= 256 &&
      cursor.trim() === cursor &&
      !hasControlChars(cursor)
    ) {
      out.nextCursor = cursor
    }
  }
  return out
}

export function workflowApi(call: WorkflowCall): WorkflowApi {
  return {
    async resources(opts) {
      const payload = buildResourcesRequest(opts)
      const raw = await call<unknown>(payload)
      return sanitizeResourcesResponse(raw, opts.kind)
    }
  }
}
