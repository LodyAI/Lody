import assert from 'node:assert/strict'
import test from 'node:test'

import {
  applyConfirmedMove,
  getS3Copy,
  isPermissionError,
  isUnknownOutcomeError,
  resolveComposeMode
} from './send-mode.ts'

function item(id) {
  return {
    queueItemId: id,
    inputId: `in-${id}`,
    text: `text-${id}`,
    paused: false,
    editing: false,
    truncated: false
  }
}

void test('resolveComposeMode sends plainly without an active turn and binds expectedTurnId when active', () => {
  for (const choice of ['queue', 'steer', 'interruptAndSend']) {
    assert.deepEqual(resolveComposeMode(choice, null), { mode: 'send' })
    assert.deepEqual(resolveComposeMode(choice, ''), { mode: 'send' })
    assert.deepEqual(resolveComposeMode(choice, '   '), { mode: 'send' })
  }

  assert.deepEqual(resolveComposeMode('queue', 'turn-abc'), { mode: 'queue' })
  assert.deepEqual(resolveComposeMode('steer', '  turn-abc  '), {
    mode: 'steer',
    expectedTurnId: 'turn-abc'
  })
  assert.deepEqual(resolveComposeMode('interruptAndSend', 'turn-xyz'), {
    mode: 'interruptAndSend',
    expectedTurnId: 'turn-xyz'
  })
})

void test('applyConfirmedMove reorders within a page and handles global tail moves', () => {
  const rows = [item('q1'), item('q2'), item('q3')]

  assert.deepEqual(
    applyConfirmedMove(rows, 'q2', 'q1', false).map((r) => r.queueItemId),
    ['q2', 'q1', 'q3']
  )
  assert.deepEqual(
    applyConfirmedMove(rows, 'q1', 'q3', false).map((r) => r.queueItemId),
    ['q2', 'q1', 'q3']
  )
  assert.deepEqual(
    applyConfirmedMove(rows, 'q1', null, false).map((r) => r.queueItemId),
    ['q2', 'q3', 'q1']
  )
  assert.deepEqual(
    applyConfirmedMove(rows, 'q1', null, true).map((r) => r.queueItemId),
    ['q2', 'q3']
  )
  assert.deepEqual(
    applyConfirmedMove(rows, 'missing', 'q1', false).map((r) => r.queueItemId),
    ['q1', 'q2', 'q3']
  )
  assert.deepEqual(
    applyConfirmedMove(rows, 'q1', 'missing', false).map((r) => r.queueItemId),
    ['q1', 'q2', 'q3']
  )
})

void test('error classifiers distinguish permission loss and unknown outcomes', () => {
  assert.equal(isPermissionError(new Error('Forbidden')), true)
  assert.equal(isPermissionError('e2ee_workspace_locked'), true)
  assert.equal(isPermissionError(new Error('timeout')), false)

  assert.equal(isUnknownOutcomeError(new Error('unconfirmed')), true)
  assert.equal(isUnknownOutcomeError(new Error('request timed out')), true)
  assert.equal(isUnknownOutcomeError(new Error('Forbidden')), false)
})

void test('getS3Copy selects localized zh and en labels with bound turn title', () => {
  const zh = getS3Copy({ send: '发送' })
  const en = getS3Copy({ send: 'Send' })

  assert.equal(zh.modeQueue, '排队')
  assert.equal(zh.modeSteer, '插话')
  assert.equal(zh.modeInterrupt, '打断并发送')
  assert.match(zh.boundTurnTitle('1234567890abcdef'), /1234567890ab/)

  assert.equal(en.modeQueue, 'Queue')
  assert.equal(en.modeSteer, 'Steer')
  assert.equal(en.modeInterrupt, 'Interrupt & send')
  assert.match(en.boundTurnTitle('1234567890abcdef'), /1234567890ab/)
})
