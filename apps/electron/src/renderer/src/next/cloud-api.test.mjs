import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildCloudHistoryRequest,
  buildCloudListRequest,
  buildCloudSessionsRequest,
  cloudApi,
  createCloudRequestGuard,
  isRevocationError,
  normalizeCloudError,
  parseCloudAccountStatus,
  parseCloudDirectoryPage,
  parseCloudEncryptedOpenPage,
  parseCloudEncryptedReceiveResult,
  parseCloudEncryptedStatus,
  parseCloudListWaitResult,
  parseCloudHistoryPage,
  parseCloudHistoryWaitResult,
  parseCloudScopePage,
  parseCloudWorkspaceStatus,
  shouldRetainTicketsOnStale
} from './cloud-api.ts'

test('list and sessions request builders enforce mutual exclusion, non-empty cursors, and 1..=40 limit', () => {
  assert.deepEqual(buildCloudListRequest({}), { op: 'list', limit: 25 })
  assert.deepEqual(buildCloudListRequest({ refresh: true, limit: 99 }), {
    op: 'list',
    limit: 40,
    refresh: true
  })
  assert.deepEqual(buildCloudListRequest({ after: 'cur-1', limit: 0 }), {
    op: 'list',
    after: 'cur-1',
    limit: 1
  })
  assert.deepEqual(buildCloudListRequest({ before: 'prev-1', limit: 12 }), {
    op: 'list',
    before: 'prev-1',
    limit: 12
  })
  assert.throws(() => buildCloudListRequest({ after: 'cur-1', before: 'prev-1' }), /invalidRequest/)
  assert.throws(() => buildCloudListRequest({ after: 'cur-1', refresh: true }), /invalidRequest/)
  assert.throws(() => buildCloudListRequest({ before: 'prev-1', refresh: true }), /invalidRequest/)
  assert.throws(() => buildCloudListRequest({ after: '' }), /invalidRequest/)
  assert.throws(() => buildCloudListRequest({ before: '' }), /invalidRequest/)

  assert.deepEqual(buildCloudSessionsRequest({ workspaceId: 'w1', scopeId: 'sc1', limit: 99 }), {
    op: 'sessions',
    workspaceId: 'w1',
    scopeId: 'sc1',
    limit: 40
  })
  assert.deepEqual(
    buildCloudSessionsRequest({ workspaceId: 'w1', scopeId: 'sc1', after: 'a1', limit: 0 }),
    { op: 'sessions', workspaceId: 'w1', scopeId: 'sc1', after: 'a1', limit: 1 }
  )
  assert.deepEqual(
    buildCloudSessionsRequest({ workspaceId: 'w1', scopeId: 'sc1', before: 'b1', limit: 5 }),
    { op: 'sessions', workspaceId: 'w1', scopeId: 'sc1', before: 'b1', limit: 5 }
  )
  assert.throws(
    () =>
      buildCloudSessionsRequest({ workspaceId: 'w1', scopeId: 'sc1', after: 'a1', before: 'b1' }),
    /invalidRequest/
  )
  assert.throws(
    () => buildCloudSessionsRequest({ workspaceId: 'w1', scopeId: 'sc1', before: '' }),
    /invalidRequest/
  )
})

test('account status fails closed on signedOut, unverified, or malformed responses', () => {
  assert.deepEqual(parseCloudAccountStatus({ account: 'signedOut', cloud: 'online' }), {
    account: 'signedOut',
    cloud: 'unknown',
    directory: 'unavailable',
    verifiedAt: null
  })
  assert.deepEqual(parseCloudAccountStatus(null), {
    account: 'unverified',
    cloud: 'unknown',
    directory: 'unavailable',
    verifiedAt: null
  })
  assert.deepEqual(
    parseCloudAccountStatus({
      account: 'verified',
      cloud: 'online',
      directory: 'ready',
      verifiedAt: 42
    }),
    { account: 'verified', cloud: 'online', directory: 'ready', verifiedAt: 42 }
  )
})

