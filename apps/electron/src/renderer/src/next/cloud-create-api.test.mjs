import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CLOUD_CREATE_MAX_LIMIT,
  CLOUD_SEND_MAX_BYTES,
  applyCreateTicketOutcome,
  buildCloudCreateOptionsRequest,
  buildCloudCreateReceiptRequest,
  buildCloudCreateSubmitRequest,
  canCheckCloudCreateReceipt,
  cloudCreateApi,
  demoteSubmittingCloudCreate,
  parseCloudCreateOptions,
  parseCloudCreateReceipt,
  shouldLoadCloudCreateOptions
} from './cloud-create-api.ts'

const scope = { workspaceId: 'ws-1', scopeId: 'sc-1' }

test('buildCloudCreateOptionsRequest omits undefined after and enforces 1..=20 limit', () => {
  const req = buildCloudCreateOptionsRequest(scope)
  assert.deepEqual(req, {
    op: 'createOptions',
    workspaceId: 'ws-1',
    scopeId: 'sc-1',
    limit: 20
  })
  assert.equal('after' in req, false)
  assert.throws(() => buildCloudCreateOptionsRequest(scope, { limit: 0 }), /invalidRequest/)
  assert.throws(
    () => buildCloudCreateOptionsRequest(scope, { limit: CLOUD_CREATE_MAX_LIMIT + 1 }),
    /invalidRequest/
  )
  assert.throws(() => buildCloudCreateOptionsRequest(scope, { after: '' }), /invalidRequest/)
})

test('parseCloudCreateOptions allowlists fields, deduplicates optionId and caps at 20', () => {
  const many = Array.from({ length: CLOUD_CREATE_MAX_LIMIT + 5 }, (_, i) => ({
    optionId: `opt-${i}`,
    machineName: `Machine ${i}`,
    agentName: 'Codex',
    projectName: 'Repo',
    machineId: 'secret-mid',
    rootPath: '/private/path'
  }))
  const parsed = parseCloudCreateOptions({
    sessionId: 'sess-1',
    inputId: 'in-1',
    items: [...many, many[0]],
    next: 'cur-20'
  })
  assert.ok(parsed)
  assert.equal(parsed.items.length, CLOUD_CREATE_MAX_LIMIT)
  assert.equal('machineId' in parsed.items[0], false)
  assert.equal('rootPath' in parsed.items[0], false)
  assert.equal(parsed.next, 'cur-20')

  assert.equal(
    parseCloudCreateOptions({ sessionId: '', inputId: 'in-1', items: [], next: null }),
    null
  )
  assert.equal(
    parseCloudCreateOptions({ sessionId: 's1', inputId: 'in-1', items: [], next: 123 }),
    null
  )
})

test('buildCloudCreateSubmitRequest enforces 1..=8192 UTF-8 bytes and rejects blanks', () => {
  assert.throws(
    () =>
      buildCloudCreateSubmitRequest(scope, {
        sessionId: 's1',
        inputId: 'i1',
        optionId: 'o1',
        text: '   '
      }),
    /invalidRequest/
  )
  assert.throws(
    () =>
      buildCloudCreateSubmitRequest(scope, {
        sessionId: 's1',
        inputId: 'i1',
        optionId: 'o1',
        text: 'x'.repeat(CLOUD_SEND_MAX_BYTES + 1)
      }),
    /tooLarge/
  )
  const receiptReq = buildCloudCreateReceiptRequest(scope, { sessionId: 's1', inputId: 'i1' })
  assert.deepEqual(receiptReq, {
    op: 'createReceipt',
    workspaceId: 'ws-1',
    scopeId: 'sc-1',
    sessionId: 's1',
    inputId: 'i1'
  })
})

test('parseCloudCreateReceipt and ticket fencing fail closed on mismatch or cross-account', () => {
  assert.equal(
    parseCloudCreateReceipt(
      { sessionId: 'other', inputId: 'i1', state: 'accepted' },
      { sessionId: 's1', inputId: 'i1' }
    ),
    null
  )
  assert.deepEqual(
    parseCloudCreateReceipt(
      { sessionId: 's1', inputId: 'i1', state: 'unknown' },
      { sessionId: 's1', inputId: 'i1' }
    ),
    { sessionId: 's1', inputId: 'i1', state: 'unknown' }
  )

  const pending = {
    workspaceId: 'ws-1',
    sessionId: 's1',
    inputId: 'i1',
    optionId: 'o1',
    text: 'hello',
    state: 'submitting'
  }
  const demoted = demoteSubmittingCloudCreate(pending)
  assert.equal(demoted?.state, 'unknown')
  assert.equal(canCheckCloudCreateReceipt(demoted, 'ws-1', true), true)
  assert.equal(canCheckCloudCreateReceipt(demoted, 'ws-1', false), false)
  assert.equal(canCheckCloudCreateReceipt(demoted, 'ws-2', true), false)

  const wrongTicket = applyCreateTicketOutcome(
    demoted,
    { workspaceId: 'ws-1', sessionId: 's1', inputId: 'other' },
    'accepted'
  )
  assert.equal(wrongTicket.matched, false)
  assert.equal(wrongTicket.nextPending?.state, 'unknown')

  const accepted = applyCreateTicketOutcome(
    demoted,
    { workspaceId: 'ws-1', sessionId: 's1', inputId: 'i1' },
    'accepted'
  )
  assert.equal(accepted.matched, true)
  assert.equal(accepted.nextPending, null)
  assert.equal(accepted.clearDraftIfEqual, 'hello')
})

test('cloudCreateApi throws unconfirmed on malformed responses', async () => {
  const api = cloudCreateApi(async () => ({ bad: true }))
  await assert.rejects(() => api.createOptions(scope), /unconfirmed/)
  await assert.rejects(
    () => api.createReceipt(scope, { sessionId: 's1', inputId: 'i1' }),
    /unconfirmed/
  )
})

test('shouldLoadCloudCreateOptions skips option allocation while pending or read-only', () => {
  assert.equal(shouldLoadCloudCreateOptions({ writable: true, hasPending: false }), true)
  assert.equal(shouldLoadCloudCreateOptions({ writable: true, hasPending: true }), false)
  assert.equal(shouldLoadCloudCreateOptions({ writable: false, hasPending: false }), false)
  assert.equal(shouldLoadCloudCreateOptions({ writable: false, hasPending: true }), false)
})
