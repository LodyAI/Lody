import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Script } from 'node:vm'
import { Effect } from 'effect'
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
const ts = createRequire(import.meta.url)('typescript')
import {
  assertNativeWriteAllowed,
  authorizeNativeSessionAccess,
  authorizeNativeShortcutRoom,
  filterReadableNativeSessionIds,
  listReadableNativeSessionIds
} from './native-session-read.ts'
import { createNativeViews } from './native-views.ts'
import {
  attachedNativeWorkspace,
  beginNativeWorkspaceWipe,
  detachNativeAccount,
  detachNativeAccountsExcept,
  detachNativeWorkspace,
  isNativeWorkspaceHalted,
  isNativeWorkspaceWiping,
  nativeWorkspaceEpoch,
  onNativeAccessLost,
  rememberNativeWorkspace,
  setNativeWorkspaceHalted,
  takeNativeWorkspace
} from './native-encrypted-workspaces.ts'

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
  const sharedCloudMachine = {
    visibleMachineIds: new Set(['a', 'b']),
    openLocalProjectMachineIds: new Set(['b']),
    visibleProjectKeys: new Set()
  }
  await cloudRead('session-project', sharedCloudMachine)
  await cloudWrite('session-project', sharedCloudMachine)
  await assert.rejects(
    cloudWrite('session-project', {
      visibleMachineIds: new Set(['a']),
      openLocalProjectMachineIds: new Set(['b']),
      visibleProjectKeys: new Set()
    }),
    writeDenied
  )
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

function loadServiceModule(relative, deps, env = {}) {
  const source = readFileSync(new URL(relative, import.meta.url), 'utf8').replaceAll(
    'import.meta.env',
    JSON.stringify(env)
  )
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS
    }
  })
  const exports = {}
  const localRequire = createRequire(new URL(relative, import.meta.url))
  new Script(outputText, { filename: relative }).runInNewContext({
    exports,
    require: (id) => (Object.hasOwn(deps, id) ? deps[id] : localRequire(id)),
    console,
    process,
    Buffer,
    URL,
    AbortController,
    AbortSignal,
    Response,
    Headers,
    Request,
    setTimeout,
    clearTimeout,
    setImmediate,
    Date,
    Promise,
    Error,
    TypeError,
    Map,
    Set,
    WeakMap,
    WeakSet
  })
  return exports
}

void test('assertNativeWriteAllowed and shortcut/session guards always prioritize e2ee_upgrade_required over read-only denial', async () => {
  const ws = 'ws-e2ee'
  const upgradeAccess = {
    accountId: 'me',
    membershipId: 'mine',
    mayWrite: false,
    upgradeRequired: true,
    readMachineSharing: async () => view('a')
  }
  const guestAccess = {
    accountId: 'me',
    membershipId: 'mine',
    mayWrite: false,
    upgradeRequired: false,
    readMachineSharing: async () => view('a')
  }

  for (const allowReadOnlyLocalLedger of [false, true]) {
    let thrown
    try {
      assertNativeWriteAllowed(upgradeAccess, { allowReadOnlyLocalLedger })
    } catch (error) {
      thrown = error
    }
    assert.equal(thrown?.message, 'e2ee_upgrade_required')
    assert.equal(isPermanentReplayRefusal(thrown), false)
  }

  assert.throws(() => assertNativeWriteAllowed(guestAccess, { allowReadOnlyLocalLedger: false }), {
    message: 'native_doc_write_denied'
  })
  assert.doesNotThrow(() =>
    assertNativeWriteAllowed(guestAccess, { allowReadOnlyLocalLedger: true })
  )
  assert.doesNotThrow(() => assertNativeWriteAllowed(undefined))

  await assert.rejects(
    authorizeNativeSessionAccess(upgradeAccess, meta, ws, 'session-mine', 'write'),
    { message: 'e2ee_upgrade_required' }
  )

  for (const room of [
    { kind: 'flock', id: `${ws}:shortcut-index` },
    { kind: 'flock', id: `shortcut-local:${ws}:me` },
    { kind: 'loro_doc', id: `${ws}:shortcut:body-1` },
    { kind: 'loro_doc', id: 'shortcut-working:s-1' }
  ]) {
    assert.throws(() => authorizeNativeShortcutRoom(upgradeAccess, 'me', ws, room, 'write'), {
      message: 'e2ee_upgrade_required'
    })
  }

  const laggingMeta = {
    readDoc: async () => undefined,
    readDocFresh: async (docId) =>
      rows[docId] ? { docId, deleted: false, meta: { ...rows[docId] } } : undefined,
    listDocs: async () => []
  }
  await assert.rejects(
    authorizeNativeSessionAccess(access(granted), laggingMeta, ws, 'session-side', 'read'),
    denied
  )
  const freshSide = await laggingMeta.readDocFresh('session-side')
  await authorizeNativeSessionAccess(
    access(granted),
    laggingMeta,
    ws,
    'session-side',
    'read',
    freshSide
  )
})

