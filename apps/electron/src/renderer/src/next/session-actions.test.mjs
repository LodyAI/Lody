import assert from 'node:assert/strict'
import test from 'node:test'
import {
  clearAutoReadSuppression,
  isAutoReadSuppressed,
  setCurrentAutoReadTail,
  suppressAutoRead
} from './auto-read.ts'
import {
  projectSessionEdits,
  sessionActions,
  shouldClearMarkUnreadSuppression,
  validSessionTitle
} from './session-actions.ts'

function session(id) {
  return {
    id,
    body: id,
    version: 1,
    detail: { kind: 'session', machineId: 'local', archived: false, status: 'idle', unread: true }
  }
}

void test('archive hides only its target and rolls back onto newer window data with an explicit retry', async () => {
  const first = Promise.withResolvers()
  const retry = Promise.withResolvers()
  const pending = [first, retry]
  const original = [session('A'), session('B')]
  const selection = []
  let edits = new Map()
  const actions = sessionActions(
    () => pending.shift().promise,
    (value) => {
      edits = value
    },
    (id) => selection.push(id)
  )
  const archive = { action: 'archive', sessionId: 'A', archived: true }
  const result = actions.apply(archive)
  assert.deepEqual(projectSessionEdits(original, edits), [original[1]])
  const changed = [{ ...original[0], body: 'Name from second window' }, original[1]]
  first.reject(new Error('busy'))
  await result
  assert.deepEqual(projectSessionEdits(changed, edits), changed)
  assert.equal(edits.get('A').reason, 'busy')
  assert.deepEqual(selection, [])
  const retried = actions.apply(edits.get('A').command)
  retry.resolve(true)
  await retried
  assert.deepEqual(selection, ['A'])
  assert.deepEqual(projectSessionEdits(changed, edits), [original[1]])
  actions.observed()
  assert.equal(edits.size, 0)
})

void test('rename failure retains its text, independent pin commits, closed window ignores late acknowledgement', async () => {
  const rename = Promise.withResolvers()
  const read = Promise.withResolvers()
  const rows = [session('A'), session('B')]
  const acknowledged = []
  let edits = new Map()
  const actions = sessionActions(
    (cmd) =>
      cmd.action === 'rename'
        ? rename.promise
        : cmd.action === 'pin'
          ? Promise.resolve(true)
          : read.promise,
    (value) => {
      edits = value
    },
    (id) => acknowledged.push(id)
  )
  const request = actions.apply({ action: 'rename', sessionId: 'A', title: '修正标题' })
  await actions.apply({ action: 'pin', sessionId: 'B', pinned: true })
  const [b, a] = projectSessionEdits(rows, edits)
  assert.equal(b.detail.isPinned, true)
  assert.equal(a.body, '修正标题')
  rename.reject(new Error('closed'))
  await request
  assert.equal(projectSessionEdits(rows, edits)[1].body, 'A')
  assert.equal(edits.get('A').command.title, '修正标题')
  assert.deepEqual(acknowledged, ['B'])
  const reading = actions.apply({ action: 'markRead', sessionId: 'B' })
  assert.equal(projectSessionEdits(rows, edits)[1].detail.unread, false)
  const lastPublished = edits
  actions.dispose()
  read.resolve(true)
  await reading
  assert.equal(edits, lastPublished)
  assert.deepEqual(acknowledged, ['B'])
  assert.equal(rows[1].detail.unread, true)
})

void test('renaming obeys both the title length and Desktop UTF-8 row budget', () => {
  assert.equal(validSessionTitle('   '), false)
  assert.equal(validSessionTitle('  ' + 'a'.repeat(200)), true)
  assert.equal(validSessionTitle('a'.repeat(201)), false)
  assert.equal(validSessionTitle('会'.repeat(85) + '1'), true)
  assert.equal(validSessionTitle('会'.repeat(86)), false)
})

void test('acknowledgeFailure clears only the exact failedUserMsgId without affecting unread', async () => {
  const row = {
    id: 'S',
    body: 'Session',
    version: 1,
    detail: {
      kind: 'session',
      machineId: 'local',
      archived: false,
      status: 'error',
      unread: true,
      failedUserMsgId: 'err-1'
    }
  }
  const req = Promise.withResolvers()
  let edits = new Map()
  const actions = sessionActions(
    () => req.promise,
    (value) => {
      edits = value
    },
    () => {}
  )
  const run = actions.apply({
    action: 'acknowledgeFailure',
    sessionId: 'S',
    failedUserMsgId: 'err-1'
  })
  const [optimistic] = projectSessionEdits([row], edits)
  assert.equal(optimistic.detail.failedUserMsgId, null)
  assert.equal(optimistic.detail.unread, true)

  // A newer failure arriving concurrently must remain visible.
  const newer = { ...row, detail: { ...row.detail, failedUserMsgId: 'err-2' } }
  assert.equal(projectSessionEdits([newer], edits)[0].detail.failedUserMsgId, 'err-2')

  req.reject(new Error('busy'))
  await run
  assert.equal(projectSessionEdits([row], edits)[0].detail.failedUserMsgId, 'err-1')
})

void test('markUnread overlays unread state, rolls back on failure, and coordinates auto-read suppression', async () => {
  const readRow = { ...session('U'), detail: { ...session('U').detail, unread: false } }
  const client = {}
  setCurrentAutoReadTail(client, 'U', 'tail-1')
  suppressAutoRead(client, 'U')
  assert.equal(isAutoReadSuppressed(client, 'U', 'tail-1'), true)

  const pending = Promise.withResolvers()
  const confirmed = []
  let edits = new Map()
  const actions = sessionActions(
    () => pending.promise,
    (value) => {
      edits = value
    },
    (id) => confirmed.push(id)
  )

  const run = actions.apply({ action: 'markUnread', sessionId: 'U' })
  assert.equal(projectSessionEdits([readRow], edits)[0].detail.unread, true)

  // Transient busy failure rolls back projection but keeps manual suppression for retry.
  pending.reject(new Error('busy'))
  await run
  assert.equal(projectSessionEdits([readRow], edits)[0].detail.unread, false)
  assert.equal(shouldClearMarkUnreadSuppression(edits.get('U')), false)
  assert.equal(isAutoReadSuppressed(client, 'U', 'tail-1'), true)

  // Definitive failures lift suppression so auto-read is not stuck forever.
  for (const reason of ['invalidRequest', 'unsupported', 'unauthorized']) {
    assert.equal(
      shouldClearMarkUnreadSuppression({
        command: { action: 'markUnread', sessionId: 'U' },
        state: 'failed',
        reason
      }),
      true
    )
  }
  assert.equal(
    shouldClearMarkUnreadSuppression({
      command: { action: 'markRead', sessionId: 'U' },
      state: 'failed',
      reason: 'invalidRequest'
    }),
    false
  )

  clearAutoReadSuppression(client, 'U')
  assert.equal(isAutoReadSuppressed(client, 'U', 'tail-1'), false)
  assert.deepEqual(confirmed, [])
})
