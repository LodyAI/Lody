import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyNextNewError,
  composerApi,
  composerDraftsEqual,
  getPendingCreate,
  isStaleComposerError,
  isValidComposerId,
  isValidComposerTitle,
  mergeLoadedComposerDraft,
  resolvePendingCreate,
  setPendingCreate,
  shouldConsumeDraftOnCreate
} from './composer-api.ts'

void test('composerApi emits strict nextComposer payloads', async () => {
  const calls = []
  const api = composerApi(async (action, data) => {
    calls.push({ action, data })
    return { revision: 1, draft: null }
  })

  await api.load()
  await api.save(0, { title: 'Hi', projectId: 'p1', agentConfigId: 'a1' })
  await api.clear(1)

  assert.deepEqual(calls, [
    { action: 'nextComposer', data: { op: 'load' } },
    {
      action: 'nextComposer',
      data: {
        op: 'save',
        expectedRevision: 0,
        draft: { title: 'Hi', projectId: 'p1', agentConfigId: 'a1' }
      }
    },
    { action: 'nextComposer', data: { op: 'clear', expectedRevision: 1 } }
  ])
})

void test('loading never overwrites user input typed before load resolves', () => {
  const remote = {
    revision: 3,
    draft: { title: 'Old remote', projectId: 'p-old', agentConfigId: 'a-old' }
  }
  const local = { title: 'Typing now', projectId: 'p-new', agentConfigId: null }

  const dirty = mergeLoadedComposerDraft(remote, true, local)
  assert.equal(dirty.source, 'local')
  assert.equal(dirty.conflict, true)
  assert.equal(dirty.revision, 3)
  assert.deepEqual(dirty.draft, local)

  const same = mergeLoadedComposerDraft(remote, true, remote.draft)
  assert.equal(same.conflict, false)

  const emptyRemote = mergeLoadedComposerDraft({ revision: 1, draft: null }, true, local)
  assert.equal(emptyRemote.source, 'local')
  assert.equal(emptyRemote.conflict, false)

  const clean = mergeLoadedComposerDraft(remote, false, {
    title: '',
    projectId: null,
    agentConfigId: null
  })
  assert.equal(clean.source, 'remote')
  assert.equal(clean.conflict, false)
  assert.deepEqual(clean.draft, remote.draft)
})

void test('create consumes only the submitted draft generation', () => {
  const submitted = { title: 'First', projectId: 'p1', agentConfigId: 'a1' }
  assert.equal(shouldConsumeDraftOnCreate(2, 2, submitted, { ...submitted }), true)
  assert.equal(shouldConsumeDraftOnCreate(2, 3, submitted, { ...submitted }), false)
  assert.equal(
    shouldConsumeDraftOnCreate(2, 2, submitted, { ...submitted, title: 'Next draft' }),
    false
  )
  assert.equal(composerDraftsEqual(null, { title: '', projectId: null, agentConfigId: null }), true)
})

void test('validates title/id bounds and stale conflict errors', () => {
  assert.equal(isValidComposerTitle('😀'.repeat(64)), true)
  assert.equal(isValidComposerTitle('😀'.repeat(65)), false)
  assert.equal(isValidComposerTitle('bad\ntitle'), false)
  assert.equal(isValidComposerId('proj-1'), true)
  assert.equal(isValidComposerId(' proj-1 '), false)
  assert.equal(isValidComposerId(''), false)
  assert.equal(isStaleComposerError(new Error('stale')), true)
  assert.equal(isStaleComposerError(new Error('busy')), false)
})

void test('freezes nextNew UUID across unconfirmed retries and blocks implicit input swap', () => {
  let seq = 0
  const makeId = () => `00000000-0000-4000-8000-00000000000${++seq}`
  const input = { title: 'Chat', projectId: 'p1', agentConfigId: 'a1' }

  const fresh = resolvePendingCreate(null, input, makeId)
  assert.equal(fresh.kind, 'fresh')
  assert.equal(fresh.attempt.sessionId, '00000000-0000-4000-8000-000000000001')

  const unconfirmed = { ...fresh.attempt, unconfirmed: true }
  const replay = resolvePendingCreate(unconfirmed, { ...input }, makeId)
  assert.equal(replay.kind, 'reuse')
  assert.equal(replay.attempt.sessionId, '00000000-0000-4000-8000-000000000001')
  assert.equal(seq, 1)

  const changed = resolvePendingCreate(unconfirmed, { ...input, title: 'Different' }, makeId)
  assert.equal(changed.kind, 'conflict')
  assert.equal(changed.pending.sessionId, '00000000-0000-4000-8000-000000000001')
  assert.equal(seq, 1)

  assert.equal(classifyNextNewError(new Error('unconfirmed')), 'unconfirmed')
  assert.equal(classifyNextNewError(new Error('busy')), 'unconfirmed')
  assert.equal(classifyNextNewError(new Error('closed')), 'unconfirmed')
  assert.equal(classifyNextNewError(new Error('timeout')), 'unconfirmed')
  assert.equal(classifyNextNewError(new Error('invalidRequest')), 'rejected')
  assert.equal(classifyNextNewError(new Error('unauthorized')), 'rejected')

  const clientA = {}
  const clientB = {}
  setPendingCreate(clientA, unconfirmed)
  assert.deepEqual(getPendingCreate(clientA), unconfirmed)
  assert.equal(getPendingCreate(clientB), null)
  setPendingCreate(clientA, null)
  assert.equal(getPendingCreate(clientA), null)
})
