export type PermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'

export interface InteractionOption {
  optionId: string
  name: string
  kind: PermissionOptionKind
}

export function isPermissionOptionKind(raw: unknown): raw is PermissionOptionKind {
  return (
    raw === 'allow_once' ||
    raw === 'allow_always' ||
    raw === 'reject_once' ||
    raw === 'reject_always'
  )
}

export function isAllowOptionKind(kind: PermissionOptionKind): boolean {
  return kind === 'allow_once' || kind === 'allow_always'
}

export interface InteractionItem {
  requestId: string
  toolCallId: string
  userTurnId: string
  assistantId: string
  generation: number
  requestedAtMs: number
  deadlineMs: number | null
  title?: string
  kind?: string
  contextComplete: boolean
  options: InteractionOption[]
}

export interface InteractionListResponse {
  sessionId: string
  items: InteractionItem[]
}

export interface InteractionReplyPayload {
  op: 'reply'
  sessionId: string
  requestId: string
  toolCallId: string
  userTurnId: string
  assistantId: string
  generation: number
  cancelled: boolean
  selectedOptionId?: string
  notes?: string
}

export interface InteractionReplyResponse {
  sessionId: string
  requestId: string
  accepted: true
}

export type InteractionDecision =
  | { cancelled: true; notes?: string }
  | { cancelled: false; selectedOptionId: string; notes?: string }

export type InteractionCall = <T>(action: string, data: unknown) => Promise<T>

const MAX_ITEMS = 32
const MAX_OPTIONS = 16
const MAX_ID_BYTES = 256
const MAX_TITLE_BYTES = 256
const MAX_KIND_BYTES = 64
const MAX_NOTES_BYTES = 4096
const MAX_TIMEOUT_MS = 2_147_483_647
const encoder = new TextEncoder()

