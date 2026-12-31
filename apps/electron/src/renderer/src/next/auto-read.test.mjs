import assert from 'node:assert/strict'
import test from 'node:test'
import {
  clearAutoReadSuppression,
  createAutoReadController,
  isAutoReadSuppressed,
  resolveSeenTail,
  selectAutoReadTarget,
  setCurrentAutoReadTail,
  suppressAutoRead
} from './auto-read.ts'

function msgRow(id = 'm-2', version = 3, kind = 'message') {
  return {
    id,
    body: id,
    version,
    detail: kind === 'message' ? { kind: 'message', role: 'assistant', truncated: false } : { kind }
  }
}

function tailPage(overrides = {}) {
  return {
    items: [msgRow('m-1', 1), msgRow('m-2', 3)],
    revision: 7,
    before: 'cur-prev',
    after: null,
    coverage: 'complete',
    ...overrides
  }
}

function sessionRow(id = 's1', overrides = {}) {
  return {
    id,
    body: 'Title',
    version: 1,
    detail: {
      kind: 'session',
      machineId: 'local',
      updatedAt: 100,
      createdAt: 50,
      status: 'idle',
      archived: false,
      unread: true,
      ...overrides
    }
  }
}

function baseCtx(overrides = {}) {
  return {
    connected: true,
    windowVisible: true,
    focused: true,
    modalOpen: false,
    sessionId: 's1',
    historySessionId: 's1',
    session: sessionRow('s1'),
    historyPages: [tailPage()],
    historyLoading: false,
    historyError: null,
    historyDetached: false,
    tailVisible: { sessionId: 's1', tailId: 'm-2', visible: true },
    hasPendingSend: false,
    hasPendingEdit: false,
    suppressed: false,
    ...overrides
  }
}

void test('resolveSeenTail requires complete tail page with a real message row', () => {
  assert.deepEqual(resolveSeenTail([tailPage()]), { revision: 7, id: 'm-2', version: 3 })
  assert.equal(resolveSeenTail([]), null)
  assert.equal(resolveSeenTail([tailPage({ after: 'cur-next' })]), null)
  assert.equal(resolveSeenTail([tailPage({ coverage: 'partial' })]), null)
  assert.equal(resolveSeenTail([tailPage({ items: [] })]), null)
  assert.equal(resolveSeenTail([tailPage({ items: [msgRow('m-2', 3, 'unavailable')] })]), null)
  assert.equal(resolveSeenTail([tailPage({ items: [msgRow(' bad', 3)] })]), null)
  assert.equal(resolveSeenTail([tailPage({ revision: -1 })]), null)
})

void test('selectAutoReadTarget enforces windowVisible, focus, idle, and no modal/waiting/failure/stale page', () => {
  assert.deepEqual(selectAutoReadTarget(baseCtx())?.seenTail, {
    revision: 7,
    id: 'm-2',
    version: 3
  })

  for (const blocked of [
    { connected: false },
    { windowVisible: false },
    { focused: false },
    { modalOpen: true },
    { sessionId: null },
    { historySessionId: null },
    { historySessionId: 's-old' },
    { historyLoading: true },
    { historyError: 'stale' },
    { historyDetached: true },
    { hasPendingSend: true },
    { hasPendingEdit: true },
    { suppressed: true },
    { session: null },
    { session: sessionRow('other') },
    { session: sessionRow('s1', { unread: false }) },
    { session: sessionRow('s1', { archived: true }) },
    { session: sessionRow('s1', { activeTurnId: 't-1' }) },
    { session: sessionRow('s1', { status: 'waiting_permission' }) },
    { session: sessionRow('s1', { status: 'running' }) },
    { session: sessionRow('s1', { status: 'error' }) },
    { session: sessionRow('s1', { status: 'unknown_future' }) },
    { session: sessionRow('s1', { failedUserMsgId: 'msg-err' }) },
    { historyPages: [] },
    { historyPages: [tailPage({ after: 'more' })] },
    { historyPages: [tailPage({ coverage: 'partial' })] },
    { tailVisible: null },
    { tailVisible: { sessionId: 's1', tailId: 'm-2', visible: false } },
    { tailVisible: { sessionId: 's1', tailId: 'm-old', visible: true } },
    { tailVisible: { sessionId: 's-other', tailId: 'm-2', visible: true } }
  ]) {
    assert.equal(selectAutoReadTarget(baseCtx(blocked)), null)
  }
})

void test('manual markUnread suppression binds strictly to active tailId and lifts on new message or reopen', () => {
  const winA = {}
  const winB = {}

  // Never create a permanent tail-less suppression when no active tail is known.
  suppressAutoRead(winA, 's1')
  assert.equal(isAutoReadSuppressed(winA, 's1', 'm-2'), false)

  // Suppressing the active tail blocks only that tail on that client.
  setCurrentAutoReadTail(winA, 's1', 'm-2')
  suppressAutoRead(winA, 's1')
  assert.equal(isAutoReadSuppressed(winA, 's1', 'm-2'), true)
  assert.equal(isAutoReadSuppressed(winB, 's1', 'm-2'), false)

  // A genuinely new message clears suppression automatically.
  setCurrentAutoReadTail(winA, 's1', 'm-3')
  assert.equal(isAutoReadSuppressed(winA, 's1', 'm-2'), false)
  assert.equal(isAutoReadSuppressed(winA, 's1', 'm-3'), false)

  // Explicit clear (reopen or manual markRead) clears suppression immediately.
  suppressAutoRead(winA, 's1')
  assert.equal(isAutoReadSuppressed(winA, 's1', 'm-3'), true)
  clearAutoReadSuppression(winA, 's1')
  assert.equal(isAutoReadSuppressed(winA, 's1', 'm-3'), false)
})

