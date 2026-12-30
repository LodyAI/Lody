import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AUTOMATION_MAX_CACHED_ACTIVITIES,
  AUTOMATION_MAX_LIMIT,
  AUTOMATION_MAX_SETTINGS_ENTRIES,
  appendActivityItems,
  automationApi,
  buildCancelWaitPayload,
  canCancelWait,
  sanitizeActivityPage,
  sanitizeCancelResponse,
  sanitizeSettingsResponse,
  sanitizeWaitDetail
} from './automation-api.ts'

void test('sanitizeActivityPage allowlists fields and bounds cursor/items', () => {
  const many = Array.from({ length: AUTOMATION_MAX_LIMIT + 10 }, (_, i) => ({
    id: `rcpt-${i}`,
    updatedAt: 1000 + i,
    state: 'pending',
    kind: 'delivery',
    program: 'should-be-dropped',
    run: { command: 'rm -rf /', env: { SECRET: 'nope' } },
    logPath: '/tmp/secret.log'
  }))

  const page = sanitizeActivityPage({
    op: 'activities',
    items: [...many, { id: '', updatedAt: 9999 }, { id: 'bad-ts', updatedAt: -1 }],
    nextCursor: { updatedAt: 1005, id: 'rcpt-5' }
  })

  assert.equal(page.items.length, AUTOMATION_MAX_LIMIT)
  assert.deepEqual(page.nextCursor, { updatedAt: 1005, id: 'rcpt-5' })
  assert.equal('program' in page.items[0], false)
  assert.equal('run' in page.items[0], false)
  assert.equal('logPath' in page.items[0], false)
  assert.throws(() => sanitizeActivityPage({ op: 'wrong', items: [] }), /unconfirmed/)
})

void test('appendActivityItems deduplicates and caps in-memory cache', () => {
  const first = Array.from({ length: 80 }, (_, i) => ({
    id: `a-${i}`,
    updatedAt: i + 1
  }))
  const next = Array.from({ length: 40 }, (_, i) => ({
    id: `b-${i}`,
    updatedAt: 100 + i
  }))
  const merged = appendActivityItems(first, [...next, { id: 'a-79', updatedAt: 999 }])
  assert.equal(merged.length, AUTOMATION_MAX_CACHED_ACTIVITIES)
  assert.equal(merged[0]?.id, 'a-79')
  assert.equal(merged[0]?.updatedAt, 999)
})

void test('sanitizeWaitDetail strips program, run, causal, result, reads, evidence and extra', () => {
  const res = sanitizeWaitDetail({
    op: 'show',
    item: {
      id: 'wait-1',
      sessionId: 'sess-1',
      reason: 'poll build',
      state: 'active',
      checks: 3,
      consecutiveErrors: 0,
      program: { steps: [] },
      run: { command: 'sh', args: ['-c', 'secret'], env: { TOKEN: 'x' } },
      causal: { secret: true },
      result: { raw: 'stdout' },
      reads: ['/etc/passwd'],
      evidence: ['raw'],
      extra: { leak: 'no' }
    }
  })

  assert.equal(res.item.id, 'wait-1')
  assert.equal(res.item.reason, 'poll build')
  assert.equal(res.item.checks, 3)
  for (const forbidden of ['program', 'run', 'causal', 'result', 'reads', 'evidence', 'extra']) {
    assert.equal(forbidden in res.item, false)
  }
})

void test('sanitizeSettingsResponse enforces session match, cap and redaction', () => {
  assert.throws(
    () => sanitizeSettingsResponse({ op: 'settings', sessionId: 'other', settings: {} }, 'sess-1'),
    /stale/
  )

  const rawSettings = Object.fromEntries(
    Array.from({ length: AUTOMATION_MAX_SETTINGS_ENTRIES + 8 }, (_, i) => [`k${i}`, i])
  )
  rawSettings.apiToken = 'super-secret'
  const res = sanitizeSettingsResponse(
    { op: 'settings', sessionId: 'sess-1', settings: rawSettings },
    'sess-1'
  )
  assert.equal(res.settings.length, AUTOMATION_MAX_SETTINGS_ENTRIES)
  assert.equal(res.settings.find((entry) => entry.key === 'apiToken')?.value, '[redacted]')
})

void test('automationApi omits optional keys and validates bounds', async () => {
  const calls = []
  const api = automationApi(async (data) => {
    calls.push(data)
    if (data.op === 'activities') return { op: 'activities', items: [] }
    if (data.op === 'show') return { op: 'show', item: { id: data.itemId } }
    return { op: 'settings', sessionId: data.sessionId, settings: { enabled: true } }
  })

  await api.activities()
  assert.deepEqual(calls[0], { op: 'activities', limit: 20 })
  assert.equal('sessionId' in calls[0], false)
  assert.equal('before' in calls[0], false)

  await assert.rejects(() => api.activities({ limit: 0 }), /invalidRequest/)
  await assert.rejects(() => api.activities({ limit: AUTOMATION_MAX_LIMIT + 1 }), /invalidRequest/)
  await assert.rejects(() => api.show('   '), /invalidRequest/)
  await assert.rejects(() => api.show('x'.repeat(129)), /invalidRequest/)
  await assert.rejects(() => api.show('bad\nid'), /invalidRequest/)
  await assert.rejects(() => api.settings(''), /invalidRequest/)
})