function sanitizeText(raw: unknown, maxBytes: number): string | undefined {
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

function sanitizeKind(raw: unknown): string | undefined {
  const cleaned = sanitizeText(raw, MAX_KIND_BYTES)
  if (!cleaned) return undefined
  return /^[a-zA-Z0-9_.: -]+$/.test(cleaned) ? cleaned : undefined
}

function isValidId(raw: unknown): raw is string {
  return (
    typeof raw === 'string' &&
    raw.length > 0 &&
    raw.trim() === raw &&
    !raw.includes('\0') &&
    encoder.encode(raw).length <= MAX_ID_BYTES
  )
}

export function interactionKey(item: InteractionItem): string {
  return JSON.stringify([
    item.requestId,
    item.toolCallId,
    item.userTurnId,
    item.assistantId,
    item.generation
  ])
}

export function isExpired(item: InteractionItem, nowMs = Date.now()): boolean {
  return item.deadlineMs !== null && nowMs >= item.deadlineMs
}

export function isWaitingPermissionStatus(status: string | null | undefined): boolean {
  if (typeof status !== 'string') return false
  const normalized = status.trim().toLowerCase()
  return (
    normalized === 'waiting_permission' ||
    normalized === 'waitingpermission' ||
    normalized === 'waiting' ||
    normalized === 'requestpermission'
  )
}

export function canFetchInlineInteractions(state: {
  hasClient: boolean
  sessionId: string | null | undefined
  sessionStatus: string | null | undefined
  connected: boolean
  archived?: boolean | undefined
}): boolean {
  return (
    state.hasClient &&
    state.connected &&
    state.archived !== true &&
    isValidId(state.sessionId) &&
    isWaitingPermissionStatus(state.sessionStatus)
  )
}

export function pruneExpiredInteractions(
  items: readonly InteractionItem[],
  nowMs = Date.now()
): InteractionItem[] {
  let expired = false
  for (const item of items) {
    if (isExpired(item, nowMs)) {
      expired = true
      break
    }
  }
  return expired ? items.filter((item) => !isExpired(item, nowMs)) : (items as InteractionItem[])
}

/**
 * Returns the delay (ms) until the soonest finite approval deadline so the UI can
 * schedule a single local prune timer (never polling). Returns `null` if no item has
 * a deadline within the 32-bit `setTimeout` range.
 */
export function nextExpiryDelayMs(
  items: readonly InteractionItem[],
  nowMs = Date.now()
): number | null {
  let minDelay: number | null = null
  for (const item of items) {
    if (item.deadlineMs === null || !Number.isSafeInteger(item.deadlineMs)) continue
    const delay = item.deadlineMs - nowMs
    if (delay <= 0) return 0
    if (delay <= MAX_TIMEOUT_MS && (minDelay === null || delay < minDelay)) {
      minDelay = delay
    }
  }
  return minDelay
}

export function filterLiveInteractions(
  response: InteractionListResponse,
  sessionId: string,
  nowMs = Date.now()
): InteractionItem[] {
  if (!isValidId(sessionId) || response.sessionId !== sessionId || !Array.isArray(response.items)) {
    return []
  }
  const seen = new Set<string>()
  const out: InteractionItem[] = []
  for (const raw of response.items) {
    if (out.length >= MAX_ITEMS) break
    if (!raw || typeof raw !== 'object') continue
    if (
      !isValidId(raw.requestId) ||
      !isValidId(raw.toolCallId) ||
      !isValidId(raw.userTurnId) ||
      !isValidId(raw.assistantId)
    ) {
      continue
    }
    if (!Number.isSafeInteger(raw.generation) || raw.generation < 0) continue
    if (!Number.isSafeInteger(raw.requestedAtMs) || raw.requestedAtMs < 0) continue
    if (raw.deadlineMs !== null && !Number.isSafeInteger(raw.deadlineMs)) continue
    if (isExpired(raw, nowMs)) continue

    let options: InteractionOption[] = []
    let optionsValid = false
    if (Array.isArray(raw.options) && raw.options.length > 0 && raw.options.length <= MAX_OPTIONS) {
      const optionIds = new Set<string>()
      optionsValid = true
      for (const opt of raw.options) {
        if (!opt || !isValidId(opt.optionId) || optionIds.has(opt.optionId)) {
          optionsValid = false
          break
        }
        const name = sanitizeText(opt.name, MAX_TITLE_BYTES)
        if (name === undefined || !isPermissionOptionKind(opt.kind)) {
          optionsValid = false
          break
        }
        optionIds.add(opt.optionId)
        options.push({ optionId: opt.optionId, name, kind: opt.kind })
      }
      if (!optionsValid) options = []
    }

    const title = sanitizeText(raw.title, MAX_TITLE_BYTES)
    const kind = sanitizeKind(raw.kind)
    // Reconstruct an explicit allowlist so raw inputs/env/secrets can never pass through.
    // Malformed options keep the entry visible with empty options so cancel stays safe.
    const safeItem: InteractionItem = {
      requestId: raw.requestId,
      toolCallId: raw.toolCallId,
      userTurnId: raw.userTurnId,
      assistantId: raw.assistantId,
      generation: raw.generation,
      requestedAtMs: raw.requestedAtMs,
      deadlineMs: raw.deadlineMs,
      contextComplete: title !== undefined && optionsValid,
      options
    }
    if (title !== undefined) safeItem.title = title
    if (kind !== undefined) safeItem.kind = kind

    const key = interactionKey(safeItem)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(safeItem)
  }
  return out
}

export function reconcileSelection(
  items: InteractionItem[],
  currentKey: string | null
): string | null {
  if (!currentKey) return null
  return items.some((item) => interactionKey(item) === currentKey) ? currentKey : null
}

export function buildReplyPayload(
  sessionId: string,
  item: InteractionItem,
  decision: InteractionDecision,
  nowMs = Date.now()
): InteractionReplyPayload {
  if (!isValidId(sessionId) || !isValidId(item.requestId) || isExpired(item, nowMs)) {
    throw new Error('stale')
  }
  const notes = decision.notes
  if (notes !== undefined) {
    if (notes.includes('\0') || encoder.encode(notes).length > MAX_NOTES_BYTES) {
      throw new Error('invalidRequest')
    }
  }
  const base = {
    op: 'reply' as const,
    sessionId,
    requestId: item.requestId,
    toolCallId: item.toolCallId,
    userTurnId: item.userTurnId,
    assistantId: item.assistantId,
    generation: item.generation
  }
  if (decision.cancelled) {
    return {
      ...base,
      cancelled: true,
      ...(notes !== undefined && notes.length > 0 ? { notes } : {})
    }
  }
  const chosen = decision.selectedOptionId
  const selectedOpt = item.options.find((opt) => opt.optionId === chosen)
  if (!chosen || !selectedOpt || !isPermissionOptionKind(selectedOpt.kind)) {
    throw new Error('stale')
  }
  // Never allow blind grants (`allow_once` / `allow_always`) when permission context is missing.
  if (isAllowOptionKind(selectedOpt.kind)) {
    if (!item.contextComplete || !sanitizeText(item.title, MAX_TITLE_BYTES)) {
      throw new Error('missingContext')
    }
  }
  return {
    ...base,
    cancelled: false,
    selectedOptionId: chosen,
    ...(notes !== undefined && notes.length > 0 ? { notes } : {})
  }
}

export function interactionApi(call: InteractionCall) {
  return {
    async list(sessionId: string): Promise<InteractionListResponse> {
      if (!isValidId(sessionId)) throw new Error('invalidRequest')
      const res = await call<InteractionListResponse>('nextInteraction', { op: 'list', sessionId })
      if (!res || typeof res !== 'object') throw new Error('unconfirmed')
      if (res.sessionId !== sessionId) throw new Error('stale')
      return { sessionId: res.sessionId, items: filterLiveInteractions(res, sessionId) }
    },
    async reply(
      sessionId: string,
      item: InteractionItem,
      decision: InteractionDecision
    ): Promise<InteractionReplyResponse> {
      const payload = buildReplyPayload(sessionId, item, decision)
      const res = await call<InteractionReplyResponse>('nextInteraction', payload)
      if (
        !res ||
        typeof res !== 'object' ||
        res.accepted !== true ||
        res.sessionId !== sessionId ||
        res.requestId !== item.requestId
      ) {
        throw new Error('unconfirmed')
      }
      return res
    }
  }
}

export type InteractionApi = ReturnType<typeof interactionApi>
