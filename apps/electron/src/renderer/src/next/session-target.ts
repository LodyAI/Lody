/**
 * Restricted Desktop Next deep-link / window-target consumer for one already
 * authorized local (`lw_`) workspace.
 *
 * Renderer selection only narrows which session to request; Rust still
 * authorizes every read and write against the current local window principal.
 */

export const NEXT_SESSION_TARGET_CHANNEL = 'app.nextSessionTarget'

const TARGET_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/
const LOCAL_WORKSPACE_PREFIX = 'lw_'

function isValidTargetId(value: unknown): value is string {
  return typeof value === 'string' && TARGET_ID_PATTERN.test(value)
}

function isLocalWorkspaceId(value: unknown): value is string {
  return (
    isValidTargetId(value) &&
    value.startsWith(LOCAL_WORKSPACE_PREFIX) &&
    value.length > LOCAL_WORKSPACE_PREFIX.length
  )
}

function parseSessionTarget(raw: unknown, authorizedWorkspaceId: string): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const proto = Object.getPrototypeOf(raw)
  if (proto !== Object.prototype && proto !== null) return null
  if (Reflect.ownKeys(raw).length !== 2) return null
  if (
    !Object.prototype.hasOwnProperty.call(raw, 'workspaceId') ||
    !Object.prototype.hasOwnProperty.call(raw, 'sessionId')
  ) {
    return null
  }
  const record = raw as { workspaceId: unknown; sessionId: unknown }
  if (record.workspaceId !== null && record.workspaceId !== authorizedWorkspaceId) {
    return null
  }
  if (!isValidTargetId(record.sessionId)) return null
  return record.sessionId
}

/**
 * Subscribes to `window.ipc.on('app.nextSessionTarget', ...)` only after local
 * handshake succeeds for an authorized `lw_` workspace. Fails closed if the
 * workspace ID is invalid, preload omits the bridge, or preload blocks the channel.
 */
export function subscribeSessionTarget(
  workspaceId: string,
  onSession: (id: string) => void
): () => void {
  if (!isLocalWorkspaceId(workspaceId) || typeof onSession !== 'function') {
    return () => {}
  }
  const ipc = typeof window === 'undefined' ? undefined : window.ipc
  if (!ipc || typeof ipc.on !== 'function') {
    return () => {}
  }

  let active = true
  let stop: (() => void) | undefined
  const unsubscribe = () => {
    if (!active) return
    active = false
    const cleanup = stop
    stop = undefined
    cleanup?.()
  }

  try {
    const rawStop = ipc.on(NEXT_SESSION_TARGET_CHANNEL, (raw: unknown) => {
      if (!active) return
      const sessionId = parseSessionTarget(raw, workspaceId)
      if (sessionId !== null) onSession(sessionId)
    })
    if (typeof rawStop === 'function') {
      if (active) {
        stop = rawStop
      } else {
        rawStop()
      }
    }
  } catch {
    active = false
    return () => {}
  }

  return unsubscribe
}
