import type { Page } from './client'
import { errorMessage } from './helpers'
import { isPermissionError } from './send-mode'

export const NEAR_BOTTOM_THRESHOLD_PX = 56
export const MAX_HISTORY_CATCH_UP_ATTEMPTS = 8

export type ListPageStepResult = {
  readonly page: Page
  readonly detached: boolean
  readonly stalled: boolean
  readonly emptyContinuation: boolean
}

export type ListPageErrorResult = {
  readonly resetToLive: boolean
  readonly error: string | null
}

export type HistoryPageStepResult =
  | {
      readonly ok: true
      readonly pages: Page[]
      readonly detached: boolean
      readonly emptyContinuation: boolean
    }
  | {
      readonly ok: false
      readonly error: 'gap'
    }

export type HistoryErrorResult = {
  readonly pages: Page[]
  readonly clearCursors: boolean
  readonly detached: boolean
  readonly error: string
}

export function isStaleOrGapError(err: unknown): boolean {
  const code = errorMessage(err).trim().toLowerCase()
  return code === 'stale' || code === 'gap'
}

export function isCatchingUpError(err: unknown): boolean {
  return errorMessage(err).trim() === 'catchingUp'
}

export function applyListPageStep(
  current: Page,
  nextPage: Page,
  direction: 'prev' | 'next',
  requestedCursor: string
): ListPageStepResult {
  const nextEdge = direction === 'next' ? nextPage.before : nextPage.after
  if (nextEdge === requestedCursor) {
    return {
      page: {
        ...current,
        ...(direction === 'next' ? { before: null } : { after: null })
      },
      detached: true,
      stalled: true,
      emptyContinuation: false
    }
  }
  const emptyContinuation = nextPage.items.length === 0 && nextEdge !== null
  return {
    page: nextPage,
    detached: nextPage.after !== null || emptyContinuation,
    stalled: false,
    emptyContinuation
  }
}

export function applyListPageError(err: unknown): ListPageErrorResult {
  if (isStaleOrGapError(err)) {
    return { resetToLive: true, error: null }
  }
  return { resetToLive: false, error: errorMessage(err) }
}

function mergePartial(a: Page['coverage'], b: Page['coverage']): Page['coverage'] {
  return a === 'partial' || b === 'partial' ? 'partial' : 'complete'
}

export function applyHistoryPageStep(
  pages: readonly Page[],
  nextPage: Page,
  older: boolean,
  requestedCursor: string,
  maxWindowPages: number
): HistoryPageStepResult {
  const nextEdge = older ? nextPage.before : nextPage.after
  if (nextEdge === requestedCursor) {
    return { ok: false, error: 'gap' }
  }
  // An old page cannot own a cursor issued for another revision, even
  // when a scan found no visible rows. Reopen once at the reading position.
  if (pages.some((page) => page.revision !== nextPage.revision)) {
    return { ok: false, error: 'gap' }
  }
  if (nextPage.items.length === 0) {
    const updated = pages.map((page, index) => {
      const isSteppedEdge = older ? index === 0 : index === pages.length - 1
      if (!isSteppedEdge) return page
      return {
        ...page,
        ...(older ? { before: nextEdge } : { after: nextEdge }),
        coverage: mergePartial(page.coverage, nextPage.coverage)
      }
    })
    return {
      ok: true,
      pages: updated.length ? updated : [nextPage],
      detached: older || nextEdge !== null,
      emptyContinuation: true
    }
  }
  const cap = Number.isInteger(maxWindowPages) && maxWindowPages > 0 ? maxWindowPages : 1
  const next = older ? [nextPage, ...pages].slice(0, cap) : [...pages, nextPage].slice(-cap)
  return {
    ok: true,
    pages: next,
    detached: older ? true : nextPage.after !== null,
    emptyContinuation: false
  }
}

export async function readHistoryStep(
  pages: readonly Page[],
  older: boolean,
  cursor: string,
  maxPages: number,
  anchor: string | undefined,
  current: () => boolean,
  read: (position: { before: string } | { after: string } | { anchor: string }) => Promise<Page>
): Promise<HistoryPageStepResult> {
  const position = older ? { before: cursor } : { after: cursor }
  for (let attempt = 0; attempt < MAX_HISTORY_CATCH_UP_ATTEMPTS; attempt += 1) {
    if (!current()) {
      return { ok: false, error: 'gap' }
    }
    try {
      const page = await read(position)
      const result = applyHistoryPageStep(pages, page, older, cursor, maxPages)
      if (result.ok) return result
      break
    } catch (err) {
      if (isCatchingUpError(err)) {
        if (attempt + 1 < MAX_HISTORY_CATCH_UP_ATTEMPTS) continue
        throw err
      }
      if (!isStaleOrGapError(err)) throw err
      break
    }
  }
  if (!current() || !anchor || !pages.some((p) => p.items.some((row) => row.id === anchor))) {
    return { ok: false, error: 'gap' }
  }
  // This is an independent bounded point read, never a replay of the expired seek.
  let reopened: Page
  try {
    reopened = await read({ anchor })
  } catch (err) {
    if (isPermissionError(err)) throw err
    // The failed re-open must not make the cancelled seek reusable.
    return { ok: false, error: 'gap' }
  }
  if (!reopened.items.some((row) => row.id === anchor)) return { ok: false, error: 'gap' }
  return { ok: true, pages: [reopened], detached: true, emptyContinuation: false }
}

export function clearHistoryCursorsOnError(
  pages: readonly Page[],
  err: unknown
): HistoryErrorResult {
  const error = errorMessage(err)
  if (isPermissionError(err)) {
    return { pages: [], clearCursors: true, detached: true, error }
  }
  if (!isStaleOrGapError(err)) {
    return {
      pages: [...pages],
      clearCursors: false,
      detached: true,
      error
    }
  }
  return {
    pages: pages.map((page) =>
      page.before === null && page.after === null ? page : { ...page, before: null, after: null }
    ),
    clearCursors: true,
    detached: true,
    error
  }
}

export function hasPartialCoverage(pages: readonly Page[]): boolean {
  return pages.some((page) => page.coverage === 'partial')
}

export function isNearBottom(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
  threshold = NEAR_BOTTOM_THRESHOLD_PX
): boolean {
  return scrollHeight - scrollTop - clientHeight < threshold
}

export function shouldEnableBackToLatest(
  isDetached: boolean,
  hasNewer: boolean,
  isScrolledUp: boolean,
  connected: boolean
): boolean {
  return connected && (isDetached || hasNewer || isScrolledUp)
}
