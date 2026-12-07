import assert from 'node:assert/strict'
import test from 'node:test'
import {
  authorizeSessionPatch,
  isNativeFlockDocId,
  isNativeReplicaDocId,
  isNativeSessionDocId,
  NativeDocCommitSchema,
  NativeDocLegacySchema,
  NativeDocOpenSchema
} from '@lody/shared/native-workspace-meta-ipc'
import {
  isPermanentReplayRefusal,
  legacyConfirmedVersions,
  replayLegacyBacklog
} from '@lody/shared/native-legacy-backlog'
import { createHistoryWriter } from '@lody/shared/history-writer'
import { createRequire } from 'node:module'
const { LoroDoc, LoroMap } = createRequire(
  new URL('../../../../../packages/shared/package.json', import.meta.url)
)('loro-crdt')
import {
  authorizeNativeSessionAccess,
  authorizeNativeShortcutRoom,
  filterReadableNativeSessionIds,
  listReadableNativeSessionIds
} from './native-session-read.ts'
import { createNativeViews } from './native-views.ts'

/**
 * Synthetic encrypted workspace. The verified ledger says "me" (membership "mine")
 * owns machine-a and another member owns machine-b. Meta ownership fields are
 * untrusted: machine-a (paired, no account key) has none, and machine-b carries a
 * forged claim that "me" owns it.
 */
const rows = {
  'machine-a': { id: 'a' },
  'machine-b': { id: 'b', ownerUserId: 'me' },
  'session-mine': { machineId: 'a', userId: 'automation' },
  'session-private': { machineId: 'b', userId: 'other' },
  'session-granted': { machineId: 'b', userId: 'other' },
  'session-side': {
    machineId: 'b',
    userId: 'other',
    parentSessionId: 'granted',
    childSessionPlacement: 'side-panel'
  },
  'session-assigned': { machineId: 'b', userId: 'me' },
  'session-project': {
    machineId: 'b',
    userId: 'other',
    project: { kind: 'local', localProjectId: 'p1' }
  }
}
const meta = {
  readDoc: async (docId) =>
    rows[docId] ? { docId, deleted: false, meta: { ...rows[docId] } } : undefined,
  listDocs: async () =>
    Object.entries(rows).map(([docId, value]) => ({ docId, deleted: false, meta: { ...value } }))
}
const view = (machineId, change = {}) => ({
  machineId,
  ownerMembershipId: machineId === 'a' ? 'mine' : 'theirs',
  generation: 'g',
  head: null,
  sharedWithTeam: false,
  projects: [],
  sessions: [],
  canManage: false,
  signer: null,
  needsResign: false,
  ...change
})
const access = (views = {}, change = {}) => ({
  accountId: 'me',
  membershipId: 'mine',
  mayWrite: true,
  readMachineSharing: async (machineId) => views[machineId] ?? view(machineId),
  ...change
})
const read = (docId, views, change) =>
  authorizeNativeSessionAccess(access(views, change), meta, 'ws', docId, 'read')
const write = (docId, views, change) =>
  authorizeNativeSessionAccess(access(views, change), meta, 'ws', docId, 'write')
const denied = { message: 'native_doc_read_denied' }
const writeDenied = { message: 'native_doc_write_denied' }
const granted = {
  b: view('b', { sessions: [{ sessionId: 'granted', audience: 'team', level: 'read' }] })
}

void test('main admits only Sessions the session read rules make visible to this member', async () => {
  await read('session-mine')
  await read('session-assigned')
  await assert.rejects(read('session-private'), denied)
  await assert.rejects(read('session-missing'), denied)
  await read('session-granted', granted)
  await read('session-side', granted)
  await assert.rejects(read('session-private', granted), denied)
  await assert.rejects(read('session-granted', { b: { ...granted.b, unavailable: true } }), denied)
  const shared = { b: view('b', { sharedWithTeam: true }) }
  await read('session-private', shared)
  await assert.rejects(read('session-project', shared), denied)
  await read('session-project', { b: view('b', { sharedWithTeam: true, projects: ['p1'] }) })
  await read('schedule-anything')
})

