import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import {
  METHOD_CLIENT_EXECUTE,
  METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE,
  METHOD_DOC_BRIDGE_CLOSE,
  METHOD_DOC_BRIDGE_OPEN,
  METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES
} from '../../shared/app-server-wire.ts'
import { AppServerBridgeClient } from './app-server-bridge-client.ts'
import {
  AppServerDocBridgeAdapter,
  createAppServerIpcRouter,
  initRendererAppServerBridge,
  NATIVE_DOC_IPC_CHANNEL,
  resolveCutoverModuleForIpcChannel
} from './app-server-doc-bridge.ts'

function createMockRendererPortPair() {
  const transferLists = []
  const port1 = {
    onmessage: null,
    onmessageerror: null,
    started: false,
    closed: false,
    postMessage(msg, transfer) {
      if (transfer !== undefined) transferLists.push(transfer)
      queueMicrotask(() => {
        if (!port2.closed) port2.emit('message', { data: msg })
      })
    },
    start() {
      this.started = true
    },
    close() {
      this.closed = true
      port2.emit('close')
    }
  }
  const port2 = Object.assign(new EventEmitter(), {
    closed: false,
    postMessage(msg, transfer) {
      if (transfer !== undefined) transferLists.push(transfer)
      queueMicrotask(() => {
        if (!port1.closed) port1.onmessage?.({ data: msg })
      })
    },
    start() {},
    close() {
      this.closed = true
    }
  })
  return { port1, port2, transferLists }
}

void test('AppServerDocBridgeAdapter routes LoroDoc open/apply-local-update/subscribe-updates over Mojo MessagePort with raw Uint8Array and zero ArrayBuffer transfers', async () => {
  const { port1, port2, transferLists } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  const serverCalls = []
  const receivedBinary = []
  port2.on('message', (ev) => {
    const msg = ev.data
    if (msg.type === 'credit') return
    if (msg.type === 'rpc-request') {
      serverCalls.push(msg)
      if (msg.method === METHOD_DOC_BRIDGE_OPEN) {
        const snapshot = new Uint8Array([1, 2, 3, 4])
        port2.postMessage({
          type: 'binary',
          kind: 'doc_open_snapshot',
          header: { streamKey: msg.params.docId, workspaceId: msg.params.workspaceId },
          payload: snapshot,
          streamId: 1,
          seqId: 1
        })
      }
      port2.postMessage({
        type: 'rpc-response',
        id: msg.id,
        result: { ok: true }
      })
      return
    }
    if (msg.type === 'binary') {
      receivedBinary.push(msg)
    }
  })

  const adapter = new AppServerDocBridgeAdapter({ client })
  const remoteUpdates = []
  const docsPort = adapter.createExternalDocBridgePort('ws-1', (id) => id.startsWith('today-'))
  assert.equal(docsPort.owns('today-2026-12-11'), true)
  assert.equal(docsPort.owns('other-doc'), false)

  const opened = await docsPort.open('today-2026-12-11', (bytes) => remoteUpdates.push(bytes))
  assert.deepEqual(opened.snapshot, new Uint8Array([1, 2, 3, 4]))
  assert.deepEqual(
    serverCalls.map((c) => c.method),
    [METHOD_DOC_BRIDGE_OPEN, METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES]
  )

  port2.postMessage({
    type: 'binary',
    kind: 'doc_remote_update',
    header: { streamKey: 'today-2026-12-11', workspaceId: 'ws-1' },
    payload: new Uint8Array([9, 8, 7]),
    streamId: 1,
    seqId: 2
  })
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(remoteUpdates, [new Uint8Array([9, 8, 7])])

  const localUpdate = new Uint8Array([10, 20, 30])
  await docsPort.commit('today-2026-12-11', [localUpdate])
  assert.equal(receivedBinary.length, 1)
  assert.equal(receivedBinary[0].kind, 'doc_local_update')
  assert.ok(receivedBinary[0].payload instanceof Uint8Array)
  assert.deepEqual(receivedBinary[0].payload, localUpdate)
  assert.equal(serverCalls.at(-1).method, METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE)
  assert.equal(transferLists.length, 0)

  await opened.close()
  assert.equal(serverCalls.at(-1).method, METHOD_DOC_BRIDGE_CLOSE)
  client.close('test_done')
})

