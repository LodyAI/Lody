import { parseSessionLink } from '@lody/shared/session-link'

declare const __LODY_NEXT_BUILD__: boolean
declare const __LODY_NEXT_CLOUD_BUILD__: boolean

/** Matches Rust `list.rs` / `organize.rs` identifier limit. */
export const MAX_NEXT_TARGET_ID_BYTES = 128

export type NextSessionTarget = {
  workspaceId: string | null
  sessionId: string
}

export type DeepLinkMode = {
  next: boolean
  nextCloud: boolean
}

export type DeepLinkDispatchOutcome = 'raw' | 'next' | 'ignored'

export type PreparedDeepLink =
  | { kind: 'raw'; url: string }
  | { kind: 'next'; target: NextSessionTarget }
  | { kind: 'ignored' }

export function getDeepLinkMode(): DeepLinkMode {
  const next = typeof __LODY_NEXT_BUILD__ !== 'undefined' && __LODY_NEXT_BUILD__ === true
  const nextCloud =
    next && typeof __LODY_NEXT_CLOUD_BUILD__ !== 'undefined' && __LODY_NEXT_CLOUD_BUILD__ === true
  return { next, nextCloud }
}

/**
 * Strictly parses a root session deep link for local Desktop Next.
 * Accepts only `SESSION_LINK_SCHEMES://session/<id>[?workspace=<id>]` (never legacy
 * `session://`, `tab`, credentials, ports, fragments, percent encoding, empty `&`,
 * or extra params). IDs are bounded to `MAX_NEXT_TARGET_ID_BYTES` ASCII chars.
 * `workspaceId: null` means the link omitted `workspace` (never inferred here).
 */
export function parseNextSessionTarget(raw: string): NextSessionTarget | null {
  if (typeof raw !== 'string' || !raw) return null
  if (raw.toLowerCase().startsWith('session://')) return null
  const parsed = parseSessionLink(raw)
  if (!parsed || parsed.tabSessionId !== undefined) return null
  if (parsed.sessionId.length > MAX_NEXT_TARGET_ID_BYTES) return null
  if (parsed.workspaceId !== undefined && parsed.workspaceId.length > MAX_NEXT_TARGET_ID_BYTES) {
    return null
  }
  // Require the exact canonical single query parameter when `?` is present
  // (rejects `?`, `?&`, `?workspace=`, trailing `&`, `&&`, and extra keys).
  const queryStart = raw.indexOf('?')
  if (
    queryStart >= 0 &&
    (parsed.workspaceId === undefined ||
      raw.slice(queryStart + 1) !== `workspace=${parsed.workspaceId}`)
  ) {
    return null
  }
  return {
    workspaceId: parsed.workspaceId ?? null,
    sessionId: parsed.sessionId
  }
}

export function nextSessionTargetKey(target: NextSessionTarget): string {
  return `${target.workspaceId ?? ''}\0${target.sessionId}`
}

/** Parse and classify once so callers can gate queueing, dedupe, and sending together. */
export function prepareDeepLinkDispatch(
  rawUrl: string,
  mode: DeepLinkMode = getDeepLinkMode()
): PreparedDeepLink {
  if (!mode.next) return { kind: 'raw', url: rawUrl }
  if (mode.nextCloud) return { kind: 'ignored' }
  const target = parseNextSessionTarget(rawUrl)
  return target ? { kind: 'next', target } : { kind: 'ignored' }
}

/**
 * Sends a previously prepared deep link over its safe channel.
 * Normal builds emit raw `app.deepLink`; Next builds never emit raw URLs.
 */
export function sendPreparedDeepLink(
  sender: { send: (channel: string, payload: unknown) => void },
  prepared: PreparedDeepLink
): DeepLinkDispatchOutcome {
  if (prepared.kind === 'raw') {
    sender.send('app.deepLink', prepared.url)
    return 'raw'
  }
  if (prepared.kind === 'next') {
    sender.send('app.nextSessionTarget', prepared.target)
    return 'next'
  }
  return 'ignored'
}

export function dispatchDeepLinkToRenderer(
  sender: { send: (channel: string, payload: unknown) => void },
  rawUrl: string,
  mode: DeepLinkMode = getDeepLinkMode()
): DeepLinkDispatchOutcome {
  return sendPreparedDeepLink(sender, prepareDeepLinkDispatch(rawUrl, mode))
}
