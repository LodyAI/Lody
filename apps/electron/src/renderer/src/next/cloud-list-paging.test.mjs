import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyBoundedListPage,
  canLoadNextBoundedListPage,
  canLoadPreviousBoundedListPage,
  canResetBoundedListPage,
  consumePageCursor,
  emptyBoundedListPage,
  invalidateBoundedListCursors,
  validateHistoryStep
} from './cloud-list-paging.ts'

const keyOf = (item) => item.id

test('bidirectional paging replaces items, tracks edges, and consumes both cursors atomically', () => {
  const p1 = applyBoundedListPage(
    emptyBoundedListPage(),
    'first',
    null,
    [{ id: '1' }, { id: '2' }],
    { previousCursor: null, nextCursor: 'next-1' },
    2,
    keyOf
  )
  assert.deepEqual(p1.items, [{ id: '1' }, { id: '2' }])
  assert.equal(p1.pageNumber, 1)
  assert.equal(canLoadPreviousBoundedListPage(p1), false)
  assert.equal(canLoadNextBoundedListPage(p1), true)
  assert.equal(canResetBoundedListPage(p1), false)

  const goP2 = consumePageCursor(p1, 'next')
  assert.equal(goP2.cursor, 'next-1')
  assert.equal(goP2.page.previousCursor, null)
  assert.equal(goP2.page.nextCursor, null)
  assert.equal(consumePageCursor(goP2.page, 'next').cursor, null)

  const p2 = applyBoundedListPage(
    goP2.page,
    'next',
    goP2.cursor,
    [{ id: '3' }, { id: '4' }],
    { previousCursor: 'prev-2', nextCursor: 'next-2' },
    2,
    keyOf
  )
  assert.deepEqual(p2.items, [{ id: '3' }, { id: '4' }])
  assert.equal(p2.pageNumber, 2)
  assert.equal(canLoadPreviousBoundedListPage(p2), true)
  assert.equal(canLoadNextBoundedListPage(p2), true)
  assert.equal(canResetBoundedListPage(p2), true)

  // Moving backward consumes BOTH previous and next edges before awaiting.
  const goBack = consumePageCursor(p2, 'prev')
  assert.equal(goBack.cursor, 'prev-2')
  assert.equal(goBack.page.previousCursor, null)
  assert.equal(goBack.page.nextCursor, null)
  assert.equal(consumePageCursor(goBack.page, 'prev').cursor, null)
  assert.equal(consumePageCursor(goBack.page, 'next').cursor, null)

  const backToP1 = applyBoundedListPage(
    goBack.page,
    'prev',
    goBack.cursor,
    [{ id: '1' }, { id: '2' }],
    { previousCursor: null, nextCursor: 'next-1b' },
    2,
    keyOf
  )
  assert.deepEqual(backToP1.items, [{ id: '1' }, { id: '2' }])
  assert.equal(backToP1.pageNumber, 1)
  assert.equal(backToP1.previousCursor, null)
  assert.equal(backToP1.nextCursor, 'next-1b')
  assert.equal(backToP1.stalled, false)
})

test('first reset replaces current page, clears previousCursor, and returns to page 1', () => {
  const p2 = applyBoundedListPage(
    emptyBoundedListPage(),
    'next',
    'next-1',
    [{ id: '3' }],
    { previousCursor: 'prev-2', nextCursor: null },
    2,
    keyOf
  )
  const reset = applyBoundedListPage(
    p2,
    'first',
    null,
    [{ id: '1' }, { id: '2' }],
    { previousCursor: 'ignored-prev', nextCursor: 'next-1c' },
    2,
    keyOf
  )
  assert.deepEqual(reset.items, [{ id: '1' }, { id: '2' }])
  assert.equal(reset.pageNumber, 1)
  assert.equal(reset.previousCursor, null)
  assert.equal(reset.nextCursor, 'next-1c')
})