test('directory parser strips unexpected fields and rejects malformed, duplicate, or oversized items', () => {
  const page = parseCloudDirectoryPage({
    items: [
      { workspaceId: 'w1', name: 'One', mode: 'unverified', token: 'must-drop' },
      { workspaceId: 'w2', name: 'Secret', mode: 'encrypted', genesisHash: 'must-drop' }
    ],
    previousCursor: 'p1',
    nextCursor: 'c2',
    verifiedAt: 100
  })
  assert.deepEqual(page, {
    items: [
      { workspaceId: 'w1', name: 'One', mode: 'unverified' },
      { workspaceId: 'w2', name: 'Secret', mode: 'encrypted' }
    ],
    previousCursor: 'p1',
    nextCursor: 'c2',
    verifiedAt: 100
  })
  // Missing previousCursor, empty cursor, identical edges, duplicate IDs, and oversized page fail closed.
  assert.equal(
    parseCloudDirectoryPage({
      items: [{ workspaceId: 'w1', name: 'One', mode: 'unverified' }],
      nextCursor: null,
      verifiedAt: 100
    }),
    null
  )
  assert.equal(
    parseCloudDirectoryPage({
      items: [{ workspaceId: 'w1', name: 'One', mode: 'unverified' }],
      previousCursor: 'same',
      nextCursor: 'same',
      verifiedAt: 100
    }),
    null
  )
  assert.equal(
    parseCloudDirectoryPage({
      items: [{ workspaceId: 'w1', name: 'One', mode: 'unverified' }],
      previousCursor: '',
      nextCursor: null,
      verifiedAt: 100
    }),
    null
  )
  assert.equal(
    parseCloudDirectoryPage({
      items: [
        { workspaceId: 'w1', name: 'One', mode: 'unverified' },
        { workspaceId: 'w1', name: 'Dup', mode: 'unverified' }
      ],
      previousCursor: null,
      nextCursor: null,
      verifiedAt: 100
    }),
    null
  )
  assert.equal(
    parseCloudDirectoryPage(
      {
        items: [
          { workspaceId: 'w1', name: 'One', mode: 'unverified' },
          { workspaceId: 'w2', name: 'Two', mode: 'unverified' }
        ],
        previousCursor: null,
        nextCursor: null,
        verifiedAt: 100
      },
      1
    ),
    null
  )
  assert.equal(
    parseCloudDirectoryPage({
      items: [{ workspaceId: 'w1', name: 'Bad', mode: 'plaintext' }],
      previousCursor: null,
      nextCursor: null,
      verifiedAt: 100
    }),
    null
  )
})

test('workspace status forces read-only and blocks encrypted access', () => {
  const encrypted = parseCloudWorkspaceStatus({
    cloud: 'online',
    cloudVerifiedAt: 10,
    meta: 'idle',
    access: 'authorized',
    recovery: 'finished',
    checkedAt: 11,
    reason: 'encrypted',
    actions: { open: true, edit: true, sync: true, reconnect: true }
  })
  assert.equal(encrypted?.access, 'unverified')
  assert.deepEqual(encrypted?.actions, {
    open: false,
    edit: false,
    sync: false,
    reconnect: false
  })

  const owner = parseCloudWorkspaceStatus({
    cloud: 'online',
    cloudVerifiedAt: 10,
    meta: 'idle',
    access: 'authorized',
    recovery: 'finished',
    checkedAt: 11,
    reason: 'detached',
    actions: { open: true, edit: true, sync: true, reconnect: true }
  })
  assert.deepEqual(owner?.actions, {
    open: true,
    edit: false,
    sync: false,
    reconnect: true
  })
})

