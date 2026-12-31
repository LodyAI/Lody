import assert from 'node:assert/strict'
import test from 'node:test'
import { sessionModelChange } from './agents-api.ts'
import {
  COMPOSER_MODEL_PAGE_SIZE,
  MAX_COMPOSER_CURSOR_HISTORY,
  advanceCursorPager,
  applyStagedSelectOption,
  applySummaryPatch,
  classifyComposerModelError,
  currentModeValue,
  currentModelValue,
  currentOptionValue,
  emptyCursorPager,
  filterSessionConfigOptions,
  formatComposerTriggerLabel,
  getComposerModelLockReason,
  isSessionStatusEditable,
  retreatCursorPager,
  summaryFromSelection
} from './composer-model.ts'

const agent = {
  id: 'cfg-a',
  enabled: true,
  needsReview: false
}

const selection = {
  sessionId: 'session-1',
  agentConfigId: 'cfg-a',
  modelId: 'm-1',
  modeId: 'plan',
  configOptionValues: { effort: 'low', fast: false },
  token: 'a'.repeat(64),
  requiresNewSession: false,
  archived: false
}

const cap = {
  configId: 'cfg-a',
  available: true,
  selection,
  items: []
}

void test('getComposerModelLockReason enforces session-only edit gates', () => {
  const base = {
    connected: true,
    archived: false,
    status: 'idle',
    activeTurnId: undefined,
    selectedAgent: agent,
    selection,
    available: true
  }
  assert.equal(getComposerModelLockReason(base), null)
  assert.equal(getComposerModelLockReason({ ...base, connected: false }), 'disconnected')
  assert.equal(getComposerModelLockReason({ ...base, archived: true }), 'archived')
  assert.equal(
    getComposerModelLockReason({ ...base, selection: { ...selection, archived: true } }),
    'archived'
  )
  assert.equal(getComposerModelLockReason({ ...base, activeTurnId: 'turn-1' }), 'busy')
  assert.equal(getComposerModelLockReason({ ...base, status: 'running' }), 'busy')
  assert.equal(isSessionStatusEditable('failed'), true)
  assert.equal(isSessionStatusEditable('error'), true)
  assert.equal(isSessionStatusEditable('waiting_permission'), false)
  assert.equal(getComposerModelLockReason({ ...base, selectedAgent: null }), 'missing_binding')
  assert.equal(getComposerModelLockReason({ ...base, selection: null }), 'missing_binding')
  assert.equal(
    getComposerModelLockReason({ ...base, selectedAgent: { ...agent, needsReview: true } }),
    'needs_review'
  )
  assert.equal(
    getComposerModelLockReason({ ...base, selectedAgent: { ...agent, enabled: false } }),
    'needs_review'
  )
  assert.equal(
    getComposerModelLockReason({ ...base, selection: { ...selection, requiresNewSession: true } }),
    'requires_new_session'
  )
  assert.equal(getComposerModelLockReason({ ...base, available: false }), 'unavailable')
})

void test('bounded sliding cursor pager pages through 700 items while capping history and rejecting duplicates', () => {
  const p0 = emptyCursorPager()
  const p1 = advanceCursorPager(p0, 'c1')
  assert.deepEqual(p1, { current: 'c1', prev: [undefined], next: null, page: 1 })
  assert.equal(advanceCursorPager(p1, 'c1'), null)
  assert.equal(advanceCursorPager(p1, null), null)
  const p2 = advanceCursorPager(p1, 'c2')
  assert.deepEqual(p2, { current: 'c2', prev: [undefined, 'c1'], next: null, page: 2 })
  assert.equal(advanceCursorPager(p2, 'c1'), null)
  assert.deepEqual(retreatCursorPager(p2), {
    current: 'c1',
    prev: [undefined],
    next: null,
    page: 1
  })
  assert.deepEqual(retreatCursorPager(p1), emptyCursorPager())

  // Walk 35 pages of 20 items (700 items total), past the 32-entry history cap.
  const totalPages = Math.ceil(700 / COMPOSER_MODEL_PAGE_SIZE)
  let pager = emptyCursorPager()
  for (let i = 1; i <= totalPages; i += 1) {
    const next = advanceCursorPager(pager, `cur-${i}`)
    assert.ok(next, `page ${i} must stay reachable past cap`)
    assert.ok(next.prev.length <= MAX_COMPOSER_CURSOR_HISTORY)
    assert.equal(next.page, i)
    pager = next
  }
  assert.equal(pager.page, totalPages)
  assert.equal(pager.prev.length, MAX_COMPOSER_CURSOR_HISTORY)
  assert.equal(pager.prev[0], `cur-${totalPages - MAX_COMPOSER_CURSOR_HISTORY}`)
  assert.equal(advanceCursorPager(pager, `cur-${totalPages}`), null)
  assert.equal(advanceCursorPager(pager, pager.prev[0]), null)

  // Stepping back traverses the retained window; returning to first resets to page 0.
  const back = retreatCursorPager(pager)
  assert.equal(back.page, totalPages - 1)
  assert.equal(back.current, `cur-${totalPages - 1}`)
  assert.deepEqual(emptyCursorPager(), { current: undefined, prev: [], next: null, page: 0 })
})

