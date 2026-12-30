import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isOpenedByNavigable,
  isStaleRelationsError,
  mergeChildrenPage,
  navigableChildId,
  navigableEdgeId,
  navigableTargetId,
  relationsApi
} from './relations-api.ts'

const availableEdge = {
  status: 'available',
  navigable: true,
  id: 'sess-parent',
  title: 'Parent',
  sessionState: 'idle',
  archived: false,
  isTabClosed: false,
  collaborationStopped: false
}
const redactedEdge = { status: 'unavailable', navigable: false }
const mkChild = (id, kind = 'physical') => ({
  id,
  kind,
  title: `Child ${id}`,
  sessionState: 'idle',
  archived: false,
  isTabClosed: false,
  collaborationStopped: false,
  navigable: true
})

void test('navigableEdgeId, navigableChildId, and navigableTargetId refuse redacted or malformed entries', () => {
  assert.equal(navigableEdgeId(availableEdge), 'sess-parent')
  assert.equal(navigableEdgeId(availableEdge, false), null)
  assert.equal(navigableEdgeId(redactedEdge), null)
  assert.equal(navigableEdgeId(undefined), null)
  assert.equal(navigableEdgeId({ ...availableEdge, id: '   ' }), null)

  assert.equal(navigableChildId(mkChild('c1')), 'c1')
  assert.equal(navigableChildId({ ...mkChild('c1'), navigable: false }), null)
  assert.equal(navigableChildId({ ...mkChild('   ') }), null)

  assert.equal(
    navigableTargetId({
      status: 'running',
      accessible: true,
      navigable: true,
      sessionId: 'child-1',
      title: 'Child',
      sessionState: 'running',
      archived: false
    }),
    'child-1'
  )
  assert.equal(navigableTargetId({ status: 'unknown', accessible: false, navigable: false }), null)
})

void test('isOpenedByNavigable fails closed when openedByRoot is unavailable', () => {
  assert.equal(
    isOpenedByNavigable({
      openedBy: availableEdge,
      openedByRoot: redactedEdge,
      openedByNavigable: true
    }),
    false
  )
  assert.equal(
    isOpenedByNavigable({
      openedBy: availableEdge,
      openedByRoot: availableEdge,
      openedByNavigable: true
    }),
    true
  )
  assert.equal(
    isOpenedByNavigable({
      openedBy: redactedEdge,
      openedByNavigable: true
    }),
    false
  )
})

void test('mergeChildrenPage deduplicates same revision and refuses cross-revision splicing', () => {
  const sameRev = mergeChildrenPage(
    { revision: 5, items: [mkChild('c1'), mkChild('c2', 'logical')] },
    {
      op: 'children',
      sessionId: 'p1',
      revision: 5,
      coverage: 'complete',
      items: [mkChild('c2', 'logical'), mkChild('c3')],
      nextCursor: 'tok-2'
    }
  )
  assert.equal(sameRev.ok, true)
  assert.deepEqual(
    sameRev.items.map((c) => c.id),
    ['c1', 'c2', 'c3']
  )
  assert.equal(sameRev.nextCursor, 'tok-2')

  const staleRev = mergeChildrenPage(
    { revision: 5, items: [mkChild('c1')] },
    {
      op: 'children',
      sessionId: 'p1',
      revision: 6,
      coverage: 'complete',
      items: [mkChild('c2')]
    }
  )
  assert.deepEqual(staleRev, { ok: false, reason: 'staleRevision' })
  assert.equal(isStaleRelationsError(new Error('stale')), true)
  assert.equal(isStaleRelationsError(new Error('busy')), false)
})

void test('relationsApi forwards strictly typed read-only requests and clamps limit', async () => {
  const calls = []
  const api = relationsApi(async (data) => {
    calls.push(data)
    return { ok: true }
  })
  await api.get('s1')
  await api.children('s1', { limit: 99, cursor: 'opaque-uuid' })
  await api.delegations('s1', { state: 'active', limit: 99, cursor: 'c1' })
  assert.deepEqual(calls, [
    { op: 'get', sessionId: 's1' },
    { op: 'children', sessionId: 's1', limit: 20, cursor: 'opaque-uuid' },
    { op: 'delegations', sessionId: 's1', state: 'active', limit: 20, cursor: 'c1' }
  ])
})