void test('createAppServerIpcRouter gates D4-A Step 1-3 modules over MessagePort and falls back otherwise', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  const bridgeRpcs = []
  port2.on('message', (ev) => {
    const msg = ev.data
    if (msg.type === 'rpc-request') {
      bridgeRpcs.push(msg)
      port2.postMessage({
        type: 'rpc-response',
        id: msg.id,
        result: { via: 'bridge', method: msg.method }
      })
    }
  })

  const fallbackCalls = []
  const fallbackIpc = {
    async invoke(channel, ...args) {
      fallbackCalls.push({ channel, args })
      return { via: 'fallback', channel }
    },
    on: () => () => {},
    send: () => {}
  }

  let cutoverState = {
    enabled: true,
    modules: {
      workspaceMeta: true,
      roostSessions: false,
      todayBridge: true,
      e2eeRuntime: false
    }
  }

  const docBridge = new AppServerDocBridgeAdapter({ client })
  const router = createAppServerIpcRouter({
    docBridge,
    fallbackIpc,
    getCutoverState: () => cutoverState
  })

  assert.equal(resolveCutoverModuleForIpcChannel('nativeWorkspaceMeta.open'), 'workspaceMeta')
  assert.equal(
    resolveCutoverModuleForIpcChannel('nativeWorkspaceMeta.roostReadPage'),
    'roostSessions'
  )
  assert.equal(resolveCutoverModuleForIpcChannel('nativeWorkspaceMeta.openDoc'), 'todayBridge')
  assert.equal(resolveCutoverModuleForIpcChannel('e2ee.status'), 'e2eeRuntime')
  assert.equal(resolveCutoverModuleForIpcChannel('e2ee.seal'), null)

  const metaRes = await router.invoke('nativeWorkspaceMeta.open', { workspaceId: 'ws-1' })
  assert.equal(metaRes.via, 'bridge')
  assert.equal(bridgeRpcs.at(-1).method, METHOD_CLIENT_EXECUTE)

  const roostRes = await router.invoke('nativeWorkspaceMeta.roostReadPage', { workspaceId: 'ws-1' })
  assert.equal(roostRes.via, 'fallback')

  const sealRes = await router.invoke('e2ee.seal', { workspaceId: 'ws-1' })
  assert.equal(sealRes.via, 'fallback')

  cutoverState = {
    enabled: false,
    modules: { workspaceMeta: false, roostSessions: false, todayBridge: false, e2eeRuntime: false }
  }
  const disabledRes = await router.invoke('nativeWorkspaceMeta.open', { workspaceId: 'ws-1' })
  assert.equal(disabledRes.via, 'fallback')
  assert.equal(fallbackCalls.length, 3)
  client.close('test_done')
})

void test('initRendererAppServerBridge stays idle when cutover switch is disabled', async () => {
  let acquireCalled = false
  const session = await initRendererAppServerBridge({
    async invoke(channel) {
      if (channel === 'app.getAppServerCutoverSwitch') {
        return {
          enabled: false,
          modules: {
            workspaceMeta: false,
            roostSessions: false,
            todayBridge: false,
            e2eeRuntime: false
          }
        }
      }
      return null
    },
    on: () => () => {},
    send: () => {},
    acquireBridgePort() {
      acquireCalled = true
    }
  })

  assert.equal(session, null)
  assert.equal(acquireCalled, false)
})