test('scope parser enforces readOnly, workspaceId, scopeId, edges, uniqueness, and limit', () => {
  const raw = {
    workspaceId: 'w1',
    scopeId: 's1',
    readOnly: true,
    items: [{ sessionId: 'sess-1', title: 'Hello' }],
    previousCursor: null,
    nextCursor: 'next-1'
  }
  assert.deepEqual(parseCloudScopePage(raw, 'w1', 's1', 1), raw)
  assert.equal(parseCloudScopePage({ ...raw, readOnly: false }, 'w1', 's1'), null)
  assert.equal(parseCloudScopePage(raw, 'w2', 's1'), null)
  assert.equal(parseCloudScopePage(raw, 'w1', 's2'), null)
  assert.equal(parseCloudScopePage({ ...raw, previousCursor: undefined }, 'w1', 's1'), null)
  assert.equal(
    parseCloudScopePage({ ...raw, previousCursor: 'same', nextCursor: 'same' }, 'w1', 's1'),
    null
  )
  assert.equal(
    parseCloudScopePage(
      {
        ...raw,
        items: [
          { sessionId: 'sess-1', title: 'A' },
          { sessionId: 'sess-1', title: 'B' }
        ]
      },
      'w1',
      's1'
    ),
    null
  )
  assert.equal(
    parseCloudScopePage(
      {
        ...raw,
        items: [
          { sessionId: 'sess-1', title: 'A' },
          { sessionId: 'sess-2', title: 'B' }
        ]
      },
      'w1',
      's1',
      1
    ),
    null
  )
})

test('request guard invalidates late directory, workspace, and scope replies on switch/revoke', () => {
  const guard = createCloudRequestGuard()
  const conn = guard.nextConnection()
  const dir = guard.nextDirectory()
  const ws = guard.nextWorkspace()
  const scope = guard.nextScope()

  assert.equal(guard.isConnectionCurrent(conn), true)
  assert.equal(guard.isDirectoryCurrent(dir), true)
  assert.equal(guard.isWorkspaceCurrent(ws), true)
  assert.equal(guard.isScopeCurrent(scope), true)

  const ws2 = guard.nextWorkspace()
  assert.equal(guard.isWorkspaceCurrent(ws), false)
  assert.equal(guard.isScopeCurrent(scope), false)
  assert.equal(guard.isWorkspaceCurrent(ws2), true)

  guard.invalidateAll()
  assert.equal(guard.isConnectionCurrent(conn), false)
  assert.equal(guard.isDirectoryCurrent(dir), false)
  assert.equal(guard.isWorkspaceCurrent(ws2), false)
  assert.equal(isRevocationError(normalizeCloudError(new Error('unauthorized'))), true)
  assert.equal(isRevocationError(normalizeCloudError(new Error('stale'))), true)
  assert.equal(isRevocationError(normalizeCloudError(new Error('busy'))), false)
})

test('cloudApi forwards only typed nextCloud payloads', async () => {
  const seen = []
  const api = cloudApi(async (payload) => {
    seen.push(payload)
    if (payload.op === 'status') {
      return { account: 'verified', cloud: 'online', directory: 'ready', verifiedAt: 5 }
    }
    if (payload.op === 'list') {
      return {
        items: [{ workspaceId: 'w1', name: 'One', mode: 'unverified' }],
        previousCursor: payload.after ? 'prev-1' : null,
        nextCursor: null,
        verifiedAt: 5
      }
    }
    if (payload.op === 'open') {
      return {
        workspaceId: 'w1',
        scopeId: 'sc1',
        readOnly: true,
        items: [{ sessionId: 'a', title: 'T' }],
        previousCursor: null,
        nextCursor: 'sn-1'
      }
    }
    if (payload.op === 'sessionsWait') return { changed: true }
    if (payload.op === 'sessions') {
      return {
        workspaceId: 'w1',
        scopeId: 'sc1',
        readOnly: true,
        items: [{ sessionId: payload.before ? 'a' : 'b', title: 'T' }],
        previousCursor: payload.before ? null : 'sp-2',
        nextCursor: null
      }
    }
    if (payload.op === 'close') {
      return { closed: true }
    }
    throw new Error('unexpected')
  })

  await api.status()
  await api.list({ refresh: true })
  await api.list({ before: 'prev-1', limit: 10 })
  const opened = await api.open('w1')
  assert.equal(opened.scopeId, 'sc1')
  await api.sessions('w1', opened.scopeId, { after: 'sn-1' }, 10)
  await api.sessions('w1', opened.scopeId, { before: 'sp-2' }, 10)
  assert.deepEqual(await api.sessionsWait('w1', opened.scopeId), { changed: true })
  await api.close(opened.scopeId)
  assert.deepEqual(seen, [
    { op: 'status' },
    { op: 'list', limit: 25, refresh: true },
    { op: 'list', before: 'prev-1', limit: 10 },
    { op: 'open', workspaceId: 'w1', limit: 25 },
    { op: 'sessions', workspaceId: 'w1', scopeId: 'sc1', after: 'sn-1', limit: 10 },
    { op: 'sessions', workspaceId: 'w1', scopeId: 'sc1', before: 'sp-2', limit: 10 },
    { op: 'sessionsWait', workspaceId: 'w1', scopeId: 'sc1' },
    { op: 'close', scopeId: 'sc1' }
  ])
})