test('stalled, identical, repeated, duplicate, and overlapping pages clear both cursors', () => {
  const base = applyBoundedListPage(
    emptyBoundedListPage(),
    'first',
    null,
    [{ id: '1' }, { id: '2' }],
    { previousCursor: null, nextCursor: 'cur-1' },
    2,
    keyOf
  )

  const repeated = applyBoundedListPage(
    consumePageCursor(base, 'next').page,
    'next',
    'cur-1',
    [{ id: '3' }],
    { previousCursor: 'prev-2', nextCursor: 'cur-1' },
    2,
    keyOf
  )
  assert.equal(repeated.stalled, true)
  assert.equal(repeated.previousCursor, null)
  assert.equal(repeated.nextCursor, null)

  const identical = applyBoundedListPage(
    emptyBoundedListPage(),
    'first',
    null,
    [{ id: '1' }],
    { previousCursor: 'same', nextCursor: 'same' },
    2,
    keyOf
  )
  assert.equal(identical.stalled, true)
  assert.equal(identical.previousCursor, null)
  assert.equal(identical.nextCursor, null)

  const overlapped = applyBoundedListPage(
    base,
    'next',
    'cur-1',
    [{ id: '2' }, { id: '3' }],
    { previousCursor: 'prev-2', nextCursor: 'next-2' },
    2,
    keyOf
  )
  assert.equal(overlapped.stalled, true)
  assert.equal(overlapped.previousCursor, null)
  assert.equal(overlapped.nextCursor, null)

  const duped = applyBoundedListPage(
    emptyBoundedListPage(),
    'first',
    null,
    [{ id: '1' }, { id: '1' }],
    { previousCursor: null, nextCursor: 'next-1' },
    2,
    keyOf
  )
  assert.deepEqual(duped.items, [{ id: '1' }])
  assert.equal(duped.stalled, true)
  assert.equal(duped.nextCursor, null)

  const emptyStall = applyBoundedListPage(
    base,
    'prev',
    'prev-2',
    [],
    { previousCursor: 'prev-1', nextCursor: null },
    2,
    keyOf
  )
  assert.equal(emptyStall.stalled, true)
  assert.equal(emptyStall.previousCursor, null)
  assert.equal(emptyStall.nextCursor, null)
})

test('oversized page response caps items and clears both cursors', () => {
  const capped = applyBoundedListPage(
    emptyBoundedListPage(),
    'first',
    null,
    [{ id: '1' }, { id: '2' }, { id: '3' }],
    { previousCursor: 'prev-x', nextCursor: 'next-x' },
    2,
    keyOf
  )
  assert.deepEqual(capped.items, [{ id: '1' }, { id: '2' }])
  assert.equal(capped.truncated, true)
  assert.equal(capped.previousCursor, null)
  assert.equal(capped.nextCursor, null)
})

test('invalidating cursors clears both edges without discarding displayed items or drafts', () => {
  const drafts = new Map([['ws\0s1', 'unsent draft']])
  const current = applyBoundedListPage(
    emptyBoundedListPage(),
    'next',
    'next-1',
    [{ id: '3' }],
    { previousCursor: 'prev-2', nextCursor: 'next-2' },
    5,
    keyOf
  )
  const invalidated = invalidateBoundedListCursors(current)
  assert.deepEqual(invalidated.items, [{ id: '3' }])
  assert.equal(invalidated.previousCursor, null)
  assert.equal(invalidated.nextCursor, null)
  assert.equal(drafts.get('ws\0s1'), 'unsent draft')
})

test('first page returning empty items with a nextCursor is treated as stalled and clears edges', () => {
  const emptyFirst = applyBoundedListPage(
    emptyBoundedListPage(),
    'first',
    null,
    [],
    { previousCursor: null, nextCursor: 'next-1' },
    2,
    keyOf
  )
  assert.equal(emptyFirst.stalled, true)
  assert.equal(emptyFirst.previousCursor, null)
  assert.equal(emptyFirst.nextCursor, null)
  assert.equal(canLoadNextBoundedListPage(emptyFirst), false)
})

test('history continuation guard blocks double-clicks, stale cursors, identical edges, and uses ref revision', () => {
  const active = { historyId: 'h-1', revision: 7, before: 'b-1', after: 'a-1' }

  assert.deepEqual(validateHistoryStep(active, { before: 'b-1' }, false), {
    expectedHistoryId: 'h-1',
    expectedRevision: 7
  })
  assert.deepEqual(validateHistoryStep(active, { after: 'a-1' }, false), {
    expectedHistoryId: 'h-1',
    expectedRevision: 7
  })
  assert.equal(validateHistoryStep(active, { before: 'b-1' }, true), 'busy')
  assert.equal(validateHistoryStep(active, { before: 'old-b' }, false), 'stale')
  assert.equal(validateHistoryStep(active, { after: 'b-1' }, false), 'stale')
  assert.equal(validateHistoryStep(null, { before: 'b-1' }, false), 'stale')
  assert.equal(
    validateHistoryStep({ ...active, before: 'same', after: 'same' }, { before: 'same' }, false),
    'stale'
  )
})
