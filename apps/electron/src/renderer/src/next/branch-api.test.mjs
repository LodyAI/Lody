import assert from 'node:assert/strict'
import test from 'node:test'

import { branchApi, buildForkPayload, isCanonicalUuidV4 } from './branch-api.ts'

const TARGET = 'a1111111-b222-4c33-8d44-e5555555555f'

void test('isCanonicalUuidV4 accepts lowercase v4 only', () => {
  assert.notEqual(TARGET.toUpperCase(), TARGET)
  assert.equal(isCanonicalUuidV4(TARGET), true)
  assert.equal(isCanonicalUuidV4(TARGET.toUpperCase()), false)
  assert.equal(isCanonicalUuidV4('a1111111-b222-1c33-8d44-e5555555555f'), false)
  assert.equal(isCanonicalUuidV4('a1111111-b222-4c33-0d44-e5555555555f'), false)
  assert.equal(isCanonicalUuidV4('not-a-uuid'), false)
})

void test('buildForkPayload allowlists fields and enforces constraints', () => {
  const input = {
    sourceSessionId: 'src-1',
    sourceTurnId: ' turn-9 ',
    targetSessionId: TARGET,
    targetContext: { kind: 'shared' },
    targetPlacement: 'side-panel',
    requestedByUserId: 'evil-user'
  }
  const payload = buildForkPayload(input)
  assert.deepEqual(payload, {
    op: 'fork',
    sourceSessionId: 'src-1',
    sourceTurnId: 'turn-9',
    targetSessionId: TARGET,
    targetContext: { kind: 'shared' },
    targetPlacement: 'side-panel'
  })
  assert.equal('requestedByUserId' in payload, false)

  assert.throws(
    () => buildForkPayload({ ...input, targetSessionId: TARGET.toUpperCase() }),
    /invalidRequest/
  )
  assert.throws(() => buildForkPayload({ ...input, sourceSessionId: TARGET }), /invalidRequest/)
  assert.throws(() => buildForkPayload({ ...input, sourceSessionId: 'ps1_secret' }), /unauthorized/)
  assert.throws(
    () => buildForkPayload({ ...input, targetContext: { kind: 'new-session' } }),
    /invalidRequest/
  )
  assert.throws(
    () =>
      buildForkPayload({
        ...input,
        targetContext: { kind: 'new-worktree', acknowledgeDirtySource: true }
      }),
    /invalidRequest/
  )
  assert.throws(() => buildForkPayload({ ...input, sourceTurnId: 'bad\nturn' }), /invalidRequest/)
})

void test('branchApi parses relations and strips inaccessible metadata', async () => {
  const seen = []
  const api = branchApi(async (data) => {
    seen.push(data)
    return {
      sessionId: 's-1',
      parentSessionId: null,
      parentConversationId: {
        id: 'p-1',
        exists: true,
        accessible: true,
        archived: false,
        title: 'Root'
      },
      openedBySessionId: {
        id: 'o-1',
        exists: true,
        accessible: false,
        title: 'ShouldNotLeak',
        archived: true
      },
      openedByRootSessionId: { id: 'missing-1', exists: false, accessible: false },
      children: null,
      childrenAvailable: false,
      childrenReason: 'children_index_unavailable'
    }
  })

  const result = await api.relations('s-1')
  assert.deepEqual(seen, [{ op: 'relations', sessionId: 's-1' }])
  assert.equal(result.parentConversationId?.title, 'Root')
  assert.deepEqual(result.openedBySessionId, { id: 'o-1', exists: true, accessible: false })
  assert.equal(result.childrenAvailable, false)
  assert.equal(result.children, null)
})

void test('branchApi handles fork dirty confirmation and rejects malformed envelopes', async () => {
  let calls = 0
  const api = branchApi(async (data) => {
    calls += 1
    assert.equal(data.op, 'fork')
    return {
      type: 'session/fork_response',
      sourceSessionId: 'src-1',
      targetSessionId: TARGET,
      success: false,
      disposition: 'confirmation-required',
      reason: 'SOURCE_WORKTREE_DIRTY',
      partial: false,
      warnings: [{ code: 'HISTORICAL_TURN_DIFF_UNAVAILABLE', message: 'no diff' }]
    }
  })

  const res = await api.fork({
    sourceSessionId: 'src-1',
    sourceTurnId: 'turn-1',
    targetSessionId: TARGET,
    targetContext: { kind: 'new-worktree' }
  })
  assert.equal(calls, 1)
  assert.equal(res.disposition, 'confirmation-required')
  assert.equal(res.reason, 'SOURCE_WORKTREE_DIRTY')
  assert.equal(res.warnings.length, 1)

  const badApi = branchApi(async () => ({
    type: 'session/fork_response',
    sourceSessionId: 'wrong',
    targetSessionId: TARGET,
    success: true,
    partial: false,
    warnings: []
  }))
  await assert.rejects(
    () =>
      badApi.fork({
        sourceSessionId: 'src-1',
        sourceTurnId: 'turn-1',
        targetSessionId: TARGET
      }),
    /unconfirmed/
  )
})

void test('branchApi setParent supports detach null and rejects mismatched reply', async () => {
  const seen = []
  const api = branchApi(async (data) => {
    seen.push(data)
    return { sessionId: 's-1', parentConversationId: null }
  })
  const res = await api.setParent('s-1', null)
  assert.deepEqual(seen, [{ op: 'setParent', sessionId: 's-1', parentConversationId: null }])
  assert.deepEqual(res, { sessionId: 's-1', parentConversationId: null })

  const bad = branchApi(async () => ({ sessionId: 'other', parentConversationId: null }))
  await assert.rejects(() => bad.setParent('s-1', 'p-1'), /unconfirmed/)
})
