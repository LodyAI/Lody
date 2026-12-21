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
      if (msg.method === METHOD_CLIENT_EXECUTE && msg.params.command.domain === 'workspace') {
        port2.postMessage({
          type: 'rpc-response',
          id: msg.id,
          result: {
            reply: {
              kind: 'json',
              schema_version: 1,
              data: { workspaceId: msg.params.command.workspace_id, activeWorkspace: 'ws-1' }
            }
          }
        })
        return
      }
      if (msg.method === METHOD_CLIENT_EXECUTE && msg.params.command.domain === 'e2ee') {
        port2.postMessage({
          type: 'rpc-response',
          id: msg.id,
          result: {
            reply: {
              kind: 'json',
              schema_version: 1,
              data: { workspaceId: msg.params.command.workspace_id, phase: 'unlocked' }
            }
          }
        })
        return
      }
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
      if (channel === 'nativeWorkspaceMeta.available') return true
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

  // `available` probes `workspace/status` over the bridge when `workspaceMeta` is enabled
  const availRes = await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-1' })
  assert.equal(availRes, true)
  assert.equal(bridgeRpcs.at(-1).method, METHOD_CLIENT_EXECUTE)
  assert.deepEqual(bridgeRpcs.at(-1).params.command, {
    domain: 'workspace',
    action: 'status',
    workspace_id: 'ws-1'
  })

  // Unimplemented `nativeWorkspaceMeta.open`, disabled `roostSessions`, disabled `e2eeRuntime`,
  // and custody-only `e2ee.seal` all fall back to Main IPC
  const metaOpenRes = await router.invoke('nativeWorkspaceMeta.open', { workspaceId: 'ws-1' })
  assert.equal(metaOpenRes.via, 'fallback')

  const roostRes = await router.invoke('nativeWorkspaceMeta.roostReadPage', { workspaceId: 'ws-1' })
  assert.equal(roostRes.via, 'fallback')

  const disabledE2eeStatus = await router.invoke('e2ee.status', 'ws-1')
  assert.equal(disabledE2eeStatus.via, 'fallback')

  const sealRes = await router.invoke('e2ee.seal', { workspaceId: 'ws-1' })
  assert.equal(sealRes.via, 'fallback')

  // Even with `e2eeRuntime` enabled, Desktop `e2ee.*` read calls stay on Main IPC
  // fallback because `lody-app-server` does not serve Desktop `E2eeRuntimeStatus`
  // / ledger / management / account-security DTOs against Main's custody store.
  cutoverState = {
    enabled: true,
    modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: true }
  }
  const bridgeCountBeforeE2ee = bridgeRpcs.length
  const enabledE2eeStatus = await router.invoke('e2ee.status', 'ws-1')
  assert.equal(enabledE2eeStatus.via, 'fallback')
  assert.equal(bridgeRpcs.length, bridgeCountBeforeE2ee)

  // Disabling cutover stops probing the bridge
  const bridgeCountBeforeDisable = bridgeRpcs.length
  cutoverState = {
    enabled: false,
    modules: { workspaceMeta: false, roostSessions: false, todayBridge: false, e2eeRuntime: false }
  }
  const disabledAvail = await router.invoke('nativeWorkspaceMeta.available', {
    workspaceId: 'ws-1'
  })
  assert.equal(disabledAvail, true)
  assert.equal(bridgeRpcs.length, bridgeCountBeforeDisable)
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

// Exact Rust wire contract mirrored from `apps/cli-rs/crates/lody-app-protocol/src/methods.rs`
// (`ClientCommandDto`, `DocBridge*Params`) and `apps/cli-rs/crates/lody-client/src/commands.rs`
// (`ADMITTED_E2EE_ACTIONS`).
const RUST_CLIENT_COMMAND_DOMAINS = new Set([
  'auth',
  'workspace',
  'session',
  'history',
  'project',
  'schedule',
  'automation',
  'machine',
  'e2ee',
  'extended'
])

