import assert from 'node:assert/strict'
import test from 'node:test'
import { JSONRPC_ERROR_CODES, WINDOW_CONNECTION_LOST } from '@lody/shared/app-server-wire'
import { BridgePortClosedError, BridgeRpcClientError } from './app-server-bridge-client.ts'
import {
  createAppServerWorkspace,
  decodeBytes,
  encodeBytes,
  isRetryableBusyError
} from './app-server-workspace.ts'

const settle = () => new Promise((resolve) => setImmediate(resolve))

/** One window's connection to the app server; each test answers the calls itself. */
function fakeConnection(answer) {
  const calls = []
  const listeners = { ready: [], fence: [], notification: [] }
  const add = (name) => (listener) => {
    listeners[name].push(listener)
    return () => {}
  }
  return {
    calls,
    methods: () => calls.map((call) => call.action),
    client: {
      onReady: add('ready'),
      onFenceUpdated: add('fence'),
      onNotification: add('notification'),
      async request(_method, { command }) {
        const call = { action: command.action, payload: command.payload }
        calls.push(call)
        return { reply: { kind: 'json', schema_version: 1, data: await answer(call, calls) } }
      }
    },
    ready: () => listeners.ready.forEach((listener) => listener({})),
    fence: () => listeners.fence.forEach((listener) => listener({})),
    push: (channel, payload) =>
      listeners.notification.forEach((listener) =>
        listener({ method: 'desktop-workspace/event', params: { channel, payload } })
      )
  }
}

const lost = () =>
  new BridgeRpcClientError({ code: WINDOW_CONNECTION_LOST, message: 'Bridge socket closed' })

const call = (workspace, method, input) => workspace.invoke(`nativeWorkspaceMeta.${method}`, input)

void test('document bytes reach the app server and come back unchanged', async () => {
  const connection = fakeConnection(({ action }) =>
    action === 'openFlockDoc' ? { file: { $bytes: 'AAH/' } } : null
  )
  const workspace = createAppServerWorkspace({ client: connection.client })
  connection.ready()

  const updates = [new Uint8Array([0, 1, 255])]
  await call(workspace, 'commitDoc', { workspaceId: 'ws', docId: 'today', updates })
  assert.deepEqual(connection.calls[0].payload.updates, [{ $bytes: 'AAH/' }])

  const opened = await call(workspace, 'openFlockDoc', { workspaceId: 'ws', observationId: 'o' })
  assert.deepEqual(opened, { file: new Uint8Array([0, 1, 255]) })

  const events = []
  workspace.on('nativeWorkspaceMeta.doc', (event) => events.push(event))
  connection.push('doc', {
    observationId: 'o',
    event: { kind: 'changes', updates: [{ $bytes: 'AAH/' }] }
  })
  assert.deepEqual(events[0].event.updates, [new Uint8Array([0, 1, 255])])
})

void test('clearing a session field reaches the app server', async () => {
  const connection = fakeConnection(() => ({ outcome: 'committed', revision: 1 }))
  const workspace = createAppServerWorkspace({ client: connection.client })
  connection.ready()

  // Moving a snoozed conversation back to Focus.
  const patch = { snoozedUntil: undefined, focusRestoredAt: 7 }
  const command = { kind: 'upsert-doc', docId: 'session-1', patch }
  await call(workspace, 'commit', { workspaceId: 'ws', command })
  assert.deepEqual(JSON.parse(JSON.stringify(connection.calls[0].payload.command)), {
    kind: 'upsert-doc',
    docId: 'session-1',
    patch: { focusRestoredAt: 7 },
    clear: ['snoozedUntil']
  })
})

void test('calls made before the app server is reachable wait for it', async () => {
  const connection = fakeConnection(() => true)
  const workspace = createAppServerWorkspace({ client: connection.client })
  const available = call(workspace, 'available', { workspaceId: 'ws' })
  await settle()
  assert.deepEqual(connection.calls, [])
  connection.ready()
  assert.equal(await available, true)
})