void test('detachNativeWorkspace, rememberNativeWorkspace, and takeNativeWorkspace enforce epochs, wipes, and immediate abort', async () => {
  const lost = []
  const closed = []
  const off = onNativeAccessLost((workspaceId) => lost.push(workspaceId))
  try {
    rememberNativeWorkspace(
      'ws-detach-a',
      'acct-a',
      Promise.resolve({ close: () => closed.push('ws-detach-a') })
    )
    rememberNativeWorkspace(
      'ws-detach-b',
      'acct-b',
      Promise.resolve({ close: () => closed.push('ws-detach-b') })
    )
    detachNativeWorkspace('ws-detach-a')
    await Promise.resolve()
    assert.deepEqual(lost, ['ws-detach-a'])
    assert.equal(attachedNativeWorkspace('ws-detach-a', 'acct-a'), undefined)
    assert.ok(attachedNativeWorkspace('ws-detach-b', 'acct-b'))

    detachNativeAccount('acct-b')
    await Promise.resolve()
    assert.deepEqual(lost, ['ws-detach-a', 'ws-detach-b'])
    assert.equal(attachedNativeWorkspace('ws-detach-b', 'acct-b'), undefined)
    assert.deepEqual(closed, ['ws-detach-a', 'ws-detach-b'])

    rememberNativeWorkspace(
      'ws-stay',
      'acct-c',
      Promise.resolve({ close: () => closed.push('ws-stay') })
    )
    rememberNativeWorkspace(
      'ws-leave',
      'acct-d',
      Promise.resolve({ close: () => closed.push('ws-leave') })
    )
    detachNativeAccountsExcept('acct-c')
    await Promise.resolve()
    assert.ok(attachedNativeWorkspace('ws-stay', 'acct-c'))
    assert.equal(attachedNativeWorkspace('ws-leave', 'acct-d'), undefined)
    assert.deepEqual(closed, ['ws-detach-a', 'ws-detach-b', 'ws-leave'])

    detachNativeAccountsExcept(null)
    await Promise.resolve()
    assert.equal(attachedNativeWorkspace('ws-stay', 'acct-c'), undefined)
    assert.deepEqual(closed, ['ws-detach-a', 'ws-detach-b', 'ws-leave', 'ws-stay'])

    const staleEpoch = nativeWorkspaceEpoch('ws-race')
    detachNativeWorkspace('ws-race')
    const staleClosed = []
    assert.equal(
      rememberNativeWorkspace(
        'ws-race',
        'acct-a',
        Promise.resolve({ close: () => staleClosed.push('stale') }),
        staleEpoch
      ),
      false
    )
    await Promise.resolve()
    assert.deepEqual(staleClosed, ['stale'])
    assert.equal(attachedNativeWorkspace('ws-race', 'acct-a'), undefined)

    const finishWipe = beginNativeWorkspaceWipe('ws-wipe')
    try {
      assert.equal(isNativeWorkspaceWiping('ws-wipe'), true)
      assert.equal(
        rememberNativeWorkspace(
          'ws-wipe',
          'acct-a',
          Promise.resolve({ close: () => staleClosed.push('wiping') })
        ),
        false
      )
    } finally {
      finishWipe()
    }
    assert.equal(isNativeWorkspaceWiping('ws-wipe'), false)
    await Promise.resolve()
    assert.deepEqual(staleClosed, ['stale', 'wiping'])

    const replacedClosed = []
    const firstAbort = new AbortController()
    rememberNativeWorkspace(
      'ws-replace',
      'acct-a',
      Promise.resolve({ close: () => replacedClosed.push('first') }),
      undefined,
      firstAbort
    )
    rememberNativeWorkspace(
      'ws-replace',
      'acct-b',
      Promise.resolve({ close: () => replacedClosed.push('second') })
    )
    assert.equal(firstAbort.signal.aborted, true)
    await Promise.resolve()
    assert.deepEqual(replacedClosed, ['first'])
    detachNativeWorkspace('ws-replace')
    await Promise.resolve()
    assert.deepEqual(replacedClosed, ['first', 'second'])

    const takeAbort = new AbortController()
    let abortObservedBeforeResolve = false
    const inFlightHandle = new Promise((resolve) => {
      takeAbort.signal.addEventListener('abort', () => {
        abortObservedBeforeResolve = true
        resolve({ close: () => closed.push('taken') })
      })
    })
    rememberNativeWorkspace('ws-take', 'acct-take', inFlightHandle, undefined, takeAbort)
    const taken = await takeNativeWorkspace('ws-take')
    assert.equal(takeAbort.signal.aborted, true)
    assert.equal(abortObservedBeforeResolve, true)
    assert.ok(taken)
    assert.equal(attachedNativeWorkspace('ws-take', 'acct-take'), undefined)
  } finally {
    off()
  }
})

