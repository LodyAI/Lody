import assert from 'node:assert/strict'
import test from 'node:test'
import { canMutateSession, flattenHistoryPages, isReadOnlySession } from './helpers.ts'
import { formatHistoryError, getCopy } from './i18n.ts'
import {
  applyHistoryPageStep,
  applyListPageError,
  applyListPageStep,
  clearHistoryCursorsOnError,
  hasPartialCoverage,
  isCatchingUpError,
  isNearBottom,
  MAX_HISTORY_CATCH_UP_ATTEMPTS,
  readHistoryStep,
  shouldEnableBackToLatest
} from './paging-state.ts'

function makeRow(id, version = 1, body = id) {
  return {
    id,
    version,
    body,
    detail: { kind: 'message', role: 'assistant', truncated: false }
  }
}

function makePage({
  items = [],
  revision = 1,
  before = null,
  after = null,
  coverage = 'complete'
} = {}) {
  return { items, revision, before, after, coverage }
}

test('list paging keeps progressing empty continuation detached and clears stalled edge cursor', () => {
  const current = makePage({
    items: [makeRow('s1'), makeRow('s2')],
    revision: 1,
    before: 'b1',
    after: null
  })

  // All-hidden empty page with a new continuation token stays detached so UI can keep paging.
  const emptyHidden = makePage({
    items: [],
    revision: 1,
    before: 'b2',
    after: null,
    coverage: 'partial'
  })
  const continued = applyListPageStep(current, emptyHidden, 'next', 'b1')
  assert.equal(continued.stalled, false)
  assert.equal(continued.emptyContinuation, true)
  assert.equal(continued.detached, true)
  assert.equal(continued.page.before, 'b2')

  // Stalled empty page repeating requested cursor drops only the stalled edge.
  const stalledPage = makePage({ items: [], revision: 1, before: 'b1', after: null })
  const stalled = applyListPageStep(current, stalledPage, 'next', 'b1')
  assert.equal(stalled.stalled, true)
  assert.equal(stalled.detached, true)
  assert.deepEqual(stalled.page.items, current.items)
  assert.equal(stalled.page.before, null)

  // Stepping back to newest page (after === null, non-empty) resumes live watch.
  const tail = makePage({ items: [makeRow('s9')], revision: 2, before: 'b9', after: null })
  const backToTail = applyListPageStep(current, tail, 'prev', 'a1')
  assert.equal(backToTail.detached, false)
  assert.equal(backToTail.stalled, false)
  assert.equal(backToTail.emptyContinuation, false)
})

test('list stale/gap errors reset to live while other errors preserve browsing state', () => {
  assert.deepEqual(applyListPageError(new Error('stale')), { resetToLive: true, error: null })
  assert.deepEqual(applyListPageError(new Error('gap')), { resetToLive: true, error: null })
  assert.deepEqual(applyListPageError(new Error('busy')), { resetToLive: false, error: 'busy' })
})

test('history all-hidden empty continuation advances cursor without wiping visible messages', () => {
  const initial = [
    makePage({
      items: [makeRow('m10'), makeRow('m11')],
      revision: 1,
      before: 'b1',
      after: 'a1'
    })
  ]

  // Same revision: keeps visible items AND opposite edge cursor, advances `before`.
  const sameRevEmpty = makePage({
    items: [],
    revision: 1,
    before: 'b2',
    after: null,
    coverage: 'partial'
  })
  const same = applyHistoryPageStep(initial, sameRevEmpty, true, 'b1', 3)
  assert.equal(same.ok, true)
  assert.equal(same.emptyContinuation, true)
  assert.equal(same.detached, true)
  assert.deepEqual(
    same.pages[0].items.map((r) => r.id),
    ['m10', 'm11']
  )
  assert.equal(same.pages[0].before, 'b2')
  assert.equal(same.pages[0].after, 'a1')
  assert.equal(same.pages[0].coverage, 'partial')

  // A cursor for another revision cannot advance the old rows.
  const crossRevEmpty = makePage({
    items: [],
    revision: 2,
    before: 'b3',
    after: null,
    coverage: 'partial'
  })
  const cross = applyHistoryPageStep(initial, crossRevEmpty, true, 'b1', 3)
  assert.deepEqual(cross, { ok: false, error: 'gap' })

  const terminal = applyHistoryPageStep(initial, makePage(), true, 'b1', 1)
  assert.deepEqual(terminal.pages, [{ ...initial[0], before: null }])

  // Empty initial cold tail keeps the continuation token so user can step older.
  const coldEmpty = applyHistoryPageStep([], crossRevEmpty, true, 'b0', 3)
  assert.equal(coldEmpty.ok, true)
  assert.equal(coldEmpty.emptyContinuation, true)
  assert.equal(coldEmpty.pages.length, 1)
  assert.equal(coldEmpty.pages[0].before, 'b3')

  // Identical empty cursor fails with `gap` to prevent infinite loops.
  const stalled = applyHistoryPageStep(
    initial,
    makePage({ items: [], revision: 1, before: 'b1', after: null }),
    true,
    'b1',
    3
  )
  assert.deepEqual(stalled, { ok: false, error: 'gap' })
})

