import assert from 'node:assert/strict'
import test from 'node:test'
import { agentOnPage, sessionModelChange } from './agents-api.ts'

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
