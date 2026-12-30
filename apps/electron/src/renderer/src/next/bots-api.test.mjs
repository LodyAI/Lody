import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BOTS_MAX_CACHED_ITEMS,
  BOTS_MAX_ID_BYTES,
  BOTS_MAX_LIMIT,
  botsApi,
  mergeBotSummaries,
  sanitizeBotListResponse,
  sanitizeBotStatusResponse,
  sanitizeBotSummary
} from './bots-api.ts'

const READ_ONLY_CAPS = { canWrite: false, canExecute: false, cloudSync: false }

function makeBot(overrides = {}) {
  return {
    id: 'bot:primary:lw_local:u-me',
    kind: 'primary',
    visibility: 'workspace',
    ownerUserId: 'u-me',
    name: 'My Bot',
    machineId: 'm-local',
    isOwner: true,
    canDirectChat: true,
    canManage: true,
    sessionStatus: 'running',
    activeSessionId: 's-1',
    pendingDecision: { at: 1735600000000, title: 'Approve deploy' },
    hasAvatar: true,
    hasMemory: true,
    hasRunConfig: true,
    mcpServerCount: 2,
    skillCount: 1,
    createdAt: 100,
    updatedAt: 200,
    revision: 3,
    ...overrides
  }
}

void test('sanitizeBotSummary redacts unexpected fields and enforces peer isolation', () => {
  const own = sanitizeBotSummary(
    makeBot({
      memoryId: 'secret-mem-id',
      avatarRev: 'rev-secret',
      runConfig: { modelId: 'claude', configOptionValues: { token: 'leak' } },
      mcpServerIds: ['mcp-1'],
      skillNames: ['review']
    })
  )
  assert.ok(own)
  for (const forbidden of ['memoryId', 'avatarRev', 'runConfig', 'mcpServerIds', 'skillNames']) {
    assert.equal(forbidden in own, false)
  }
  assert.equal(own.sessionStatus, 'running')
  assert.equal(own.activeSessionId, 's-1')
  assert.equal(own.pendingDecision?.title, 'Approve deploy')

  const peer = sanitizeBotSummary(
    makeBot({
      id: 'bot:primary:lw_local:u-peer',
      ownerUserId: 'u-peer',
      isOwner: false,
      canDirectChat: false,
      canManage: true,
      sessionStatus: 'running',
      activeSessionId: 's-peer-secret',
      pendingDecision: { at: 1735600000000, title: 'Secret' }
    })
  )
  assert.ok(peer)
  assert.equal(peer.isOwner, false)
  assert.equal(peer.canManage, false)
  assert.equal(peer.sessionStatus, 'unavailable')
  assert.equal('activeSessionId' in peer, false)
  assert.equal('pendingDecision' in peer, false)
})

void test('sanitizeBotListResponse validates read-only capabilities, dedupes and caps page size', () => {
  const many = Array.from({ length: BOTS_MAX_LIMIT + 10 }, (_, i) =>
    makeBot({ id: `bot:specialist:u-me:s-${String(i).padStart(2, '0')}`, kind: 'specialist' })
  )
  const page = sanitizeBotListResponse({
    op: 'list',
    items: [...many, many[0]],
    next: 'bot:specialist:u-me:s-49',
    total: 60,
    capabilities: READ_ONLY_CAPS
  })
  assert.equal(page.items.length, BOTS_MAX_LIMIT)
  assert.equal(page.next, 'bot:specialist:u-me:s-49')
  assert.equal(page.total, 60)

  assert.throws(
    () =>
      sanitizeBotListResponse({
        op: 'list',
        items: [],
        next: null,
        total: 0,
        capabilities: { canWrite: true, canExecute: false, cloudSync: false }
      }),
    /unconfirmed/
  )
  assert.throws(
    () =>
      sanitizeBotListResponse({
        op: 'wrong',
        items: [],
        next: null,
        total: 0,
        capabilities: READ_ONLY_CAPS
      }),
    /unconfirmed/
  )
})

void test('sanitizeBotStatusResponse checks botId match and hides peer agentConfigId', () => {
  const own = sanitizeBotStatusResponse(
    {
      op: 'status',
      item: makeBot({ agentConfigId: 'ag-1' }),
      capabilities: READ_ONLY_CAPS
    },
    'bot:primary:lw_local:u-me'
  )
  assert.equal(own.item.agentConfigId, 'ag-1')

  const peer = sanitizeBotStatusResponse(
    {
      op: 'status',
      item: makeBot({
        id: 'bot:specialist:u-peer:shared',
        kind: 'specialist',
        ownerUserId: 'u-peer',
        isOwner: false,
        canDirectChat: true,
        agentConfigId: 'ag-peer-secret'
      }),
      capabilities: READ_ONLY_CAPS
    },
    'bot:specialist:u-peer:shared'
  )
  assert.equal('agentConfigId' in peer.item, false)
  assert.equal('activeSessionId' in peer.item, false)

  assert.throws(
    () =>
      sanitizeBotStatusResponse(
        { op: 'status', item: makeBot(), capabilities: READ_ONLY_CAPS },
        'bot:primary:lw_local:other'
      ),
    /stale/
  )
})

void test('mergeBotSummaries deduplicates, sorts by id and caps cache', () => {
  const a = Array.from({ length: 70 }, (_, i) =>
    sanitizeBotSummary(
      makeBot({ id: `bot:specialist:u-me:a-${String(i).padStart(3, '0')}`, kind: 'specialist' })
    )
  )
  const b = Array.from({ length: 50 }, (_, i) =>
    sanitizeBotSummary(
      makeBot({ id: `bot:specialist:u-me:b-${String(i).padStart(3, '0')}`, kind: 'specialist' })
    )
  )
  const merged = mergeBotSummaries(a, [...b, { ...a[0], name: 'Updated' }])
  assert.equal(merged.length, BOTS_MAX_CACHED_ITEMS)
  assert.equal(merged[0]?.name, 'Updated')
})

void test('botsApi omits optional fields and validates bounds strictly', async () => {
  const calls = []
  const api = botsApi(async (data) => {
    calls.push(data)
    if (data.action === 'list') {
      return { op: 'list', items: [makeBot()], next: null, total: 1, capabilities: READ_ONLY_CAPS }
    }
    return { op: 'status', item: makeBot({ id: data.botId }), capabilities: READ_ONLY_CAPS }
  })

  await api.list()
  assert.deepEqual(calls[0], { action: 'list', limit: 20 })
  assert.equal('after' in calls[0], false)
  assert.equal('kind' in calls[0], false)

  await api.list({ kind: 'specialist', after: 'bot:specialist:u-me:0', limit: 5 })
  assert.deepEqual(calls[1], {
    action: 'list',
    limit: 5,
    after: 'bot:specialist:u-me:0',
    kind: 'specialist'
  })

  await assert.rejects(() => api.list({ limit: 0 }), /invalidRequest/)
  await assert.rejects(() => api.list({ limit: BOTS_MAX_LIMIT + 1 }), /invalidRequest/)
  await assert.rejects(() => api.list({ after: '  ' }), /invalidRequest/)
  await assert.rejects(() => api.status(''), /invalidRequest/)
  await assert.rejects(() => api.status('bad\nid'), /invalidRequest/)
  await assert.rejects(() => api.status('x'.repeat(BOTS_MAX_ID_BYTES + 1)), /invalidRequest/)
})