void test('after a reconnect the open session list is shown again without the page asking', async () => {
  let revision = 1
  const connection = fakeConnection(({ action }) => (action === 'open' ? { revision } : true))
  const unlocked = []
  const workspace = createAppServerWorkspace({
    client: connection.client,
    beforeReopen: async (workspaceId) => void unlocked.push(workspaceId)
  })
  const events = []
  workspace.on('nativeWorkspaceMeta.update', (event) => events.push(event))
  connection.ready()
  await call(workspace, 'available', { workspaceId: 'ws' })
  await call(workspace, 'open', { workspaceId: 'ws', observationId: 'list' })
  await call(workspace, 'openDoc', { workspaceId: 'ws', observationId: 'closed' })
  await call(workspace, 'release', { observationId: 'closed' })
  connection.calls.length = 0

  revision = 7
  connection.ready()
  await settle()

  assert.deepEqual(unlocked, ['ws'])
  assert.deepEqual(connection.methods(), ['available', 'open'])
  assert.deepEqual(events, [
    { observationId: 'list', update: { kind: 'snapshot', snapshot: { revision: 7 }, by: 'live' } }
  ])
})

void test('an open chat is told to read again after a reconnect', async () => {
  const connection = fakeConnection(() => true)
  const workspace = createAppServerWorkspace({ client: connection.client })
  const events = []
  workspace.on('nativeWorkspaceMeta.roost', (event) => events.push(event))
  connection.ready()
  await call(workspace, 'available', { workspaceId: 'ws' })
  await call(workspace, 'roostObserve', {
    workspaceId: 'ws',
    sessionId: 's',
    observationId: 'chat'
  })
  connection.ready()
  await settle()
  assert.deepEqual(events, [{ observationId: 'chat', invalidated: true }])
})

void test('a read cut off by a lost connection is repeated on the next one', async () => {
  let down = true
  const connection = fakeConnection(() => {
    if (down) throw lost()
    return ['turn']
  })
  const workspace = createAppServerWorkspace({ client: connection.client })
  connection.ready()
  const page = call(workspace, 'roostReadPage', { workspaceId: 'ws', sessionId: 's' })
  await settle()
  down = false
  connection.ready()
  assert.deepEqual(await page, ['turn'])
})

void test('a sent message is never sent twice when the connection is lost', async () => {
  const connection = fakeConnection(() => {
    throw new BridgePortClosedError()
  })
  const workspace = createAppServerWorkspace({ client: connection.client })
  connection.ready()
  // The chat code recognises this name and looks up whether the message was stored.
  await assert.rejects(
    call(workspace, 'roostAcceptUserTurn', { workspaceId: 'ws', sessionId: 's', entry: {} }),
    /native_roost_transport_unavailable/
  )
  connection.ready()
  await settle()
  assert.deepEqual(connection.methods(), ['roostAcceptUserTurn'])
})

void test('an error from the app server reaches the page instead of being retried', async () => {
  const connection = fakeConnection(() => {
    throw new BridgeRpcClientError({ code: -32005, message: 'native_workspace_unavailable' })
  })
  const workspace = createAppServerWorkspace({ client: connection.client })
  connection.ready()
  await assert.rejects(
    call(workspace, 'available', { workspaceId: 'ws' }),
    /native_workspace_unavailable/
  )
  assert.equal(connection.calls.length, 1)
})

void test('the page has no older data to hand over, so it never starts an import', async () => {
  const connection = fakeConnection(() => assert.fail('must be answered in the page'))
  const workspace = createAppServerWorkspace({ client: connection.client })
  assert.equal(await call(workspace, 'needsLegacy', { workspaceId: 'ws' }), false)
  assert.equal(await call(workspace, 'needsLegacyDoc', { workspaceId: 'ws' }), false)
  assert.equal(await call(workspace, 'readShortcutHandoff', { workspaceId: 'ws' }), null)
  assert.deepEqual(await call(workspace, 'beginLegacyBacklog', { workspaceId: 'ws' }), [
    'replica-done',
    'roost-replica-done'
  ])
})

