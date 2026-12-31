import type { Page, Row } from './client'
import type { SeenTail, SessionAction, SessionActionResult } from './session-actions'

const MAX_ID_BYTES = 128
const utf8 = new TextEncoder()
const KNOWN_ERROR_CODES = new Set([
  'unauthorized',
  'busy',
  'stale',
  'unconfirmed',
  'unsupported',
  'invalidRequest',
  'closed',
  'budgetTooSmall',
  'gap'
])

export interface TailVisibilityState {
  sessionId: string
  tailId: string | null
  visible: boolean
}

export interface AutoReadContext {
  connected: boolean
  windowVisible: boolean
  focused: boolean
  modalOpen: boolean
  sessionId: string | null
  historySessionId: string | null
  session: Row | null
  historyPages: readonly Page[]
  historyLoading: boolean
  historyError: string | null
  historyDetached: boolean
  tailVisible: TailVisibilityState | null
  hasPendingSend: boolean
  hasPendingEdit: boolean
  suppressed: boolean
}

export interface AutoReadTarget {
  sessionId: string
  seenTail: SeenTail
  contentKey: string
}

function hasCtlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function isValidMessageId(id: string): boolean {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    id.trim() === id &&
    utf8.encode(id).byteLength <= MAX_ID_BYTES &&
    !hasCtlChars(id)
  )
}

