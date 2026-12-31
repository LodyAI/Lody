import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_REWRITE_PROMPT_BYTES,
  findLastEditableUserRow,
  parseRewriteErrorCode,
  rewriteApi,
  shouldDemoteRewriteToUnknown,
  validRewriteFingerprint,
  validateRewritePrompt,
  validateRewriteSubmit
} from './rewrite-api.ts'

void test('validateRewritePrompt and validateRewriteSubmit enforce bounds, NUL, non-empty, and diff', () => {
  assert.equal(validateRewritePrompt('   '), 'empty')
  assert.equal(validateRewritePrompt('hi\0there'), 'nul')
  const tooHeavy = '字'.repeat(Math.floor(MAX_REWRITE_PROMPT_BYTES / 3) + 1)
  assert.equal(validateRewritePrompt(tooHeavy), 'too_large')
  assert.equal(validateRewritePrompt('hello'), null)

  assert.equal(validateRewriteSubmit('  hello  ', 'hello'), 'unchanged')
  assert.equal(validateRewriteSubmit('hello world', 'hello'), null)
})

void test('findLastEditableUserRow allows only latest tail non-truncated plain user row', () => {
  const baseOpts = { connected: true, archived: false, isDetached: false, hasNewer: false }
  const rows = [
    {
      id: 'u1',
      body: 'first',
      detail: { kind: 'message', role: 'user', turnId: 'u1', truncated: false }
    },
    {
      id: 'a1',
      body: 'reply 1',
      detail: { kind: 'message', role: 'assistant', turnId: 'u1', truncated: false }
    },
    {
      id: 'u2',
      body: 'second',
      detail: { kind: 'message', role: 'user', turnId: 'turn-u2', truncated: false }
    },
    {
      id: 'a2',
      body: 'reply 2',
      detail: { kind: 'message', role: 'assistant', turnId: 'turn-u2', truncated: false }
    }
  ]

  assert.deepEqual(findLastEditableUserRow(rows, baseOpts), {
    rowId: 'u2',
    expectedUserTurnId: 'turn-u2',
    body: 'second'
  })

  // Blocked when disconnected, archived, detached, or not at tail.
  assert.equal(findLastEditableUserRow(rows, { ...baseOpts, connected: false }), null)
  assert.equal(findLastEditableUserRow(rows, { ...baseOpts, archived: true }), null)
  assert.equal(findLastEditableUserRow(rows, { ...baseOpts, isDetached: true }), null)
  assert.equal(findLastEditableUserRow(rows, { ...baseOpts, hasNewer: true }), null)

  // Blocked when last user row is truncated, empty, or followed by unavailable row.
  assert.equal(
    findLastEditableUserRow(
      [
        {
          id: 'u3',
          body: 'partial',
          detail: { kind: 'message', role: 'user', turnId: 'u3', truncated: true }
        }
      ],
      baseOpts
    ),
    null
  )
  assert.equal(
    findLastEditableUserRow(
      [
        {
          id: 'u4',
          body: '   ',
          detail: { kind: 'message', role: 'user', turnId: 'u4', truncated: false }
        }
      ],
      baseOpts
    ),
    null
  )
  assert.equal(
    findLastEditableUserRow(
      [...rows, { id: 'x1', body: '', detail: { kind: 'unavailable' } }],
      baseOpts
    ),
    null
  )
})

void test('prepareEdit takes the authoritative draft, validates fingerprint/preserved, and strips extra fields', async () => {
  const fp = 'a'.repeat(64)
  const api = rewriteApi(async (payload) => ({
    ...payload,
    expectedUserTurnId: 'original',
    replacementUserTurnId: 'replacement',
    prompt: 'full original',
    sourceVersion: 0,
    fingerprint: fp,
    preserved: {
      attachments: [{ kind: 'file', name: 'report.txt', path: '/secret/should-be-stripped' }],
      quoteCount: 1
    },
    inputConfig: { private: true }
  }))
  assert.deepEqual(await api.prepareEdit('s1', 'original'), {
    replacementUserTurnId: 'replacement',
    prompt: 'full original',
    sourceVersion: 0,
    fingerprint: fp,
    preserved: { attachments: [{ kind: 'file', name: 'report.txt' }], quoteCount: 1 }
  })
  assert.equal(validRewriteFingerprint(fp), true)
  assert.equal(validRewriteFingerprint('A'.repeat(64)), false)
  assert.equal(validRewriteFingerprint('short'), false)
  await assert.rejects(api.prepareEdit('s1', 'other'), /unconfirmed/)

  const badFpApi = rewriteApi(async (payload) => ({
    ...payload,
    replacementUserTurnId: 'replacement',
    prompt: 'ok',
    fingerprint: 'not-hex'
  }))
  await assert.rejects(badFpApi.prepareEdit('s1', 'original'), /unconfirmed/)
})