test('history reopens once at the visible row and never stitches unrelated revisions', async () => {
  const pages = [makePage({ items: [makeRow('m1'), makeRow('m2')], before: 'b1' })]
  const updated = makePage({
    revision: 2,
    items: [makeRow('m0'), makeRow('m1', 2, 'updated')],
    after: 'a2'
  })
  for (const reason of ['stale', 'gap', 'different revision']) {
    const result = await readHistoryStep(
      pages,
      true,
      'b1',
      3,
      'm1',
      () => true,
      async (at) => {
        if ('before' in at) {
          if (reason === 'different revision') return makePage({ revision: 2, before: 'b2' })
          throw new Error(reason)
        }
        assert.deepEqual(at, { anchor: 'm1' })
        return updated
      }
    )
    assert.deepEqual(result, {
      ok: true,
      pages: [updated],
      detached: true,
      emptyContinuation: false
    })
  }
  const switched = await readHistoryStep(
    pages,
    true,
    'b1',
    3,
    'm1',
    () => false,
    async (at) => {
      if ('before' in at) throw new Error('stale')
      return updated
    }
  )
  assert.deepEqual(switched, { ok: false, error: 'gap' })
  await assert.rejects(
    readHistoryStep(
      pages,
      true,
      'b1',
      3,
      'm1',
      () => true,
      async (at) => {
        throw new Error('before' in at ? 'stale' : 'unauthorized')
      }
    ),
    /unauthorized/
  )
})

test('history stale/gap errors clear expired cursors while keeping visible messages detached', () => {
  const pages = [
    makePage({ items: [makeRow('m1')], revision: 1, before: 'b1', after: 'a1' }),
    makePage({ items: [makeRow('m2')], revision: 1, before: 'b2', after: 'a2' })
  ]

  const stale = clearHistoryCursorsOnError(pages, new Error('stale'))
  assert.equal(stale.clearCursors, true)
  assert.equal(stale.detached, true)
  assert.equal(stale.error, 'stale')
  assert.deepEqual(
    stale.pages.map((p) => [p.before, p.after, p.items.map((r) => r.id)]),
    [
      [null, null, ['m1']],
      [null, null, ['m2']]
    ]
  )

  const gap = clearHistoryCursorsOnError(pages, new Error('gap'))
  assert.equal(gap.clearCursors, true)
  assert.equal(gap.detached, true)

  const busy = clearHistoryCursorsOnError(pages, new Error('busy'))
  assert.equal(busy.clearCursors, false)
  assert.equal(busy.pages[0].before, 'b1')
  assert.equal(busy.pages[1].after, 'a2')

  const catchingUp = clearHistoryCursorsOnError(pages, new Error('catchingUp'))
  assert.equal(catchingUp.clearCursors, false)
  assert.equal(catchingUp.detached, true)
  assert.equal(catchingUp.error, 'catchingUp')
  assert.equal(catchingUp.pages[0].before, 'b1')
  assert.equal(catchingUp.pages[1].after, 'a2')

  const revoked = clearHistoryCursorsOnError(pages, new Error('unauthorized'))
  assert.equal(revoked.clearCursors, true)
  assert.deepEqual(revoked.pages, [])
})

test('partial coverage detection, tail follow scroll threshold, and back-to-latest gating', () => {
  assert.equal(hasPartialCoverage([makePage({ coverage: 'complete' })]), false)
  assert.equal(
    hasPartialCoverage([makePage({ coverage: 'complete' }), makePage({ coverage: 'partial' })]),
    true
  )

  assert.equal(isNearBottom(1000, 600, 400), true)
  assert.equal(isNearBottom(1000, 545, 400), true)
  assert.equal(isNearBottom(1000, 544, 400), false)

  assert.equal(shouldEnableBackToLatest(false, false, false, true), false)
  assert.equal(shouldEnableBackToLatest(false, false, true, true), true)
  assert.equal(shouldEnableBackToLatest(true, false, false, true), true)
  assert.equal(shouldEnableBackToLatest(false, true, false, true), true)
  assert.equal(shouldEnableBackToLatest(true, true, true, false), false)
})

