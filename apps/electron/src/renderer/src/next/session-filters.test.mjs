import assert from 'node:assert/strict'
import test from 'node:test'
import {
  GLOBAL_SEARCH_BLOCK_SELECTOR,
  buildSessionsQuery,
  hasActiveSessionFilters,
  isGlobalSearchTargetBlocked,
  normalizeProjectFilter,
  resetFiltersForNewSession,
  resolveGlobalSearchShortcut,
  shouldIgnoreSidebarKey
} from './session-filters.ts'

test('buildSessionsQuery includes normalized projectId, waiting_permission, and drops status when archived', () => {
  assert.deepEqual(
    buildSessionsQuery('ws-local', {
      search: '  roadmap  ',
      archived: false,
      sort: 'created',
      group: 'project',
      statusFilter: 'waiting_permission',
      projectId: '  proj-1  '
    }),
    {
      kind: 'sessions',
      workspaceId: 'ws-local',
      filter: {
        search: 'roadmap',
        archived: false,
        status: 'waiting_permission',
        projectId: 'proj-1'
      },
      sort: 'created',
      group: 'project'
    }
  )

  // Archived sessions have fixed status "archived" in Rust; status filter must be omitted while keeping projectId/search/unreadOnly.
  assert.deepEqual(
    buildSessionsQuery('ws-local', {
      search: 'roadmap',
      archived: true,
      sort: 'created',
      group: 'project',
      statusFilter: 'waiting_permission',
      projectId: 'proj-1',
      unreadOnly: true
    }),
    {
      kind: 'sessions',
      workspaceId: 'ws-local',
      filter: {
        search: 'roadmap',
        archived: true,
        projectId: 'proj-1',
        unreadOnly: true
      },
      sort: 'created',
      group: 'project'
    }
  )

  // Unread-only true is emitted on non-archived queries; false/omitted stays omitted on wire.
  assert.deepEqual(
    buildSessionsQuery('ws-local', {
      search: '',
      archived: false,
      sort: 'updated',
      group: 'none',
      statusFilter: '',
      projectId: null,
      unreadOnly: true
    }).filter,
    {
      search: '',
      archived: false,
      unreadOnly: true
    }
  )
  const omittedFalse = buildSessionsQuery('ws-local', {
    search: '',
    archived: false,
    sort: 'updated',
    group: 'none',
    statusFilter: '',
    projectId: null,
    unreadOnly: false
  })
  assert.equal('unreadOnly' in omittedFalse.filter, false)

  // Blank or null projectId is omitted cleanly so Rust returns all projects.
  assert.deepEqual(
    buildSessionsQuery('ws-local', {
      search: '',
      archived: false,
      sort: 'updated',
      group: 'none',
      statusFilter: '',
      projectId: '   '
    }),
    {
      kind: 'sessions',
      workspaceId: 'ws-local',
      filter: {
        search: '',
        archived: false
      },
      sort: 'updated',
      group: 'none'
    }
  )
  assert.equal(normalizeProjectFilter(null), null)
  assert.equal(normalizeProjectFilter(''), null)
  assert.equal(normalizeProjectFilter(' proj-a '), 'proj-a')
})

test('hasActiveSessionFilters detects projectId and resetFiltersForNewSession clears it while preserving sort/group', () => {
  const base = {
    search: '',
    archived: false,
    sort: 'title',
    group: 'status',
    statusFilter: '',
    projectId: null
  }
  assert.equal(hasActiveSessionFilters(base), false)
  assert.equal(hasActiveSessionFilters({ ...base, projectId: 'proj-2' }), true)
  assert.equal(hasActiveSessionFilters({ ...base, projectId: '   ' }), false)
  assert.equal(hasActiveSessionFilters({ ...base, unreadOnly: false }), false)
  assert.equal(hasActiveSessionFilters({ ...base, unreadOnly: true }), true)

  const filtered = {
    search: 'bug',
    archived: true,
    sort: 'title',
    group: 'status',
    statusFilter: 'error',
    projectId: 'proj-2',
    unreadOnly: true
  }
  const reset = resetFiltersForNewSession(filtered)
  assert.deepEqual(reset, {
    search: '',
    archived: false,
    sort: 'title',
    group: 'status',
    statusFilter: '',
    projectId: null
  })
  assert.equal('unreadOnly' in reset, false)
})