void test('main applies the same session read and edit rules to plaintext cloud workspaces', async () => {
  const cloudAccess = (visibility = {}, change = {}) => ({
    kind: 'cloud',
    accountId: 'me',
    mayWrite: true,
    readWorkspaceVisibility: async () => ({
      visibleMachineIds: new Set(['a']),
      ownedMachineIds: new Set(['a']),
      visibleProjectKeys: new Set(),
      readSharedSessions: new Map(),
      ...visibility
    }),
    ...change
  })
  const cloudRead = (docId, visibility, change) =>
    authorizeNativeSessionAccess(cloudAccess(visibility, change), meta, 'ws', docId, 'read')
  const cloudWrite = (docId, visibility, change) =>
    authorizeNativeSessionAccess(cloudAccess(visibility, change), meta, 'ws', docId, 'write')

  await cloudRead('session-mine')
  await cloudWrite('session-mine')
  await assert.rejects(cloudRead('session-private'), denied)
  await assert.rejects(cloudWrite('session-private'), writeDenied)
  const withGrant = {
    readSharedSessions: new Map([['b', { machineId: 'b', readSharedSessionIds: ['granted'] }]])
  }
  await cloudRead('session-granted', withGrant)
  await cloudRead('session-side', withGrant)
  await assert.rejects(cloudWrite('session-granted', withGrant), writeDenied)
  const sharedProject = {
    visibleMachineIds: new Set(['a', 'b']),
    visibleProjectKeys: new Set(['b:p1'])
  }
  await cloudRead('session-project', sharedProject)
  await cloudWrite('session-project', sharedProject)
  await cloudRead('preview-comment-mine')
  await assert.rejects(cloudRead('preview-comment-private'), denied)
})

void test('machine ownership comes from the verified ledger, never a Meta field', async () => {
  await read('session-mine')
  await assert.rejects(read('session-private'), denied)
  await assert.rejects(read('session-mine', {}, { membershipId: null }), denied)
  await assert.rejects(read('session-mine', { a: view('a', { removed: true }) }), denied)
})

void test('a write needs edit rights: a read grant or a Guest seat writes nothing', async () => {
  await write('session-mine')
  await assert.rejects(write('session-granted', granted), writeDenied)
  await assert.rejects(write('session-assigned'), writeDenied)
  await assert.rejects(write('session-mine', {}, { mayWrite: false }), writeDenied)
  await write('session-private', { b: view('b', { sharedWithTeam: true }) })
  await assert.rejects(
    write('session-project', { b: view('b', { sharedWithTeam: true }) }),
    writeDenied
  )
})

void test('a Preview comment document follows the rules of its Session', async () => {
  await read('preview-comment-mine')
  await write('preview-comment-mine')
  await assert.rejects(read('preview-comment-private'), denied)
  await read('preview-comment-granted', granted)
  await assert.rejects(write('preview-comment-granted', granted), writeDenied)
  await assert.rejects(read('preview-comment-missing'), denied)
})

void test('raw Loro updates and legacy imports never reach a Session document', () => {
  const target = { workspaceId: 'ws', observationId: '00000000-0000-4000-8000-000000000000' }
  for (const docId of ['session-x', 'session-comment-x', 'meta', 'other-x'])
    assert.equal(NativeDocOpenSchema.safeParse({ ...target, docId }).success, false, docId)
  for (const docId of ['schedule-x', 'preview-comment-x'])
    assert.equal(NativeDocOpenSchema.safeParse({ ...target, docId }).success, true, docId)
  const updates = [new Uint8Array([1])]
  assert.equal(
    NativeDocCommitSchema.safeParse({ workspaceId: 'ws', docId: 'session-x', updates }).success,
    false
  )
  assert.equal(
    NativeDocLegacySchema.safeParse({
      workspaceId: 'ws',
      docId: 'session-x',
      source: 'renderer:db',
      snapshot: new Uint8Array(),
      version: {}
    }).success,
    false
  )
})

/** A view whose establishment the test completes by hand. */
function pendingView() {
  let finish
  const established = new Promise((resolve) => (finish = resolve))
  const view = { released: 0 }
  return {
    view,
    finish: () => finish(),
    start: async () => {
      await established
      return { release: () => (view.released += 1), value: 'snapshot' }
    }
  }
}