void test('NativeViews reserves concurrent bucket slots atomically, isolates throwing release callbacks, and fences sender liveness', async () => {
  const views = createNativeViews()
  const winA = {}
  const winB = {}
  const at = views.generation('ws-burst')
  const gates = []
  let started = 0
  const burst = Array.from({ length: 5 }, (_, index) =>
    views.establish({
      owner: winA,
      workspaceId: 'ws-burst',
      generation: at,
      observationId: `burst-${index}`,
      bucket: 'file-index',
      limit: 2,
      start: async () => {
        started += 1
        const deferred = Promise.withResolvers()
        gates.push(deferred)
        await deferred.promise
        return { release: () => {}, value: index }
      }
    })
  )
  assert.equal(started, 2)
  await assert.rejects(burst[2], { message: 'native_meta_view_denied' })
  await assert.rejects(burst[3], { message: 'native_meta_view_denied' })
  await assert.rejects(burst[4], { message: 'native_meta_view_denied' })
  gates[0].reject(new Error('transient_start_fail'))
  await assert.rejects(burst[0], { message: 'transient_start_fail' })
  gates[1].resolve()
  assert.equal(await burst[1], 1)
  assert.equal(
    await views.establish({
      owner: winA,
      workspaceId: 'ws-burst',
      generation: at,
      observationId: 'burst-slot-reused',
      bucket: 'file-index',
      limit: 2,
      start: async () => ({ release: () => {}, value: 'reused' })
    }),
    'reused'
  )

  const reasons = []
  let aliveA = true
  let finishStart
  const gate = new Promise((resolve) => (finishStart = resolve))
  const inFlight = views.establish({
    owner: winA,
    workspaceId: 'ws-1',
    generation: views.generation('ws-1'),
    observationId: 'obs-dead-during-start',
    bucket: 'doc',
    limit: 4,
    isOwnerAlive: () => aliveA,
    start: async () => {
      await gate
      return {
        release: (reason) => {
          reasons.push(`dead:${reason}`)
          throw new Error('destroyed frame during establish')
        },
        value: undefined
      }
    }
  })
  aliveA = false
  finishStart()
  await assert.rejects(inFlight, { message: 'native_meta_view_closed' })
  assert.deepEqual(reasons, ['dead:owner-dropped'])

  let fencedAliveA = true
  const fencedGate = Promise.withResolvers()
  const fencedA = views.fenced(
    'ws-multi',
    async (check) => {
      await fencedGate.promise
      check()
      return 'should-not-resolve'
    },
    () => fencedAliveA
  )
  const fencedB = views.fenced(
    'ws-multi',
    async (check) => {
      await fencedGate.promise
      check()
      return 'winB-ok'
    },
    () => true
  )
  fencedAliveA = false
  fencedGate.resolve()
  await assert.rejects(fencedA, { message: 'native_access_lost' })
  assert.equal(await fencedB, 'winB-ok')

  const isolated = []
  await views.establish({
    owner: winA,
    workspaceId: 'ws-throw',
    generation: views.generation('ws-throw'),
    observationId: 'obs-t1',
    bucket: 'doc',
    limit: 4,
    start: async () => ({
      release: (reason) => {
        isolated.push(`t1:${reason}`)
        throw new Error('destroyed frame')
      },
      value: undefined
    })
  })
  await views.establish({
    owner: winB,
    workspaceId: 'ws-throw',
    generation: views.generation('ws-throw'),
    observationId: 'obs-t2',
    bucket: 'doc',
    limit: 4,
    start: async () => ({
      release: (reason) => isolated.push(`t2:${reason}`),
      value: undefined
    })
  })
  views.dropWorkspace(winA, 'ws-throw')
  assert.deepEqual(isolated, ['t1:invalidated'])
  views.loseAccess('ws-throw')
  assert.deepEqual(isolated, ['t1:invalidated', 't2:invalidated'])
})

