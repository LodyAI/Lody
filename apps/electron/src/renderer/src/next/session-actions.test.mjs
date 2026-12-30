import assert from 'node:assert/strict'
import test from 'node:test'
import { projectSessionEdits, sessionActions, validSessionTitle } from './session-actions.ts'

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
