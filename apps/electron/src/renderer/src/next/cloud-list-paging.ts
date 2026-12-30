/**
 * Pure bounded-page state helpers for Cloud workspace and session lists.
 *
 * Matches the Rust `nextCloud` bidirectional single-use edge-cursor contract
 * (`cloud.rs` `PageEdges` and `cloud_open.rs` `CursorEdges`):
 * - replaces `items` on every page (never `[...prev, ...items]`),
 * - consumes both edge cursors before any `prev`/`next` request so no stale or
 *   replayed cursor can ever be reused,
 * - caps single-page size and rejects duplicate/overlapping rows across
 *   adjacent pages, and
 * - clears continuation edges on error, truncation, or stalled responses.
 */

export interface BoundedListPage<T> {
  readonly items: readonly T[]
  readonly pageNumber: number
  readonly previousCursor: string | null
  readonly nextCursor: string | null
  readonly truncated: boolean
  readonly stalled: boolean
}

export interface BoundedListCursorEdges {
  readonly previousCursor: string | null
  readonly nextCursor: string | null
}

export function emptyBoundedListPage<T>(): BoundedListPage<T> {
  return {
    items: [],
    pageNumber: 0,
    previousCursor: null,
    nextCursor: null,
    truncated: false,
    stalled: false
  }
}

export function consumePageCursor<T>(
  current: BoundedListPage<T>,
  direction: 'prev' | 'next'
): {
  page: BoundedListPage<T>
  cursor: string | null
} {
  const cursor = direction === 'prev' ? current.previousCursor : current.nextCursor
  if (!cursor) {
    return { page: current, cursor: null }
  }
  // Every server read replaces BOTH `previous` and `next` edge slots atomically.
  return {
    page: {
      ...current,
      previousCursor: null,
      nextCursor: null
    },
    cursor
  }
}

function normalizeCursor(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function applyBoundedListPage<T>(
  current: BoundedListPage<T>,
  mode: 'first' | 'prev' | 'next',
  requestedCursor: string | null,
  pageItems: readonly T[],
  cursors: BoundedListCursorEdges,
  maxItems: number,
  getKey?: (item: T) => string
): BoundedListPage<T> {
  const cap = Number.isInteger(maxItems) && maxItems > 0 ? maxItems : 1
  const truncated = pageItems.length > cap
  const sliced = truncated ? pageItems.slice(0, cap) : pageItems

  let hasDuplicate = false
  let hasOverlap = false
  const items: T[] = []
  if (getKey) {
    const seen = new Set<string>()
    const prevKeys = mode === 'prev' || mode === 'next' ? new Set(current.items.map(getKey)) : null
    for (const entry of sliced) {
      const key = getKey(entry)
      if (seen.has(key)) {
        hasDuplicate = true
        continue
      }
      if (prevKeys?.has(key)) {
        hasOverlap = true
      }
      seen.add(key)
      items.push(entry)
    }
  } else {
    items.push(...sliced)
  }

  const rawPrev = normalizeCursor(cursors.previousCursor)
  const rawNext = normalizeCursor(cursors.nextCursor)
  const identicalEdges = rawPrev !== null && rawPrev === rawNext
  const repeatedRequested =
    requestedCursor !== null &&
    ((mode === 'next' && rawNext !== null && rawNext === requestedCursor) ||
      (mode === 'prev' && rawPrev !== null && rawPrev === requestedCursor))
  const emptyEdgeStall =
    ((mode === 'first' || mode === 'next') && items.length === 0 && rawNext !== null) ||
    (mode === 'prev' && items.length === 0 && rawPrev !== null)

  const stalled =
    identicalEdges || repeatedRequested || emptyEdgeStall || hasDuplicate || hasOverlap
  const clearEdges = truncated || stalled
  const previousCursor = clearEdges ? null : mode === 'first' ? null : rawPrev
  const nextCursor = clearEdges ? null : rawNext
  const pageNumber =
    mode === 'first'
      ? 1
      : mode === 'prev'
        ? rawPrev === null
          ? 1
          : Math.max(1, current.pageNumber - 1)
        : current.pageNumber > 0
          ? current.pageNumber + 1
          : 1

  return {
    items,
    pageNumber,
    previousCursor,
    nextCursor,
    truncated,
    stalled
  }
}

export function invalidateBoundedListCursors<T>(current: BoundedListPage<T>): BoundedListPage<T> {
  if (current.previousCursor === null && current.nextCursor === null) return current
  return {
    ...current,
    previousCursor: null,
    nextCursor: null
  }
}

export function canLoadPreviousBoundedListPage<T>(current: BoundedListPage<T>): boolean {
  return current.previousCursor !== null
}

export function canLoadNextBoundedListPage<T>(current: BoundedListPage<T>): boolean {
  return current.nextCursor !== null
}

export function canResetBoundedListPage<T>(current: BoundedListPage<T>): boolean {
  return current.pageNumber > 1 || current.previousCursor !== null
}

export interface HistoryPageSnapshot {
  readonly historyId: string
  readonly revision: number
  readonly before: string | null
  readonly after: string | null
}

/**
 * Validates a synchronous `before`/`after` history step against ref-backed
 * observation state so double-clicks cannot trigger Rust `Error::Busy` and
 * stale closures cannot replay an older revision or cursor.
 */
export function validateHistoryStep(
  active: HistoryPageSnapshot | null,
  at: { before: string } | { after: string },
  loading: boolean
): { expectedHistoryId: string; expectedRevision: number } | 'busy' | 'stale' {
  if (loading) return 'busy'
  if (
    !active ||
    !active.historyId ||
    !Number.isSafeInteger(active.revision) ||
    active.revision < 0
  ) {
    return 'stale'
  }
  const before = normalizeCursor(active.before)
  const after = normalizeCursor(active.after)
  if (before !== null && before === after) return 'stale'
  const requested = 'before' in at ? normalizeCursor(at.before) : normalizeCursor(at.after)
  const matches =
    'before' in at ? before !== null && before === requested : after !== null && after === requested
  if (!matches) return 'stale'
  return { expectedHistoryId: active.historyId, expectedRevision: active.revision }
}
