import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildSessionsQuery,
  hasActiveSessionFilters,
  normalizeProjectFilter,
  resetFiltersForNewSession,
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

  // Archived sessions have fixed status "archived" in Rust; status filter must be omitted while keeping projectId/search.
  assert.deepEqual(
    buildSessionsQuery('ws-local', {
      search: 'roadmap',
      archived: true,
      sort: 'created',
      group: 'project',
      statusFilter: 'waiting_permission',
      projectId: 'proj-1'
    }),
    {
      kind: 'sessions',
      workspaceId: 'ws-local',
      filter: {
        search: 'roadmap',
        archived: true,
        projectId: 'proj-1'
      },
      sort: 'created',
      group: 'project'
    }
  )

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

  const filtered = {
    search: 'bug',
    archived: true,
    sort: 'title',
    group: 'status',
    statusFilter: 'error',
    projectId: 'proj-2'
  }
  assert.deepEqual(resetFiltersForNewSession(filtered), {
    search: '',
    archived: false,
    sort: 'title',
    group: 'status',
    statusFilter: '',
    projectId: null
  })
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