void test('same rendered tail does not re-send on unread flip, focus bounce, or reconnect; errors report redacted code', async () => {
  const calls = []
  const errors = []
  let savedCursor = null

  const ctl1 = createAutoReadController(
    async (cmd) => {
      calls.push(cmd)
      throw new Error('stale')
    },
    savedCursor,
    (next) => {
      savedCursor = next
    },
    (code) => errors.push(code)
  )

  // Same tail already rendered as read during this open stay -> header unread flip ignored.
  ctl1.observe('s1', 's1', [tailPage()], false)
  assert.equal(ctl1.maybeSend(baseCtx()), false)
  assert.equal(calls.length, 0)

  // Reconnect with preserved cursor still does not clobber another window's markUnread.
  ctl1.dispose()
  const ctl2 = createAutoReadController(
    async (cmd) => {
      calls.push(cmd)
      throw new Error('secret /private/path token=abc')
    },
    savedCursor,
    (next) => {
      savedCursor = next
    },
    (code) => errors.push(code)
  )
  assert.equal(ctl2.maybeSend(baseCtx()), false)
  assert.equal(calls.length, 0)

  // A real new tail message triggers one attempt and redacts unknown errors.
  const newerCtx = baseCtx({
    historyPages: [tailPage({ revision: 8, items: [msgRow('m-2', 3), msgRow('m-3', 4)] })],
    tailVisible: { sessionId: 's1', tailId: 'm-3', visible: true }
  })
  assert.equal(ctl2.maybeSend(newerCtx), true)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], {
    action: 'markRead',
    sessionId: 's1',
    seenTail: { revision: 8, id: 'm-3', version: 4 }
  })
  assert.deepEqual(errors, ['error'])

  // Does not retry after error or focus bounce.
  assert.equal(ctl2.maybeSend(newerCtx), false)
  assert.equal(calls.length, 1)

  // Explicit reopen (resetSession) clears cursor so viewing the tail again sends once.
  ctl2.resetSession()
  assert.equal(ctl2.maybeSend(newerCtx), true)
  assert.equal(calls.length, 2)

  ctl2.dispose()
  assert.equal(ctl2.maybeSend(baseCtx()), false)
})

void test('handles m1 read -> m2 unread -> other window read -> m2 manual unread without overwriting', async () => {
  const calls = []
  let savedCursor = null
  const m1Page = tailPage({ revision: 1, items: [msgRow('m-1', 1)] })
  const m2Page = tailPage({ revision: 2, items: [msgRow('m-1', 1), msgRow('m-2', 2)] })

  const ctl = createAutoReadController(
    async (cmd) => {
      calls.push(cmd)
      return true
    },
    savedCursor,
    (next) => {
      savedCursor = next
    }
  )

  // 1. Open s1 with m1 already read.
  ctl.observe('s1', 's1', [m1Page], false)
  // 2. m2 arrives unread while this window is unfocused.
  ctl.observe('s1', 's1', [m2Page], true)
  // 3. Another window reads m2 -> header flips true -> false.
  ctl.observe('s1', 's1', [m2Page], false)
  // 4. Another window manually marks m2 unread -> header flips false -> true.
  ctl.observe('s1', 's1', [m2Page], true)
  // Focusing this window on m2 must NOT overwrite the manual markUnread.
  assert.equal(
    ctl.maybeSend(
      baseCtx({
        historyPages: [m2Page],
        tailVisible: { sessionId: 's1', tailId: 'm-2', visible: true }
      })
    ),
    false
  )
  assert.equal(calls.length, 0)

  // Out-of-order: m3 history arrives FIRST while header is still false, then header flips true.
  const m3Page = tailPage({ revision: 3, items: [msgRow('m-2', 2), msgRow('m-3', 3)] })
  ctl.observe('s1', 's1', [m3Page], false)
  // Must NOT swallow m3 because m3 was never seen unread before.
  ctl.observe('s1', 's1', [m3Page], true)
  assert.equal(
    ctl.maybeSend(
      baseCtx({
        historyPages: [m3Page],
        tailVisible: { sessionId: 's1', tailId: 'm-3', visible: true }
      })
    ),
    true
  )
  await Promise.resolve()
  assert.deepEqual(calls, [
    {
      action: 'markRead',
      sessionId: 's1',
      seenTail: { revision: 3, id: 'm-3', version: 3 }
    }
  ])
  ctl.dispose()
})

void test('opening directly on an unread tail sends once and records seenUnreadKey', async () => {
  const calls = []
  const ctl = createAutoReadController(async (cmd) => {
    calls.push(cmd)
    return true
  })

  // First observation sees unread: true -> must NOT lock readKey.
  ctl.observe('s1', 's1', [tailPage()], true)
  assert.equal(ctl.maybeSend(baseCtx()), true)
  await Promise.resolve()
  assert.equal(calls.length, 1)

  // Subsequent manual markUnread on the same tail stays protected.
  ctl.observe('s1', 's1', [tailPage()], true)
  assert.equal(ctl.maybeSend(baseCtx()), false)
  assert.equal(calls.length, 1)
  ctl.dispose()
})