test('shouldIgnoreSidebarKey skips IME composition, modifiers, and blocked targets', () => {
  assert.equal(shouldIgnoreSidebarKey('ArrowDown', {}), false)
  assert.equal(shouldIgnoreSidebarKey('ArrowUp', {}), false)
  assert.equal(shouldIgnoreSidebarKey('Enter', {}), false)
  assert.equal(shouldIgnoreSidebarKey('Escape', {}), false)

  for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Escape']) {
    assert.equal(shouldIgnoreSidebarKey(key, { composing: true }), true)
    assert.equal(shouldIgnoreSidebarKey(key, { keyCode: 229 }), true)
    assert.equal(shouldIgnoreSidebarKey(key, { modifier: true }), true)
  }

  for (const key of ['ArrowDown', 'ArrowUp', 'Enter']) {
    assert.equal(shouldIgnoreSidebarKey(key, { blocked: true }), true)
  }
  assert.equal(shouldIgnoreSidebarKey('Escape', { blocked: true }), false)
})

test('resolveGlobalSearchShortcut and target guard avoid stealing IME, dialog, editor, terminal, and tool keys', () => {
  assert.equal(resolveGlobalSearchShortcut('k', { ctrlKey: true }), 'focus-select')
  assert.equal(resolveGlobalSearchShortcut('K', { metaKey: true }), 'focus-select')
  assert.equal(resolveGlobalSearchShortcut('/', {}), 'focus')

  // Chords with extra modifiers never trigger search.
  assert.equal(resolveGlobalSearchShortcut('k', { ctrlKey: true, shiftKey: true }), null)
  assert.equal(resolveGlobalSearchShortcut('k', { metaKey: true, altKey: true }), null)
  assert.equal(resolveGlobalSearchShortcut('/', { ctrlKey: true }), null)
  assert.equal(resolveGlobalSearchShortcut('/', { altKey: true }), null)

  // IME, already-handled events, blocked targets, and open modals suppress both shortcuts.
  for (const blockedFlags of [
    { defaultPrevented: true },
    { composing: true },
    { keyCode: 229 },
    { blocked: true },
    { hasOpenModal: true }
  ]) {
    assert.equal(resolveGlobalSearchShortcut('k', { ctrlKey: true, ...blockedFlags }), null)
    assert.equal(resolveGlobalSearchShortcut('/', blockedFlags), null)
  }

  // Target checks cover editable nodes, code editors, terminals, dialogs, and tool panels.
  assert.equal(isGlobalSearchTargetBlocked(null), false)
  assert.equal(isGlobalSearchTargetBlocked({ isContentEditable: true }), true)
  let seenSelector = ''
  assert.equal(
    isGlobalSearchTargetBlocked({
      closest: (selector) => {
        seenSelector = selector
        return selector.includes('.xterm') ? {} : null
      }
    }),
    true
  )
  assert.equal(seenSelector, GLOBAL_SEARCH_BLOCK_SELECTOR)
  for (const token of [
    'input',
    'textarea',
    'select',
    '[role="dialog"]',
    'dialog[open]',
    '[data-testid="next-workspace-tool"]',
    '.nx-tool-panel',
    '[data-testid="next-terminal-canvas"]',
    '.xterm',
    '.cm-editor',
    '.monaco-editor'
  ]) {
    assert.ok(GLOBAL_SEARCH_BLOCK_SELECTOR.includes(token), `missing guard selector ${token}`)
  }
})
