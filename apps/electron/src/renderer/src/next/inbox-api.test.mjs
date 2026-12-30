import assert from 'node:assert/strict'
import test from 'node:test'
import {
  automationGuardKey,
  canCancelAutomation,
  canCancelOperation,
  formatInboxStatus,
  inboxApi,
  isGuardMatch,
  operationGuardKey,
  operationItems
} from './inbox-api.ts'

void test('operations list preserves unknown statuses, bounds pages and surfaces structured errors', async () => {
  const calls = []
  const api = inboxApi(async (data) => {
    calls.push(data)
    if (data.cursor === 'err') {
      return {
        op: 'operationsList',
        ok: false,
        errorCode: 'RATE_LIMIT',
        error: 'slow down',
        retryable: false
      }
    }
    return {
      op: 'operationsList',
      ok: true,
      operations: [
        {
          id: 'op-1',
          kind: 'session_chat',
          state: 'future_state_v9',
          items: Array.from({ length: 30 }, (_, i) => ({ status: `custom_${i}` }))
        }
      ],
      nextCursor: 'cursor-2'
    }
  })

  const page = await api.listOperations({ sessionId: 's-1', state: 'active', limit: 20 })
  assert.equal(page.ok, true)
  assert.equal(page.nextCursor, 'cursor-2')
  assert.equal(page.operations[0].state, 'future_state_v9')
  assert.equal(formatInboxStatus(page.operations[0].state), 'future_state_v9')
  assert.equal(operationItems(page.operations[0]).length, 20)

  const errPage = await api.listOperations({ sessionId: 's-1', cursor: 'err' })
  assert.deepEqual(errPage, {
    op: 'operationsList',
    ok: false,
    errorCode: 'RATE_LIMIT',
    error: 'slow down',
    retryable: false
  })
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], { op: 'operationsList', sessionId: 's-1', limit: 20, state: 'active' })
})

void test('validation rejects invalid ids, control chars, oversized cursors and out-of-range limits', async () => {
  const api = inboxApi(async () => {
    throw new Error('should not call backend')
  })
  await assert.rejects(() => api.listOperations({ sessionId: ' s-1 ' }), /invalidRequest/)
  await assert.rejects(() => api.listOperations({ sessionId: 's\n1' }), /invalidRequest/)
  await assert.rejects(() => api.listOperations({ sessionId: 's-1', limit: 0 }), /invalidRequest/)
  await assert.rejects(() => api.listOperations({ sessionId: 's-1', limit: 51 }), /invalidRequest/)
  await assert.rejects(
    () => api.listOperations({ sessionId: 's-1', cursor: 'c'.repeat(513) }),
    /invalidRequest/
  )
  await assert.rejects(
    () => api.listActivities({ before: { updatedAt: Number.MAX_SAFE_INTEGER + 1, id: 'a-1' } }),
    /invalidRequest/
  )
  await assert.rejects(() => api.showAutomation(''), /invalidRequest/)
})

void test('cancel guards refuse expired, terminal and unknown states without issuing RPC', async () => {
  const now = 1_700_000_000_000
  let called = 0
  const api = inboxApi(async () => {
    called += 1
    throw new Error('unexpected call')
  })

  const expiredOp = { id: 'op-1', state: 'active', deadlineAt: new Date(now).toISOString() }
  const finishedOp = { id: 'op-2', state: 'finished' }
  const unknownOp = { id: 'op-3', state: 'awaiting_v9' }
  assert.equal(canCancelOperation(expiredOp, now), false)
  assert.equal(canCancelOperation(finishedOp, now), false)
  assert.equal(canCancelOperation(unknownOp, now), false)
  await assert.rejects(() => api.cancelOperation('s-1', expiredOp, now), /stale/)
  await assert.rejects(() => api.cancelOperation('s-1', finishedOp, now), /stale/)
  await assert.rejects(() => api.cancelOperation('s-1', unknownOp, now), /stale/)

  const expiredAuto = { id: 'w-1', state: 'waiting', expiresAt: now }
  const terminalAuto = { id: 'w-2', state: 'expired' }
  const unknownAuto = { id: 'w-3', state: 'interrupted_v3' }
  assert.equal(canCancelAutomation(expiredAuto, now), false)
  assert.equal(canCancelAutomation(terminalAuto, now), false)
  assert.equal(canCancelAutomation(unknownAuto, now), false)
  await assert.rejects(() => api.cancelAutomation(expiredAuto, now), /stale/)
  await assert.rejects(() => api.cancelAutomation(terminalAuto, now), /stale/)
  await assert.rejects(() => api.cancelAutomation(unknownAuto, now), /stale/)
  assert.equal(called, 0)
})

void test('mismatched ids or op envelopes fail closed with unconfirmed and guards catch drift', async () => {
  const api = inboxApi(async (data) => {
    if (data.op === 'operationGet')
      return { op: 'operationGet', ok: true, operation: { id: 'other' } }
    if (data.op === 'automationShow') return { op: 'automationShow', item: { id: 'wrong' } }
    if (data.op === 'automationCancel') return { op: 'automationCancel', result: { id: 'wrong' } }
    return { op: 'wrongOp' }
  })

  await assert.rejects(() => api.getOperation('s-1', 'op-1'), /unconfirmed/)
  await assert.rejects(() => api.showAutomation('w-1'), /unconfirmed/)
  await assert.rejects(
    () => api.cancelAutomation({ id: 'w-1', state: 'waiting' }, 1000),
    /unconfirmed/
  )
  await assert.rejects(() => api.listActivities(), /unconfirmed/)

  const opA = { id: 'op-1', state: 'active', deadlineAt: '2030-01-01T00:00:00.000Z' }
  const opB = { id: 'op-1', state: 'finished', deadlineAt: '2030-01-01T00:00:00.000Z' }
  assert.equal(isGuardMatch(operationGuardKey(opA), operationGuardKey(opB)), false)

  const autoA = { id: 'w-1', state: 'waiting', updatedAt: 100, expiresAt: 9000 }
  const autoB = { id: 'w-1', state: 'waiting', updatedAt: 101, expiresAt: 9000 }
  assert.equal(isGuardMatch(automationGuardKey(autoA), automationGuardKey(autoB)), false)
})

void test('activities pagination forwards bounded cursor and preserves unknown states', async () => {
  const calls = []
  const api = inboxApi(async (data) => {
    calls.push(data)
    return {
      op: 'activitiesList',
      items: [{ id: 'w-1', state: 'custom_wait_state' }],
      nextCursor: { updatedAt: 1234, id: 'w-1' }
    }
  })

  const page = await api.listActivities({ before: { updatedAt: 5000, id: 'w-9' }, limit: 10 })
  assert.equal(page.items[0].state, 'custom_wait_state')
  assert.deepEqual(page.nextCursor, { updatedAt: 1234, id: 'w-1' })
  assert.deepEqual(calls, [
    { op: 'activitiesList', limit: 10, before: { updatedAt: 5000, id: 'w-9' } }
  ])
})
