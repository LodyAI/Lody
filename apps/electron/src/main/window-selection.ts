export type ConversationWindowCandidate<W> = {
  window: W
  destroyed: boolean
  visible: boolean
  minimized: boolean
  isMain: boolean
  lastFocusedSeq: number
  workspaceSlug?: string | null
}

/**
 * Extracts the active workspace slug from a desktop renderer URL (hash routing
 * on packaged `file:` and devbar entries, or pathname routing on the dev server).
 */
export function extractRendererWorkspaceSlug(rawUrl: string): string | null {
  if (!rawUrl || !URL.canParse(rawUrl)) return null
  try {
    const parsed = new URL(rawUrl)
    const routerPath = parsed.hash.startsWith('#/')
      ? parsed.hash.slice(1).split(/[?#]/)[0]
      : !parsed.pathname.endsWith('.html') && parsed.pathname.startsWith('/')
        ? parsed.pathname
        : ''
    if (!routerPath || !routerPath.startsWith('/')) return null
    const segment = routerPath.split('/')[1]
    if (!segment) return null
    return decodeURIComponent(segment)
  } catch {
    return null
  }
}

function pickMostRecent<W>(candidates: readonly ConversationWindowCandidate<W>[]): W | null {
  if (candidates.length === 0) return null
  let best = candidates[0]!
  for (let i = 1; i < candidates.length; i += 1) {
    const next = candidates[i]!
    if (next.lastFocusedSeq !== best.lastFocusedSeq) {
      if (next.lastFocusedSeq > best.lastFocusedSeq) best = next
      continue
    }
    if (next.isMain && !best.isMain) best = next
  }
  return best.window
}

/**
 * Picks an existing conversation window to reuse for notifications, deep links,
 * and app activation. Visible, non-minimized windows always beat hidden or
 * minimized ones so a closed (hidden on macOS) primary window is never popped
 * up on the active Space while another conversation window is already open.
 */
export function selectConversationWindow<W>(
  candidates: readonly ConversationWindowCandidate<W>[],
  options?: { workspaceSlug?: string | null }
): W | null {
  const alive = candidates.filter((candidate) => !candidate.destroyed)
  if (alive.length === 0) return null

  const normalizedSlug = options?.workspaceSlug?.trim() || null
  const visible = alive.filter((candidate) => candidate.visible && !candidate.minimized)
  if (visible.length > 0) {
    if (normalizedSlug) {
      const matchingVisible = visible.filter(
        (candidate) => candidate.workspaceSlug === normalizedSlug
      )
      if (matchingVisible.length > 0) return pickMostRecent(matchingVisible)
    }
    return pickMostRecent(visible)
  }

  if (normalizedSlug) {
    const matchingAlive = alive.filter((candidate) => candidate.workspaceSlug === normalizedSlug)
    if (matchingAlive.length > 0) {
      const mainMatch = matchingAlive.find((candidate) => candidate.isMain)
      return mainMatch ? mainMatch.window : pickMostRecent(matchingAlive)
    }
  }

  const mainAlive = alive.find((candidate) => candidate.isMain)
  return mainAlive ? mainAlive.window : pickMostRecent(alive)
}
