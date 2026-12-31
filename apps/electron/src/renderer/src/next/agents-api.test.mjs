import assert from 'node:assert/strict'
import test from 'node:test'
import { agentOnPage, agentsApi, sessionModelChange } from './agents-api.ts'

const selected = { id: 'a', enabled: true, needsReview: false }
const selection = {
  sessionId: 'session',
  agentConfigId: 'a',
  modelId: 'small',
  modeId: 'plan',
  configOptionValues: { effort: 'low', fast: false },
  token: 'current'
}
const cap = { configId: 'a', available: true, selection }

void test('model selection sends only the changed fields of the current session', () => {
  const picks = {
    token: 'current',
    model: { kind: 'set', id: 'small' },
    mode: { kind: 'set', id: 'plan' },
    options: { effort: 'low', fast: false }
  }
  assert.equal(sessionModelChange('session', selected, cap, picks), null)
  assert.deepEqual(
    sessionModelChange('session', selected, cap, {
      ...picks,
      mode: { kind: 'clear' },
      options: { effort: 'high', fast: false }
    }),
    {
      sessionId: 'session',
      expectedSelection: 'current',
      modeId: null,
      configOptionValues: { effort: 'high' }
    }
  )
})

void test('an older page, another session and a native ACP binding cannot supply staged choices', () => {
  const other = { ...selected, id: 'b' }
  const next = { ...cap, configId: 'b', selection: { ...selection, token: 'next' } }
  const hidden = { token: 'current', options: { fast: true } }
  assert.equal(sessionModelChange('other-session', selected, cap, hidden), null)
  assert.equal(sessionModelChange('session', other, cap, hidden), null)
  assert.equal(sessionModelChange('session', other, next, hidden), null)
  assert.equal(
    sessionModelChange(
      'session',
      other,
      {
        ...next,
        selection: { ...next.selection, requiresNewSession: true }
      },
      null
    ),
    null
  )
  assert.deepEqual(sessionModelChange('session', other, next, null), {
    sessionId: 'session',
    expectedSelection: 'next',
    agentConfigId: 'b'
  })
  assert.equal(agentOnPage({ items: [other] }, selected.id), null)
  assert.equal(agentOnPage({ items: [] }, selected.id), null)
  assert.equal(
    agentOnPage({ items: [{ ...selected, enabled: false }] }, selected.id).enabled,
    false
  )
})

void test('rename trims valid inputs, dispatches nextAgents rename payload, and rejects invalid inputs', async () => {
  const sent = []
  const api = agentsApi(async (action, data) => {
    sent.push({ action, data })
    return { ok: true, revision: 4 }
  })
  const op = '550e8400-e29b-41d4-a716-446655440000'
  const cjkExact = '名'.repeat(42) + 'ab' // 42 * 3 + 2 = 128 UTF-8 bytes
  assert.deepEqual(await api.rename(` ${op} `, ' cfg-1 ', 3, `  ${cjkExact}  `), {
    ok: true,
    revision: 4
  })
  assert.deepEqual(sent, [
    {
      action: 'nextAgents',
      data: {
        action: 'rename',
        operationId: op,
        configId: 'cfg-1',
        expectedRevision: 3,
        name: cjkExact
      }
    }
  ])

  for (const args of [
    ['not-a-uuid', 'cfg-1', 1, 'Agent'],
    [op, '   ', 1, 'Agent'],
    [op, 'cfg\u00001', 1, 'Agent'],
    [op, 'cfg-1', 0, 'Agent'],
    [op, 'cfg-1', -2, 'Agent'],
    [op, 'cfg-1', 1.5, 'Agent'],
    [op, 'cfg-1', Number.NaN, 'Agent'],
    [op, 'cfg-1', Number.MAX_SAFE_INTEGER + 1, 'Agent'],
    [op, 'cfg-1', 1, '   '],
    [op, 'cfg-1', 1, 'bad\nname'],
    [op, 'cfg-1', 1, 'bad\u007fname'],
    [op, 'cfg-1', 1, '名'.repeat(43)] // 129 UTF-8 bytes
  ]) {
    assert.throws(() => api.rename(...args), /^Error: invalidRequest$/)
  }
  assert.equal(sent.length, 1)
})