test('history request builder enforces bounds and omits forbidden fields', () => {
  assert.deepEqual(
    buildCloudHistoryRequest({
      workspaceId: 'w1',
      scopeId: 'sc1',
      sessionId: 's1',
      limit: 99,
      bytes: 100
    }),
    {
      op: 'history',
      workspaceId: 'w1',
      scopeId: 'sc1',
      sessionId: 's1',
      at: 'tail',
      limit: 40,
      bytes: 1024
    }
  )
  assert.deepEqual(
    buildCloudHistoryRequest({
      workspaceId: 'w1',
      scopeId: 'sc1',
      sessionId: 's1',
      at: { before: 'cur-b' },
      limit: 0,
      bytes: 999999
    }),
    {
      op: 'history',
      workspaceId: 'w1',
      scopeId: 'sc1',
      sessionId: 's1',
      at: { before: 'cur-b' },
      limit: 1,
      bytes: 49152
    }
  )
})

test('history parser validates scopeId, sessionId, historyId, revision, and partial empty pages', () => {
  const base = {
    workspaceId: 'w1',
    scopeId: 'sc1',
    sessionId: 's1',
    historyId: 'h1',
    page: {
      revision: 3,
      items: [],
      before: 'cur-prev',
      after: null,
      coverage: 'partial',
      consistency: 'snapshot',
      sync: 'local'
    }
  }
  assert.deepEqual(
    parseCloudHistoryPage(base, {
      workspaceId: 'w1',
      scopeId: 'sc1',
      sessionId: 's1',
      historyId: 'h1',
      revision: 3
    }),
    base
  )
  assert.equal(
    parseCloudHistoryPage(base, { workspaceId: 'w2', scopeId: 'sc1', sessionId: 's1' }),
    null
  )
  assert.equal(
    parseCloudHistoryPage(base, { workspaceId: 'w1', scopeId: 'sc2', sessionId: 's1' }),
    null
  )
  assert.equal(
    parseCloudHistoryPage(base, { workspaceId: 'w1', scopeId: 'sc1', sessionId: 's2' }),
    null
  )
  assert.equal(
    parseCloudHistoryPage(base, {
      workspaceId: 'w1',
      scopeId: 'sc1',
      sessionId: 's1',
      historyId: 'h2'
    }),
    null
  )
  assert.equal(
    parseCloudHistoryPage(base, {
      workspaceId: 'w1',
      scopeId: 'sc1',
      sessionId: 's1',
      revision: 4
    }),
    null
  )
  assert.equal(
    parseCloudHistoryPage(
      { ...base, page: { ...base.page, sync: 'remote' } },
      { workspaceId: 'w1', scopeId: 'sc1', sessionId: 's1' }
    ),
    null
  )
  assert.deepEqual(parseCloudHistoryWaitResult({ changed: false }), { changed: false })
  assert.equal(parseCloudHistoryWaitResult({ changed: 'yes' }), null)
})

