import assert from 'node:assert/strict'
import test from 'node:test'
import { WINDOW_CONNECTION_LOST } from '../../shared/app-server-wire.ts'
import { BridgePortClosedError, BridgeRpcClientError } from './app-server-bridge-client.ts'
import { createAppServerWorkspace } from './app-server-workspace.ts'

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
    { observationId: 'list', update: { kind: 'snapshot', snapshot: { revision: 7 } } }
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

void test('reopen stops retrying on permanent error and forgets the closed workspace while fence updates keep valid workspaces', async () => {
  let failMode = null
  const connection = fakeConnection(({ action, payload }) => {
    if (action === 'available') {
      if (failMode === 'forbidden' && payload.workspaceId === 'ws-perm') {
        throw new BridgeRpcClientError({ code: -32002, message: 'forbidden: account mismatch' })
      }
      if (failMode === 'missing-binding' && payload.workspaceId === 'ws-binding') {
        throw new Error('e2ee_missing-binding')
      }
    }
    return { ready: true }
  })
  const workspace = createAppServerWorkspace({ client: connection.client })
  connection.ready()

  await call(workspace, 'available', { workspaceId: 'ws-keep' })
  await call(workspace, 'available', { workspaceId: 'ws-perm' })
  connection.calls.length = 0

  // Fence update followed by reconnect must keep reopening valid workspaces.
  connection.fence()
  connection.ready()
  await settle()
  assert.deepEqual(connection.methods(), ['available', 'available'])
  connection.calls.length = 0

  // Permanent error (forbidden / e2ee_missing-binding) must stop reopen() and forget only that workspace.
  failMode = 'forbidden'
  connection.ready()
  await settle()
  assert.deepEqual(connection.methods(), ['available', 'available'])
  connection.calls.length = 0

  // Re-adding ws-perm and triggering e2ee_missing-binding via beforeReopen also forgets it cleanly.
  failMode = null
  await call(workspace, 'available', { workspaceId: 'ws-binding' })
  connection.calls.length = 0
  failMode = 'missing-binding'
  connection.ready()
  await settle()
  failMode = null
  connection.ready()
  await settle()
  // ws-keep keeps reopening; ws-perm and ws-binding do not retry after permanent failures.
  assert.deepEqual(
    connection.calls.map((c) => c.payload.workspaceId),
    ['ws-keep', 'ws-binding', 'ws-keep']
  )
  connection.calls.length = 0

  // Releasing root 'open' observation cleans up workspace tracking too.
  await call(workspace, 'open', { workspaceId: 'ws-keep', observationId: 'obs-root' })
  await call(workspace, 'release', { observationId: 'obs-root' })
  connection.calls.length = 0
  connection.ready()
  await settle()
  assert.deepEqual(connection.calls, [])
})