void test('a missing chat field reads as undefined and a present one as its value', async () => {
  const connection = fakeConnection(() => ({
    len: 2,
    start: 0,
    roomTxId: 7,
    rows: [
      [['turn-1'], [], [null]],
      [['turn-2'], [['item']], [false]]
    ]
  }))
  const workspace = createAppServerWorkspace({ client: connection.client })
  connection.ready()
  assert.deepEqual(await call(workspace, 'readDocListFields', { workspaceId: 'ws' }), {
    len: 2,
    start: 0,
    roomTxId: 7,
    rows: [
      ['turn-1', undefined, null],
      ['turn-2', ['item'], false]
    ]
  })
})

void test('ephemeral observations re-snapshot on reconnect and plaintext RPC observations invalidate', async () => {
  let step = 0
  const connection = fakeConnection(({ action }) => {
    if (action === 'observeEphemeral') {
      step += 1
      return {
        entries: { 'desktop:user-1:inst-1': { kind: 'desktop-foreground', seq: step } },
        syncState: step === 1 ? 'connecting' : 'synced'
      }
    }
    return null
  })
  const workspace = createAppServerWorkspace({ client: connection.client })
  const ephEvents = []
  const rpcEvents = []
  workspace.on('nativeWorkspaceMeta.ephemeral', (event) => ephEvents.push(event))
  workspace.on('nativeWorkspaceMeta.rpc', (event) => rpcEvents.push(event))
  connection.ready()
  await call(workspace, 'available', { workspaceId: 'ws' })
  await call(workspace, 'observeEphemeral', {
    workspaceId: 'ws',
    observationId: 'eph-1',
    channel: 'presence'
  })
  await call(workspace, 'observePlaintextRpcResponse', {
    workspaceId: 'ws',
    observationId: 'rpc-1',
    streamId: 'ws:rpc:res:m1',
    offset: '0'
  })
  connection.calls.length = 0

  connection.ready()
  await settle()

  assert.deepEqual(connection.methods(), ['available', 'observeEphemeral'])
  assert.deepEqual(ephEvents, [
    {
      observationId: 'eph-1',
      event: {
        kind: 'entries',
        entries: { 'desktop:user-1:inst-1': { kind: 'desktop-foreground', seq: 2 } },
        syncState: 'synced'
      }
    }
  ])
  assert.deepEqual(rpcEvents, [
    {
      observationId: 'rpc-1',
      event: { kind: 'invalidated' }
    }
  ])
})

void test('app-server RPC send actions are never replayed after a disconnect', async () => {
  const connection = fakeConnection(() => {
    throw new BridgePortClosedError()
  })
  const workspace = createAppServerWorkspace({ client: connection.client })
  connection.ready()

  for (const method of [
    'sendEncryptedDispatch',
    'sendEncryptedFeatureRpc',
    'appendPlaintextRpcRequest'
  ]) {
    connection.ready()
    await assert.rejects(call(workspace, method, { workspaceId: 'ws' }), /app_server_disconnected/)
    connection.ready()
    await settle()
  }
  assert.deepEqual(connection.methods(), [
    'sendEncryptedDispatch',
    'sendEncryptedFeatureRpc',
    'appendPlaintextRpcRequest'
  ])
})

