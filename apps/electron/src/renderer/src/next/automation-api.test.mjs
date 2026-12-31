import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AUTOMATION_MAX_CACHED_ACTIVITIES,
  AUTOMATION_MAX_LIMIT,
  AUTOMATION_MAX_SETTINGS_ENTRIES,
  appendActivityItems,
  automationApi,
  buildCancelWaitPayload,
  buildConfigureFlagPayload,
  canCancelWait,
  isAutomationFlag,
  sanitizeActivityPage,
  sanitizeCancelResponse,
  sanitizeConfigureResponse,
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

void test('sanitizeSettingsResponse enforces session match, revisions, booleans, cap and redaction', () => {
  const validRevisions = { recoverCapacity: 2, archiveAfterMerge: 0 }
  assert.throws(
    () =>
      sanitizeSettingsResponse(
        { op: 'settings', sessionId: 'other', settings: {}, revisions: validRevisions },
        'sess-1'
      ),
    /stale/
  )

  const inheritedRevs = Object.create(validRevisions)
  for (const badRevisions of [
    undefined,
    null,
    [],
    {},
    { recoverCapacity: 0 },
    { archiveAfterMerge: 0 },
    inheritedRevs,
    { recoverCapacity: -1, archiveAfterMerge: 0 },
    { recoverCapacity: 1.5, archiveAfterMerge: 0 },
    { recoverCapacity: Number.NaN, archiveAfterMerge: 0 },
    { recoverCapacity: Number.POSITIVE_INFINITY, archiveAfterMerge: 0 },
    { recoverCapacity: Number.MAX_SAFE_INTEGER + 1, archiveAfterMerge: 0 },
    { recoverCapacity: '0', archiveAfterMerge: 0 },
    { recoverCapacity: false, archiveAfterMerge: 0 }
  ]) {
    assert.throws(
      () =>
        sanitizeSettingsResponse(
          { op: 'settings', sessionId: 'sess-1', settings: {}, revisions: badRevisions },
          'sess-1'
        ),
      /unconfirmed/
    )
  }

  for (const badFlagValue of ['false', 0, null, undefined, {}]) {
    assert.throws(
      () =>
        sanitizeSettingsResponse(
          {
            op: 'settings',
            sessionId: 'sess-1',
            settings: { recoverCapacity: badFlagValue },
            revisions: validRevisions
          },
          'sess-1'
        ),
      /unconfirmed/
    )
  }

  // Missing flags must not be synthesized as false.
  const sparse = sanitizeSettingsResponse(
    { op: 'settings', sessionId: 'sess-1', settings: {}, revisions: validRevisions },
    'sess-1'
  )
  assert.deepEqual(sparse, {
    op: 'settings',
    sessionId: 'sess-1',
    settings: [],
    revisions: validRevisions
  })

  const rawSettings = Object.fromEntries(
    Array.from({ length: AUTOMATION_MAX_SETTINGS_ENTRIES + 8 }, (_, i) => [`k${i}`, i])
  )
  rawSettings.apiToken = 'super-secret'
  const res = sanitizeSettingsResponse(
    {
      op: 'settings',
      sessionId: 'sess-1',
      settings: rawSettings,
      revisions: { recoverCapacity: 3, archiveAfterMerge: Number.MAX_SAFE_INTEGER }
    },
    'sess-1'
  )
  assert.equal(res.settings.length, AUTOMATION_MAX_SETTINGS_ENTRIES)
  assert.equal(res.settings.find((entry) => entry.key === 'apiToken')?.value, '[redacted]')
  assert.deepEqual(res.revisions, {
    recoverCapacity: 3,
    archiveAfterMerge: Number.MAX_SAFE_INTEGER
  })
})

