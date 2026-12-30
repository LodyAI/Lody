export type BotKind = 'primary' | 'specialist'
export type BotVisibility = 'private' | 'workspace'
export type BotSessionStatus = 'idle' | 'running' | 'waitingPermission' | 'error' | 'unavailable'

export interface BotPendingDecision {
  at: number
  title?: string
}

export interface BotCapabilities {
  canWrite: false
  canExecute: false
  cloudSync: false
}

export interface BotSummary {
  id: string
  kind: BotKind
  visibility: BotVisibility
  ownerUserId: string
  name: string
  description?: string
  machineId: string
  isOwner: boolean
  canDirectChat: boolean
  canManage: boolean
  sessionStatus: BotSessionStatus
  activeSessionId?: string
  pendingDecision?: BotPendingDecision
  hasAvatar: boolean
  hasMemory: boolean
  hasRunConfig: boolean
  mcpServerCount: number
  skillCount: number
  createdAt: number
  updatedAt: number
  revision: number
}

export interface BotStatusDetail extends BotSummary {
  agentConfigId?: string
}

export interface BotListResponse {
  op: 'list'
  items: BotSummary[]
  next: string | null
  total: number
  capabilities: BotCapabilities
}

export interface BotStatusResponse {
  op: 'status'
  item: BotStatusDetail
  capabilities: BotCapabilities
}

export type BotsCall = <T>(data: unknown) => Promise<T>

export interface BotsApi {
  list: (opts?: { after?: string; limit?: number; kind?: BotKind }) => Promise<BotListResponse>
  status: (botId: string) => Promise<BotStatusResponse>
}

export const BOTS_DEFAULT_LIMIT = 20
export const BOTS_MAX_LIMIT = 50
export const BOTS_MAX_CACHED_ITEMS = 100
export const BOTS_MAX_ID_BYTES = 256
const MAX_NAME_CHARS = 120
const MAX_DESCRIPTION_CHARS = 280
const MAX_DECISION_TITLE_CHARS = 80

const encoder = new TextEncoder()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

export function isValidBotId(raw: unknown): raw is string {
  return (
    typeof raw === 'string' &&
    raw.length > 0 &&
    raw.trim() === raw &&
    !hasControlChars(raw) &&
    encoder.encode(raw).length <= BOTS_MAX_ID_BYTES
  )
}

function sanitizeText(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  const collapsed = raw.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim()
  if (!collapsed) return undefined
  const chars = Array.from(collapsed)
  return chars.length > maxChars ? chars.slice(0, maxChars).join('').trim() : collapsed
}

function asNonNegInt(raw: unknown, fallback = 0): number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : fallback
}

function asBotKind(raw: unknown): BotKind | null {
  return raw === 'primary' || raw === 'specialist' ? raw : null
}

function asBotVisibility(raw: unknown): BotVisibility | null {
  return raw === 'private' || raw === 'workspace' ? raw : null
}

function asSessionStatus(raw: unknown): BotSessionStatus {
  switch (raw) {
    case 'idle':
    case 'running':
    case 'waitingPermission':
    case 'error':
    case 'unavailable':
      return raw
    default:
      return 'unavailable'
  }
}

function sanitizeCapabilities(raw: unknown): BotCapabilities {
  if (!isRecord(raw)) throw new Error('unconfirmed')
  if (raw.canWrite !== false || raw.canExecute !== false || raw.cloudSync !== false) {
    throw new Error('unconfirmed')
  }
  return { canWrite: false, canExecute: false, cloudSync: false }
}

function sanitizePendingDecision(raw: unknown): BotPendingDecision | undefined {
  if (!isRecord(raw)) return undefined
  const at = asNonNegInt(raw.at, 0)
  if (at <= 0) return undefined
  const title = sanitizeText(raw.title, MAX_DECISION_TITLE_CHARS)
  return title ? { at, title } : { at }
}

