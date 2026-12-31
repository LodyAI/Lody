import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyNextNewError,
  composerApi,
  composerDraftsEqual,
  isCanonicalUuidV4,
  isStaleComposerError,
  isValidComposerId,
  isValidComposerTitle,
  mergeLoadedComposerDraft,
  parsePendingCreateResult,
  resolvePendingCreate,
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
})

void test('composerApi pendingCreate, reserveCreate, and forgetCreate isolate scopes, enforce UUIDv4, and validate responses', async () => {
  const calls = []
  const base = {
    sessionId: '00000000-0000-4000-8000-0000000000aa',
    title: 'New chat',
    agentConfigId: 'agent-1',
    projectId: 'proj-1'
  }
  const makeScopedStore = () => {
    let stored = null
    return composerApi(async (action, data) => {
      calls.push({ action, data })
      if (data.op === 'pendingCreate') return { attempt: stored ? { ...stored } : null }
      if (data.op === 'reserveCreate') {
        stored = { ...data.attempt }
        return { attempt: { ...stored } }
      }
      if (data.op === 'forgetCreate') {
        if (stored && stored.sessionId === data.sessionId) stored = null
        return { attempt: stored ? { ...stored } : null }
      }
      throw new Error(`unexpected op: ${data.op}`)
    })
  }
  const api = makeScopedStore()
  const otherApi = makeScopedStore()

  assert.deepEqual(await api.pendingCreate(), { attempt: null })
  // Extra caller fields (such as `unconfirmed`) must be stripped before IPC.
  assert.deepEqual(await api.reserveCreate({ ...base, unconfirmed: true, extra: 'drop-me' }), {
    attempt: base
  })
  assert.deepEqual(await api.pendingCreate(), { attempt: base })
  assert.deepEqual(await otherApi.pendingCreate(), { attempt: null })
  assert.deepEqual(await api.forgetCreate(base.sessionId), { attempt: null })
  assert.deepEqual(await api.pendingCreate(), { attempt: null })

  assert.deepEqual(calls.slice(0, 2), [
    { action: 'nextComposer', data: { op: 'pendingCreate' } },
    { action: 'nextComposer', data: { op: 'reserveCreate', attempt: base } }
  ])
  assert.deepEqual(Object.keys(calls[1].data.attempt).sort(), [
    'agentConfigId',
    'projectId',
    'sessionId',
    'title'
  ])

  // Input validation rejects non-UUIDv4 sessionIds and empty/untrimmed/control titles before IPC.
  const countBefore = calls.length
  const badUuids = [
    '',
    'sess-1',
    ` ${base.sessionId} `,
    base.sessionId.toUpperCase(),
    '00000000-0000-0000-8000-0000000000aa',
    '00000000-0000-1000-8000-0000000000aa',
    '00000000-0000-4000-0000-0000000000aa',
    '00000000-0000-4000-c000-0000000000aa'
  ]
  for (const sessionId of badUuids) {
    assert.equal(isCanonicalUuidV4(sessionId), false)
    await assert.rejects(() => api.reserveCreate({ ...base, sessionId }), /invalidRequest/)
    await assert.rejects(() => api.forgetCreate(sessionId), /invalidRequest/)
  }
  await assert.rejects(() => api.reserveCreate({ ...base, title: '' }), /invalidRequest/)
  await assert.rejects(() => api.reserveCreate({ ...base, title: ' trimmed ' }), /invalidRequest/)
  await assert.rejects(() => api.reserveCreate({ ...base, title: 'bad\ntitle' }), /invalidRequest/)
  assert.equal(calls.length, countBefore)

  // reserveCreate fails closed when server echoes null or a different attempt.
  const nullReserve = composerApi(async () => ({ attempt: null }))
  await assert.rejects(() => nullReserve.reserveCreate(base), /invalidResponse/)
  const mismatchedReserve = composerApi(async () => ({
    attempt: { ...base, sessionId: '00000000-0000-4000-8000-0000000000bb' }
  }))
  await assert.rejects(() => mismatchedReserve.reserveCreate(base), /invalidResponse/)

  // forgetCreate surfaces a different remaining pending attempt as-is without masking it.
  const other = { ...base, sessionId: '00000000-0000-4000-8000-0000000000cc' }
  const keptOther = composerApi(async () => ({ attempt: other }))
  assert.deepEqual(await keptOther.forgetCreate(base.sessionId), { attempt: other })

  // Response validator rejects unknown keys, missing fields, bad prototypes, non-UUIDv4, and invalid values.
  for (const bad of [
    null,
    [],
    {},
    { attempt: null, extra: true },
    { attempt: undefined },
    { attempt: { ...base, extra: true } },
    { attempt: { ...base, [Symbol('s')]: 1 } },
    { attempt: { sessionId: base.sessionId, title: base.title, projectId: base.projectId } },
    { attempt: { ...base, sessionId: base.sessionId.toUpperCase() } },
    { attempt: { ...base, sessionId: '00000000-0000-1000-8000-0000000000aa' } },
    { attempt: { ...base, title: '' } },
    { attempt: { ...base, title: ' pad ' } },
    { attempt: { ...base, title: 'x'.repeat(65) } },
    { attempt: { ...base, agentConfigId: '' } },
    { attempt: { ...base, projectId: 'bad\nid' } },
    { attempt: Object.assign(new Date(), base) }
  ]) {
    assert.throws(() => parsePendingCreateResult(bad), /invalidResponse/)
  }
})