void test('editAndResend and checkEdit forward valid expectedFingerprint and reject invalid ones', async () => {
  const fp = 'b'.repeat(64)
  const seen = []
  const api = rewriteApi(async (payload) => {
    seen.push(payload)
    if (payload.op === 'editAndResend') {
      return {
        op: 'editAndResend',
        sessionId: 's1',
        replacementUserTurnId: 'u2',
        accepted: true,
        deduplicated: false
      }
    }
    return {
      op: 'checkEdit',
      sessionId: 's1',
      replacementUserTurnId: 'u2',
      present: true,
      matchesPrompt: true
    }
  })

  await api.editAndResend({
    sessionId: 's1',
    expectedUserTurnId: 'u1',
    replacementUserTurnId: 'u2',
    prompt: 'updated',
    expectedVersion: 42,
    expectedFingerprint: fp
  })
  assert.equal(seen[0].expectedFingerprint, fp)
  assert.equal(seen[0].expectedVersion, 42)
  await assert.rejects(
    api.editAndResend({ ...seen[0], expectedVersion: 0x100000000 }),
    /invalidRequest/
  )

  await api.checkEdit({
    sessionId: 's1',
    expectedUserTurnId: 'u1',
    replacementUserTurnId: 'u2',
    expectedPrompt: 'updated',
    expectedFingerprint: fp
  })
  assert.equal(seen[1].expectedFingerprint, fp)

  await assert.rejects(
    api.editAndResend({
      sessionId: 's1',
      expectedUserTurnId: 'u1',
      replacementUserTurnId: 'u2',
      prompt: 'updated',
      expectedFingerprint: 'invalid'
    }),
    /invalidRequest/
  )
  await assert.rejects(
    api.checkEdit({
      sessionId: 's1',
      expectedUserTurnId: 'u1',
      replacementUserTurnId: 'u2',
      expectedPrompt: 'updated',
      expectedFingerprint: 'invalid'
    }),
    /invalidRequest/
  )
  assert.equal(seen.length, 2)
})

void test('rewriteApi sends exact contract payloads without forbidden fields and verifies replies', async () => {
  const seen = []
  const api = rewriteApi(async (payload) => {
    seen.push(payload)
    if (payload.op === 'editAndResend') {
      return {
        op: 'editAndResend',
        sessionId: 's1',
        replacementUserTurnId: 'u2',
        accepted: true,
        deduplicated: false
      }
    }
    return {
      op: 'checkEdit',
      sessionId: 's1',
      replacementUserTurnId: 'u2',
      present: false,
      matchesPrompt: null
    }
  })

  const edited = await api.editAndResend({
    sessionId: 's1',
    expectedUserTurnId: 'u1',
    replacementUserTurnId: 'u2',
    prompt: 'updated'
  })
  assert.equal(edited.accepted, true)
  assert.deepEqual(seen[0], {
    op: 'editAndResend',
    sessionId: 's1',
    expectedUserTurnId: 'u1',
    replacementUserTurnId: 'u2',
    prompt: 'updated'
  })

  // Check forbidden host-owned fields are absent.
  for (const key of [
    'requestedByUserId',
    'userId',
    'timestamp',
    'inputConfig',
    'quotes',
    'attachments'
  ]) {
    assert.equal(key in seen[0], false)
  }

  const checked = await api.checkEdit({
    sessionId: 's1',
    expectedUserTurnId: 'u1',
    replacementUserTurnId: 'u2',
    expectedPrompt: 'updated'
  })
  assert.deepEqual(checked, {
    op: 'checkEdit',
    sessionId: 's1',
    replacementUserTurnId: 'u2',
    present: false,
    matchesPrompt: null
  })
  assert.equal(seen[1].expectedPrompt, 'updated')
  assert.equal(seen[1].expectedUserTurnId, 'u1')

  // Rejects same turn IDs before calling transport.
  await assert.rejects(
    api.editAndResend({
      sessionId: 's1',
      expectedUserTurnId: 'u1',
      replacementUserTurnId: 'u1',
      prompt: 'updated'
    }),
    /invalidRequest/
  )
  assert.equal(seen.length, 2)

  // Mismatched response is treated as unconfirmed, never silently accepted.
  const badApi = rewriteApi(async () => ({
    op: 'editAndResend',
    sessionId: 's1',
    replacementUserTurnId: 'other',
    accepted: true,
    deduplicated: false
  }))
  await assert.rejects(
    badApi.editAndResend({
      sessionId: 's1',
      expectedUserTurnId: 'u1',
      replacementUserTurnId: 'u2',
      prompt: 'updated'
    }),
    /unconfirmed/
  )
})