void test('native-cloud-access fences visibility marker writes, rethrows auth denials, and rejects tokens after session loss', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'native-cloud-access-test-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const shared = await import('@lody/shared')
  const sessionVisibility = await import('@lody/shared/session-visibility')
  const convexBrowser = await import('convex/browser')
  const cloudApi = await import('@lody/cloud-api')
  const identity = { userId: 'user-1', generation: 1 }
  let identityListener = () => {}
  let convexTokenFactory = async () => ({ token: 'convex-jwt' })
  let tokenResponseFactory = async () =>
    new Response(
      JSON.stringify({
        token: 'tok-initial',
        expiresIn: 3600,
        gatewayBaseUrl: 'https://streams.example'
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  let convexFetchFactory = async (body) =>
    new Response(
      JSON.stringify({
        status: 'success',
        value: body.path === 'machines:listVisibleMachines' ? [] : []
      }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      }
    )
  let searchDropMarkerExists = null
  const attachedOptions = []
  const closedHandles = []
  const lostEvents = []
  const fs = await import('node:fs/promises')
  const visibilitySaved = Promise.withResolvers()
  let watchVisibility = false
  const cloudMod = loadServiceModule(
    './native-cloud-access.ts',
    {
      'node:fs/promises': {
        ...fs,
        rename: async (from, to) => {
          await fs.rename(from, to)
          if (watchVisibility && to === markerPath('user-1', 'ws-cloud-2'))
            visibilitySaved.resolve()
        }
      },
      electron: {
        app: { whenReady: () => Promise.resolve() },
        net: {
          fetch: async (input, init) => {
            const url = typeof input === 'string' ? input : input.url
            if (url.startsWith('https://convex.deploy.example/')) {
              const parsed = init?.body ? JSON.parse(String(init.body)) : {}
              return convexFetchFactory(parsed, input, init)
            }
            return tokenResponseFactory(input, init)
          }
        }
      },
      '@lody/shared': shared,
      '@lody/shared/session-visibility': sessionVisibility,
      '@lody/shared/node/native-cloud-workspace': {
        attachNativeCloudWorkspace: (options) => {
          attachedOptions.push(options)
          return Promise.resolve({
            close: () => {
              closedHandles.push(options.workspaceId)
            }
          })
        }
      },
      '@lody/shared/node/native-conversation-search': {
        scheduleConversationSearchDrop: async (_dir, workspaceId) => {
          searchDropMarkerExists = await readFile(markerPath('user-1', workspaceId), 'utf8').then(
            () => true,
            () => false
          )
        }
      },
      '../auth-fetch': {
        createDesktopAuthFetch: ({ fetch }) => fetch
      },
      '../ipc/ipc-service-deps': {
        getIpcServiceDeps: () => ({
          authService: {
            getCachedSessionIdentity: () => ({ ...identity }),
            subscribeCachedSessionIdentity: (listener) => {
              identityListener = listener
              return () => {}
            },
            convexToken: (...args) => convexTokenFactory(...args)
          }
        })
      },
      './e2ee-account-runtime': {
        desktopE2eeHasWorkspaceIdentity: async () => false
      },
      './native-encrypted-workspaces': {
        emitNativeAccessLost: (workspaceId) => lostEvents.push(workspaceId)
      },
      'convex/browser': convexBrowser,
      '@lody/cloud-api': cloudApi
    },
    {
      VITE_CONVEX_SITE_URL: 'https://convex.site.example',
      VITE_CONVEX_DEPLOY_URL: 'https://convex.deploy.example',
      VITE_LORO_STREAMS_BASE_URL: 'https://streams.example'
    }
  )

  const markerPath = (accountId, workspaceId) =>
    join(
      dataDir,
      'cloud-admitted',
      createHash('sha256').update(accountId).digest('hex').slice(0, 32),
      `${Buffer.from(workspaceId).toString('hex')}.json`
    )

  const access1 = await cloudMod.admitNativeCloudReader('ws-cloud-1', { client: {}, dataDir })
  const markerBefore = JSON.parse(await readFile(markerPath('user-1', 'ws-cloud-1'), 'utf8'))
  assert.equal(typeof markerBefore.admittedAt, 'number')

  const visGate = Promise.withResolvers()
  convexFetchFactory = async (body) => {
    await visGate.promise
    const value =
      body.path === 'machines:listVisibleMachines'
        ? [{ machineId: 'm1', ownerUserId: 'user-1' }]
        : []
    return new Response(JSON.stringify({ status: 'success', value }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    })
  }
  const inFlightVis = access1.readWorkspaceVisibility()
  tokenResponseFactory = async () => new Response('forbidden', { status: 403 })
  await assert.rejects(attachedOptions[0].streamsToken('tok-initial'), {
    message: 'native_cloud_token_refused_403'
  })
  assert.equal(searchDropMarkerExists, false)
  await assert.rejects(readFile(markerPath('user-1', 'ws-cloud-1'), 'utf8'), { code: 'ENOENT' })
  visGate.resolve()
  await assert.rejects(inFlightVis, { message: 'native_access_lost' })
  await new Promise((resolve) => setImmediate(resolve))
  await assert.rejects(readFile(markerPath('user-1', 'ws-cloud-1'), 'utf8'), { code: 'ENOENT' })

  tokenResponseFactory = async () =>
    new Response(
      JSON.stringify({
        token: 'tok-2',
        expiresIn: 3600,
        gatewayBaseUrl: 'https://streams.example'
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  convexFetchFactory = async (body) => {
    const value =
      body.path === 'machines:listVisibleMachines'
        ? [
            { machineId: 'm2', ownerUserId: 'user-1', sharedWithTeam: false, updatedAt: 10 },
            {
              machineId: 'cloud-1',
              ownerUserId: 'svc_ws_ws-cloud-2',
              sharedWithTeam: true,
              updatedAt: 20
            },
            {
              machineId: 'cloud-wrong-ws',
              ownerUserId: 'svc_ws_other-ws',
              sharedWithTeam: true,
              updatedAt: 20
            },
            {
              machineId: 'cloud-unshared',
              ownerUserId: 'svc_ws_ws-cloud-2',
              sharedWithTeam: false,
              updatedAt: 20
            }
          ]
        : []
    return new Response(JSON.stringify({ status: 'success', value }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    })
  }
  const access2 = await cloudMod.admitNativeCloudReader('ws-cloud-2', { client: {}, dataDir })
  watchVisibility = true
  const initialVis = await access2.readWorkspaceVisibility()
  assert.deepEqual([...initialVis.ownedMachineIds], ['m2'])
  assert.deepEqual([...initialVis.openLocalProjectMachineIds], ['cloud-1'])
  await visibilitySaved.promise
  const published = JSON.parse(await readFile(markerPath('user-1', 'ws-cloud-2'), 'utf8'))
  assert.deepEqual(published.visibility.ownedMachineIds, ['m2'])
  assert.deepEqual(published.visibility.openLocalProjectMachineIds, ['cloud-1'])
  const markerDir = join(
    dataDir,
    'cloud-admitted',
    createHash('sha256').update('user-1').digest('hex').slice(0, 32)
  )
  assert.equal(
    (await readdir(markerDir)).some((name) => name.endsWith('.tmp')),
    false
  )

  const realNow = Date.now
  try {
    Date.now = () => realNow() + 60_000

    convexFetchFactory = async () =>
      new Response(
        JSON.stringify({
          status: 'error',
          errorMessage: '[CONVEX Q(machines:listVisibleMachines)] Uncaught ConvexError',
          errorData: { code: 'workspace_access_denied' }
        }),
        { status: 560, headers: { 'Content-Type': 'application/json' } }
      )
    await assert.rejects(access2.readWorkspaceVisibility(), (err) => {
      assert.equal(shared.isConvexError(err), true)
      assert.deepEqual(err.data, { code: 'workspace_access_denied' })
      return true
    })

    convexFetchFactory = async () =>
      new Response(JSON.stringify({ code: 'AuthFailed', message: 'Could not verify OIDC token' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      })
    await assert.rejects(access2.readWorkspaceVisibility(), (err) => {
      assert.equal(err.status, 401)
      return true
    })

    convexFetchFactory = async () =>
      new Response(JSON.stringify({ code: 'Forbidden', message: 'Denied' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' }
      })
    await assert.rejects(access2.readWorkspaceVisibility(), (err) => {
      assert.equal(err.status, 403)
      return true
    })

    convexFetchFactory = async () =>
      new Response(
        JSON.stringify({
          status: 'error',
          errorMessage: '[CONVEX Q(machines:listVisibleMachines)] Server Error'
        }),
        { status: 560, headers: { 'Content-Type': 'application/json' } }
      )
    await assert.rejects(access2.readWorkspaceVisibility(), /\[CONVEX Q/)

    convexFetchFactory = async () => {
      throw new Error('unexpected non-network decoder failure')
    }
    await assert.rejects(access2.readWorkspaceVisibility(), {
      message: 'unexpected non-network decoder failure'
    })

    convexTokenFactory = async () => ({
      data: null,
      error: { status: 401, message: 'Unauthorized' }
    })
    await assert.rejects(access2.readWorkspaceVisibility(), (err) => {
      assert.equal(err.status, 401)
      return true
    })

    convexTokenFactory = async () => ({ data: null })
    await assert.rejects(access2.readWorkspaceVisibility(), {
      message: 'native_cloud_convex_token_unavailable'
    })

    convexTokenFactory = async () => ({ token: 'convex-jwt' })
    convexFetchFactory = async () => {
      throw new Error('net::ERR_INTERNET_DISCONNECTED')
    }
    const offlineFallbackVis = await access2.readWorkspaceVisibility()
    assert.deepEqual([...offlineFallbackVis.ownedMachineIds], ['m2'])
    assert.deepEqual([...offlineFallbackVis.openLocalProjectMachineIds], ['cloud-1'])

    convexFetchFactory = async () => new Response('gateway unavailable', { status: 503 })
    const gatewayFallbackVis = await access2.readWorkspaceVisibility()
    assert.deepEqual([...gatewayFallbackVis.ownedMachineIds], ['m2'])

    convexTokenFactory = async () => ({
      data: null,
      error: { status: 503, message: 'Service Unavailable' }
    })
    const auth503FallbackVis = await access2.readWorkspaceVisibility()
    assert.deepEqual([...auth503FallbackVis.ownedMachineIds], ['m2'])

    convexTokenFactory = async () => ({ token: 'convex-jwt' })
    const realAbortTimeout = AbortSignal.timeout
    try {
      const timeoutCtrl = new AbortController()
      const timeoutFetchEntered = Promise.withResolvers()
      let observedTimeoutMs = null
      let observedFetchSignal = null
      AbortSignal.timeout = (ms) => {
        observedTimeoutMs = ms
        return timeoutCtrl.signal
      }
      convexFetchFactory = (_body, _input, init) =>
        new Promise((_resolve, reject) => {
          observedFetchSignal = init?.signal ?? null
          timeoutFetchEntered.resolve()
          if (init?.signal?.aborted) {
            reject(init.signal.reason)
            return
          }
          init?.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true })
        })
      const timedOutVis = access2.readWorkspaceVisibility()
      await timeoutFetchEntered.promise
      assert.equal(observedTimeoutMs, 10_000)
      assert.ok(observedFetchSignal instanceof AbortSignal)
      assert.equal(observedFetchSignal.aborted, false)
      timeoutCtrl.abort(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      )
      assert.equal(observedFetchSignal.aborted, true)
      const timeoutFallbackVis = await timedOutVis
      assert.deepEqual([...timeoutFallbackVis.ownedMachineIds], ['m2'])
    } finally {
      AbortSignal.timeout = realAbortTimeout
    }

    const detachFetchEntered = Promise.withResolvers()
    let detachedFetchSignal = null
    convexFetchFactory = (_body, _input, init) =>
      new Promise((_resolve, reject) => {
        detachedFetchSignal = init?.signal ?? null
        detachFetchEntered.resolve()
        if (init?.signal?.aborted) {
          reject(init.signal.reason ?? new DOMException('Aborted', 'AbortError'))
          return
        }
        init?.signal?.addEventListener(
          'abort',
          () => reject(init.signal.reason ?? new DOMException('Aborted', 'AbortError')),
          { once: true }
        )
      })
    const inFlightDetachedVis = access2.readWorkspaceVisibility()
    await detachFetchEntered.promise
    assert.ok(detachedFetchSignal instanceof AbortSignal)
    assert.equal(detachedFetchSignal.aborted, false)
    cloudMod.detachCloudWorkspace('ws-cloud-2')
    assert.equal(detachedFetchSignal.aborted, true)
    await assert.rejects(inFlightDetachedVis, { message: 'native_access_lost' })
  } finally {
    Date.now = realNow
  }

  const markerStillPresent = JSON.parse(await readFile(markerPath('user-1', 'ws-cloud-2'), 'utf8'))
  assert.equal(typeof markerStillPresent.admittedAt, 'number')

  convexTokenFactory = async () => ({
    data: null,
    error: { status: 401, message: 'Unauthorized' }
  })
  await assert.rejects(cloudMod.admitNativeCloudReader('ws-cloud-2', { client: {}, dataDir }), {
    message: 'native_meta_scope_denied'
  })

  convexTokenFactory = async () => ({ data: null })
  await assert.rejects(cloudMod.admitNativeCloudReader('ws-cloud-2', { client: {}, dataDir }), {
    message: 'native_meta_scope_denied'
  })

  convexTokenFactory = async () => ({
    data: null,
    error: { status: 0, message: 'Failed to fetch' }
  })
  const offlineAdmitted = await cloudMod.admitNativeCloudReader('ws-cloud-2', {
    client: {},
    dataDir
  })
  assert.equal(offlineAdmitted.accountId, 'user-1')
  convexTokenFactory = async () => ({ token: 'convex-jwt' })

  const tokenGate = Promise.withResolvers()
  tokenResponseFactory = async () => {
    await tokenGate.promise
    return new Response(
      JSON.stringify({
        token: 'tok-stale-should-never-return',
        expiresIn: 3600,
        gatewayBaseUrl: 'https://streams.example'
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  }
  const lateToken = attachedOptions.at(-1).streamsToken('tok-2')
  identity.generation += 1
  identityListener()
  tokenGate.resolve()
  await assert.rejects(lateToken, { message: 'native_access_lost' })
})

void test('native-encrypted-access interrupts contentToken via Effect AbortSignal on detach/wipe and rejects late tokens', async () => {
  const shared = await import('@lody/shared')
  const nativeWorkspaces = await import('./native-encrypted-workspaces.ts')
  const identity = { userId: 'acct-enc', generation: 1 }
  let readerCount = 1
  const lateTokenDeferred = Promise.withResolvers()
  const tokenSignals = new Map()
  const tokenEntered = new Map()
  const attachCalls = []
  const removeCalls = []
  let wipingDuringRemove = false
  const encMod = loadServiceModule('./native-encrypted-access.ts', {
    effect: { Effect },
    '@lody/e2ee-core/services': { EngineKeyringSinkError: class extends Error {} },
    '@lody/shared': shared,
    '@lody/shared/node/native-encrypted-workspace': {
      attachNativeEncryptedWorkspace: (options) => {
        attachCalls.push(options)
        if (options.workspaceId === 'ws-enc-wipe') {
          return (async () => {
            try {
              await options.contentToken()
            } catch {}
            return { close: () => {}, refresh: () => {}, setHalted: () => {} }
          })()
        }
        return Promise.resolve({ close: () => {}, refresh: () => {}, setHalted: () => {} })
      },
      nativeLocalIdentities: () => ({ list: async () => [] }),
      nativePendingWipeMarker: () => ({}),
      removeNativeLocalIdentity: async (input) => {
        wipingDuringRemove = nativeWorkspaces.isNativeWorkspaceWiping(input.workspaceId)
        removeCalls.push(input)
      }
    },
    '../ipc/ipc-service-deps': {
      getIpcServiceDeps: () => ({
        authService: {
          getCachedSessionIdentity: () => ({ ...identity })
        }
      })
    },
    './e2ee-account-runtime': {
      countDesktopE2eeReaders: (accountId) => (accountId === identity.userId ? readerCount : 0),
      desktopE2eeCloudClient: async () => ({
        accountId: identity.userId,
        client: {
          contentStreamsToken: ({ workspaceId }) => {
            if (workspaceId === 'ws-enc-late') {
              return Effect.promise(() => {
                tokenEntered.get(workspaceId)?.resolve()
                return lateTokenDeferred.promise
              })
            }
            return Effect.tryPromise({
              try: (effectSignal) =>
                new Promise((_resolve, reject) => {
                  tokenSignals.set(workspaceId, effectSignal)
                  tokenEntered.get(workspaceId)?.resolve()
                  if (effectSignal.aborted) {
                    reject(new Error('effect_aborted'))
                    return
                  }
                  effectSignal.addEventListener(
                    'abort',
                    () => reject(new Error('effect_aborted')),
                    {
                      once: true
                    }
                  )
                }),
              catch: (cause) => cause
            })
          },
          machineSharing: () => ({}),
          history: () => Effect.void
        }
      }),
      runDesktopE2eeOperation: (_accountId, work) => Effect.runPromise(work),
      withDesktopE2eeAccount: (work, workspaceId) =>
        Effect.runPromise(
          work({
            accountId: identity.userId,
            readers: new Map([[workspaceId, new Map([[7, readerCount]])]]),
            bootstrap: { deviceCredential: () => Effect.succeed('cred-1') },
            host: {
              status: () =>
                Effect.succeed({
                  genesisHash: 'a'.repeat(64),
                  signingPublicKey: 'b'.repeat(64),
                  membershipId: 'm-1',
                  memberRole: 'admin',
                  deviceKind: 'personal',
                  upgradeRequiredAt: workspaceId === 'ws-enc-upgrade' ? 1234 : undefined
                }),
              syncEngineKeyring: () => Effect.void,
              readMachineSessionAccess: () => Effect.succeed({})
            }
          })
        )
    },
    './native-encrypted-workspaces': nativeWorkspaces
  })

  const upgradeAccess = await encMod.admitNativeEncryptedReader(7, 'ws-enc-upgrade', {
    client: {},
    dataDir: '/tmp/unused'
  })
  assert.equal(upgradeAccess.upgradeRequired, true)
  assert.equal(upgradeAccess.mayWrite, false)
  assert.equal(isNativeWorkspaceHalted('ws-enc-upgrade'), true)
  detachNativeWorkspace('ws-enc-upgrade')

  setNativeWorkspaceHalted('ws-enc-token', true)
  const normalAccess = await encMod.admitNativeEncryptedReader(7, 'ws-enc-token', {
    client: {},
    dataDir: '/tmp/unused'
  })
  assert.equal(normalAccess.upgradeRequired, false)
  assert.equal(isNativeWorkspaceHalted('ws-enc-token'), true)

  const tokenWait = Promise.withResolvers()
  tokenEntered.set('ws-enc-token', tokenWait)
  const tokenCall = attachCalls.at(-1).contentToken()
  await tokenWait.promise
  assert.equal(tokenSignals.get('ws-enc-token')?.aborted, false)
  detachNativeWorkspace('ws-enc-token')
  await assert.rejects(tokenCall, { message: 'native_access_lost' })
  assert.equal(tokenSignals.get('ws-enc-token')?.aborted, true)

  await encMod.admitNativeEncryptedReader(7, 'ws-enc-late', {
    client: {},
    dataDir: '/tmp/unused'
  })
  const lateWait = Promise.withResolvers()
  tokenEntered.set('ws-enc-late', lateWait)
  const lateTokenCall = attachCalls.at(-1).contentToken()
  await lateWait.promise
  const finishLateWipe = beginNativeWorkspaceWipe('ws-enc-late')
  try {
    lateTokenDeferred.resolve({ token: 'late-secret-token', expiresIn: 3600 })
    await assert.rejects(lateTokenCall, { message: 'native_access_lost' })
  } finally {
    finishLateWipe()
    detachNativeWorkspace('ws-enc-late')
  }

  const wipeWait = Promise.withResolvers()
  tokenEntered.set('ws-enc-wipe', wipeWait)
  const wipeAdmit = encMod.admitNativeEncryptedReader(7, 'ws-enc-wipe', {
    client: {},
    dataDir: '/tmp/unused'
  })
  await wipeWait.promise
  const wipeAttach = attachCalls.find((call) => call.workspaceId === 'ws-enc-wipe')
  assert.equal(wipeAttach.signal.aborted, false)
  assert.equal(tokenSignals.get('ws-enc-wipe')?.aborted, false)
  await encMod.removeNativeEncryptedWorkspace('ws-enc-wipe', 'device_revoked', {
    dataDir: '/tmp/unused',
    connect: async () => ({ client: {}, dataDir: '/tmp/unused' }),
    writer: `personal:${'b'.repeat(64)}`,
    stillCurrent: async () => false
  })
  assert.equal(wipeAttach.signal.aborted, true)
  assert.equal(tokenSignals.get('ws-enc-wipe')?.aborted, true)
  assert.equal(wipingDuringRemove, true)
  assert.equal(nativeWorkspaces.isNativeWorkspaceWiping('ws-enc-wipe'), false)
  assert.equal(removeCalls.length, 1)
  await assert.rejects(wipeAdmit, { message: 'native_access_lost' })
})