void test('automationApi omits optional keys and validates bounds', async () => {
  const calls = []
  const api = automationApi(async (data) => {
    calls.push(data)
    if (data.op === 'activities') return { op: 'activities', items: [] }
    if (data.op === 'show') return { op: 'show', item: { id: data.itemId } }
    return {
      op: 'settings',
      sessionId: data.sessionId,
      settings: { enabled: true },
      revisions: { recoverCapacity: 0, archiveAfterMerge: 0 }
    }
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

void test('configure binds per-key boolean and revision CAS and verifies exact confirmation', async () => {
  assert.equal(isAutomationFlag('recoverCapacity'), true)
  assert.equal(isAutomationFlag('archiveAfterMerge'), true)
  assert.equal(isAutomationFlag('otherFlag'), false)

  assert.throws(() => buildConfigureFlagPayload('', 'recoverCapacity', false, 0), /invalidRequest/)
  assert.throws(() => buildConfigureFlagPayload('sess-1', 'badFlag', false, 0), /invalidRequest/)
  for (const badExpected of [undefined, null, 'true', 0]) {
    assert.throws(
      () => buildConfigureFlagPayload('sess-1', 'recoverCapacity', badExpected, 0),
      /invalidRequest/
    )
  }
  for (const badRev of [
    undefined,
    null,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    '0',
    false
  ]) {
    assert.throws(
      () => buildConfigureFlagPayload('sess-1', 'recoverCapacity', false, badRev),
      /invalidRequest/
    )
  }

  const calls = []
  const api = automationApi(async (data) => {
    calls.push(data)
    return {
      op: 'settings',
      sessionId: data.sessionId,
      settings: { [data.key]: data.enabled, apiToken: 'secret' },
      revisions: {
        recoverCapacity: data.key === 'recoverCapacity' ? data.expectedRevision + 1 : 7,
        archiveAfterMerge: data.key === 'archiveAfterMerge' ? data.expectedRevision + 1 : 2
      }
    }
  })

  const res = await api.configure('sess-1', 'recoverCapacity', false, 0)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], {
    op: 'configure',
    sessionId: 'sess-1',
    key: 'recoverCapacity',
    expected: false,
    expectedRevision: 0,
    enabled: true
  })
  assert.equal(res.op, 'settings')
  assert.equal(res.sessionId, 'sess-1')
  assert.deepEqual(
    res.settings.find((entry) => entry.key === 'recoverCapacity'),
    { key: 'recoverCapacity', value: 'true' }
  )
  assert.equal(res.settings.find((entry) => entry.key === 'apiToken')?.value, '[redacted]')
  assert.deepEqual(res.revisions, { recoverCapacity: 1, archiveAfterMerge: 2 })

  const expectedPayload = buildConfigureFlagPayload('sess-1', 'archiveAfterMerge', true, 4)
  assert.deepEqual(expectedPayload, {
    op: 'configure',
    sessionId: 'sess-1',
    key: 'archiveAfterMerge',
    expected: true,
    expectedRevision: 4,
    enabled: false
  })
  const validRevisions = { recoverCapacity: 1, archiveAfterMerge: 5 }
  // Rejects wrong session, wrong op, missing key, non-boolean, bad revisions, and tampered/unchanged values.
  assert.throws(
    () =>
      sanitizeConfigureResponse(
        {
          op: 'settings',
          sessionId: 'other',
          settings: { archiveAfterMerge: false },
          revisions: validRevisions
        },
        expectedPayload
      ),
    /stale/
  )
  for (const bad of [
    null,
    {
      op: 'show',
      sessionId: 'sess-1',
      settings: { archiveAfterMerge: false },
      revisions: validRevisions
    },
    { op: 'settings', sessionId: 'sess-1', settings: null, revisions: validRevisions },
    { op: 'settings', sessionId: 'sess-1', settings: [], revisions: validRevisions },
    { op: 'settings', sessionId: 'sess-1', settings: {}, revisions: validRevisions },
    {
      op: 'settings',
      sessionId: 'sess-1',
      settings: { archiveAfterMerge: 'false' },
      revisions: validRevisions
    },
    {
      op: 'settings',
      sessionId: 'sess-1',
      settings: { archiveAfterMerge: 0 },
      revisions: validRevisions
    },
    {
      op: 'settings',
      sessionId: 'sess-1',
      settings: { archiveAfterMerge: true },
      revisions: validRevisions
    },
    {
      op: 'settings',
      sessionId: 'sess-1',
      settings: { recoverCapacity: false },
      revisions: validRevisions
    },
    { op: 'settings', sessionId: 'sess-1', settings: { archiveAfterMerge: false } },
    {
      op: 'settings',
      sessionId: 'sess-1',
      settings: { archiveAfterMerge: false },
      revisions: { recoverCapacity: 1, archiveAfterMerge: -1 }
    },
    {
      op: 'settings',
      sessionId: 'sess-1',
      settings: { archiveAfterMerge: false },
      revisions: { recoverCapacity: 1, archiveAfterMerge: 1.5 }
    },
    {
      op: 'settings',
      sessionId: 'sess-1',
      settings: { archiveAfterMerge: false },
      revisions: { recoverCapacity: 1, archiveAfterMerge: Number.MAX_SAFE_INTEGER + 1 }
    }
  ]) {
    assert.throws(() => sanitizeConfigureResponse(bad, expectedPayload), /unconfirmed/)
  }
})
