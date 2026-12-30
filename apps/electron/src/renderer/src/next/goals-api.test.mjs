import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_GOAL_OBJECTIVE_BYTES,
  MAX_GOAL_OBJECTIVE_CHARS,
  canControlGoal,
  goalsApi
} from './goals-api.ts'

void test('goalsApi sends exact contract payloads and never retries failures', async () => {
  const calls = []
  const api = goalsApi(async (action, data) => {
    calls.push([action, data])
    if (data.op === 'generateTitle') throw new Error('unconfirmed')
    return data.op === 'get'
      ? { op: data.op, sessionId: data.sessionId, goal: null }
      : { ...data, accepted: true, disposition: 'queued' }
  })

  await api.get('s-1')
  assert.equal((await api.control('s-1', 'set', '  ship v2\nverify  ')).disposition, 'queued')
  await api.control('s-1', 'pause')
  await api.control('s-1', 'resume')
  await api.control('s-1', 'clear')
  await assert.rejects(() => api.generateTitle('s-1'), /unconfirmed/)

  assert.deepEqual(calls, [
    ['nextGoals', { op: 'get', sessionId: 's-1' }],
    ['nextGoals', { op: 'control', sessionId: 's-1', action: 'set', objective: 'ship v2\nverify' }],
    ['nextGoals', { op: 'control', sessionId: 's-1', action: 'pause' }],
    ['nextGoals', { op: 'control', sessionId: 's-1', action: 'resume' }],
    ['nextGoals', { op: 'control', sessionId: 's-1', action: 'clear' }],
    ['nextGoals', { op: 'generateTitle', sessionId: 's-1' }]
  ])
})

void test('late replies cannot update another goal or report a rejected request as applied', async () => {
  const api = goalsApi(async (_action, data) =>
    data.op === 'control'
      ? { ...data, accepted: true, disposition: 'error' }
      : { ...data, sessionId: 'another-session' }
  )
  await assert.rejects(api.get('s-1'), /unconfirmed/)
  await assert.rejects(api.control('s-1', 'pause'), /unconfirmed/)
  await assert.rejects(api.generateTitle('s-1'), /unconfirmed/)
})

void test('goalsApi validates sessionId, objective bounds, and action gating', () => {
  const api = goalsApi(async () => {
    throw new Error('should not dispatch')
  })

  for (const badId of ['', ' s1', 's1 ', 's\x001', 'a'.repeat(129)]) {
    assert.throws(() => api.get(badId), /invalidRequest/)
  }
  for (const badObj of [
    '',
    '   ',
    'a'.repeat(MAX_GOAL_OBJECTIVE_CHARS + 1),
    '中'.repeat(Math.floor(MAX_GOAL_OBJECTIVE_BYTES / 3) + 1),
    'bad\rline',
    'bad\x00char'
  ]) {
    assert.throws(() => api.control('s-1', 'set', badObj), /invalidRequest/)
  }
  assert.throws(() => api.control('s-1', 'set'), /invalidRequest/)
  assert.throws(() => api.control('s-1', 'pause', 'nope'), /invalidRequest/)
  assert.throws(() => api.control('s-1', 'clear', ''), /invalidRequest/)

  assert.equal(canControlGoal(null, 'set'), true)
  assert.equal(canControlGoal(null, 'pause'), false)
  assert.equal(canControlGoal(null, 'clear'), false)
  assert.equal(canControlGoal({ status: 'active' }, 'pause'), true)
  assert.equal(canControlGoal({ status: 'active' }, 'resume'), false)
  assert.equal(canControlGoal({ status: 'paused' }, 'resume'), true)
  assert.equal(canControlGoal({ status: 'cleared' }, 'clear'), false)
  assert.equal(canControlGoal({ status: 'completed' }, 'clear'), true)
})