void test('error classification only demotes uncertain failures to unknown', () => {
  assert.equal(parseRewriteErrorCode(new Error('stale')), 'stale')
  assert.equal(parseRewriteErrorCode(new Error('unsupported')), 'unsupported')
  assert.equal(parseRewriteErrorCode(new Error('network blip')), 'unknown')

  assert.equal(shouldDemoteRewriteToUnknown('unconfirmed'), true)
  assert.equal(shouldDemoteRewriteToUnknown('closed'), true)
  assert.equal(shouldDemoteRewriteToUnknown('unknown'), true)
  assert.equal(shouldDemoteRewriteToUnknown('stale'), false)
  assert.equal(shouldDemoteRewriteToUnknown('unsupported'), false)
  assert.equal(shouldDemoteRewriteToUnknown('busy'), false)
  assert.equal(shouldDemoteRewriteToUnknown('invalidRequest'), false)
  assert.equal(shouldDemoteRewriteToUnknown('unauthorized'), false)
})

void test('a preserved turn must bind a fingerprint and can only display bounded names', async () => {
  const draft = {
    op: 'prepareEdit',
    sessionId: 's',
    expectedUserTurnId: 'u',
    replacementUserTurnId: 'edit-u',
    prompt: 'old',
    preserved: { attachments: [{ kind: 'file', name: 'report.txt' }], quoteCount: 1 }
  }
  const api = rewriteApi(async () => draft)
  await assert.rejects(() => api.prepareEdit('s', 'u'), /unconfirmed/)
  draft.fingerprint = 'a'.repeat(64)
  await assert.rejects(() => api.prepareEdit('s', 'u'), /unconfirmed/)
  draft.sourceVersion = 1
  assert.equal((await api.prepareEdit('s', 'u')).sourceVersion, 1)
  for (const name of ['/home/private/report', '..\\private', 'r'.repeat(121), 'hidden\nname']) {
    draft.preserved.attachments[0].name = name
    await assert.rejects(() => api.prepareEdit('s', 'u'), /unconfirmed/)
  }
  draft.preserved.attachments = []
  draft.preserved.quoteCount = 9
  await assert.rejects(() => api.prepareEdit('s', 'u'), /unconfirmed/)
})

void test('an attachment-only source accepts new prose, not an empty replacement', async () => {
  const original = {
    op: 'prepareEdit',
    sessionId: 's',
    expectedUserTurnId: 'u',
    replacementUserTurnId: 'edit-u',
    prompt: '',
    sourceVersion: 1,
    fingerprint: 'a'.repeat(64),
    preserved: { attachments: [{ kind: 'file', name: 'notes.txt' }], quoteCount: 0 }
  }
  const api = rewriteApi(async () => original)
  assert.equal((await api.prepareEdit('s', 'u')).prompt, '')
  assert.equal(validateRewriteSubmit('new text', ''), null)
  assert.equal(validateRewriteSubmit('', ''), 'empty')
  original.preserved.attachments = []
  await assert.rejects(() => api.prepareEdit('s', 'u'), /unconfirmed/)
})