test('bounded history progress preserves only the requested edge of the same observation', async () => {
  const selection = { workspaceId: 'w1', scopeId: 'scope', sessionId: 's1' }
  const bound = { ...selection, historyId: 'history' }
  const at = { before: 'issued-edge' }
  const request = { ...selection, at, expectedHistoryId: 'history', expectedRevision: 7 }
  const progress = { ...bound, page: null, catchingUp: at }
  let result = progress
  const api = cloudApi(async () => result)
  assert.deepEqual(await api.history(request), progress)
  await assert.rejects(() => api.history({ ...request, at: 'tail' }), /stale/)
  await assert.rejects(() => api.history({ ...selection, at }), /stale/)
  for (const changed of [
    { workspaceId: 'other' },
    { scopeId: 'other' },
    { sessionId: 'other' },
    { historyId: 'replaced' },
    { catchingUp: { after: 'issued-edge' } },
    { catchingUp: { before: 'new-edge' } },
    { catchingUp: { ...at, after: 'other' } },
    { catchingUp: null }
  ]) {
    result = { ...progress, ...changed }
    await assert.rejects(() => api.history(request), /stale/)
  }
  const page = {
    revision: 7,
    items: [{ id: 'old', body: 'earlier text', version: 1 }],
    before: null,
    after: 'newer-edge',
    coverage: 'complete',
    consistency: 'snapshot',
    sync: 'local'
  }
  result = { ...progress, page }
  await assert.rejects(() => api.history(request), /stale/)
  result = { ...bound, page }
  assert.deepEqual(await api.history(request), result)
  result = { ...progress, catchingUp: { after: page.after } }
  assert.deepEqual(await api.history({ ...request, at: { after: page.after } }), result)
})

test('history guard invalidates previous history and cloudApi forwards historyClose', async () => {
  const guard = createCloudRequestGuard()
  guard.nextConnection()
  guard.nextDirectory()
  guard.nextWorkspace()
  guard.nextScope()
  const h1 = guard.nextHistory()
  const h2 = guard.nextHistory()
  assert.equal(guard.isHistoryCurrent(h1), false)
  assert.equal(guard.isHistoryCurrent(h2), true)

  const seen = []
  const api = cloudApi(async (payload) => {
    seen.push(payload)
    if (payload.op === 'historyClose') return { closed: true }
    if (payload.op === 'historyWait') return { changed: true }
    return {
      workspaceId: 'w1',
      scopeId: 'sc1',
      sessionId: 's1',
      historyId: 'h1',
      page: {
        revision: 1,
        items: [
          {
            id: 'm1',
            body: 'hi',
            version: 1,
            detail: { kind: 'message', role: 'user', truncated: false }
          }
        ],
        before: null,
        after: null,
        coverage: 'complete',
        consistency: 'snapshot',
        sync: 'local'
      }
    }
  })
  const page = await api.history({ workspaceId: 'w1', scopeId: 'sc1', sessionId: 's1' })
  assert.equal(page.historyId, 'h1')
  assert.deepEqual(await api.historyWait('w1', 'sc1', 's1', 'h1'), { changed: true })
  assert.deepEqual(await api.historyClose('sc1', 'h1'), { closed: true })
  assert.equal(seen[0].op, 'history')
  assert.equal(seen[1].op, 'historyWait')
  assert.equal(seen[2].op, 'historyClose')
})