void test('a view established across an access loss is released and never returned', async () => {
  const views = createNativeViews()
  const window = {}
  const pending = pendingView()
  const generation = views.generation('ws')
  const opening = views.establish({
    owner: window,
    workspaceId: 'ws',
    generation,
    observationId: 'o1',
    limit: 4,
    start: pending.start
  })
  views.loseAccess('ws')
  pending.finish()
  await assert.rejects(opening, { message: 'native_access_lost' })
  assert.equal(pending.view.released, 1)
  views.drop(window)
  assert.equal(pending.view.released, 1)
  const late = pendingView()
  late.finish()
  await assert.rejects(
    views.establish({
      owner: window,
      workspaceId: 'ws',
      generation,
      observationId: 'o2',
      limit: 4,
      start: late.start
    }),
    { message: 'native_access_lost' }
  )
  assert.equal(late.view.released, 0)
})

void test('access loss releases established views and discards replies in flight', async () => {
  const views = createNativeViews()
  const window = {}
  const kept = pendingView()
  kept.finish()
  const other = pendingView()
  other.finish()
  const at = views.generation('ws')
  assert.equal(
    await views.establish({
      owner: window,
      workspaceId: 'ws',
      generation: at,
      observationId: 'o1',
      limit: 4,
      start: kept.start
    }),
    'snapshot'
  )
  await views.establish({
    owner: window,
    workspaceId: 'other',
    generation: views.generation('other'),
    observationId: 'o2',
    limit: 4,
    start: other.start
  })
  let writes = 0
  let release
  const blocked = new Promise((resolve) => (release = resolve))
  const reply = views.fenced('ws', async (check) => {
    await blocked
    check()
    writes += 1
    return 'late'
  })
  views.loseAccess('ws')
  release()
  await assert.rejects(reply, { message: 'native_access_lost' })
  assert.equal(writes, 0)
  assert.equal(kept.view.released, 1)
  assert.equal(other.view.released, 0)
})

/**
 * A desktop's legacy replica holding one unconfirmed turn (and, optionally, a
 * receipt) in `docId`, replayed through a port that checks each patch exactly as
 * main's applyDocPatch does: the Session write rules, then the patch rules.
 */
async function replayInto(docId, { receiptUserId, change, failure } = {}) {
  const legacy = new LoroDoc()
  createHistoryWriter(legacy).append({
    id: 'offline-turn',
    role: 'user',
    timestamp: '2026-01-01T00:00:00Z',
    items: [{ type: 'text', text: 'offline-turn' }],
    fileDiff: []
  })
  if (receiptUserId)
    legacy
      .getMap('humanInputReceipts')
      .setContainer('u-1', new LoroMap())
      .set('userId', receiptUserId)
  legacy.commit()
  const engine = { history: [], humanInputReceipts: {}, mq: [], tx: 0 }
  const storage = {
    inventory: async () => ({ docIds: [docId], flockDocIds: [] }),
    loadDoc: async () => legacy,
    loadMeta: async () => undefined,
    loadFlockDoc: async () => undefined
  }
  const port = {
    readListFields: async () => ({
      start: 0,
      len: engine.history.length,
      roomTxId: engine.tx,
      rows: engine.history.map((turn) => [turn.id])
    }),
    readPathAt: async (path) => ({ value: engine[path[0]], roomTxId: engine.tx }),
    applyPatch: async (ops, precondition) => {
      if (failure) throw failure
      await authorizeNativeSessionAccess(access({}, change), meta, 'ws', docId, 'write')
      authorizeSessionPatch(ops, 'me')
      for (const op of ops) {
        if (op.op === 'arr_splice') engine[op.path[0]].splice(op.at, op.del, ...op.items)
        else if (op.op === 'set' && op.path.length === 2) engine[op.path[0]][op.path[1]] = op.value
      }
      engine.tx += 1
      void precondition
      return { frontiers: [] }
    }
  }
  const replay = replayLegacyBacklog({
    storage,
    confirmed: legacyConfirmedVersions({
      workspaceId: 'ws',
      bucketId: () => 'bucket',
      storage,
      docCursors: { load: async () => null, save: async () => {} },
      docStreamUrls: async () => []
    }),
    progress: { settled: new Set(), settle: async () => {} },
    ownsFlock: (id) => isNativeFlockDocId('ws', id),
    isSessionDoc: isNativeSessionDocId,
    isReplicaDoc: isNativeReplicaDocId,
    ports: {
      commitMeta: async () => {},
      commitFlock: async () => {},
      commitReplicaDoc: async () => {},
      sessionPort: () => port,
      sessionVersion: async () => ({ pulled: true, version: {} })
    }
  })
  return { replay, engine }
}