void test('cancel binds the inspected wait or its exact unsubmitted continuation', async () => {
  const waiting = {
    id: 'wait-1',
    sessionId: 'sess-1',
    state: 'waiting',
    updatedAt: 1000
  }
  const matched = {
    id: 'wait-2',
    sessionId: 'sess-1',
    state: 'matched',
    updatedAt: 2000,
    invocationId: 'inv-9',
    continuation: 'accepted'
  }
  assert.equal(canCancelWait(waiting), true)
  assert.equal(canCancelWait({ ...waiting, state: 'checking' }), true)
  assert.equal(canCancelWait(matched), true)
  assert.deepEqual(buildCancelWaitPayload(waiting), {
    op: 'cancel',
    itemId: 'wait-1',
    sessionId: 'sess-1',
    expectedState: 'waiting',
    expectedUpdatedAt: 1000
  })
  assert.equal('expectedInvocationId' in buildCancelWaitPayload(waiting), false)
  assert.deepEqual(buildCancelWaitPayload(matched), {
    op: 'cancel',
    itemId: 'wait-2',
    sessionId: 'sess-1',
    expectedState: 'matched',
    expectedUpdatedAt: 2000,
    expectedInvocationId: 'inv-9'
  })

  // Admitted work, terminal receipts and incomplete snapshots cannot be cancelled.
  for (const invalid of [
    { ...matched, continuation: 'running' },
    { ...matched, continuation: 'submitting' },
    { ...matched, continuation: 'queued' },
    { ...matched, continuation: 'unknown' },
    { ...matched, continuation: 'cancelled' },
    { ...matched, continuation: undefined },
    { ...matched, state: 'checking' },
    { ...waiting, state: 'matched' },
    { ...waiting, state: 'cancelled' },
    { ...waiting, state: 'pending' },
    { ...waiting, state: 'delivered' },
    { ...waiting, sessionId: undefined },
    { ...waiting, updatedAt: undefined },
    { ...waiting, updatedAt: -1 },
    { ...waiting, invocationId: '' },
    { ...waiting, id: 'bad\nid' }
  ]) {
    assert.equal(canCancelWait(invalid), false)
    assert.throws(() => buildCancelWaitPayload(invalid), /invalidRequest/)
  }

  const calls = []
  const api = automationApi(async (data) => {
    calls.push(data)
    return {
      op: 'cancel',
      item: {
        id: data.itemId,
        sessionId: data.sessionId,
        state: 'cancelled',
        updatedAt: 3000,
        program: 'drop-me',
        run: { env: { SECRET: 'nope' } }
      }
    }
  })
  const cancelled = await api.cancel(waiting)
  assert.equal(calls.length, 1)
  assert.equal(cancelled.item.state, 'cancelled')
  assert.equal('program' in cancelled.item, false)
  assert.equal('run' in cancelled.item, false)

  assert.throws(
    () =>
      sanitizeCancelResponse(
        { op: 'cancel', item: { id: 'other', sessionId: 'sess-1', state: 'cancelled' } },
        buildCancelWaitPayload(waiting)
      ),
    /stale/
  )
  assert.throws(
    () =>
      sanitizeCancelResponse(
        { op: 'show', item: { id: 'wait-1', sessionId: 'sess-1', state: 'cancelled' } },
        buildCancelWaitPayload(waiting)
      ),
    /unconfirmed/
  )
  assert.throws(
    () => sanitizeCancelResponse({ op: 'cancel', item: waiting }, buildCancelWaitPayload(waiting)),
    /unconfirmed/
  )
  const withdrawn = sanitizeCancelResponse(
    { op: 'cancel', item: { ...matched, continuation: { id: 'inv-9', state: 'cancelled' } } },
    buildCancelWaitPayload(matched)
  )
  assert.equal(withdrawn.item.state, 'matched')
  assert.equal(withdrawn.item.continuation, 'cancelled')
  for (const invalid of [
    { ...matched, continuation: { id: 'inv-9', state: 'running' } },
    { ...matched, continuation: { id: 'other', state: 'cancelled' } },
    { ...waiting, sessionId: ' sess-1 ' },
    { ...waiting, invocationId: '' }
  ]) {
    assert.throws(() =>
      sanitizeCancelResponse({ op: 'cancel', item: invalid }, buildCancelWaitPayload(matched))
    )
  }
})