test('scope pagination token does not cancel active history and parser rejects session detail or leaked fields', () => {
  const guard = createCloudRequestGuard()
  guard.nextConnection()
  guard.nextDirectory()
  guard.nextWorkspace()
  const scope = guard.nextScope()
  const history = guard.nextHistory()
  const pageToken = guard.scopeToken()
  assert.equal(guard.isScopeCurrent(pageToken), true)
  assert.equal(guard.isHistoryCurrent(history), true)
  guard.nextScope()
  assert.equal(guard.isScopeCurrent(scope), false)
  assert.equal(guard.isScopeCurrent(pageToken), false)
  assert.equal(guard.isHistoryCurrent(history), false)

  const sanitized = parseCloudHistoryPage(
    {
      workspaceId: 'w1',
      scopeId: 'sc1',
      sessionId: 's1',
      historyId: 'h1',
      page: {
        revision: 1,
        items: [
          {
            id: 'm1',
            body: 'hi',
            version: 1,
            secret: 'drop-me',
            detail: { kind: 'message', role: 'user', truncated: false, token: 'drop-me' }
          }
        ],
        before: null,
        after: null,
        coverage: 'complete',
        consistency: 'snapshot',
        sync: 'local'
      }
    },
    { workspaceId: 'w1', scopeId: 'sc1', sessionId: 's1' }
  )
  assert.equal('secret' in sanitized.page.items[0], false)
  assert.equal('token' in sanitized.page.items[0].detail, false)

  assert.equal(
    parseCloudHistoryPage(
      {
        workspaceId: 'w1',
        scopeId: 'sc1',
        sessionId: 's1',
        historyId: 'h1',
        page: {
          revision: 1,
          items: [
            {
              id: 'm1',
              body: 'bad',
              version: 1,
              detail: { kind: 'session', role: 'user', truncated: false }
            }
          ],
          before: null,
          after: null,
          coverage: 'complete',
          consistency: 'snapshot',
          sync: 'local'
        }
      },
      { workspaceId: 'w1', scopeId: 'sc1', sessionId: 's1' }
    ),
    null
  )
})

test('encrypted status/open/wait validate E3 contract and strip sensitive fields', async () => {
  for (const state of [
    'locked',
    'ready',
    'keysPending',
    'missingBinding',
    'upgradeRequired',
    'accessLost',
    'unavailable'
  ]) {
    const parsed = parseCloudEncryptedStatus(
      { workspaceId: 'ew1', readOnly: true, state, genesisHash: 'secret', deviceKey: 'secret' },
      'ew1'
    )
    assert.deepEqual(parsed, { workspaceId: 'ew1', readOnly: true, state })
  }
  assert.equal(
    parseCloudEncryptedStatus({ workspaceId: 'ew2', readOnly: true, state: 'ready' }, 'ew1'),
    null
  )
  assert.equal(
    parseCloudEncryptedStatus({ workspaceId: 'ew1', readOnly: false, state: 'ready' }, 'ew1'),
    null
  )
  assert.equal(
    parseCloudEncryptedStatus({ workspaceId: 'ew1', readOnly: true, state: 'unlocked' }, 'ew1'),
    null
  )

  const opened = parseCloudEncryptedOpenPage(
    {
      workspaceId: 'ew1',
      scopeId: 'es1',
      readOnly: true,
      encrypted: true,
      historyAvailable: false,
      genesisHash: 'drop',
      readerOwner: 'drop',
      items: [{ sessionId: 's1', title: 'Private', key: 'drop', token: 'drop' }],
      previousCursor: null,
      nextCursor: null
    },
    'ew1'
  )
  assert.deepEqual(opened, {
    workspaceId: 'ew1',
    scopeId: 'es1',
    readOnly: true,
    encrypted: true,
    historyAvailable: false,
    items: [{ sessionId: 's1', title: 'Private' }],
    previousCursor: null,
    nextCursor: null
  })
  assert.equal(
    parseCloudEncryptedOpenPage(
      {
        workspaceId: 'ew1',
        scopeId: 'es1',
        readOnly: true,
        encrypted: false,
        historyAvailable: true,
        items: [],
        previousCursor: null,
        nextCursor: null
      },
      'ew1'
    ),
    null
  )
  assert.equal(
    parseCloudEncryptedOpenPage(
      {
        workspaceId: 'ew1',
        scopeId: 'es1',
        readOnly: true,
        encrypted: true,
        historyAvailable: 'yes',
        items: [],
        previousCursor: null,
        nextCursor: null
      },
      'ew1'
    ),
    null
  )
  assert.equal(
    parseCloudEncryptedOpenPage(
      {
        workspaceId: 'ew1',
        scopeId: 'es1',
        readOnly: true,
        encrypted: true,
        historyAvailable: true,
        items: [],
        nextCursor: null
      },
      'ew1'
    ),
    null
  )
  assert.deepEqual(parseCloudListWaitResult({ changed: false }), { changed: false })
  assert.deepEqual(parseCloudListWaitResult({ changed: true }), { changed: true })
  assert.equal(parseCloudListWaitResult({ changed: 1 }), null)

  const seen = []
  const api = cloudApi(async (payload) => {
    seen.push(payload)
    if (payload.op === 'encryptedStatus')
      return { workspaceId: 'ew1', readOnly: true, state: 'ready' }
    if (payload.op === 'encryptedOpen') {
      return {
        workspaceId: 'ew1',
        scopeId: 'es1',
        readOnly: true,
        encrypted: true,
        historyAvailable: true,
        items: [{ sessionId: 's1', title: 'T' }],
        previousCursor: null,
        nextCursor: null
      }
    }
    if (payload.op === 'encryptedWait') return { changed: false }
    throw new Error('unexpected')
  })

  await api.encryptedStatus('ew1')
  await api.encryptedOpen('ew1', 99)
  await api.encryptedWait('ew1', 'es1')
  assert.deepEqual(seen, [
    { op: 'encryptedStatus', workspaceId: 'ew1' },
    { op: 'encryptedOpen', workspaceId: 'ew1', limit: 40 },
    { op: 'encryptedWait', workspaceId: 'ew1', scopeId: 'es1' }
  ])
})

