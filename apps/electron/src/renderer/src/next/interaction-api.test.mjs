import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildReplyPayload,
  canFetchInlineInteractions,
  filterLiveInteractions,
  interactionApi,
  interactionKey,
  isWaitingPermissionStatus,
  nextExpiryDelayMs,
  pruneExpiredInteractions,
  reconcileSelection
} from './interaction-api.ts'

const sample = (overrides = {}) => ({
  requestId: 'req-1',
  toolCallId: 'tool-1',
  userTurnId: 'turn-1',
  assistantId: 'asst-1',
  generation: 3,
  requestedAtMs: 1000,
  deadlineMs: 5000,
  title: 'Run test suite',
  kind: 'execute',
  contextComplete: true,
  options: [
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
  ],
  ...overrides
})

void test('filterLiveInteractions drops wrong session, expired, duplicates and bounds options', () => {
  const wrong = filterLiveInteractions({ sessionId: 's2', items: [sample()] }, 's1', 2000)
  assert.deepEqual(wrong, [])

  const manyOpts = Array.from({ length: 20 }, (_, i) => ({
    optionId: `opt-${i}`,
    name: `Option ${i}`,
    kind: 'allow_once'
  }))
  const items = filterLiveInteractions(
    {
      sessionId: 's1',
      items: [
        sample({ deadlineMs: 2000 }),
        sample({ options: manyOpts }),
        sample({ requestId: 'req-1' }),
        sample({ requestId: 'req-2', deadlineMs: null })
      ]
    },
    's1',
    2000
  )
  assert.equal(items.length, 2)
  assert.deepEqual(items[0].options, [])
  assert.equal(items[0].contextComplete, false)
  assert.equal(items[1].requestId, 'req-2')
})

void test('reconcileSelection clears when request disappears or changes generation', () => {
  const a = sample()
  const key = interactionKey(a)
  assert.equal(reconcileSelection([a], key), key)
  assert.equal(reconcileSelection([sample({ generation: 4 })], key), null)
  assert.equal(reconcileSelection([], key), null)
})

void test('buildReplyPayload binds exact request and rejects invalid or expired decisions', () => {
  const item = sample()
  assert.deepEqual(
    buildReplyPayload(
      's1',
      item,
      { cancelled: false, selectedOptionId: 'allow_once', notes: 'ok' },
      2000
    ),
    {
      op: 'reply',
      sessionId: 's1',
      requestId: 'req-1',
      toolCallId: 'tool-1',
      userTurnId: 'turn-1',
      assistantId: 'asst-1',
      generation: 3,
      cancelled: false,
      selectedOptionId: 'allow_once',
      notes: 'ok'
    }
  )
  assert.equal(
    'selectedOptionId' in buildReplyPayload('s1', item, { cancelled: true }, 2000),
    false
  )
  assert.throws(
    () => buildReplyPayload('s1', item, { cancelled: false, selectedOptionId: 'missing' }, 2000),
    /stale/
  )
  assert.throws(() => buildReplyPayload('s1', item, { cancelled: true }, 5000), /stale/)
  assert.throws(
    () => buildReplyPayload('s1', item, { cancelled: true, notes: 'a\0b' }, 2000),
    /invalidRequest/
  )
  assert.throws(
    () => buildReplyPayload('s1', item, { cancelled: true, notes: '字'.repeat(1366) }, 2000),
    /invalidRequest/
  )
})

void test('interactionApi rejects mismatched session or unconfirmed reply', async () => {
  const api = interactionApi(async (_action, data) => {
    if (data.op === 'list') return { sessionId: 'other', items: [sample()] }
    return { sessionId: 's1', requestId: 'wrong-req', accepted: true }
  })
  await assert.rejects(() => api.list('s1'), /stale/)
  await assert.rejects(
    () => api.reply('s1', sample({ deadlineMs: null }), { cancelled: true }),
    /unconfirmed/
  )
})

void test('keeps malformed or ambiguous options visible for cancel only and refuses unsafe generations', () => {
  const items = [
    sample({
      requestId: 'req-dup',
      options: [
        { optionId: 'same', name: 'Yes', kind: 'allow_once' },
        { optionId: 'same', name: 'No', kind: 'reject_once' }
      ]
    }),
    sample({
      requestId: 'req-missing-kind',
      options: [{ optionId: 'allow_once', name: 'Allow' }]
    }),
    sample({
      requestId: 'req-bad-kind',
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow' }]
    }),
    sample({ generation: Number.MAX_SAFE_INTEGER + 1 })
  ]
  const filtered = filterLiveInteractions({ sessionId: 's1', items }, 's1', 2000)
  assert.equal(filtered.length, 3)
  for (const item of filtered) {
    assert.deepEqual(item.options, [])
    assert.equal(item.contextComplete, false)
    assert.throws(
      () =>
        buildReplyPayload('s1', item, { cancelled: false, selectedOptionId: 'allow_once' }, 2000),
      /stale/
    )
    assert.equal(buildReplyPayload('s1', item, { cancelled: true }, 2000).cancelled, true)
  }
})