test('history continues catchingUp with same cursor up to 8 total attempts and never retries busy', async () => {
  assert.equal(MAX_HISTORY_CATCH_UP_ATTEMPTS, 8)
  assert.equal(isCatchingUpError(new Error('catchingUp')), true)
  assert.equal(isCatchingUpError(new Error('busy')), false)
  assert.equal(isCatchingUpError(new Error('catchingup')), false)

  const enCatchingUp = formatHistoryError('catchingUp', getCopy('en'))
  const zhCatchingUp = formatHistoryError('catchingUp', getCopy('zh'))
  assert.notEqual(enCatchingUp, 'catchingUp')
  assert.notEqual(zhCatchingUp, 'catchingUp')
  assert.equal(enCatchingUp.includes('catchingUp'), false)
  assert.equal(zhCatchingUp.includes('catchingUp'), false)
  assert.equal(formatHistoryError('busy', getCopy('en')), 'busy')

  const pages = [makePage({ items: [makeRow('m2')], revision: 1, before: 'b1', after: 'a1' })]
  const nextOlder = makePage({
    items: [makeRow('m1')],
    revision: 1,
    before: 'b0',
    after: 'a0'
  })

  // Succeeds on the 8th attempt using the exact original cursor (covers >= 5 steps).
  const okPositions = []
  const ok = await readHistoryStep(
    pages,
    true,
    'b1',
    3,
    'm2',
    () => true,
    async (at) => {
      okPositions.push(at)
      if (okPositions.length < 8) throw new Error('catchingUp')
      return nextOlder
    }
  )
  assert.equal(ok.ok, true)
  assert.deepEqual(
    okPositions,
    Array.from({ length: 8 }, () => ({ before: 'b1' }))
  )

  // Exceeding 8 attempts throws catchingUp without reopening anchor or dropping cursor.
  const capPositions = []
  await assert.rejects(
    readHistoryStep(
      pages,
      false,
      'a1',
      3,
      'm2',
      () => true,
      async (at) => {
        capPositions.push(at)
        throw new Error('catchingUp')
      }
    ),
    /^Error: catchingUp$/
  )
  assert.deepEqual(
    capPositions,
    Array.from({ length: 8 }, () => ({ after: 'a1' }))
  )

  // Stops immediately when current() becomes false before the next retry.
  let active = true
  let cancelledCalls = 0
  const cancelled = await readHistoryStep(
    pages,
    true,
    'b1',
    3,
    'm2',
    () => active,
    async () => {
      cancelledCalls += 1
      active = false
      throw new Error('catchingUp')
    }
  )
  assert.deepEqual(cancelled, { ok: false, error: 'gap' })
  assert.equal(cancelledCalls, 1)

  // Never retries busy, either initially or after catchingUp.
  let busyCalls = 0
  await assert.rejects(
    readHistoryStep(
      pages,
      true,
      'b1',
      3,
      'm2',
      () => true,
      async () => {
        busyCalls += 1
        throw new Error('busy')
      }
    ),
    /^Error: busy$/
  )
  assert.equal(busyCalls, 1)

  let afterProgressCalls = 0
  await assert.rejects(
    readHistoryStep(
      pages,
      true,
      'b1',
      3,
      'm2',
      () => true,
      async () => {
        afterProgressCalls += 1
        throw new Error(afterProgressCalls === 1 ? 'catchingUp' : 'busy')
      }
    ),
    /^Error: busy$/
  )
  assert.equal(afterProgressCalls, 2)
})

test('flattenHistoryPages deduplicates overlapping boundary rows keeping newer version', () => {
  const merged = flattenHistoryPages([
    makePage({ items: [makeRow('m1', 1, 'old-1'), makeRow('m2', 1, 'old-2')], revision: 1 }),
    makePage({
      items: [makeRow('m2', 2, 'new-2'), makeRow('m3', 2, 'new-3')],
      revision: 2,
      coverage: 'partial'
    })
  ])
  assert.deepEqual(
    merged.map((r) => [r.id, r.version, r.body]),
    [
      ['m1', 1, 'old-1'],
      ['m2', 2, 'new-2'],
      ['m3', 2, 'new-3']
    ]
  )
})

test('canMutateSession fails closed for unconfirmed headers and stale targets without marking them legacy', () => {
  const sessionRow = (id, readOnly) => ({
    id,
    version: 1,
    body: id,
    detail: {
      kind: 'session',
      machineId: 'm1',
      updatedAt: 2,
      createdAt: 1,
      status: 'idle',
      archived: false,
      ...(readOnly === undefined ? {} : { readOnly })
    }
  })
  const writable = sessionRow('s1', false)
  const legacy = sessionRow('s2', true)
  const unavailable = { id: 's3', version: 1, body: 's3', detail: { kind: 'unavailable' } }

  assert.equal(isReadOnlySession(null), false)
  assert.equal(isReadOnlySession(unavailable), false)
  assert.equal(isReadOnlySession(legacy), true)

  assert.equal(canMutateSession('s1', null), false)
  assert.equal(canMutateSession('s1', legacy), false)
  assert.equal(canMutateSession('s3', unavailable), false)
  assert.equal(canMutateSession('s2', legacy), false)
  assert.equal(canMutateSession('s1', writable), true)
  assert.equal(canMutateSession('s1', sessionRow('s1', undefined)), true)
  assert.equal(canMutateSession('s1', writable, 's2'), false)
  assert.equal(canMutateSession('s2', sessionRow('s2', false), 's1'), false)
})