void test('createAppServerIpcRouter emits openDoc snapshot + live updates and verifies commitDoc receipts', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  let nextSeq = 10
  port2.on('message', (ev) => {
    const msg = ev.data
    if (msg.type !== 'rpc-request') return
    if (msg.method === METHOD_DOC_BRIDGE_OPEN) {
      port2.postMessage({
        type: 'binary',
        kind: 'doc_open_snapshot',
        header: { streamKey: msg.params.docId, workspaceId: msg.params.workspaceId },
        payload: new Uint8Array([10, 20, 30]),
        streamId: 1,
        seqId: nextSeq++
      })
      port2.postMessage({
        type: 'rpc-response',
        id: msg.id,
        result: { ok: true }
      })
      return
    }
    if (msg.method === METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES) {
      port2.postMessage({ type: 'rpc-response', id: msg.id, result: { ok: true } })
      return
    }
    if (msg.method === METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE) {
      if (msg.params.docId === 'doc-fail') {
        port2.postMessage({
          type: 'rpc-response',
          id: msg.id,
          result: { docId: msg.params.docId, committed: false }
        })
      } else {
        port2.postMessage({
          type: 'rpc-response',
          id: msg.id,
          result: { docId: msg.params.docId, committed: true }
        })
      }
      return
    }
    if (msg.method === METHOD_DOC_BRIDGE_CLOSE) {
      port2.postMessage({ type: 'rpc-response', id: msg.id, result: { closed: true } })
      return
    }
    port2.postMessage({ type: 'rpc-response', id: msg.id, result: {} })
  })

  const fallbackIpc = {
    async invoke() {
      return { via: 'fallback' }
    },
    on: () => () => {},
    send: () => {}
  }

  const docBridge = new AppServerDocBridgeAdapter({ client })
  const router = createAppServerIpcRouter({
    docBridge,
    fallbackIpc,
    getCutoverState: () => ({
      enabled: true,
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: true }
    })
  })

  const docEvents = []
  const offDoc = router.on(NATIVE_DOC_IPC_CHANNEL, (payload) => docEvents.push(payload))

  const opened = await router.invoke('nativeWorkspaceMeta.openDoc', {
    workspaceId: 'ws-1',
    docId: 'doc-1',
    observationId: 'obs-1'
  })
  assert.deepEqual(opened.snapshot, new Uint8Array([10, 20, 30]))
  assert.equal(docEvents.length, 1)
  assert.equal(docEvents[0].observationId, 'obs-1')
  assert.equal(docEvents[0].event.kind, 'snapshot')
  assert.deepEqual(docEvents[0].event.file, new Uint8Array([10, 20, 30]))

  port2.postMessage({
    type: 'binary',
    kind: 'doc_remote_update',
    header: { streamKey: 'doc-1', workspaceId: 'ws-1' },
    payload: new Uint8Array([40, 50]),
    streamId: 2,
    seqId: nextSeq++
  })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(docEvents.length, 2)
  assert.equal(docEvents[1].event.kind, 'changes')
  assert.deepEqual(docEvents[1].event.updates, [new Uint8Array([40, 50])])

  const commitOk = await router.invoke('nativeWorkspaceMeta.commitDoc', {
    workspaceId: 'ws-1',
    docId: 'doc-1',
    updates: [new Uint8Array([1, 2])]
  })
  assert.equal(commitOk.ok, true)

  await assert.rejects(
    router.invoke('nativeWorkspaceMeta.commitDoc', {
      workspaceId: 'ws-1',
      docId: 'doc-fail',
      updates: [new Uint8Array([3, 4])]
    }),
    /doc_bridge_commit_rejected/i
  )

  await router.invoke('nativeWorkspaceMeta.release', { observationId: 'obs-1' })
  offDoc()
  client.close('test_done')
})

void test('a UI-only attachment keeps inactive workspace documents with their native owner', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)
  port2.on('message', ({ data }) => {
    if (data.type !== 'rpc-request') return
    const { command } = data.params
    assert.equal(data.method, METHOD_CLIENT_EXECUTE)
    assert.equal(command.domain, 'workspace')
    assert.equal(command.action, 'status')
    const workspaceId = command.workspace_id === 'mismatch' ? 'other' : command.workspace_id
    port2.postMessage({
      type: 'rpc-response',
      id: data.id,
      result: { reply: { data: { workspaceId, activeWorkspace: null } } }
    })
  })
  const router = createAppServerIpcRouter({
    docBridge: new AppServerDocBridgeAdapter({ client }),
    getCutoverState: () => ({
      enabled: true,
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: false }
    }),
    fallbackIpc: {
      nativeWorkspaceMeta: true,
      async invoke(channel, input) {
        if (channel === 'app.getAppServerBridgeStatus')
          return { ownership: 'attached', hostControlActive: false }
        if (channel === 'nativeWorkspaceMeta.available') return input.workspaceId === 'native'
        return { owner: 'main', channel, workspaceId: input.workspaceId }
      },
      on: () => () => {},
      send: () => {}
    }
  })
  try {
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'native' }),
      true
    )
    for (const channel of [
      'nativeWorkspaceMeta.open',
      'nativeWorkspaceMeta.roostReadPage',
      'nativeWorkspaceMeta.openDoc',
      'nativeWorkspaceMeta.commitDoc'
    ]) {
      assert.deepEqual(await router.invoke(channel, { workspaceId: 'native' }), {
        owner: 'main',
        channel,
        workspaceId: 'native'
      })
    }
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'missing' }),
      false
    )
    await assert.rejects(
      router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'mismatch' }),
      /app_server_workspace_mismatch/
    )
  } finally {
    client.close('test_done')
  }
})