void test('strips sensitive raw fields and blocks blind approval when context is missing', () => {
  const items = filterLiveInteractions(
    {
      sessionId: 's1',
      items: [
        sample({
          title: 'Write\n  config',
          kind: 'edit',
          rawInput: { apiKey: 'sk-secret' },
          env: { TOKEN: 'hidden' },
          command: 'rm -rf /',
          meta: { internal: true }
        }),
        sample({
          requestId: 'req-missing',
          title: '   ',
          contextComplete: true
        })
      ]
    },
    's1',
    2000
  )
  assert.equal(items.length, 2)
  assert.equal(items[0].title, 'Write config')
  assert.equal(items[0].kind, 'edit')
  assert.equal(items[0].contextComplete, true)
  const raw = JSON.stringify(items)
  for (const forbidden of ['rawInput', 'sk-secret', 'TOKEN', 'hidden', 'rm -rf', 'internal']) {
    assert.equal(raw.includes(forbidden), false, `leaked ${forbidden}`)
  }

  // Blank title blocks allow_* grants while explicit reject_* and cancel still work.
  assert.equal(items[1].title, undefined)
  assert.equal(items[1].contextComplete, false)
  assert.throws(
    () =>
      buildReplyPayload('s1', items[1], { cancelled: false, selectedOptionId: 'allow_once' }, 2000),
    /missingContext/
  )
  assert.equal(
    buildReplyPayload('s1', items[1], { cancelled: false, selectedOptionId: 'deny' }, 2000)
      .selectedOptionId,
    'deny'
  )
  assert.equal(buildReplyPayload('s1', items[1], { cancelled: true }, 2000).cancelled, true)
})

void test('gates inline fetch strictly on waiting status, connection, valid session and active state', () => {
  for (const status of [
    'waiting_permission',
    'WaitingPermission',
    'waiting',
    'requestPermission'
  ]) {
    assert.equal(isWaitingPermissionStatus(status), true, status)
  }
  for (const status of ['running', 'idle', 'error', '', 'permission_denied', null, undefined]) {
    assert.equal(isWaitingPermissionStatus(status), false, String(status))
  }
  assert.equal(
    canFetchInlineInteractions({
      hasClient: true,
      sessionId: 's1',
      sessionStatus: 'waiting_permission',
      connected: true,
      archived: false
    }),
    true
  )
  assert.equal(
    canFetchInlineInteractions({
      hasClient: true,
      sessionId: 's1',
      sessionStatus: 'waiting_permission',
      connected: false
    }),
    false
  )
  assert.equal(
    canFetchInlineInteractions({
      hasClient: true,
      sessionId: 's1',
      sessionStatus: 'waiting_permission',
      connected: true,
      archived: true
    }),
    false
  )
  assert.equal(
    canFetchInlineInteractions({
      hasClient: true,
      sessionId: ' bad ',
      sessionStatus: 'waiting_permission',
      connected: true
    }),
    false
  )
  assert.equal(
    canFetchInlineInteractions({
      hasClient: false,
      sessionId: 's1',
      sessionStatus: 'waiting_permission',
      connected: true
    }),
    false
  )
  assert.equal(
    canFetchInlineInteractions({
      hasClient: true,
      sessionId: 's1',
      sessionStatus: 'running',
      connected: true
    }),
    false
  )
})

void test('prunes expired items locally and computes bounded expiry delay', () => {
  const soon = sample({ requestId: 'req-soon', deadlineMs: 3500 })
  const later = sample({ requestId: 'req-later', deadlineMs: 9000 })
  const none = sample({ requestId: 'req-none', deadlineMs: null })
  const far = sample({ requestId: 'req-far', deadlineMs: 2000 + 3_000_000_000 })
  const items = [later, soon, none]

  assert.equal(pruneExpiredInteractions(items, 2000), items)
  assert.equal(nextExpiryDelayMs(items, 2000), 1500)
  assert.equal(nextExpiryDelayMs([none, far], 2000), null)
  assert.equal(nextExpiryDelayMs([soon], 3500), 0)

  const pruned = pruneExpiredInteractions(items, 3500)
  assert.deepEqual(
    pruned.map((item) => item.requestId),
    ['req-later', 'req-none']
  )
})

void test('interactionApi rejects invalid sessionId and malformed responses', async () => {
  const api = interactionApi(async () => null)
  await assert.rejects(() => api.list(' s1 '), /invalidRequest/)
  await assert.rejects(() => api.list('s1'), /unconfirmed/)
  await assert.rejects(
    () => api.reply('s1', sample({ deadlineMs: null }), { cancelled: true }),
    /unconfirmed/
  )
})
