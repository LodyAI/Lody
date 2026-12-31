import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_GIT_IDENTITY_FIELD_BYTES,
  MAX_MCP_DEFAULT_IDS,
  MAX_PREF_TITLE_BYTES,
  MAX_PREF_TITLE_CHARS,
  buildHostSearchClear,
  buildHostSearchSet,
  buildMachineDefaultMcpChange,
  buildProjectDefaultMcpChange,
  buildSessionPinChange,
  buildSessionTitleSet,
  buildWorkspaceGitIdentityChange,
  emptyPreferencesViewState,
  isPreferenceAccessLostError,
  mergePreferenceEntries,
  parseGitIdentityValue,
  parseMcpServerIdListInput,
  preferencesApi,
  reducePreferenceFailure,
  validateGitIdentityInput,
  validateMcpServerIds
} from './preferences-api.ts'

const VER = 'a'.repeat(64)

void test('preferencesApi sends contract payloads and does not retry errors', async () => {
  const calls = []
  const api = preferencesApi(async (data) => {
    calls.push(data)
    return { op: data.op, items: [] }
  })

  await api.list({ kind: 'host' }, { limit: 10 })
  await api.change({ kind: 'host' }, [buildHostSearchSet(false)])
  await api.change({ kind: 'host' }, [buildHostSearchClear()])
  await api.change({ kind: 'workspace' }, [
    buildWorkspaceGitIdentityChange(
      {
        mode: 'custom',
        overrideMyMachine: true,
        customName: '  Alice  ',
        customEmail: '  alice@example.com  '
      },
      VER
    )
  ])
  await api.change({ kind: 'workspace' }, [buildWorkspaceGitIdentityChange('clear', VER)])
  await api.change({ kind: 'session', sessionId: 's-1' }, [
    buildSessionTitleSet('  New Title  ', VER),
    buildSessionPinChange(true, VER)
  ])
  await api.change({ kind: 'session', sessionId: 's-1' }, [buildSessionPinChange('clear', VER)])
  await api.change({ kind: 'machine' }, [
    buildMachineDefaultMcpChange(['mcp-a', 'mcp-b', 'mcp-a'], VER)
  ])
  await api.change({ kind: 'project', projectId: 'p-1' }, [
    buildProjectDefaultMcpChange('clear', VER)
  ])
  await assert.rejects(async () => api.change({ kind: 'workspace' }, []), /invalidRequest/)
  await assert.rejects(async () => api.change({ kind: 'machine' }, []), /invalidRequest/)
  await assert.rejects(
    async () => api.change({ kind: 'project', projectId: 'p-1' }, []),
    /invalidRequest/
  )
  await assert.rejects(async () => api.change({ kind: 'host' }, []), /invalidRequest/)

  assert.deepEqual(calls, [
    { op: 'list', scope: { kind: 'host' }, limit: 10 },
    {
      op: 'change',
      scope: { kind: 'host' },
      changes: [{ key: 'conversationSearch.enabled', mode: 'set', value: false }]
    },
    {
      op: 'change',
      scope: { kind: 'host' },
      changes: [{ key: 'conversationSearch.enabled', mode: 'clear' }]
    },
    {
      op: 'change',
      scope: { kind: 'workspace' },
      changes: [
        {
          key: 'workspace.gitIdentity',
          mode: 'set',
          value: {
            mode: 'custom',
            overrideMyMachine: true,
            customName: 'Alice',
            customEmail: 'alice@example.com'
          },
          expectedVersion: VER
        }
      ]
    },
    {
      op: 'change',
      scope: { kind: 'workspace' },
      changes: [{ key: 'workspace.gitIdentity', mode: 'clear', expectedVersion: VER }]
    },
    {
      op: 'change',
      scope: { kind: 'session', sessionId: 's-1' },
      changes: [
        { key: 'session.title', mode: 'set', value: 'New Title', expectedVersion: VER },
        { key: 'session.isPinned', mode: 'set', value: true, expectedVersion: VER }
      ]
    },
    {
      op: 'change',
      scope: { kind: 'session', sessionId: 's-1' },
      changes: [{ key: 'session.isPinned', mode: 'clear', expectedVersion: VER }]
    },
    {
      op: 'change',
      scope: { kind: 'machine' },
      changes: [
        {
          key: 'machine.defaultMcpServerIds',
          mode: 'set',
          value: ['mcp-a', 'mcp-b'],
          expectedVersion: VER
        }
      ]
    },
    {
      op: 'change',
      scope: { kind: 'project', projectId: 'p-1' },
      changes: [
        {
          key: 'project.defaultMcpServerIds',
          mode: 'clear',
          expectedVersion: VER
        }
      ]
    }
  ])
})