void test('applyStagedSelectOption clears staged key instead of writing empty string', () => {
  const staged = applyStagedSelectOption({ fast: true }, 'effort', 'high')
  assert.deepEqual(staged, { fast: true, effort: 'high' })
  assert.deepEqual(applyStagedSelectOption(staged, 'effort', ''), { fast: true })
  assert.deepEqual(applyStagedSelectOption({}, 'effort', ''), {})
})

void test('trigger summary updates immediately on apply and isolates across sessions', () => {
  const initial = summaryFromSelection(selection)
  assert.equal(formatComposerTriggerLabel(initial, 'session-1', false), 'm-1 · plan')
  assert.equal(formatComposerTriggerLabel(initial, 'session-2', false), 'Model & mode')

  const updated = applySummaryPatch(initial, {
    sessionId: 'session-1',
    modelId: 'm-2',
    modeId: null
  })
  assert.equal(formatComposerTriggerLabel(updated, 'session-1', false), 'm-2')

  const optionOnly = applySummaryPatch(updated, { sessionId: 'session-1' })
  assert.equal(formatComposerTriggerLabel(optionOnly, 'session-1', false), 'm-2')
})

void test('filterSessionConfigOptions drops duplicates and unsupported options', () => {
  const filtered = filterSessionConfigOptions([
    { id: 'model', name: 'Model', type: 'select', choices: [{ value: 'x', name: 'X' }] },
    { id: 'mode', name: 'Mode', type: 'select', choices: [{ value: 'p', name: 'P' }] },
    { id: 'empty', name: 'Empty', type: 'select', choices: [] },
    { id: 'effort', name: 'Effort', type: 'select', choices: [{ value: 'high', name: 'High' }] },
    { id: 'fast', name: 'Fast', type: 'boolean' },
    { id: 'other', name: 'Other', type: 'unknown' }
  ])
  assert.deepEqual(
    filtered.map((item) => item.id),
    ['effort', 'fast']
  )
})

void test('staged choices bind strictly to current session CAS token and never leak across sessions', () => {
  const staged = {
    token: selection.token,
    model: { kind: 'set', id: 'm-2', name: 'Model 2' },
    mode: { kind: 'clear' },
    options: { effort: 'high' }
  }
  assert.equal(currentModelValue(selection, staged), 'm-2')
  assert.equal(currentModeValue(selection, staged), '')
  assert.equal(currentOptionValue(selection, staged, 'effort'), 'high')

  assert.deepEqual(sessionModelChange('session-1', agent, cap, staged), {
    sessionId: 'session-1',
    expectedSelection: selection.token,
    modelId: 'm-2',
    modeId: null,
    configOptionValues: { effort: 'high' }
  })

  assert.equal(sessionModelChange('session-2', agent, cap, staged), null)
  const stale = { ...staged, token: 'b'.repeat(64) }
  assert.equal(currentModelValue(selection, stale), 'm-1')
  assert.equal(currentModeValue(selection, stale), 'plan')
  assert.equal(currentOptionValue(selection, stale, 'effort'), 'low')
  assert.equal(sessionModelChange('session-1', agent, cap, stale), null)
})

void test('classifyComposerModelError maps known errors cleanly', () => {
  assert.match(classifyComposerModelError(new Error('stale'), false), /Reload/i)
  assert.match(classifyComposerModelError(new Error('busy'), false), /active/i)
  assert.match(classifyComposerModelError(new Error('unauthorized'), false), /authorized/i)
  assert.match(classifyComposerModelError(new Error('unknown'), true), /未能更新/)
})
