/**
 * Minimal Desktop Next local WindowBadge observer (K7).
 *
 * Consumes only the explicit single-row tail watch `{ kind: 'badge', workspaceId }`
 * (`id === 'badge'`, `body === ''`, `detail: { kind: 'badge', unread, waiting }`)
 * and forwards validated counts to the existing Electron Main `app.setWindowBadge`
 * IPC channel. Fails closed when preload does not expose that channel yet.
 *
 * Pure and dependency-free so Node `--test` can exercise it without React.
 */

export const NEXT_BADGE_INVOKE_CHANNEL = 'app.setWindowBadge'
export const MAX_BADGE_COUNT = 1_000_000
export const MAX_BADGE_REVISION = 0xffff_ffff

export interface WindowBadgePayload {
  readonly unread: number
  readonly waiting: number
}

export interface BadgeSnapshot {
  readonly unread: number
  readonly waiting: number
  readonly revision: number
}

export interface BadgeIpcBridge {
  invoke?: (channel: string, ...args: unknown[]) => Promise<unknown>
}

export interface BadgeWatchClient {
  watch(
    query: { kind: 'badge'; workspaceId: string },
    rows: number,
    onPage: (page: unknown) => void,
    onError: (error: Error) => void
  ): () => void
}

const ZERO_BADGE: WindowBadgePayload = { unread: 0, waiting: 0 }

function isBoundedInt(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max
}

export function parseBadgePage(raw: unknown): BadgeSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const page = raw as Record<string, unknown>
  if (!isBoundedInt(page.revision, MAX_BADGE_REVISION) || page.revision < 1) return null
  if (!Array.isArray(page.items) || page.items.length !== 1) return null
  const row = page.items[0]
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null
  const r = row as Record<string, unknown>
  if (r.id !== 'badge' || r.body !== '') return null
  const detail = r.detail
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return null
  const d = detail as Record<string, unknown>
  if (d.kind !== 'badge') return null
  if (!isBoundedInt(d.unread, MAX_BADGE_COUNT)) return null
  if (!isBoundedInt(d.waiting, MAX_BADGE_COUNT)) return null
  return { unread: d.unread, waiting: d.waiting, revision: page.revision }
}

function defaultBridge(): BadgeIpcBridge | null {
  if (typeof window === 'undefined') return null
  return (window as { ipc?: BadgeIpcBridge }).ipc ?? null
}

/**
 * Opens a read-only `tail` badge watch for one local workspace and returns a
 * release function that stops watching and resets the window badge to zero.
 */
export function observeWindowBadge(
  client: BadgeWatchClient,
  workspaceId: string,
  bridge: BadgeIpcBridge | null = defaultBridge()
): () => void {
  let stopped = false
  let lastSent: WindowBadgePayload | null = null

  function write(badge: WindowBadgePayload): void {
    if (
      lastSent !== null &&
      lastSent.unread === badge.unread &&
      lastSent.waiting === badge.waiting
    ) {
      return
    }
    if (!bridge?.invoke) return
    const next = { unread: badge.unread, waiting: badge.waiting }
    lastSent = next
    void bridge.invoke(NEXT_BADGE_INVOKE_CHANNEL, next).then(
      (res) => {
        if (res && typeof res === 'object' && (res as { ok?: unknown }).ok === false) {
          if (!stopped && lastSent === next) lastSent = null
        }
      },
      () => {
        // Fail closed when Next preload blocks `app.setWindowBadge` (no retry loop).
        if (!stopped && lastSent === next) lastSent = null
      }
    )
  }

  write(ZERO_BADGE)
  // Ordering is enforced by the SDK watch `seq` and handle lifecycle (`stopped`);
  // never drop pages by comparing `revision`, so in-place reopens and u32 wraparound apply.
  const unsubscribe = client.watch(
    { kind: 'badge', workspaceId },
    1,
    (page) => {
      if (stopped) return
      const snapshot = parseBadgePage(page)
      if (!snapshot) {
        write(ZERO_BADGE)
        return
      }
      write({ unread: snapshot.unread, waiting: snapshot.waiting })
    },
    () => {
      if (stopped) return
      write(ZERO_BADGE)
    }
  )

  return () => {
    if (stopped) return
    stopped = true
    unsubscribe()
    write(ZERO_BADGE)
  }
}

export const WATCH_CLOSE_RETRY_DELAYS_MS = [100, 400] as const

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('aborted'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Retries idempotent `watch/close` on `busy`/`unconfirmed` without kicking the window. */
export async function closeWatchWithRetry(
  send: () => Promise<unknown>,
  signal: AbortSignal,
  isPortClosed: (error: unknown) => boolean,
  onFatal: (error: unknown) => void,
  onExhausted: (code: 'busy' | 'unconfirmed', attempts: number) => void,
  sleep: (ms: number, signal: AbortSignal) => Promise<void> = sleepAbortable
): Promise<void> {
  for (let attempt = 0; attempt <= WATCH_CLOSE_RETRY_DELAYS_MS.length; attempt += 1) {
    if (signal.aborted) return
    try {
      await send()
      return
    } catch (error) {
      if (signal.aborted) return
      if (isPortClosed(error)) return onFatal(error)
      const code = (error instanceof Error ? error.message : String(error)).trim().toLowerCase()
      if (code === 'closed' || code === 'stale') return
      if (code !== 'busy' && code !== 'unconfirmed') return onFatal(error)
      const delay = WATCH_CLOSE_RETRY_DELAYS_MS[attempt]
      if (delay === undefined) return onExhausted(code, attempt + 1)
      try {
        await sleep(delay, signal)
      } catch {
        return
      }
    }
  }
}
