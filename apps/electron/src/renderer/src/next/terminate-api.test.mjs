import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_TERMINATE_ID_BYTES,
  formatTerminateError,
  terminateApi,
  validTerminateToken
} from './terminate-api.ts'

void test('terminateApi sends exact target-bound payloads without forbidden fields and never retries', async () => {
  const calls = []
  const api = terminateApi(async (payload) => {
    calls.push(payload)
    if (payload.action === 'terminateTarget') {
      return {
        sessionId: 's1',
        target: {
          runtimeId: 'rt-1',
          agentInstanceId: 'loro-warm-2',
          activeTurnId: 't-9',
          stopping: false
        }
      }
    }
    return { sessionId: 's1', terminated: true }
  })

  const probed = await api.target('s1')
  assert.deepEqual(probed, {
    sessionId: 's1',
    target: {
      runtimeId: 'rt-1',
      agentInstanceId: 'loro-warm-2',
      activeTurnId: 't-9',
      stopping: false
    }
  })
  assert.deepEqual(calls[0], { action: 'terminateTarget', sessionId: 's1' })

  const done = await api.execute('s1', probed.target)
  assert.deepEqual(done, { sessionId: 's1', terminated: true })
  assert.deepEqual(calls[1], {
    action: 'terminate',
    sessionId: 's1',
    expectedRuntimeId: 'rt-1',
    expectedAgentInstanceId: 'loro-warm-2',
    expectedTurnId: 't-9'
  })
  for (const forbidden of ['userId', 'machineId', 'workspaceId', 'expectedRevision']) {
    assert.equal(forbidden in calls[1], false)
  }

  // Idle target explicitly binds expectedTurnId: null.
  await api.execute('s1', {
    runtimeId: 'rt-1',
    agentInstanceId: 'loro-warm-2',
    activeTurnId: null,
    stopping: false
  })
  assert.equal(calls[2].expectedTurnId, null)
  assert.equal(calls.length, 3)
})

void test('terminateApi rejects invalid tokens pre-call and treats mismatched replies as unconfirmed', async () => {
  let called = 0
  const api = terminateApi(async () => {
    called += 1
    return { sessionId: 'other', terminated: true }
  })
  assert.equal(validTerminateToken('', MAX_TERMINATE_ID_BYTES), false)
  assert.equal(validTerminateToken('bad\0id', MAX_TERMINATE_ID_BYTES), false)
  assert.equal(validTerminateToken('bad\nid', MAX_TERMINATE_ID_BYTES), false)
  assert.equal(validTerminateToken(' s1 ', MAX_TERMINATE_ID_BYTES), false)
  assert.equal(
    validTerminateToken('a'.repeat(MAX_TERMINATE_ID_BYTES + 1), MAX_TERMINATE_ID_BYTES),
    false
  )

  await assert.rejects(api.target('bad\0id'), /invalidRequest/)
  await assert.rejects(
    api.execute('s1', {
      runtimeId: ' ',
      agentInstanceId: 'a',
      activeTurnId: null,
      stopping: false
    }),
    /invalidRequest/
  )
  assert.equal(called, 0)

  await assert.rejects(api.target('s1'), /unconfirmed/)
  assert.equal(called, 1)

  const badExec = terminateApi(async () => ({ sessionId: 's1', terminated: false }))
  await assert.rejects(
    badExec.execute('s1', {
      runtimeId: 'rt-1',
      agentInstanceId: 'inst-1',
      activeTurnId: null,
      stopping: false
    }),
    /unconfirmed/
  )

  assert.match(formatTerminateError(new Error('stale'), false), /new turn/i)
  assert.match(formatTerminateError(new Error('unconfirmed'), true), /未自动重试/)
})

void test('termination requires an explicit idle or active turn and a live target', async () => {
  const observed = { runtimeId: 'rt', agentInstanceId: 'inst', stopping: false }
  for (const target of [undefined, observed, { ...observed, activeTurnId: 'bad\nid' }]) {
    const api = terminateApi(async () => ({ sessionId: 's', target }))
    await assert.rejects(api.target('s'), /unconfirmed/)
  }
  const missing = terminateApi(async () => ({ sessionId: 's', target: null }))
  assert.equal((await missing.target('s')).target, null)
  await assert.rejects(
    missing.execute('s', { ...observed, activeTurnId: null, stopping: true }),
    /busy/
  )
})
