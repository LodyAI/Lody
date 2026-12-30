import assert from 'node:assert/strict'
import test from 'node:test'
import { buildCancelWaitPayload } from './automation-api.ts'
import {
  automationGuardKey,
  canCancelAutomation,
  canCancelOperation,
  formatInboxStatus,
  inboxApi,
  isGuardMatch,
  isLinkedWaitActivity,
  operationGuardKey,
  operationItems,
  toSafeWaitRecord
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
  await assert.rejects(() => api.showAutomation({ id: 'receipt' }), /invalidRequest/)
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

  const expiredAuto = {
    id: 'w-1',
    sessionId: 's-1',
    state: 'waiting',
    updatedAt: 100,
    expiresAt: now
  }
  const terminalAuto = { id: 'w-2', sessionId: 's-1', state: 'expired', updatedAt: 100 }
  const unknownAuto = { id: 'w-3', sessionId: 's-1', state: 'interrupted_v3', updatedAt: 100 }
  const missingSessionAuto = { id: 'w-4', state: 'waiting', updatedAt: 100 }
  const missingUpdatedAuto = { id: 'w-5', sessionId: 's-1', state: 'waiting' }
  const matchedNoInvAuto = { id: 'w-6', sessionId: 's-1', state: 'matched', updatedAt: 100 }
  const validWait = {
    id: 'w-7',
    sessionId: 's-1',
    state: 'waiting',
    updatedAt: 100,
    expiresAt: now + 60_000
  }
  assert.equal(canCancelAutomation(expiredAuto, now), false)
  assert.equal(canCancelAutomation(terminalAuto, now), false)
  assert.equal(canCancelAutomation(unknownAuto, now), false)
  assert.equal(canCancelAutomation(missingSessionAuto, now), false)
  assert.equal(canCancelAutomation(missingUpdatedAuto, now), false)
  assert.equal(canCancelAutomation(matchedNoInvAuto, now), false)
  assert.equal(canCancelAutomation(validWait, now), true)
  assert.equal('cancelAutomation' in api, false)
  assert.equal(called, 0)
})

void test('mismatched ids or op envelopes fail closed with unconfirmed and guards catch drift', async () => {
  const api = inboxApi(async (data) => {
    if (data.op === 'operationGet')
      return { op: 'operationGet', ok: true, operation: { id: 'other' } }
    return { op: 'wrongOp' }
  })

  await assert.rejects(() => api.getOperation('s-1', 'op-1'), /unconfirmed/)
  await assert.rejects(() => api.listActivities(), /unconfirmed/)

  const opA = { id: 'op-1', state: 'active', deadlineAt: '2030-01-01T00:00:00.000Z' }
  const opB = { id: 'op-1', state: 'finished', deadlineAt: '2030-01-01T00:00:00.000Z' }
  assert.equal(isGuardMatch(operationGuardKey(opA), operationGuardKey(opB)), false)

  const autoA = { id: 'w-1', sessionId: 's-1', state: 'waiting', updatedAt: 100, expiresAt: 9000 }
  const autoB = { id: 'w-1', sessionId: 's-1', state: 'waiting', updatedAt: 101, expiresAt: 9000 }
  const autoC = { id: 'w-1', sessionId: 's-2', state: 'waiting', updatedAt: 100, expiresAt: 9000 }
  assert.equal(isGuardMatch(automationGuardKey(autoA), automationGuardKey(autoB)), false)
  assert.equal(isGuardMatch(automationGuardKey(autoA), automationGuardKey(autoC)), false)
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

void test('an activity links to its own inspected wait and cannot itself be cancelled', async () => {
  const activity = {
    kind: 'action',
    id: 'receipt-1',
    waitId: 'wait-1',
    sessionId: 's-1',
    state: 'waiting',
    updatedAt: 115
  }
  const detail = {
    id: 'wait-1',
    sessionId: 's-1',
    state: 'matched',
    updatedAt: 100,
    invocationId: 'receipt-1',
    continuation: { id: 'receipt-1', state: 'waiting' }
  }
  const api = inboxApi(async (query) => {
    if (query.op === 'activitiesList') return { op: query.op, items: [activity] }
    assert.deepEqual(query, { op: 'automationShow', itemId: 'wait-1' })
    return { op: query.op, item: detail }
  })
  const [row] = (await api.listActivities({ sessionId: 's-1' })).items
  assert.equal(isLinkedWaitActivity(row, 's-1'), true)
  assert.equal(isLinkedWaitActivity(row, 'other'), false)
  assert.equal(canCancelAutomation(row), false)
  const { item } = await api.showAutomation(row)
  assert.equal(canCancelAutomation(item), true)
  assert.deepEqual(buildCancelWaitPayload(toSafeWaitRecord(item)), {
    op: 'cancel',
    itemId: 'wait-1',
    sessionId: 's-1',
    expectedState: 'matched',
    expectedUpdatedAt: 100,
    expectedInvocationId: 'receipt-1'
  })
  for (const invalid of [
    { waitId: undefined },
    { waitId: row.id },
    { waitId: ' wait-1' },
    { sessionId: undefined },
    { kind: 'unknown' }
  ]) {
    await assert.rejects(() => api.showAutomation({ ...row, ...invalid }), /invalidRequest/)
  }
  for (const drift of [
    { id: 'other' },
    { sessionId: 'other' },
    { updatedAt: undefined },
    { invocationId: 'other', continuation: { id: 'other', state: 'waiting' } },
    { continuation: { id: 'other', state: 'waiting' } },
    { continuation: undefined }
  ]) {
    const changed = inboxApi(async () => ({ op: 'automationShow', item: { ...detail, ...drift } }))
    await assert.rejects(() => changed.showAutomation(row), /unconfirmed/)
  }
})