const RUST_ADMITTED_E2EE_ACTIONS = new Set([
  'pin_security_mode',
  'status',
  'get_state',
  'create_group',
  'sync_ledger',
  'sync_envelopes',
  'pair_initiate',
  'pair_approve',
  'pair_complete',
  'pair_list_pending',
  'pair_withdraw',
  'pair_decline',
  'invite_member',
  'admit_member',
  'rotate_epoch',
  'resume_pending_rotations',
  'revoke_device',
  'remove_member',
  'list_devices',
  'write_device_note',
  'export_notification_keys',
  'rpc_secret_send',
  'agent_config',
  'vault_create',
  'vault_unlock',
  'vault_add_slot',
  'vault_remove_slot',
  'rewrap_kek',
  'lock',
  'unlock',
  'complete_pending_wipe',
  'security_code'
])

function validateRustWireRpc(method, params) {
  if (method === METHOD_CLIENT_EXECUTE) {
    const cmd = params?.command
    if (!cmd || typeof cmd !== 'object') {
      return { code: -32602, message: 'invalid params: missing field `command`' }
    }
    if (!RUST_CLIENT_COMMAND_DOMAINS.has(cmd.domain)) {
      return {
        code: -32602,
        message: `invalid params: unknown variant \`${cmd.domain}\`, expected one of ${[...RUST_CLIENT_COMMAND_DOMAINS].map((d) => `\`${d}\``).join(', ')}`
      }
    }
    if (typeof cmd.action !== 'string' || !cmd.action) {
      return { code: -32602, message: 'invalid params: missing field `action`' }
    }
    const requiresWorkspaceId = new Set([
      'session',
      'history',
      'project',
      'schedule',
      'automation',
      'e2ee'
    ])
    if (
      requiresWorkspaceId.has(cmd.domain) &&
      (typeof cmd.workspace_id !== 'string' || !cmd.workspace_id)
    ) {
      return { code: -32602, message: 'invalid params: missing field `workspace_id`' }
    }
    if (cmd.domain === 'history' && (typeof cmd.session_id !== 'string' || !cmd.session_id)) {
      return { code: -32602, message: 'invalid params: missing field `session_id`' }
    }
    if (cmd.domain === 'extended') {
      if (typeof cmd.namespace !== 'string' || !cmd.namespace) {
        return { code: -32602, message: 'invalid params: missing field `namespace`' }
      }
      if (typeof cmd.schema_version !== 'number') {
        return { code: -32602, message: 'invalid params: missing field `schema_version`' }
      }
      if (!('payload' in cmd)) {
        return { code: -32602, message: 'invalid params: missing field `payload`' }
      }
    }
    if (cmd.domain === 'e2ee' && !RUST_ADMITTED_E2EE_ACTIONS.has(cmd.action)) {
      return {
        code: -32002,
        message: `e2ee action '${cmd.action}' is forbidden on zero-key client`
      }
    }
    return null
  }
  if (
    method === METHOD_DOC_BRIDGE_OPEN ||
    method === METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES ||
    method === METHOD_DOC_BRIDGE_CLOSE
  ) {
    if (typeof params?.workspaceId !== 'string' || !params.workspaceId) {
      return { code: -32602, message: 'invalid params: missing field `workspaceId`' }
    }
    if (typeof params?.docId !== 'string' || !params.docId) {
      return { code: -32602, message: 'invalid params: missing field `docId`' }
    }
    return null
  }
  if (method === METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE) {
    if (typeof params?.workspaceId !== 'string' || !params.workspaceId) {
      return { code: -32602, message: 'invalid params: missing field `workspaceId`' }
    }
    if (typeof params?.docId !== 'string' || !params.docId) {
      return { code: -32602, message: 'invalid params: missing field `docId`' }
    }
    if (typeof params?.expectedBytes !== 'number' || !Number.isInteger(params.expectedBytes)) {
      return { code: -32602, message: 'invalid params: missing field `expectedBytes`' }
    }
    return null
  }
  return null
}

void test('full-mode createAppServerIpcRouter only emits valid Rust lody-app-protocol DTOs and keeps unsupported channels on Main IPC fallback', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  const receivedRpcs = []
  const validationErrors = []
  port2.on('message', ({ data }) => {
    if (data.type !== 'rpc-request') return
    receivedRpcs.push(data)
    const err = validateRustWireRpc(data.method, data.params)
    if (err) {
      validationErrors.push({ method: data.method, params: data.params, err })
      port2.postMessage({ type: 'rpc-response', id: data.id, error: err })
      return
    }
    if (data.method === METHOD_DOC_BRIDGE_OPEN) {
      port2.postMessage({
        type: 'binary',
        kind: 'doc_open_snapshot',
        header: { streamKey: data.params.docId, workspaceId: data.params.workspaceId },
        payload: new Uint8Array([7, 8, 9]),
        streamId: 1,
        seqId: 1
      })
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          workspaceId: data.params.workspaceId,
          docId: data.params.docId,
          snapshotBytes: 3,
          wireFrameKind: 'doc_open_snapshot'
        }
      })
      return
    }
    if (data.method === METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES) {
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: { workspaceId: data.params.workspaceId, docId: data.params.docId, subscribed: true }
      })
      return
    }
    if (data.method === METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE) {
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          workspaceId: data.params.workspaceId,
          docId: data.params.docId,
          appliedBytes: data.params.expectedBytes
        }
      })
      return
    }
    if (data.method === METHOD_DOC_BRIDGE_CLOSE) {
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: { workspaceId: data.params.workspaceId, docId: data.params.docId, closed: true }
      })
      return
    }
    if (data.method === METHOD_CLIENT_EXECUTE) {
      const { command } = data.params
      if (command.domain === 'workspace' && command.action === 'status') {
        port2.postMessage({
          type: 'rpc-response',
          id: data.id,
          result: {
            reply: {
              kind: 'json',
              schema_version: 1,
              data: {
                workspaceId: command.workspace_id,
                activeWorkspace: command.workspace_id === 'ws-active' ? 'ws-active' : null
              }
            }
          }
        })
        return
      }
      if (command.domain === 'e2ee' && command.action === 'status') {
        port2.postMessage({
          type: 'rpc-response',
          id: data.id,
          result: {
            reply: {
              kind: 'json',
              schema_version: 1,
              data: {
                workspaceId: command.workspace_id,
                phase: 'unlocked',
                locked: false,
                epoch: 0
              }
            }
          }
        })
        return
      }
    }
    port2.postMessage({
      type: 'rpc-response',
      id: data.id,
      result: { reply: { kind: 'accepted' } }
    })
  })

  const fallbackCalls = []
  const docBridge = new AppServerDocBridgeAdapter({ client })
  const router = createAppServerIpcRouter({
    docBridge,
    getCutoverState: () => ({
      enabled: true,
      modules: {
        workspaceMeta: true,
        roostSessions: true,
        todayBridge: true,
        e2eeRuntime: true
      }
    }),
    fallbackIpc: {
      nativeWorkspaceMeta: true,
      async invoke(channel, ...args) {
        fallbackCalls.push({ channel, args })
        if (channel === 'app.getAppServerBridgeStatus') {
          return { ownership: 'spawned', hostControlActive: true }
        }
        if (channel === 'nativeWorkspaceMeta.available') return true
        return { via: 'main-fallback', channel }
      },
      on: () => () => {},
      send: () => {}
    }
  })

  try {
    // 1. Full-mode workspace admission + unimplemented nativeWorkspaceMeta.* channels
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-main' }),
      true
    )
    for (const [channel, payload] of [
      ['nativeWorkspaceMeta.open', { workspaceId: 'ws-main', observationId: 'obs-1' }],
      ['nativeWorkspaceMeta.commit', { workspaceId: 'ws-main', command: {} }],
      [
        'nativeWorkspaceMeta.openFlockDoc',
        { workspaceId: 'ws-main', flockDocId: 'ws-main:mf:m1', observationId: 'obs-2' }
      ],
      ['nativeWorkspaceMeta.roostSupported', { workspaceId: 'ws-main' }],
      ['nativeWorkspaceMeta.roostReadPage', { workspaceId: 'ws-main', sessionId: 's-1' }],
      ['nativeWorkspaceMeta.ownsTodayPages', { workspaceId: 'ws-main' }],
      ['nativeWorkspaceMeta.needsLegacyDoc', { workspaceId: 'ws-main', docId: 'd-1', source: 'r' }]
    ]) {
      const res = await router.invoke(channel, payload)
      assert.deepEqual(res, { via: 'main-fallback', channel })
    }

    // 2. Active workspace on app-server: doc-bridge/* uses valid Rust DocBridge*Params (including expectedBytes)
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-active' }),
      true
    )
    const opened = await router.invoke('nativeWorkspaceMeta.openDoc', {
      workspaceId: 'ws-active',
      docId: 'today-2026-12-21',
      observationId: 'obs-doc-1'
    })
    assert.deepEqual(opened.snapshot, new Uint8Array([7, 8, 9]))
    const committed = await router.invoke('nativeWorkspaceMeta.commitDoc', {
      workspaceId: 'ws-active',
      docId: 'today-2026-12-21',
      updates: [new Uint8Array([1, 2, 3])]
    })
    assert.deepEqual(committed, { ok: true })
    await router.invoke('nativeWorkspaceMeta.release', { observationId: 'obs-doc-1' })

    // Even for an active app-server workspace, unimplemented meta/roost/today helper channels stay on Main IPC
    for (const [channel, payload] of [
      ['nativeWorkspaceMeta.open', { workspaceId: 'ws-active', observationId: 'obs-3' }],
      ['nativeWorkspaceMeta.roostReadPage', { workspaceId: 'ws-active', sessionId: 's-1' }],
      ['nativeWorkspaceMeta.ownsTodayPages', { workspaceId: 'ws-active' }]
    ]) {
      const res = await router.invoke(channel, payload)
      assert.deepEqual(res, { via: 'main-fallback', channel })
    }

    // 3. All 5 e2ee.* read calls stay on Main IPC fallback (never emitting
    //    `domain: "e2ee"` without `workspace_id` or with forbidden actions, and
    //    avoiding the incompatible projection DTO returned by `e2ee/status`).
    for (const [channel, args] of [
      ['e2ee.status', ['ws-active']],
      ['e2ee.refresh', ['ws-active', { keyMode: 'receive' }]],
      ['e2ee.ledgerView', ['ws-active']],
      ['e2ee.managementState', ['ws-active']],
      ['e2ee.recentAccountSecurityEvents', []]
    ]) {
      const res = await router.invoke(channel, ...args)
      assert.deepEqual(res, { via: 'main-fallback', channel })
    }

    // Direct `docBridge.executeCommand` for `e2ee/status` requires `workspace_id`
    // and passes the strict Rust `ClientCommandDto::E2ee` contract when provided.
    const directE2eeStatus = await docBridge.executeCommand({
      domain: 'e2ee',
      action: 'status',
      workspace_id: 'ws-active',
      payload: {}
    })
    assert.deepEqual(directE2eeStatus.reply.data, {
      workspaceId: 'ws-active',
      phase: 'unlocked',
      locked: false,
      epoch: 0
    })

    assert.deepEqual(validationErrors, [])

    // Verify the strict Rust validator catches missing `workspace_id` on `domain: "e2ee"`.
    await assert.rejects(
      () => docBridge.executeCommand({ domain: 'e2ee', action: 'status', payload: {} }),
      /missing field `workspace_id`/
    )
    assert.equal(validationErrors.length, 1)
    assert.ok(
      receivedRpcs.some(
        (rpc) =>
          rpc.method === METHOD_CLIENT_EXECUTE &&
          rpc.params.command.domain === 'e2ee' &&
          rpc.params.command.action === 'status' &&
          rpc.params.command.workspace_id === 'ws-active'
      )
    )
    assert.ok(
      receivedRpcs.some(
        (rpc) =>
          rpc.method === METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE &&
          rpc.params.workspaceId === 'ws-active' &&
          rpc.params.docId === 'today-2026-12-21' &&
          rpc.params.expectedBytes === 3
      )
    )
  } finally {
    client.close('test_done')
  }
})