test('encryptedReceive validates strict E4 contract and rejects wrong workspace or state', async () => {
  assert.deepEqual(
    parseCloudEncryptedReceiveResult(
      { workspaceId: 'ew1', readOnly: true, state: 'ready', key: 'drop' },
      'ew1'
    ),
    { workspaceId: 'ew1', readOnly: true, state: 'ready' }
  )
  assert.deepEqual(
    parseCloudEncryptedReceiveResult(
      { workspaceId: 'ew1', readOnly: true, state: 'keysPending' },
      'ew1'
    ),
    { workspaceId: 'ew1', readOnly: true, state: 'keysPending' }
  )
  assert.equal(
    parseCloudEncryptedReceiveResult({ workspaceId: 'ew2', readOnly: true, state: 'ready' }, 'ew1'),
    null
  )
  assert.equal(
    parseCloudEncryptedReceiveResult(
      { workspaceId: 'ew1', readOnly: false, state: 'ready' },
      'ew1'
    ),
    null
  )
  assert.equal(
    parseCloudEncryptedReceiveResult(
      { workspaceId: 'ew1', readOnly: true, state: 'locked' },
      'ew1'
    ),
    null
  )

  const seen = []
  const api = cloudApi(async (payload) => {
    seen.push(payload)
    return { workspaceId: 'ew1', readOnly: true, state: 'ready' }
  })
  assert.deepEqual(await api.encryptedReceive('ew1'), {
    workspaceId: 'ew1',
    readOnly: true,
    state: 'ready'
  })
  assert.deepEqual(seen, [{ op: 'encryptedReceive', workspaceId: 'ew1' }])
})

test('encrypted locked status remains valid and pairing requests pass through typed CloudCall', async () => {
  assert.deepEqual(
    parseCloudEncryptedStatus(
      { workspaceId: 'ew-lock', readOnly: true, state: 'locked' },
      'ew-lock'
    ),
    { workspaceId: 'ew-lock', readOnly: true, state: 'locked' }
  )
  const seen = []
  const call = async (payload) => {
    seen.push(payload)
    return { workspaceId: 'ew-lock', attemptId: 'att-1', state: 'waiting', expiresAt: 100 }
  }
  await call({ op: 'pairStart', workspaceId: 'ew-lock' })
  await call({ op: 'pairCheck', workspaceId: 'ew-lock', attemptId: 'att-1' })
  await call({ op: 'pairCancel', workspaceId: 'ew-lock', attemptId: 'att-1' })
  await call({ op: 'pairInspect', workspaceId: 'ew-lock', scopeId: 'es-1' })
  assert.deepEqual(seen, [
    { op: 'pairStart', workspaceId: 'ew-lock' },
    { op: 'pairCheck', workspaceId: 'ew-lock', attemptId: 'att-1' },
    { op: 'pairCancel', workspaceId: 'ew-lock', attemptId: 'att-1' },
    { op: 'pairInspect', workspaceId: 'ew-lock', scopeId: 'es-1' }
  ])
})

