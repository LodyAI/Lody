import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CLOUD_SEND_MAX_BYTES,
  applyTicketOutcome,
  buildCloudInputReceiptRequest,
  buildCloudInputStateRequest,
  buildCloudInputSubmitRequest,
  buildCloudTurnStopRequest,
  canCheckPendingReceipt,
  classifyHistoryError,
  cloudSendApi,
  demoteSubmittingPending,
  parseCloudInputReceipt,
  parseCloudInputState,
  parseCloudTurnStopResult,
  validateCloudSendText
} from './cloud-send-api.ts'

const handle = {
  workspaceId: 'w1',
  scopeId: 'sc1',
  sessionId: 's1',
  historyId: 'h1'
}

test('validateCloudSendText enforces non-blank and 1..=8192 UTF-8 bytes', () => {
  assert.deepEqual(validateCloudSendText('   \n\t '), { ok: false, reason: 'empty', byteLength: 6 })
  assert.deepEqual(validateCloudSendText('hello'), { ok: true, byteLength: 5 })
  const maxCjk = '中'.repeat(Math.floor(CLOUD_SEND_MAX_BYTES / 3))
  assert.equal(validateCloudSendText(maxCjk).ok, true)
  const over = 'a'.repeat(CLOUD_SEND_MAX_BYTES + 1)
  assert.deepEqual(validateCloudSendText(over), {
    ok: false,
    reason: 'tooLarge',
    byteLength: CLOUD_SEND_MAX_BYTES + 1
  })
})

test('parseCloudInputState fails closed when inputId or activeTurnId is missing', () => {
  assert.deepEqual(
    parseCloudInputState({
      targetId: 't1',
      inputId: null,
      activeTurnId: null,
      canSend: true,
      canStop: true,
      secret: 'drop'
    }),
    {
      targetId: 't1',
      inputId: null,
      activeTurnId: null,
      canSend: false,
      canStop: false
    }
  )
  assert.deepEqual(
    parseCloudInputState({
      targetId: 't1',
      inputId: 'in1',
      activeTurnId: 'turn1',
      canSend: true,
      canStop: true
    }),
    {
      targetId: 't1',
      inputId: 'in1',
      activeTurnId: 'turn1',
      canSend: true,
      canStop: true
    }
  )
  assert.equal(
    parseCloudInputState({
      targetId: '',
      inputId: null,
      activeTurnId: null,
      canSend: false,
      canStop: false
    }),
    null
  )
})

test('receipt and stop parsers enforce exact targetId/inputId and valid states', () => {
  assert.deepEqual(
    parseCloudInputReceipt(
      { targetId: 't1', inputId: 'in1', state: 'accepted' },
      { targetId: 't1', inputId: 'in1' }
    ),
    { targetId: 't1', inputId: 'in1', state: 'accepted' }
  )
  assert.equal(
    parseCloudInputReceipt(
      { targetId: 't2', inputId: 'in1', state: 'accepted' },
      { targetId: 't1', inputId: 'in1' }
    ),
    null
  )
  assert.equal(
    parseCloudInputReceipt(
      { targetId: 't1', inputId: 'in2', state: 'unknown' },
      { targetId: 't1', inputId: 'in1' }
    ),
    null
  )
  assert.equal(
    parseCloudInputReceipt(
      { targetId: 't1', inputId: 'in1', state: 'done' },
      { targetId: 't1', inputId: 'in1' }
    ),
    null
  )
  assert.deepEqual(parseCloudTurnStopResult({ state: 'acknowledged' }), { state: 'acknowledged' })
  assert.deepEqual(parseCloudTurnStopResult({ state: 'conflict' }), { state: 'conflict' })
  assert.deepEqual(parseCloudTurnStopResult({ state: 'unknown' }), { state: 'unknown' })
  assert.equal(parseCloudTurnStopResult({ state: 'stopped' }), null)
})

test('canCheckPendingReceipt requires exact sessionId and targetId match after reconnect', () => {
  const pending = {
    sessionId: 's1',
    targetId: 't1',
    inputId: 'in1',
    text: 'hi',
    state: 'unknown'
  }
  assert.equal(
    canCheckPendingReceipt(pending, 's1', {
      targetId: 't1',
      inputId: 'in2',
      activeTurnId: null,
      canSend: true,
      canStop: false
    }),
    true
  )
  assert.equal(
    canCheckPendingReceipt(pending, 's1', {
      targetId: 't2',
      inputId: 'in2',
      activeTurnId: null,
      canSend: true,
      canStop: false
    }),
    false
  )
  assert.equal(
    canCheckPendingReceipt(pending, 's2', {
      targetId: 't1',
      inputId: 'in2',
      activeTurnId: null,
      canSend: true,
      canStop: false
    }),
    false
  )
})