void test('reopen stops retrying on permanent access-loss errors and emits lost events while explicit close forgets quietly', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let failMode = null
  const connection = fakeConnection(({ action, payload }) => {
    if (action === 'available') {
      if (failMode === 'account-mismatch' && payload.workspaceId === 'ws-perm') {
        throw new BridgeRpcClientError({ code: -32002, message: 'e2ee_account_mismatch' })
      }
      if (failMode === 'revoked' && payload.workspaceId === 'ws-revoked') {
        throw new Error('e2ee_device_revoked')
      }
    }
    return { ready: true }
  })
  const workspace = createAppServerWorkspace({ client: connection.client })
  const docEvents = []
  const flockEvents = []
  workspace.on('nativeWorkspaceMeta.doc', (event) => docEvents.push(event))
  workspace.on('nativeWorkspaceMeta.flock', (event) => flockEvents.push(event))
  connection.ready()

  await call(workspace, 'available', { workspaceId: 'ws-keep' })
  await call(workspace, 'available', { workspaceId: 'ws-perm' })
  await call(workspace, 'open', { workspaceId: 'ws-perm', observationId: 'obs-perm-open' })
  await call(workspace, 'openDoc', { workspaceId: 'ws-perm', observationId: 'obs-perm-doc' })
  await call(workspace, 'openFlockDoc', { workspaceId: 'ws-perm', observationId: 'obs-perm-flock' })
  connection.calls.length = 0

  // Fence update followed by reconnect must keep reopening valid workspaces.
  connection.fence()
  connection.ready()
  await settle()
  assert.deepEqual(connection.methods(), [
    'available',
    'available',
    'open',
    'openDoc',
    'openFlockDoc'
  ])
  connection.calls.length = 0

  // Permanent access loss (e2ee_account_mismatch) must stop reopen(), emit LOST_EVENTS, and forget only ws-perm.
  failMode = 'account-mismatch'
  connection.ready()
  await settle()
  t.mock.timers.tick(2_000)
  await settle()
  assert.deepEqual(
    connection.calls.map((c) => [c.action, c.payload.workspaceId]),
    [
      ['available', 'ws-keep'],
      ['available', 'ws-perm']
    ]
  )
  assert.deepEqual(docEvents, [{ observationId: 'obs-perm-doc', event: { kind: 'invalidated' } }])
  assert.deepEqual(flockEvents, [
    { observationId: 'obs-perm-flock', event: { kind: 'invalidated' } }
  ])
  docEvents.length = 0
  flockEvents.length = 0
  connection.calls.length = 0

  // Second canonical access-loss reason (e2ee_device_revoked) also stops cleanly.
  failMode = null
  await call(workspace, 'available', { workspaceId: 'ws-revoked' })
  await call(workspace, 'openDoc', { workspaceId: 'ws-revoked', observationId: 'obs-rev-doc' })
  connection.calls.length = 0
  failMode = 'revoked'
  connection.ready()
  await settle()
  t.mock.timers.tick(2_000)
  await settle()
  failMode = null
  connection.ready()
  await settle()
  assert.deepEqual(
    connection.calls.map((c) => [c.action, c.payload.workspaceId]),
    [
      ['available', 'ws-keep'],
      ['available', 'ws-revoked'],
      ['available', 'ws-keep']
    ]
  )
  assert.deepEqual(docEvents, [{ observationId: 'obs-rev-doc', event: { kind: 'invalidated' } }])
  docEvents.length = 0
  connection.calls.length = 0

  // Explicit forgetWorkspace (e2ee.close) and release must forget quietly without emitting lost events.
  await call(workspace, 'openDoc', { workspaceId: 'ws-keep', observationId: 'obs-keep-doc' })
  workspace.forgetWorkspace('ws-keep')
  assert.deepEqual(docEvents, [])
  connection.calls.length = 0
  connection.ready()
  await settle()
  assert.deepEqual(connection.calls, [])

  await call(workspace, 'available', { workspaceId: 'ws-keep' })
  await call(workspace, 'open', { workspaceId: 'ws-keep', observationId: 'obs-root' })
  await call(workspace, 'release', { observationId: 'obs-root' })
  connection.calls.length = 0
  connection.ready()
  await settle()
  assert.deepEqual(connection.calls, [])
  assert.deepEqual(docEvents, [])
})