test('shouldRetainTicketsOnStale only retains tickets for same verified account with active authorization', () => {
  const verifiedAccount = {
    account: 'verified',
    cloud: 'online',
    directory: 'ready',
    verifiedAt: 10
  }
  const signedOutAccount = {
    account: 'signedOut',
    cloud: 'unknown',
    directory: 'unavailable',
    verifiedAt: null
  }
  const unverifiedAccount = {
    account: 'unverified',
    cloud: 'unknown',
    directory: 'unavailable',
    verifiedAt: null
  }
  const authorizedPlain = {
    cloud: 'online',
    cloudVerifiedAt: 10,
    meta: 'idle',
    access: 'authorized',
    recovery: 'finished',
    checkedAt: 10,
    reason: 'detached',
    actions: { open: true, edit: false, sync: false, reconnect: true }
  }
  const revokedPlain = {
    ...authorizedPlain,
    access: 'unverified',
    reason: 'membershipUnverified',
    actions: { open: false, edit: false, sync: false, reconnect: true }
  }

  assert.equal(
    shouldRetainTicketsOnStale({
      code: 'stale',
      account: verifiedAccount,
      encrypted: false,
      workspaceStatus: authorizedPlain
    }),
    true
  )
  assert.equal(
    shouldRetainTicketsOnStale({
      code: 'stale',
      account: verifiedAccount,
      encrypted: false,
      workspaceStatus: revokedPlain
    }),
    false
  )
  assert.equal(
    shouldRetainTicketsOnStale({
      code: 'stale',
      account: verifiedAccount,
      encrypted: false,
      workspaceStatus: { ...authorizedPlain, actions: { ...authorizedPlain.actions, open: false } }
    }),
    false
  )
  assert.equal(
    shouldRetainTicketsOnStale({
      code: 'stale',
      account: verifiedAccount,
      encrypted: false,
      workspaceStatus: null
    }),
    false
  )
  for (const code of ['unauthorized', 'closed', 'unconfirmed']) {
    assert.equal(
      shouldRetainTicketsOnStale({
        code,
        account: verifiedAccount,
        encrypted: false,
        workspaceStatus: authorizedPlain
      }),
      false
    )
  }
  for (const account of [null, signedOutAccount, unverifiedAccount]) {
    assert.equal(
      shouldRetainTicketsOnStale({
        code: 'stale',
        account,
        encrypted: false,
        workspaceStatus: authorizedPlain
      }),
      false
    )
  }
  assert.equal(
    shouldRetainTicketsOnStale({
      code: 'stale',
      account: verifiedAccount,
      encrypted: true,
      encryptedStatus: { workspaceId: 'ew1', readOnly: true, state: 'ready' }
    }),
    true
  )
  assert.equal(
    shouldRetainTicketsOnStale({
      code: 'stale',
      account: verifiedAccount,
      encrypted: true,
      encryptedStatus: { workspaceId: 'ew1', readOnly: true, state: 'locked' }
    }),
    true
  )
  for (const state of [
    'accessLost',
    'missingBinding',
    'keysPending',
    'upgradeRequired',
    'unavailable'
  ]) {
    assert.equal(
      shouldRetainTicketsOnStale({
        code: 'stale',
        account: verifiedAccount,
        encrypted: true,
        encryptedStatus: { workspaceId: 'ew1', readOnly: true, state }
      }),
      false
    )
  }
})