void test("a replayed legacy backlog passes main's Session write checks, and is refused where they refuse", async () => {
  const allowed = await replayInto('session-mine')
  assert.equal((await allowed.replay).written, 1)
  assert.deepEqual(
    allowed.engine.history.map((turn) => turn.id),
    ['offline-turn']
  )

  for (const [docId, options, keys, reason] of [
    ['session-private', {}, ['turn:session-private:offline-turn'], /native_doc_write_denied/],
    [
      'session-mine',
      { change: { mayWrite: false } },
      ['turn:session-mine:offline-turn'],
      /native_doc_write_denied/
    ],
    [
      'session-mine',
      { receiptUserId: 'other' },
      ['receipt:session-mine:u-1'],
      /native_doc_patch_denied:receipt_user/
    ]
  ]) {
    const { replay, engine } = await replayInto(docId, options)
    const result = await replay
    assert.deepEqual(
      result.refused.map((each) => each.key),
      keys
    )
    assert.ok(result.refused.every((each) => reason.test(each.reason)))
    if (!options.receiptUserId) assert.deepEqual(engine.history, [])
    assert.deepEqual(engine.humanInputReceipts, {})
  }
})

void test('a replay failure it does not recognize as a refusal is retried later, never dropped', async () => {
  for (const failure of [
    new Error('RepoWriterLocked: another writer holds the store'),
    new Error('connection closed while the host hands off'),
    new Error('something never seen before')
  ]) {
    const { replay, engine } = await replayInto('session-mine', { failure })
    const result = await replay
    assert.deepEqual(result.refused, [])
    assert.deepEqual(result.deferred, ['turn:session-mine:offline-turn'])
    assert.deepEqual(engine.history, [])
  }
})

void test('Prompt Shortcuts: every member reads, a Guest never writes shared rooms, a ledger is its member’s', () => {
  const ws = 'ws-e2ee'
  const index = { kind: 'flock', id: `${ws}:shortcut-index` }
  const body = { kind: 'loro_doc', id: `${ws}:shortcut:body-1` }
  const working = { kind: 'loro_doc', id: 'shortcut-working:s-1' }
  const ledger = (user) => ({
    kind: 'flock',
    id: `shortcut-local:${ws}:${encodeURIComponent(user)}`
  })
  const member = { accountId: 'me', membershipId: 'mine', mayWrite: true }
  const guest = { accountId: 'me', membershipId: 'mine', mayWrite: false }
  for (const room of [index, body, working, ledger('me')])
    for (const access of [member, guest])
      authorizeNativeShortcutRoom(access, 'me', ws, room, 'read')
  for (const room of [index, body, working, ledger('me')])
    authorizeNativeShortcutRoom(member, 'me', ws, room, 'write')
  authorizeNativeShortcutRoom(guest, 'me', ws, working, 'write')
  authorizeNativeShortcutRoom(guest, 'me', ws, ledger('me'), 'write')
  for (const room of [index, body]) {
    let refusal
    try {
      authorizeNativeShortcutRoom(guest, 'me', ws, room, 'write')
    } catch (error) {
      refusal = error
    }
    assert.match(String(refusal), /native_doc_write_denied/)
    assert.ok(isPermanentReplayRefusal(refusal), 'a replayed Guest write is refused for good')
  }
  for (const mode of ['read', 'write'])
    assert.throws(
      () => authorizeNativeShortcutRoom(member, 'me', ws, ledger('other'), mode),
      /native_meta_scope_denied/
    )
  authorizeNativeShortcutRoom(undefined, 'local:u', ws, ledger('local:u'), 'write')
  authorizeNativeShortcutRoom(undefined, 'local:u', ws, index, 'write')
  assert.throws(
    () => authorizeNativeShortcutRoom(undefined, 'local:u', ws, ledger('local:v'), 'read'),
    /native_meta_scope_denied/
  )
  assert.ok(isNativeFlockDocId(ws, index.id) && isNativeFlockDocId(ws, ledger('me').id))
  assert.ok(!isNativeFlockDocId(ws, `shortcut-local:other-ws:me`))
  assert.ok(isNativeReplicaDocId(body.id) && isNativeReplicaDocId(working.id))
})