void test('reopen keeps retrying transient startup errors (-32004 runtime stopped, -32002 unverified, -32006 not signed in, e2ee_missing-binding) until recovery and restores observations', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const transientError of [
    new BridgeRpcClientError({
      code: -32004,
      message: 'lody client runtime is stopped; call start() first'
    }),
    new BridgeRpcClientError({
      code: -32002,
      message: 'security mode is unverified; plaintext access blocked'
    }),
    new BridgeRpcClientError({ code: -32006, message: 'not signed in yet' }),
    new Error('e2ee_missing-binding')
  ]) {
    let failCount = 0
    let revision = 1
    const connection = fakeConnection(({ action }) => {
      if (action === 'available') {
        if (failCount > 0) {
          failCount -= 1
          throw transientError
        }
        return { ready: true }
      }
      if (action === 'open') return { revision }
      return {}
    })
    const workspace = createAppServerWorkspace({ client: connection.client })
    const updates = []
    const docEvents = []
    workspace.on('nativeWorkspaceMeta.update', (event) => updates.push(event))
    workspace.on('nativeWorkspaceMeta.doc', (event) => docEvents.push(event))

    connection.ready()
    await call(workspace, 'available', { workspaceId: 'ws' })
    await call(workspace, 'open', { workspaceId: 'ws', observationId: 'obs-open' })
    await call(workspace, 'openDoc', { workspaceId: 'ws', observationId: 'obs-doc' })
    connection.calls.length = 0

    failCount = 1
    revision = 2
    connection.ready()
    await settle()
    assert.deepEqual(connection.methods(), ['available'])
    assert.deepEqual(docEvents, [])

    t.mock.timers.tick(2_000)
    await settle()

    assert.deepEqual(connection.methods(), ['available', 'available', 'open', 'openDoc'])
    assert.deepEqual(docEvents, [])
    assert.deepEqual(updates, [
      {
        observationId: 'obs-open',
        update: { kind: 'snapshot', snapshot: { revision: 2 }, by: 'live' }
      }
    ])

    // Observations stay live after recovery.
    connection.push('doc', {
      observationId: 'obs-doc',
      event: { kind: 'changes', updates: [{ $bytes: 'AAH/' }] }
    })
    assert.equal(docEvents.length, 1)
    assert.equal(docEvents[0].observationId, 'obs-doc')
  }
})

void test('encodeBytes and decodeBytes preserve referential identity when no binary values change', () => {
  const plainNested = { list: [1, 'a', true, null], meta: { ok: true, count: 3 } }
  const plainRoot = { nested: plainNested, arr: [plainNested, 'x'] }
  assert.equal(encodeBytes(plainRoot), plainRoot)
  assert.equal(decodeBytes(plainRoot), plainRoot)

  const sibling = { keep: [1, 2, 3] }
  const withBytes = { sibling, nested: { data: new Uint8Array([0, 1, 255]), tag: 'v1' } }
  const encoded = encodeBytes(withBytes)
  assert.notEqual(encoded, withBytes)
  assert.equal(encoded.sibling, sibling)
  assert.deepEqual(encoded.nested, { data: { $bytes: 'AAH/' }, tag: 'v1' })

  const decoded = decodeBytes(encoded)
  assert.notEqual(decoded, encoded)
  assert.equal(decoded.sibling, sibling)
  assert.deepEqual(decoded.nested, { data: new Uint8Array([0, 1, 255]), tag: 'v1' })

  const arrSibling = { unchanged: true }
  const arrWithBytes = [arrSibling, { $bytes: 'AAH/' }]
  const decodedArr = decodeBytes(arrWithBytes)
  assert.notEqual(decodedArr, arrWithBytes)
  assert.equal(decodedArr[0], arrSibling)
  assert.deepEqual(decodedArr[1], new Uint8Array([0, 1, 255]))
})

const preExecBusy = (maxInFlight = 32) =>
  new BridgeRpcClientError({
    code: JSONRPC_ERROR_CODES.BUSY,
    message: 'connection in-flight request limit exceeded',
    data: { code: 'busy', retryable: true, maxInFlight }
  })

const postExecQueueBusy = () =>
  new BridgeRpcClientError({
    code: JSONRPC_ERROR_CODES.BUSY,
    message: 'outbound queue budget exceeded',
    data: { code: 'busy', queuedBytes: 16_777_216, maxBytes: 16_777_216 }
  })