export function sanitizeBotSummary(raw: unknown): BotSummary | null {
  if (!isRecord(raw)) return null
  if (!isValidBotId(raw.id)) return null
  const kind = asBotKind(raw.kind)
  const visibility = asBotVisibility(raw.visibility)
  const ownerUserId = sanitizeText(raw.ownerUserId, BOTS_MAX_ID_BYTES)
  const machineId = sanitizeText(raw.machineId, BOTS_MAX_ID_BYTES)
  if (!kind || !visibility || !ownerUserId || !machineId) return null

  const isOwner = raw.isOwner === true
  const name = sanitizeText(raw.name, MAX_NAME_CHARS) ?? 'Lody'
  const description = sanitizeText(raw.description, MAX_DESCRIPTION_CHARS)
  const sessionStatus = isOwner ? asSessionStatus(raw.sessionStatus) : 'unavailable'
  const activeSessionId =
    isOwner && isValidBotId(raw.activeSessionId) ? raw.activeSessionId : undefined
  const pendingDecision = isOwner ? sanitizePendingDecision(raw.pendingDecision) : undefined

  const summary: BotSummary = {
    id: raw.id,
    kind,
    visibility,
    ownerUserId,
    name,
    machineId,
    isOwner,
    canDirectChat: raw.canDirectChat === true,
    canManage: isOwner && raw.canManage === true,
    sessionStatus,
    hasAvatar: raw.hasAvatar === true,
    hasMemory: raw.hasMemory === true,
    hasRunConfig: raw.hasRunConfig === true,
    mcpServerCount: asNonNegInt(raw.mcpServerCount, 0),
    skillCount: asNonNegInt(raw.skillCount, 0),
    createdAt: asNonNegInt(raw.createdAt, 0),
    updatedAt: asNonNegInt(raw.updatedAt, 0),
    revision: Math.max(1, asNonNegInt(raw.revision, 1))
  }
  if (description) summary.description = description
  if (activeSessionId) summary.activeSessionId = activeSessionId
  if (pendingDecision) summary.pendingDecision = pendingDecision
  return summary
}

export function sanitizeBotListResponse(raw: unknown): BotListResponse {
  if (!isRecord(raw) || raw.op !== 'list' || !Array.isArray(raw.items)) {
    throw new Error('unconfirmed')
  }
  const capabilities = sanitizeCapabilities(raw.capabilities)
  const items: BotSummary[] = []
  const seen = new Set<string>()
  for (const row of raw.items) {
    if (items.length >= BOTS_MAX_LIMIT) break
    const summary = sanitizeBotSummary(row)
    if (!summary || seen.has(summary.id)) continue
    seen.add(summary.id)
    items.push(summary)
  }
  let next: string | null = null
  if (raw.next !== null && raw.next !== undefined) {
    if (!isValidBotId(raw.next)) throw new Error('unconfirmed')
    next = raw.next
  }
  return {
    op: 'list',
    items,
    next,
    total: asNonNegInt(raw.total, items.length),
    capabilities
  }
}

export function sanitizeBotStatusResponse(raw: unknown, expectedBotId?: string): BotStatusResponse {
  if (!isRecord(raw) || raw.op !== 'status') {
    throw new Error('unconfirmed')
  }
  const capabilities = sanitizeCapabilities(raw.capabilities)
  const summary = sanitizeBotSummary(raw.item)
  if (!summary) throw new Error('unconfirmed')
  if (expectedBotId !== undefined && summary.id !== expectedBotId) {
    throw new Error('stale')
  }
  const detail: BotStatusDetail = { ...summary }
  if (summary.isOwner && isRecord(raw.item) && isValidBotId(raw.item.agentConfigId)) {
    detail.agentConfigId = raw.item.agentConfigId
  }
  return { op: 'status', item: detail, capabilities }
}

export function mergeBotSummaries(
  existing: readonly BotSummary[],
  incoming: readonly BotSummary[]
): BotSummary[] {
  const byId = new Map<string, BotSummary>()
  for (const item of existing) byId.set(item.id, item)
  for (const item of incoming) byId.set(item.id, item)
  return Array.from(byId.values())
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, BOTS_MAX_CACHED_ITEMS)
}

export function botsApi(call: BotsCall): BotsApi {
  return {
    async list(opts) {
      const limit = opts?.limit ?? BOTS_DEFAULT_LIMIT
      if (!Number.isInteger(limit) || limit < 1 || limit > BOTS_MAX_LIMIT) {
        throw new Error('invalidRequest')
      }
      const payload: Record<string, unknown> = { action: 'list', limit }
      if (opts?.after !== undefined) {
        if (!isValidBotId(opts.after)) throw new Error('invalidRequest')
        payload.after = opts.after
      }
      if (opts?.kind !== undefined) {
        if (!asBotKind(opts.kind)) throw new Error('invalidRequest')
        payload.kind = opts.kind
      }
      const raw = await call<unknown>(payload)
      return sanitizeBotListResponse(raw)
    },
    async status(botId) {
      if (!isValidBotId(botId)) {
        throw new Error('invalidRequest')
      }
      const raw = await call<unknown>({ action: 'status', botId })
      return sanitizeBotStatusResponse(raw, botId)
    }
  }
}