void test('preferencesApi enforces scope, CAS, read-only, bounds, and merge semantics', () => {
  const api = preferencesApi(async () => {
    throw new Error('must not call')
  })

  for (const bad of [
    '',
    '   ',
    'a'.repeat(MAX_PREF_TITLE_CHARS + 1),
    '中'.repeat(Math.floor(MAX_PREF_TITLE_BYTES / 3) + 1),
    'bad\ntitle'
  ]) {
    assert.throws(() => buildSessionTitleSet(bad, VER), /invalidRequest/)
  }
  assert.throws(() => buildSessionTitleSet('ok', 'short'), /invalidRequest/)
  assert.throws(
    () =>
      api.change({ kind: 'host' }, [
        { key: 'conversationSearch.enabled', mode: 'set', value: true, expectedVersion: VER }
      ]),
    /invalidRequest/
  )
  assert.throws(
    () =>
      api.change({ kind: 'session', sessionId: 's-1' }, [
        { key: 'session.isArchived', mode: 'set', value: true, expectedVersion: VER }
      ]),
    /invalidRequest/
  )
  assert.throws(
    () =>
      api.change({ kind: 'session', sessionId: 's-1' }, [
        { key: 'conversationSearch.enabled', mode: 'set', value: false }
      ]),
    /invalidRequest/
  )
  assert.throws(
    () =>
      api.change({ kind: 'session', sessionId: 's-1' }, [
        { key: 'session.title', mode: 'clear', expectedVersion: VER }
      ]),
    /invalidRequest/
  )
  assert.throws(() => api.list({ kind: 'host' }, { limit: 0 }), /invalidRequest/)
  assert.throws(() => api.list({ kind: 'host' }, { limit: 51 }), /invalidRequest/)
  assert.throws(() => api.list({ kind: 'project', projectId: ' p1' }), /invalidRequest/)
  assert.throws(() => validateMcpServerIds('not-array'), /invalidRequest/)
  assert.throws(
    () => validateMcpServerIds(Array.from({ length: MAX_MCP_DEFAULT_IDS + 1 }, (_, i) => `m-${i}`)),
    /invalidRequest/
  )
  assert.throws(() => validateMcpServerIds(['bad\nid']), /invalidRequest/)
  assert.throws(() => buildMachineDefaultMcpChange(['mcp-1'], 'short'), /invalidRequest/)
  assert.throws(
    () =>
      api.change({ kind: 'machine' }, [
        { key: 'project.defaultMcpServerIds', mode: 'set', value: [], expectedVersion: VER }
      ]),
    /invalidRequest/
  )
  assert.deepEqual(parseMcpServerIdListInput(' mcp-1, mcp-2\nmcp-1  '), ['mcp-1', 'mcp-2'])
  assert.deepEqual(parseMcpServerIdListInput('   '), [])

  for (const bad of [
    null,
    { mode: 'auto', userId: 'other' },
    { mode: 'd' },
    { mode: 'auto', overrideMyMachine: 'yes' },
    { mode: 'account', customName: 'Alice' },
    { mode: 'github_noreply', customEmail: 'a@example.com' },
    { mode: 'custom', customName: 'Alice' },
    { mode: 'custom', customName: 'Alice', customEmail: 'local@lody.local' },
    { mode: 'custom', customName: 'Alice', customEmail: 'a@missing-email.lody.invalid' },
    { mode: 'custom', customName: 'Bad\nName', customEmail: 'a@example.com' },
    { mode: 'custom', customName: 'Bad<Name>', customEmail: 'a@example.com' },
    { mode: 'custom', customName: 'Alice', customEmail: 'bad\temail@example.com' },
    { mode: 'custom', customName: 'Alice', customEmail: 'a@@example.com' },
    {
      mode: 'custom',
      customName: 'a'.repeat(MAX_GIT_IDENTITY_FIELD_BYTES + 1),
      customEmail: 'a@example.com'
    },
    {
      mode: 'custom',
      customName: '中'.repeat(Math.floor(MAX_GIT_IDENTITY_FIELD_BYTES / 3) + 1),
      customEmail: 'a@example.com'
    }
  ]) {
    assert.throws(() => validateGitIdentityInput(bad), /invalidRequest/)
  }
  assert.deepEqual(validateGitIdentityInput({ mode: 'github_noreply' }), {
    mode: 'github_noreply',
    overrideMyMachine: false
  })
  assert.throws(() => buildWorkspaceGitIdentityChange({ mode: 'auto' }, 'short'), /invalidRequest/)
  assert.throws(
    () =>
      api.change({ kind: 'host' }, [
        { key: 'workspace.gitIdentity', mode: 'set', value: { mode: 'auto' }, expectedVersion: VER }
      ]),
    /invalidRequest/
  )
  assert.deepEqual(parseGitIdentityValue(null), { mode: 'auto', overrideMyMachine: false })
  assert.deepEqual(
    parseGitIdentityValue({
      mode: 'custom',
      overrideMyMachine: true,
      customName: 'Alice',
      customEmail: 'alice@example.com',
      updatedAt: 42
    }),
    {
      mode: 'custom',
      overrideMyMachine: true,
      customName: 'Alice',
      customEmail: 'alice@example.com',
      updatedAt: 42
    }
  )

  const merged = mergePreferenceEntries(
    [
      { key: 'session.title', effective: 'Old' },
      { key: 'session.isPinned', effective: false }
    ],
    [{ key: 'session.isPinned', effective: true }]
  )
  assert.deepEqual(merged, [
    { key: 'session.title', effective: 'Old' },
    { key: 'session.isPinned', effective: true }
  ])
})

