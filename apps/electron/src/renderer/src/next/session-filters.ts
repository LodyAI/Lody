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

export const GLOBAL_SEARCH_MODAL_SELECTOR =
  'dialog[open], [data-testid="next-workspace-tool"], [role="dialog"][data-state="open"], ' +
  '[role="alertdialog"][data-state="open"], [aria-modal="true"]:not([data-state="closed"]):not([data-closed])'

export const GLOBAL_SEARCH_BLOCK_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable=""]',
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  '[role="textbox"]',
  '[role="combobox"]',
  '[role="searchbox"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[aria-modal="true"]',
  'dialog[open]',
  '[data-testid="next-workspace-tool"]',
  '.nx-tool-panel',
  '[data-testid="next-terminal-canvas"]',
  '.xterm',
  '.cm-editor',
  '.monaco-editor'
].join(', ')

type ShortcutTargetLike = {
  isContentEditable?: boolean
  closest?: (selector: string) => unknown
}

export function isGlobalSearchTargetBlocked(
  target: EventTarget | ShortcutTargetLike | null
): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as ShortcutTargetLike
  if (el.isContentEditable === true) return true
  return typeof el.closest === 'function' && el.closest(GLOBAL_SEARCH_BLOCK_SELECTOR) !== null
}

/**
 * Resolves global search shortcuts (`Cmd/Ctrl+K` or `/`) without stealing keys from
 * IME composition, terminal control chords, dialogs, code editors, or tool panel inputs.
 */
export function resolveGlobalSearchShortcut(
  key: string,
  flags: {
    defaultPrevented?: boolean
    composing?: boolean
    keyCode?: number
    metaKey?: boolean
    ctrlKey?: boolean
    altKey?: boolean
    shiftKey?: boolean
    blocked?: boolean
    hasOpenModal?: boolean
  }
): 'focus-select' | 'focus' | null {
  if (
    flags.defaultPrevented ||
    flags.composing ||
    flags.keyCode === 229 ||
    flags.blocked ||
    flags.hasOpenModal
  ) {
    return null
  }
  const hasPrimary = Boolean(flags.metaKey || flags.ctrlKey)
  if (hasPrimary && !flags.altKey && !flags.shiftKey && key.toLowerCase() === 'k') {
    return 'focus-select'
  }
  if (!hasPrimary && !flags.altKey && key === '/') {
    return 'focus'
  }
  return null
}