test('request builders and cloudSendApi transmit only contracted T2 fields', async () => {
  assert.deepEqual(buildCloudInputStateRequest(handle), { op: 'inputState', ...handle })
  assert.deepEqual(buildCloudInputSubmitRequest(handle, 't1', 'in1', 'hi'), {
    op: 'inputSubmit',
    ...handle,
    targetId: 't1',
    inputId: 'in1',
    text: 'hi'
  })
  assert.deepEqual(buildCloudInputReceiptRequest(handle, 't1', 'in1'), {
    op: 'inputReceipt',
    ...handle,
    targetId: 't1',
    inputId: 'in1'
  })
  assert.deepEqual(buildCloudTurnStopRequest(handle, 't1', 'turn1'), {
    op: 'turnStop',
    ...handle,
    targetId: 't1',
    expectedTurnId: 'turn1'
  })

  const seen = []
  const api = cloudSendApi(async (payload) => {
    seen.push(payload)
    if (payload.op === 'inputState') {
      return { targetId: 't1', inputId: 'in1', activeTurnId: 'turn1', canSend: true, canStop: true }
    }
    if (payload.op === 'inputSubmit' || payload.op === 'inputReceipt') {
      return { targetId: 't1', inputId: 'in1', state: 'unknown' }
    }
    if (payload.op === 'turnStop') return { state: 'acknowledged' }
    throw new Error('unexpected')
  })

  await api.inputState(handle)
  assert.equal((await api.inputSubmit(handle, 't1', 'in1', 'hi')).state, 'unknown')
  assert.equal((await api.inputReceipt(handle, 't1', 'in1')).state, 'unknown')
  assert.equal((await api.turnStop(handle, 't1', 'turn1')).state, 'acknowledged')
  assert.deepEqual(
    seen.map((item) => item.op),
    ['inputState', 'inputSubmit', 'inputReceipt', 'turnStop']
  )
  await assert.rejects(() => api.inputSubmit(handle, 't1', 'in1', '   '), /invalidRequest/)
})

test('storage-seal history rotation demotes submitting to unknown and consumes late matching outcome', () => {
  const submitting = {
    sessionId: 's1',
    targetId: 't1',
    inputId: 'in1',
    text: 'hello',
    state: 'submitting'
  }
  const demoted = demoteSubmittingPending(submitting)
  assert.deepEqual(demoted, { ...submitting, state: 'unknown' })
  assert.equal(demoteSubmittingPending(demoted), demoted)
  assert.equal(demoteSubmittingPending(null), null)

  // Late accepted reply matches the exact ticket even after remount demotion.
  const accepted = applyTicketOutcome(
    demoted,
    { sessionId: 's1', targetId: 't1', inputId: 'in1' },
    'accepted'
  )
  assert.deepEqual(accepted, {
    matched: true,
    nextPending: null,
    clearDraftIfEqual: 'hello'
  })

  // Late conflict keeps draft untouched for user review.
  const conflicted = applyTicketOutcome(
    demoted,
    { sessionId: 's1', targetId: 't1', inputId: 'in1' },
    'conflict'
  )
  assert.deepEqual(conflicted, {
    matched: true,
    nextPending: { ...submitting, state: 'conflict' },
    clearDraftIfEqual: null
  })

  // Mismatched ticket or cleared pending after revocation never restores text or state.
  assert.deepEqual(
    applyTicketOutcome(demoted, { sessionId: 's1', targetId: 't1', inputId: 'other' }, 'accepted'),
    { matched: false, nextPending: demoted, clearDraftIfEqual: null }
  )
  assert.deepEqual(
    applyTicketOutcome(null, { sessionId: 's1', targetId: 't1', inputId: 'in1' }, 'accepted'),
    { matched: false, nextPending: null, clearDraftIfEqual: null }
  )

  // Once a ticket is in conflict, late unknown or accepted replies must not overwrite or clear draft.
  const conflictTicket = { ...submitting, state: 'conflict' }
  assert.deepEqual(
    applyTicketOutcome(
      conflictTicket,
      { sessionId: 's1', targetId: 't1', inputId: 'in1' },
      'unknown'
    ),
    { matched: false, nextPending: conflictTicket, clearDraftIfEqual: null }
  )
  assert.deepEqual(
    applyTicketOutcome(
      conflictTicket,
      { sessionId: 's1', targetId: 't1', inputId: 'in1' },
      'accepted'
    ),
    { matched: false, nextPending: conflictTicket, clearDraftIfEqual: null }
  )
  assert.equal(
    canCheckPendingReceipt(conflictTicket, 's1', {
      targetId: 't1',
      inputId: 'in2',
      activeTurnId: null,
      canSend: true,
      canStop: false
    }),
    false
  )
})

test('classifyHistoryError isolates rotated history stale/busy without retrying auth expiry', () => {
  assert.equal(
    classifyHistoryError('unauthorized', { isTail: true, fromWait: false, busyRetryUsed: false }),
    'revoke'
  )
  assert.equal(
    classifyHistoryError('unauthorized', { isTail: false, fromWait: true, busyRetryUsed: true }),
    'revoke'
  )
  assert.equal(
    classifyHistoryError('busy', { isTail: true, fromWait: false, busyRetryUsed: false }),
    'retryTailOnce'
  )
  assert.equal(
    classifyHistoryError('busy', { isTail: true, fromWait: false, busyRetryUsed: true }),
    'displayOnly'
  )
  assert.equal(
    classifyHistoryError('busy', { isTail: false, fromWait: true, busyRetryUsed: false }),
    'displayOnly'
  )
  assert.equal(
    classifyHistoryError('busy', { isTail: false, fromWait: false, busyRetryUsed: false }),
    'displayOnly'
  )
  assert.equal(
    classifyHistoryError('stale', { isTail: true, fromWait: false, busyRetryUsed: false }),
    'probeScope'
  )
  assert.equal(
    classifyHistoryError('closed', { isTail: false, fromWait: true, busyRetryUsed: true }),
    'probeScope'
  )
  assert.equal(
    classifyHistoryError('unconfirmed', { isTail: true, fromWait: false, busyRetryUsed: false }),
    'displayOnly'
  )
})
