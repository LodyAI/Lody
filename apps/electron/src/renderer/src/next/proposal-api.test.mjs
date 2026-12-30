import assert from 'node:assert/strict'
import test from 'node:test'
import {
  canInspectProposalTurn,
  classifyProposalError,
  isValidProposalSessionId,
  isValidProposalTurnId,
  parseProposalInspectResult,
  proposalsApi
} from './proposal-api.ts'

const VALID_FP = 'a'.repeat(64)

function sampleInspectResponse(overrides = {}) {
  return {
    op: 'inspect',
    sessionId: 'sess-1',
    turnId: 'turn-1',
    version: 7,
    decideSupported: false,
    decideBlockedReason: 'missing_desktop_window_proposal_primitive',
    plans: [
      {
        turnId: 'turn-1',
        status: 'completed',
        isLatest: true,
        markdown: '1. Inspect turn',
        truncated: false
      }
    ],
    proposals: [
      {
        itemId: 'item-1',
        kind: 'schedule_edit_proposal',
        proposalId: 'prop-1',
        scheduleId: 'sched-1',
        baseActivityId: 'act-1',
        outcome: 'pending',
        requesterMatchesCaller: true,
        title: 'Daily digest',
        triggerKind: 'cron',
        patchSummary: {
          hasTitle: true,
          hasPrompt: false,
          hasRule: true,
          title: 'Daily digest v2'
        },
        fingerprint: VALID_FP,
        decideSupported: false
      }
    ],
    plansTruncated: false,
    proposalsTruncated: false,
    ...overrides
  }
}

void test('proposalsApi emits strict read-only inspect payload and exposes no decide method', async () => {
  const calls = []
  const api = proposalsApi(async (data) => {
    calls.push(data)
    return sampleInspectResponse()
  })

  assert.equal('decide' in api, false)
  const result = await api.inspect('sess-1', 'turn-1')
  assert.deepEqual(calls, [{ op: 'inspect', sessionId: 'sess-1', turnId: 'turn-1' }])
  assert.equal(result.decideSupported, false)
  assert.equal(result.proposals[0].fingerprint, VALID_FP)
  assert.equal(result.plans[0].status, 'completed')
})

void test('validates sessionId and turnId bounds without guessing IDs', async () => {
  let called = false
  const api = proposalsApi(async () => {
    called = true
    return sampleInspectResponse()
  })

  assert.equal(isValidProposalSessionId('sess-1'), true)
  assert.equal(isValidProposalSessionId(' sess-1'), false)
  assert.equal(isValidProposalSessionId('a'.repeat(129)), false)
  assert.equal(isValidProposalSessionId('bad\nid'), false)
  assert.equal(isValidProposalTurnId('turn-1'), true)
  assert.equal(isValidProposalTurnId(''), false)
  assert.equal(isValidProposalTurnId('t'.repeat(257)), false)
  assert.equal(canInspectProposalTurn('sess-1', null), false)
  assert.equal(canInspectProposalTurn('sess-1', undefined), false)

  await assert.rejects(() => api.inspect('sess-1', ''), /invalidRequest/)
  await assert.rejects(() => api.inspect('sess-1 ', 'turn-1'), /invalidRequest/)
  assert.equal(called, false)
})

void test('rejects mismatched turn/session, bad fingerprints, oversized markdown, and unknown enums', () => {
  assert.throws(
    () =>
      parseProposalInspectResult(sampleInspectResponse({ turnId: 'turn-2' }), 'sess-1', 'turn-1'),
    /stale/
  )
  assert.throws(
    () => parseProposalInspectResult(sampleInspectResponse({ op: 'decide' }), 'sess-1', 'turn-1'),
    /invalidResponse/
  )
  assert.throws(
    () =>
      parseProposalInspectResult(
        sampleInspectResponse({
          proposals: [{ ...sampleInspectResponse().proposals[0], fingerprint: 'xyz' }]
        }),
        'sess-1',
        'turn-1'
      ),
    /invalidResponse/
  )
  assert.throws(
    () =>
      parseProposalInspectResult(
        sampleInspectResponse({
          plans: [{ ...sampleInspectResponse().plans[0], markdown: 'x'.repeat(16 * 1024 + 1) }]
        }),
        'sess-1',
        'turn-1'
      ),
    /invalidResponse/
  )
  assert.throws(
    () =>
      parseProposalInspectResult(
        sampleInspectResponse({
          proposals: [{ ...sampleInspectResponse().proposals[0], kind: 'unknown_kind' }]
        }),
        'sess-1',
        'turn-1'
      ),
    /invalidResponse/
  )
  assert.equal(classifyProposalError(new Error('unsupported')), 'unsupported')
  assert.equal(classifyProposalError(new Error('unauthorized')), 'unauthorized')
  assert.equal(classifyProposalError(new Error('unexpected')), 'unknown')
})

void test('forwards optional pagination cursor and validates nextCursor and skippedMalformed', async () => {
  const calls = []
  const api = proposalsApi(async (data) => {
    calls.push(data)
    return sampleInspectResponse({
      nextCursor: 'p1:0123abcd:0:3',
      skippedMalformed: 2,
      plansTruncated: true
    })
  })

  const page = await api.inspect('sess-1', 'turn-1', 'p1:0123abcd:0:1')
  assert.deepEqual(calls, [
    { op: 'inspect', sessionId: 'sess-1', turnId: 'turn-1', cursor: 'p1:0123abcd:0:1' }
  ])
  assert.equal(page.nextCursor, 'p1:0123abcd:0:3')
  assert.equal(page.skippedMalformed, 2)

  // Missing optional fields default cleanly for backwards compatibility.
  const legacy = parseProposalInspectResult(sampleInspectResponse(), 'sess-1', 'turn-1')
  assert.equal(legacy.nextCursor, null)
  assert.equal(legacy.skippedMalformed, 0)

  await assert.rejects(() => api.inspect('sess-1', 'turn-1', 'c'.repeat(65)), /invalidRequest/)
  assert.throws(
    () =>
      parseProposalInspectResult(
        sampleInspectResponse({ nextCursor: 'bad\ncursor' }),
        'sess-1',
        'turn-1'
      ),
    /invalidResponse/
  )
  assert.throws(
    () =>
      parseProposalInspectResult(
        sampleInspectResponse({ skippedMalformed: -1 }),
        'sess-1',
        'turn-1'
      ),
    /invalidResponse/
  )
})