void test('pre-execution BUSY retries with bounded backoff for reads and SEND_ONCE while post-execution BUSY never retries SEND_ONCE', async () => {
  assert.equal(isRetryableBusyError('roostReadPage', preExecBusy()), true)
  assert.equal(isRetryableBusyError('commit', preExecBusy()), true)
  assert.equal(isRetryableBusyError('roostReadPage', postExecQueueBusy()), true)
  assert.equal(isRetryableBusyError('commit', postExecQueueBusy()), false)
  assert.equal(isRetryableBusyError('roostAcceptUserTurn', postExecQueueBusy()), false)
  assert.equal(
    isRetryableBusyError(
      'commit',
      new BridgeRpcClientError({ code: -32005, message: 'unavailable' })
    ),
    false
  )

  const delays = []
  const sleep = async (ms) => {
    delays.push(ms)
  }

  let preExecFails = 2
  const connection = fakeConnection(({ action }) => {
    if (action === 'roostReadPage' && preExecFails > 0) {
      preExecFails -= 1
      throw preExecBusy(32)
    }
    if (action === 'commit' && preExecFails > 0) {
      preExecFails -= 1
      throw preExecBusy(32)
    }
    if (action === 'sendEncryptedDispatch') {
      throw postExecQueueBusy()
    }
    if (action === 'readDoc') {
      throw postExecQueueBusy()
    }
    return { ok: true }
  })
  const workspace = createAppServerWorkspace({ client: connection.client, sleep })
  connection.ready()

  // Read retries pre-execution BUSY and succeeds.
  assert.deepEqual(await call(workspace, 'roostReadPage', { workspaceId: 'ws' }), { ok: true })
  assert.deepEqual(delays, [50, 100])
  delays.length = 0

  // SEND_ONCE mutation retries pre-execution BUSY and succeeds.
  preExecFails = 2
  assert.deepEqual(
    await call(workspace, 'commit', {
      workspaceId: 'ws',
      command: { kind: 'upsert-doc', docId: 's1', patch: {} }
    }),
    { ok: true }
  )
  assert.deepEqual(delays, [50, 100])
  delays.length = 0
  connection.calls.length = 0

  // Post-execution OutboundQueue BUSY NEVER retries SEND_ONCE mutations.
  await assert.rejects(
    call(workspace, 'sendEncryptedDispatch', { workspaceId: 'ws' }),
    /outbound queue budget exceeded/
  )
  assert.equal(connection.calls.length, 1)
  assert.deepEqual(delays, [])

  // Post-execution BUSY retries reads up to 4 times (5 attempts total) then propagates error.
  connection.calls.length = 0
  await assert.rejects(
    call(workspace, 'readDoc', { workspaceId: 'ws' }),
    /outbound queue budget exceeded/
  )
  assert.equal(connection.calls.length, 5)
  assert.deepEqual(delays, [50, 100, 200, 400])
})

void test('BUSY backoff aborts immediately on disconnect, observation release, and forgetWorkspace', async () => {
  let resolveSleep = null
  const sleep = (_ms, signal) =>
    new Promise((resolve) => {
      resolveSleep = resolve
      signal?.addEventListener('abort', () => resolve(), { once: true })
    })

  let failBusy = true
  const connection = fakeConnection(() => {
    if (failBusy) throw preExecBusy()
    return { ok: true }
  })
  const workspace = createAppServerWorkspace({ client: connection.client, sleep })
  connection.ready()

  // Disconnect aborts non-SEND_ONCE backoff and retries cleanly on the next ready connection.
  const readPromise = call(workspace, 'readDoc', { workspaceId: 'ws' })
  await settle()
  assert.ok(resolveSleep)
  connection.fence()
  failBusy = false
  connection.ready()
  assert.deepEqual(await readPromise, { ok: true })

  // Disconnect aborts SEND_ONCE backoff and throws app_server_disconnected.
  failBusy = true
  const sendOncePromise = call(workspace, 'roostAcceptUserTurn', { workspaceId: 'ws' })
  await settle()
  connection.fence()
  await assert.rejects(sendOncePromise, /native_roost_transport_unavailable/)

  // Releasing an observation aborts its backoff immediately.
  connection.ready()
  const obsPromise = call(workspace, 'openDoc', { workspaceId: 'ws', observationId: 'obs-1' })
  await settle()
  await call(workspace, 'release', { observationId: 'obs-1' })
  await assert.rejects(obsPromise, /in-flight request limit exceeded/)

  // forgetWorkspace aborts pending workspace backoff immediately.
  const wsPromise = call(workspace, 'openDoc', { workspaceId: 'ws-drop', observationId: 'obs-2' })
  await settle()
  workspace.forgetWorkspace('ws-drop')
  await assert.rejects(wsPromise, /in-flight request limit exceeded/)
})