void test('listReadableNativeSessionIds produces the exact session allow-list for encrypted, cloud, and local workspaces', async () => {
  const localIds = await listReadableNativeSessionIds(undefined, meta, 'ws')
  assert.deepEqual([...localIds].sort(), [
    'assigned',
    'granted',
    'mine',
    'private',
    'project',
    'side'
  ])

  const encryptedIds = await listReadableNativeSessionIds(
    access({
      b: view('b', {
        projects: ['p1'],
        sessions: [{ sessionId: 'granted', audience: 'team', level: 'read' }]
      })
    }),
    meta,
    'ws'
  )
  assert.deepEqual([...encryptedIds].sort(), ['assigned', 'granted', 'mine', 'side'])
  assert.equal(encryptedIds.has('private'), false)
  assert.equal(encryptedIds.has('project'), false)

  const encryptedSharedIds = await listReadableNativeSessionIds(
    access({
      b: view('b', {
        sharedWithTeam: true,
        projects: ['p1'],
        sessions: [{ sessionId: 'granted', audience: 'team', level: 'read' }]
      })
    }),
    meta,
    'ws'
  )
  assert.deepEqual([...encryptedSharedIds].sort(), [
    'assigned',
    'granted',
    'mine',
    'private',
    'project',
    'side'
  ])

  const cloudIds = await listReadableNativeSessionIds(
    {
      kind: 'cloud',
      accountId: 'me',
      mayWrite: true,
      readWorkspaceVisibility: async () => ({
        visibleMachineIds: new Set(['a']),
        ownedMachineIds: new Set(['a']),
        visibleProjectKeys: new Set(),
        readSharedSessions: new Map([
          [
            'b',
            {
              machineId: 'b',
              readSharedSessionIds: [],
              memberReadSharedSessions: [{ sessionId: 'granted', userId: 'me' }]
            }
          ]
        ])
      })
    },
    meta,
    'ws'
  )
  assert.deepEqual([...cloudIds].sort(), ['assigned', 'granted', 'mine', 'side'])
  assert.equal(cloudIds.has('private'), false)
})

void test('excludeRoost omits Roost sessions and filterReadableNativeSessionIds deduplicates machine lookups', async () => {
  const extendedRows = {
    ...rows,
    'session-roost': { machineId: 'a', userId: 'me', historyBackend: 'roost' },
    'session-mine-2': { machineId: 'a', userId: 'me' }
  }
  const extendedMeta = {
    readDoc: async (docId) =>
      extendedRows[docId] ? { docId, deleted: false, meta: { ...extendedRows[docId] } } : undefined,
    listDocs: async () =>
      Object.entries(extendedRows).map(([docId, value]) => ({
        docId,
        deleted: false,
        meta: { ...value }
      }))
  }

  const localWithoutRoost = await listReadableNativeSessionIds(undefined, extendedMeta, 'ws', {
    excludeRoost: true
  })
  assert.equal(localWithoutRoost.has('roost'), false)
  assert.equal(localWithoutRoost.has('mine'), true)

  const machineCalls = []
  const countingAccess = access(
    {
      b: view('b', {
        sessions: [{ sessionId: 'granted', audience: 'team', level: 'read' }]
      })
    },
    {
      readMachineSharing: async (machineId) => {
        machineCalls.push(machineId)
        return machineId === 'b'
          ? view('b', {
              sessions: [{ sessionId: 'granted', audience: 'team', level: 'read' }]
            })
          : view(machineId)
      }
    }
  )

  const verified = await filterReadableNativeSessionIds(countingAccess, extendedMeta, 'ws', [
    'mine',
    'mine-2',
    'granted',
    'side',
    'private',
    'missing'
  ])
  assert.deepEqual([...verified].sort(), ['granted', 'mine', 'mine-2', 'side'])
  // Deduplicated to one lookup per unique machine ('a' and 'b'), not one per session hit.
  assert.deepEqual(machineCalls.sort(), ['a', 'b'])
})
