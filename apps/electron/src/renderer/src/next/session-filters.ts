import type { Query } from './client'
import type { SessionGroup, SessionSort } from './helpers'

export interface SessionListFilterState {
  readonly search: string
  readonly archived: boolean
  readonly sort: SessionSort
  readonly group: SessionGroup
  readonly statusFilter: string
  readonly projectId: string | null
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
  return {
    kind: 'sessions',
    workspaceId,
    filter: {
      search: state.search.trim(),
      archived: state.archived,
      ...(status ? { status } : {}),
      ...(projectId ? { projectId } : {})
    },
    sort: state.sort,
    group: state.group
  }
}

export function hasActiveSessionFilters(
  state: Pick<SessionListFilterState, 'search' | 'archived' | 'statusFilter' | 'projectId'>
): boolean {
  return Boolean(
    state.search.trim() ||
    state.archived ||
    (!state.archived && state.statusFilter.trim()) ||
    normalizeProjectFilter(state.projectId)
  )
}

export function resetFiltersForNewSession(state: SessionListFilterState): SessionListFilterState {
  return {
    ...state,
    search: '',
    archived: false,
    statusFilter: '',
    projectId: null
  }
}
