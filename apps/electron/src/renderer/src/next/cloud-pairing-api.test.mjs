import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildPairCancelRequest,
  buildPairCheckRequest,
  buildPairInspectRequest,
  buildPairStartRequest,
  callWithTimeout,
  cancelCloudPairing,
  canCheckOrCancelPairing,
  checkCloudPairing,
  classifyPairingError,
  CLOUD_PAIR_CANCEL_TIMEOUT_MS,
  CLOUD_PAIR_CHECK_TIMEOUT_MS,
  CLOUD_PAIR_INTERACTIVE_TIMEOUT_MS,
  inspectCloudPairing,
  isTerminalPairingState,
  parseCloudPairingResult,
  startCloudPairing
} from './cloud-pairing-api.ts'

test('pairing request builders produce exact minimal payloads and reject invalid identifiers', () => {
  assert.deepEqual(buildPairStartRequest('ws-1'), { op: 'pairStart', workspaceId: 'ws-1' })
  assert.deepEqual(buildPairCheckRequest('ws-1', 'att-1'), {
    op: 'pairCheck',
    workspaceId: 'ws-1',
    attemptId: 'att-1'
  })
  assert.deepEqual(buildPairCancelRequest('ws-1', 'att-1'), {
    op: 'pairCancel',
    workspaceId: 'ws-1',
    attemptId: 'att-1'
  })
  assert.deepEqual(buildPairInspectRequest('ws-1', 'es-7'), {
    op: 'pairInspect',
    workspaceId: 'ws-1',
    scopeId: 'es-7'
  })

  assert.throws(() => buildPairStartRequest(''), /invalidRequest/)
  assert.throws(() => buildPairStartRequest(' ws-1 '), /invalidRequest/)
  assert.throws(() => buildPairCheckRequest('ws-1', ''), /invalidRequest/)
  assert.throws(() => buildPairCancelRequest('', 'att-1'), /invalidRequest/)
  assert.throws(() => buildPairInspectRequest('ws-1', ''), /invalidRequest/)
  assert.throws(() => buildPairInspectRequest('ws-1', ' es-7 '), /invalidRequest/)
  assert.throws(() => buildPairInspectRequest('', 'es-7'), /invalidRequest/)
})

test('parseCloudPairingResult strips unexpected fields and rejects mismatched IDs or bad states', () => {
  const parsed = parseCloudPairingResult(
    {
      workspaceId: 'ws-1',
      attemptId: 'att-9',
      state: 'waiting',
      expiresAt: 1735600000000,
      secret: 'must-drop',
      qr: 'must-drop',
      token: 'must-drop'
    },
    'ws-1',
    'att-9'
  )
  assert.deepEqual(parsed, {
    workspaceId: 'ws-1',
    attemptId: 'att-9',
    state: 'waiting',
    expiresAt: 1735600000000
  })
  assert.deepEqual(Object.keys(parsed).sort(), ['attemptId', 'expiresAt', 'state', 'workspaceId'])

  assert.equal(
    parseCloudPairingResult(
      { workspaceId: 'ws-2', attemptId: 'att-9', state: 'waiting', expiresAt: 10 },
      'ws-1'
    ),
    null
  )
  assert.equal(
    parseCloudPairingResult(
      { workspaceId: 'ws-1', attemptId: 'att-other', state: 'joined', expiresAt: 10 },
      'ws-1',
      'att-9'
    ),
    null
  )
  assert.equal(
    parseCloudPairingResult(
      { workspaceId: 'ws-1', attemptId: 'att-9', state: 'bogus', expiresAt: 10 },
      'ws-1'
    ),
    null
  )
  assert.equal(
    parseCloudPairingResult(
      { workspaceId: 'ws-1', attemptId: 'att-9', state: 'waiting', expiresAt: -1 },
      'ws-1'
    ),
    null
  )
  assert.equal(parseCloudPairingResult(null, 'ws-1'), null)
})

test('pairing helpers send single calls with no replay and validate replies', async () => {
  assert.equal(CLOUD_PAIR_CHECK_TIMEOUT_MS, 12_000)
  assert.equal(CLOUD_PAIR_CANCEL_TIMEOUT_MS, 12_000)
  assert.equal(CLOUD_PAIR_INTERACTIVE_TIMEOUT_MS, 180_000)

  const seen = []
  const call = async (data) => {
    seen.push(data)
    if (data.op === 'pairStart') {
      return {
        workspaceId: data.workspaceId,
        attemptId: 'att-1',
        state: 'waiting',
        expiresAt: 1000,
        code: 'must-drop'
      }
    }
    if (data.op === 'pairCheck') {
      return {
        workspaceId: data.workspaceId,
        attemptId: data.attemptId,
        state: 'joined',
        expiresAt: 1000
      }
    }
    if (data.op === 'pairCancel') {
      return {
        workspaceId: data.workspaceId,
        attemptId: data.attemptId,
        state: 'cancelled',
        expiresAt: 1000
      }
    }
    return {
      workspaceId: data.workspaceId,
      attemptId: 'att-2',
      state: 'approved',
      expiresAt: 2000
    }
  }

  assert.deepEqual(await startCloudPairing(call, 'ws-1'), {
    workspaceId: 'ws-1',
    attemptId: 'att-1',
    state: 'waiting',
    expiresAt: 1000
  })
  assert.deepEqual(await checkCloudPairing(call, 'ws-1', 'att-1'), {
    workspaceId: 'ws-1',
    attemptId: 'att-1',
    state: 'joined',
    expiresAt: 1000
  })
  assert.deepEqual(await cancelCloudPairing(call, 'ws-1', 'att-1'), {
    workspaceId: 'ws-1',
    attemptId: 'att-1',
    state: 'cancelled',
    expiresAt: 1000
  })
  assert.deepEqual(await inspectCloudPairing(call, 'ws-1', 'es-42'), {
    workspaceId: 'ws-1',
    attemptId: 'att-2',
    state: 'approved',
    expiresAt: 2000
  })
  assert.equal(seen.length, 4)

  await assert.rejects(
    checkCloudPairing(
      async () => ({ workspaceId: 'ws-1', attemptId: 'att-wrong', state: 'joined', expiresAt: 1 }),
      'ws-1',
      'att-1'
    ),
    /unconfirmed/
  )
})

test('callWithTimeout rejects slow operations and state/error helpers match contract', async () => {
  await assert.rejects(callWithTimeout(new Promise(() => {}), 20), /timeout/)
  assert.equal(classifyPairingError(new Error('timeout')), 'timeout')
  assert.equal(classifyPairingError({ code: 'unauthorized' }), 'unauthorized')
  assert.equal(classifyPairingError(new Error('secret internal text')), 'unknown')

  for (const terminal of ['joined', 'approved', 'declined', 'withdrawn', 'expired', 'cancelled']) {
    assert.equal(isTerminalPairingState(terminal), true)
    assert.equal(
      canCheckOrCancelPairing({
        workspaceId: 'ws-1',
        attemptId: 'a',
        state: terminal,
        expiresAt: 1
      }),
      false
    )
  }
  for (const active of ['waiting', 'unknown']) {
    assert.equal(isTerminalPairingState(active), false)
    assert.equal(
      canCheckOrCancelPairing({ workspaceId: 'ws-1', attemptId: 'a', state: active, expiresAt: 1 }),
      true
    )
  }
  assert.equal(canCheckOrCancelPairing(null), false)
})
