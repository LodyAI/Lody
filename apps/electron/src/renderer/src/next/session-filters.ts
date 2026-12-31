import type { Query } from './client'
import type { SessionGroup, SessionSort } from './helpers'

export interface SessionListFilterState {
  readonly search: string
  readonly archived: boolean
  readonly sort: SessionSort
  readonly group: SessionGroup
  readonly statusFilter: string
  readonly projectId: string | null
  readonly unreadOnly?: boolean
}

export function normalizeProjectFilter(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** Builds the server-side Rust sessions query; all filtering executes in Rust. */
export function buildSessionsQuery(workspaceId: string, state: SessionListFilterState): Query {
  const projectId = normalizeProjectFilter(state.projectId)
  // Rust fixes archived sessions to status "archived", so ignore status filters when archived.
  const status = state.archived ? '' : state.statusFilter.trim()
  const unreadOnly = state.unreadOnly === true
  return {
    kind: 'sessions',
    workspaceId,
    filter: {
      search: state.search.trim(),
      archived: state.archived,
      ...(status ? { status } : {}),
      ...(projectId ? { projectId } : {}),
      ...(unreadOnly ? { unreadOnly: true } : {})
    },
    sort: state.sort,
    group: state.group
  }
}

export function hasActiveSessionFilters(
  state: Pick<
    SessionListFilterState,
    'search' | 'archived' | 'statusFilter' | 'projectId' | 'unreadOnly'
  >
): boolean {
  return Boolean(
    state.search.trim() ||
    state.archived ||
    (!state.archived && state.statusFilter.trim()) ||
    normalizeProjectFilter(state.projectId) ||
    state.unreadOnly === true
  )
}

export function resetFiltersForNewSession(state: SessionListFilterState): SessionListFilterState {
  const { unreadOnly: _unreadOnly, ...rest } = state
  return {
    ...rest,
    search: '',
    archived: false,
    statusFilter: '',
    projectId: null
  }
}

/** Guards sidebar keyboard shortcuts against IME composition, modifiers, selects, and editors. */
export function shouldIgnoreSidebarKey(
  key: string,
  flags: { composing?: boolean; keyCode?: number; modifier?: boolean; blocked?: boolean }
): boolean {
  if (flags.composing || flags.keyCode === 229) return true
  if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Enter') {
    return Boolean(flags.modifier || flags.blocked)
  }
  return key === 'Escape' && Boolean(flags.modifier)
}