function isNonNegSafeInt(value: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function safeErrorCode(error: unknown): string {
  const code = error instanceof Error ? error.message : ''
  return KNOWN_ERROR_CODES.has(code) ? code : 'error'
}

/**
 * Extracts the real tail message token only when the window holds a complete,
 * non-truncated-at-end tail page containing at least one message row.
 */
export function resolveSeenTail(pages: readonly Page[]): SeenTail | null {
  if (pages.length === 0) return null
  const tail = pages[pages.length - 1]
  if (!tail || tail.after !== null || tail.coverage !== 'complete' || tail.items.length === 0) {
    return null
  }
  if (!isNonNegSafeInt(tail.revision)) return null
  const last = tail.items[tail.items.length - 1]
  if (!last || last.detail?.kind !== 'message') return null
  if (!isValidMessageId(last.id) || !isNonNegSafeInt(last.version)) return null
  return {
    revision: tail.revision,
    id: last.id,
    version: last.version
  }
}

export function tailContentKey(tail: Pick<SeenTail, 'id' | 'version'>): string {
  return `${tail.id}\0${tail.version}`
}

export function selectAutoReadTarget(ctx: AutoReadContext): AutoReadTarget | null {
  if (!ctx.connected || !ctx.windowVisible || !ctx.focused || ctx.modalOpen) return null
  if (!ctx.sessionId || ctx.historySessionId !== ctx.sessionId) return null
  if (ctx.historyLoading || ctx.historyError || ctx.historyDetached) return null
  if (ctx.hasPendingSend || ctx.hasPendingEdit || ctx.suppressed) return null
  if (!ctx.session || ctx.session.id !== ctx.sessionId) return null
  const detail = ctx.session.detail
  if (!detail || detail.kind !== 'session') return null
  if (detail.unread !== true || detail.archived) return null
  if (detail.activeTurnId) return null
  if ((detail.status || '').toLowerCase() !== 'idle') return null
  if (detail.failedUserMsgId) return null
  const seenTail = resolveSeenTail(ctx.historyPages)
  if (!seenTail) return null
  if (
    !ctx.tailVisible ||
    ctx.tailVisible.sessionId !== ctx.sessionId ||
    !ctx.tailVisible.visible ||
    ctx.tailVisible.tailId !== seenTail.id
  ) {
    return null
  }
  return {
    sessionId: ctx.sessionId,
    seenTail,
    contentKey: tailContentKey(seenTail)
  }
}

interface ClientAutoReadSlot {
  activeTail: { sessionId: string; tailId: string } | null
  manualUnread: { sessionId: string; tailId: string } | null
}

const slotByClient = new WeakMap<object, ClientAutoReadSlot>()

function getSlot(client: object, create: boolean): ClientAutoReadSlot | undefined {
  let slot = slotByClient.get(client)
  if (!slot && create) {
    slot = { activeTail: null, manualUnread: null }
    slotByClient.set(client, slot)
  }
  return slot
}

export function setCurrentAutoReadTail(
  client: object | null,
  sessionId: string | null,
  tailId: string | null
): void {
  if (!client) return
  const slot = getSlot(client, true)
  if (!slot) return
  slot.activeTail = sessionId && tailId ? { sessionId, tailId } : null
  if (
    slot.manualUnread &&
    slot.manualUnread.sessionId === sessionId &&
    tailId &&
    slot.manualUnread.tailId !== tailId
  ) {
    // A genuinely new tail message lifts manual suppression automatically.
    slot.manualUnread = null
  }
}

/**
 * Records a manual `markUnread` solely for the currently rendered tail ID of
 * the open session. Never creates an unbounded set or permanent tail-less block.
 */
export function suppressAutoRead(client: object | null, sessionId: string): void {
  if (!client || !sessionId) return
  const slot = getSlot(client, false)
  if (!slot?.activeTail || slot.activeTail.sessionId !== sessionId) return
  slot.manualUnread = { sessionId, tailId: slot.activeTail.tailId }
}

export function clearAutoReadSuppression(client: object | null, sessionId: string): void {
  if (!client || !sessionId) return
  const slot = getSlot(client, false)
  if (!slot) return
  if (slot.manualUnread?.sessionId === sessionId) {
    slot.manualUnread = null
  }
}

export function isAutoReadSuppressed(
  client: object | null,
  sessionId: string,
  tailId: string | null
): boolean {
  if (!client || !sessionId || !tailId) return false
  const slot = getSlot(client, false)
  return slot?.manualUnread?.sessionId === sessionId && slot.manualUnread.tailId === tailId
}

export interface AutoReadCursor {
  sessionId: string
  /** Last tail `(id, version)` confirmed read or already attempted in this open stay. */
  readKey: string | null
  /** Last tail `(id, version)` observed with `header.unread === true` in this open stay. */
  seenUnreadKey: string | null
}

export interface AutoReadController {
  /**
   * Tracks the rendered tail of the open session without sending anything.
   * Within the same session, `readKey` advances only after a tail that was
   * previously observed with `unread === true` flips to `unread === false`.
   */
  observe(
    sessionId: string | null,
    historySessionId: string | null,
    pages: readonly Page[],
    unread: boolean
  ): void
  /** Clears open-session memory on explicit session switch or auth revocation. */
  resetSession(): void
  /** Evaluates all guards and sends at most one `markRead` for a new tail identity. */
  maybeSend(ctx: AutoReadContext): boolean
  /** Releases in-flight guard and marks this controller disposed (keeps no timer). */
  dispose(): void
}

/**
 * Single-slot per-window auto mark-read controller.
 * Keeps only the currently open session's `(readKey, seenUnreadKey)` tail pair so:
 * - memory stays O(1),
 * - out-of-order history arriving before `header.unread` does not swallow a new turn,
 * - after observing `unread: true -> false` on a tail, a later manual `markUnread`
 *   on that same tail (including across focus changes or reconnect) is never overwritten,
 * - failed requests log a redacted code and fall back to manual `markRead`
 *   without automatic retries.
 */
export function createAutoReadController(
  manage: (command: SessionAction) => Promise<SessionActionResult>,
  initialCursor: AutoReadCursor | null = null,
  onCursor?: (cursor: AutoReadCursor | null) => void,
  onError?: (code: string) => void
): AutoReadController {
  let cursor: AutoReadCursor | null = initialCursor
  let inFlight = false
  let disposed = false

  const updateCursor = (next: AutoReadCursor | null) => {
    cursor = next
    onCursor?.(next)
  }

  return {
    observe(sessionId, historySessionId, pages, unread) {
      if (disposed || !sessionId || historySessionId !== sessionId) return
      const seenTail = resolveSeenTail(pages)
      if (!seenTail) return
      const key = tailContentKey(seenTail)
      if (!cursor || cursor.sessionId !== sessionId) {
        updateCursor({
          sessionId,
          readKey: unread ? null : key,
          seenUnreadKey: unread ? key : null
        })
        return
      }
      if (unread) {
        if (cursor.seenUnreadKey !== key) {
          updateCursor({ ...cursor, seenUnreadKey: key })
        }
        return
      }
      if (cursor.seenUnreadKey === key && cursor.readKey !== key) {
        updateCursor({ sessionId, readKey: key, seenUnreadKey: null })
      }
    },
    resetSession() {
      updateCursor(null)
    },
    maybeSend(ctx) {
      if (disposed || inFlight) return false
      const target = selectAutoReadTarget(ctx)
      if (!target) return false
      if (cursor?.sessionId === target.sessionId && cursor.readKey === target.contentKey) {
        return false
      }
      updateCursor({ sessionId: target.sessionId, readKey: target.contentKey, seenUnreadKey: null })
      inFlight = true
      void manage({
        action: 'markRead',
        sessionId: target.sessionId,
        seenTail: target.seenTail
      })
        .catch((error: unknown) => {
          const code = safeErrorCode(error)
          if (onError) onError(code)
          else console.warn('next auto markRead skipped', { code })
        })
        .finally(() => {
          inFlight = false
        })
      return true
    },
    dispose() {
      disposed = true
      inFlight = false
    }
  }
}