void test('reducePreferenceFailure clears state only on access loss and preserves drafts on stale CAS', () => {
  const populated = {
    entries: [{ key: 'session.title', effective: 'Current' }],
    gaps: [{ scope: 'workspace', reason: 'unsupported', detail: 'n/a' }],
    nextCursor: 'cursor-2',
    titleDraft: 'My Draft',
    mcpDraft: 'mcp-a',
    gitIdentityDraft: {
      mode: 'custom',
      overrideMyMachine: true,
      customName: 'Alice',
      customEmail: 'alice@example.com'
    }
  }

  for (const code of ['unauthorized', 'closed']) {
    const err = new Error(code)
    assert.equal(isPreferenceAccessLostError(err), true)
    const out = reducePreferenceFailure(populated, err)
    assert.equal(out.accessLost, true)
    assert.equal(out.retryableConflict, false)
    assert.deepEqual(out.state, emptyPreferencesViewState())
  }

  const stale = reducePreferenceFailure(populated, new Error('stale'))
  assert.equal(isPreferenceAccessLostError(new Error('stale')), false)
  assert.equal(stale.accessLost, false)
  assert.equal(stale.retryableConflict, true)
  assert.deepEqual(stale.state, populated)

  const busy = reducePreferenceFailure(populated, new Error('busy'))
  assert.equal(busy.accessLost, false)
  assert.equal(busy.retryableConflict, false)
  assert.deepEqual(busy.state, populated)
})