void test('disconnect wrapper ignores untyped errors that only mimic app_server_disconnected text', async () => {
  const connection = fakeConnection(() => {
    throw new Error('app_server_disconnected')
  })
  const workspace = createAppServerWorkspace({ client: connection.client })
  connection.ready()

  await assert.rejects(
    call(workspace, 'roostRead', { workspaceId: 'ws' }),
    (error) => error instanceof Error && error.message === 'app_server_disconnected'
  )
})

void test('reopen caps concurrent reobserve calls at 16 and retries transient BUSY without losing observations', async () => {
  const sleep = async () => {}
  let inFlight = 0
  let maxInFlight = 0
  let readyForReopen = false
  const busyOnce = new Set()
  const reopened = []
  const gates = []

  const connection = fakeConnection(async ({ action, payload }) => {
    if (!readyForReopen || action === 'available') return { ok: true }
    if (action === 'openDoc') {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((resolve) => gates.push(resolve))
      inFlight -= 1
      if (!busyOnce.has(payload.observationId)) {
        busyOnce.add(payload.observationId)
        throw preExecBusy(32)
      }
      reopened.push(payload.observationId)
      return { ok: true }
    }
    return { ok: true }
  })
  const workspace = createAppServerWorkspace({ client: connection.client, sleep })
  const lostEvents = []
  workspace.on('nativeWorkspaceMeta.doc', (event) => lostEvents.push(event))
  connection.ready()

  await call(workspace, 'available', { workspaceId: 'ws' })
  const count = 40
  for (let i = 0; i < count; i += 1) {
    await call(workspace, 'openDoc', { workspaceId: 'ws', observationId: `obs-${i}` })
  }

  readyForReopen = true
  connection.ready()

  // Drain deferred reobserve gates deterministically until all 40 finish both BUSY and retry.
  for (let round = 0; round < 200 && reopened.length < count; round += 1) {
    await settle()
    const batch = gates.splice(0, gates.length)
    assert.ok(batch.length <= 16, `expected <= 16 concurrent reobserve calls, got ${batch.length}`)
    for (const release of batch) release()
  }
  await settle()

  assert.equal(maxInFlight, 16)
  assert.equal(reopened.length, count)
  assert.deepEqual(lostEvents, [])
})

void test('roostApplyHistoryAction routes to desktopWorkspace and is treated as SEND_ONCE', async () => {
  let failOnSend = false
  const connection = fakeConnection(({ action, payload }) => {
    if (failOnSend) throw lost()
    assert.equal(action, 'roostApplyHistoryAction')
    return { matched: Boolean(payload?.action) }
  })
  const workspace = createAppServerWorkspace({ client: connection.client })
  connection.ready()

  const action = {
    kind: 'bot-action-resolved',
    turnId: 'a-1',
    bubbleId: 'b-1',
    actionId: 'act-1',
    resolution: { status: 'executed', summary: 'done', resolvedAt: 1 }
  }
  assert.deepEqual(
    await call(workspace, 'roostApplyHistoryAction', {
      workspaceId: 'ws-cloud',
      sessionId: 'sess-1',
      action
    }),
    { matched: true }
  )
  assert.equal(connection.calls.length, 1)

  // SEND_ONCE: post-execution BUSY must NOT be retried, and mid-request disconnect must fail closed.
  assert.equal(
    isRetryableBusyError(
      'roostApplyHistoryAction',
      new BridgeRpcClientError({ code: JSONRPC_ERROR_CODES.BUSY, message: 'outbound full' })
    ),
    false
  )
  failOnSend = true
  await assert.rejects(
    call(workspace, 'roostApplyHistoryAction', {
      workspaceId: 'ws-cloud',
      sessionId: 'sess-1',
      action
    }),
    /native_roost_transport_unavailable/
  )
  assert.equal(connection.calls.length, 2)
})
