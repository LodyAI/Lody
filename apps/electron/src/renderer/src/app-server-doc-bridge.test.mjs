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
      if (msg.kind === 'doc_local_update' && msg.header?.correlationId) {
        port2.postMessage({
          type: 'rpc-response',
          id: msg.header.correlationId,
          result: {
            workspaceId: msg.header.workspaceId,
            docId: msg.header.streamKey,
            appliedBytes: msg.payload.byteLength
          }
        })
      }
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
  assert.equal(typeof receivedBinary[0].header?.correlationId, 'string')
  assert.ok(receivedBinary[0].header.correlationId.length > 0)
  assert.ok(receivedBinary[0].payload instanceof Uint8Array)
  assert.deepEqual(receivedBinary[0].payload, localUpdate)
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
    nativeWorkspaceMeta: true,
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

  // With `e2eeRuntime` enabled, desktop E2EE lifecycle channels (such as `e2ee.status`)
  // route over `METHOD_CLIENT_EXECUTE` (`domain: "e2ee"`), while not-yet-migrated channels
  // (`e2ee.managementState`, `e2ee.seal`) stay on Main IPC fallback.
  cutoverState = {
    enabled: true,
    modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: true }
  }
  const bridgeCountBeforeE2ee = bridgeRpcs.length
  await router.invoke('e2ee.status', 'ws-1')
  assert.equal(bridgeRpcs.length, bridgeCountBeforeE2ee + 1)
  assert.deepEqual(bridgeRpcs.at(-1).params.command, {
    domain: 'e2ee',
    action: 'desktop_status',
    workspace_id: 'ws-1',
    payload: {}
  })
  const enabledMgmt = await router.invoke('e2ee.managementState', 'ws-1')
  assert.equal(enabledMgmt.via, 'fallback')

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
    if (msg.type === 'binary' && msg.kind === 'doc_local_update' && msg.header?.correlationId) {
      if (msg.header.streamKey === 'doc-fail') {
        port2.postMessage({
          type: 'rpc-response',
          id: msg.header.correlationId,
          result: { docId: msg.header.streamKey, committed: false }
        })
      } else {
        port2.postMessage({
          type: 'rpc-response',
          id: msg.header.correlationId,
          result: {
            workspaceId: msg.header.workspaceId,
            docId: msg.header.streamKey,
            appliedBytes: msg.payload.byteLength
          }
        })
      }
      return
    }
    if (msg.type !== 'rpc-request') return
    if (msg.method === METHOD_CLIENT_EXECUTE && msg.params?.command?.domain === 'workspace') {
      port2.postMessage({
        type: 'rpc-response',
        id: msg.id,
        result: {
          reply: {
            kind: 'json',
            data: {
              workspaceId: msg.params.command.workspace_id,
              activeWorkspace: msg.params.command.workspace_id
            }
          }
        }
      })
      return
    }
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
    if (msg.method === METHOD_DOC_BRIDGE_CLOSE) {
      port2.postMessage({ type: 'rpc-response', id: msg.id, result: { closed: true } })
      return
    }
    port2.postMessage({ type: 'rpc-response', id: msg.id, result: {} })
  })

  const fallbackIpc = {
    nativeWorkspaceMeta: true,
    async invoke(channel) {
      if (channel === 'nativeWorkspaceMeta.available') return true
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

  assert.equal(await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-1' }), true)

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
    // Pin full doc params (docId, observationId, updates) so removing the
    // workspace-owner guard would misroute openDoc/commitDoc to Rust docBridge.
    for (const [channel, payload] of [
      ['nativeWorkspaceMeta.open', { workspaceId: 'native', observationId: 'obs-meta' }],
      ['nativeWorkspaceMeta.roostReadPage', { workspaceId: 'native', sessionId: 'sess-1' }],
      [
        'nativeWorkspaceMeta.openDoc',
        { workspaceId: 'native', docId: 'today-2026-12-21', observationId: 'obs-doc' }
      ],
      [
        'nativeWorkspaceMeta.commitDoc',
        {
          workspaceId: 'native',
          docId: 'today-2026-12-21',
          updates: [new Uint8Array([1, 2, 3])]
        }
      ]
    ]) {
      assert.deepEqual(await router.invoke(channel, payload), {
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
  'security_code',
  'desktop_prepare_creation',
  'desktop_record_created',
  'desktop_open',
  'desktop_close',
  'desktop_status',
  'desktop_refresh',
  'desktop_read_identity',
  'desktop_upgrade_halt',
  'desktop_ingest_ledger_records',
  'desktop_ledger_view',
  'desktop_reset_identity'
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
  const receivedBinary = []
  const validationErrors = []
  port2.on('message', ({ data }) => {
    if (data.type === 'binary' && data.kind === 'doc_local_update') {
      receivedBinary.push(data)
      if (data.header?.correlationId) {
        port2.postMessage({
          type: 'rpc-response',
          id: data.header.correlationId,
          result: {
            workspaceId: data.header.workspaceId,
            docId: data.header.streamKey,
            appliedBytes: data.payload.byteLength
          }
        })
      }
      return
    }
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
      if (
        command.domain === 'e2ee' &&
        (command.action === 'status' ||
          command.action === 'desktop_status' ||
          command.action === 'desktop_refresh')
      ) {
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
      if (command.domain === 'e2ee' && command.action === 'desktop_ledger_view') {
        port2.postMessage({
          type: 'rpc-response',
          id: data.id,
          result: {
            reply: {
              kind: 'json',
              schema_version: 1,
              data: {
                status: { workspaceId: command.workspace_id, epoch: 0 },
                stateHex: '0102',
                recordsHex: ['aa'],
                recordPositions: [0]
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
      ['nativeWorkspaceMeta.legacyDocState', { workspaceId: 'ws-main', docId: 'd-1', source: 'r' }]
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

    // 3. Desktop E2EE lifecycle channels route over `domain: "e2ee"` with valid
    //    Rust `ClientCommandDto::E2ee` DTOs (`workspace_id` always present), while
    //    not-yet-migrated governance/security channels stay on Main IPC fallback.
    assert.deepEqual(await router.invoke('e2ee.status', 'ws-active'), {
      workspaceId: 'ws-active',
      phase: 'unlocked',
      locked: false,
      epoch: 0
    })
    assert.deepEqual(await router.invoke('e2ee.refresh', 'ws-active', { keyMode: 'receive' }), {
      workspaceId: 'ws-active',
      phase: 'unlocked',
      locked: false,
      epoch: 0
    })
    assert.deepEqual(await router.invoke('e2ee.ledgerView', 'ws-active'), {
      status: { workspaceId: 'ws-active', epoch: 0 },
      stateHex: '0102',
      recordsHex: ['aa'],
      recordPositions: [0]
    })
    for (const [channel, args] of [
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
      receivedBinary.some(
        (frame) =>
          frame.kind === 'doc_local_update' &&
          frame.header?.workspaceId === 'ws-active' &&
          frame.header?.streamKey === 'today-2026-12-21' &&
          typeof frame.header?.correlationId === 'string' &&
          frame.header.correlationId.length > 0 &&
          frame.payload.byteLength === 3
      )
    )
  } finally {
    client.close('test_done')
  }
})

void test('P0: commitDoc awaits correlated binary write receipts and surfaces server errors, missing receipts, and queue overflow', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  let mode = 'ok'
  const binaryReceived = []
  let dummyApplyRpcCount = 0

  port2.on('message', ({ data }) => {
    if (data.type === 'rpc-request') {
      if (data.method === METHOD_CLIENT_EXECUTE && data.params?.command?.domain === 'workspace') {
        port2.postMessage({
          type: 'rpc-response',
          id: data.id,
          result: {
            reply: {
              kind: 'json',
              data: {
                workspaceId: data.params.command.workspace_id,
                activeWorkspace: data.params.command.workspace_id
              }
            }
          }
        })
        return
      }
      if (data.method === METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE) {
        dummyApplyRpcCount += 1
        // Mirror Rust's no-op JSON echo handler (router_dispatch.rs:1374-1381)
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
      port2.postMessage({ type: 'rpc-response', id: data.id, result: {} })
      return
    }

    if (data.type === 'binary' && data.kind === 'doc_local_update') {
      binaryReceived.push({
        correlationId: data.header?.correlationId,
        workspaceId: data.header?.workspaceId,
        streamKey: data.header?.streamKey,
        byteLength: data.payload.byteLength
      })
      const corrId = data.header?.correlationId
      if (!corrId) return
      if (mode === 'error') {
        port2.postMessage({
          type: 'rpc-response',
          id: corrId,
          error: { code: -32010, message: 'doc_bridge_storage_write_failed' }
        })
      } else if (mode === 'missing-receipt') {
        port2.postMessage({
          type: 'rpc-response',
          id: corrId,
          result: {}
        })
      } else if (mode === 'short-bytes') {
        port2.postMessage({
          type: 'rpc-response',
          id: corrId,
          result: {
            workspaceId: data.header.workspaceId,
            docId: data.header.streamKey,
            appliedBytes: Math.max(0, data.payload.byteLength - 1)
          }
        })
      } else {
        port2.postMessage({
          type: 'rpc-response',
          id: corrId,
          result: {
            workspaceId: data.header.workspaceId,
            docId: data.header.streamKey,
            appliedBytes: data.payload.byteLength
          }
        })
      }
    }
  })

  const router = createAppServerIpcRouter({
    docBridge: new AppServerDocBridgeAdapter({ client }),
    getCutoverState: () => ({
      enabled: true,
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: true }
    }),
    fallbackIpc: {
      nativeWorkspaceMeta: true,
      async invoke(channel) {
        if (channel === 'nativeWorkspaceMeta.available') return true
        return { via: 'main-fallback', channel }
      },
      on: () => () => {},
      send: () => {}
    }
  })

  try {
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-p0' }),
      true
    )

    // 1. Happy path: binary frame carries correlationId and does NOT rely on dummy JSON echo RPC
    mode = 'ok'
    const okRes = await router.invoke('nativeWorkspaceMeta.commitDoc', {
      workspaceId: 'ws-p0',
      docId: 'doc-1',
      updates: [new Uint8Array([1, 2, 3, 4])]
    })
    assert.deepEqual(okRes, { ok: true })
    assert.equal(dummyApplyRpcCount, 0)
    assert.equal(binaryReceived.length, 1)
    assert.equal(typeof binaryReceived[0].correlationId, 'string')
    assert.ok(binaryReceived[0].correlationId.length > 0)

    // 2. Binary write failure from Rust doc_bridge must surface as rejection
    mode = 'error'
    await assert.rejects(
      () =>
        router.invoke('nativeWorkspaceMeta.commitDoc', {
          workspaceId: 'ws-p0',
          docId: 'doc-1',
          updates: [new Uint8Array([5, 6])]
        }),
      /doc_bridge_storage_write_failed/
    )

    // 3. Missing/empty receipt (no appliedBytes) must reject
    mode = 'missing-receipt'
    await assert.rejects(
      () =>
        router.invoke('nativeWorkspaceMeta.commitDoc', {
          workspaceId: 'ws-p0',
          docId: 'doc-1',
          updates: [new Uint8Array([7, 8])]
        }),
      /doc_bridge_missing_receipt/
    )

    // 4. Byte-count mismatch must reject
    mode = 'short-bytes'
    await assert.rejects(
      () =>
        router.invoke('nativeWorkspaceMeta.commitDoc', {
          workspaceId: 'ws-p0',
          docId: 'doc-1',
          updates: [new Uint8Array([9, 10, 11])]
        }),
      /doc_bridge_commit_bytes_mismatch/
    )

    // 5. Outbound queue overflow (>4 MiB declared while credit window is saturated, followed by a 1-byte update)
    //    must reject immediately instead of silently dropping frames and returning { ok: true }.
    mode = 'ok'
    const queuedFirst = router.invoke('nativeWorkspaceMeta.commitDoc', {
      workspaceId: 'ws-p0',
      docId: 'doc-overflow-1',
      updates: [new Uint8Array(2 * 1024 * 1024)]
    })
    const overflowingSecond = router.invoke('nativeWorkspaceMeta.commitDoc', {
      workspaceId: 'ws-p0',
      docId: 'doc-overflow-2',
      updates: [new Uint8Array(2 * 1024 * 1024 + 1), new Uint8Array([1])]
    })
    await assert.rejects(() => overflowingSecond, /overflow/i)
    await assert.rejects(() => queuedFirst, /overflow/i)
  } finally {
    client.close('test_done')
  }
})

void test('P1-a: workspace doc backend is sticky across re-probes and undecided workspaces never default to Rust', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  let activeWorkspaceResponse = null
  let holdNextStatus = false
  let releaseHeldStatus = null
  const rustDocFrames = []

  port2.on('message', ({ data }) => {
    if (data.type === 'binary') {
      rustDocFrames.push(data)
      if (data.header?.correlationId) {
        port2.postMessage({
          type: 'rpc-response',
          id: data.header.correlationId,
          result: {
            workspaceId: data.header.workspaceId,
            docId: data.header.streamKey,
            appliedBytes: data.payload.byteLength
          }
        })
      }
      return
    }
    if (data.type !== 'rpc-request') return
    if (data.method === METHOD_CLIENT_EXECUTE && data.params?.command?.domain === 'workspace') {
      const reply = {
        type: 'rpc-response',
        id: data.id,
        result: {
          reply: {
            kind: 'json',
            data: {
              workspaceId: data.params.command.workspace_id,
              activeWorkspace: activeWorkspaceResponse
            }
          }
        }
      }
      if (holdNextStatus) {
        holdNextStatus = false
        releaseHeldStatus = () => port2.postMessage(reply)
      } else {
        port2.postMessage(reply)
      }
      return
    }
    rustDocFrames.push(data)
    port2.postMessage({
      type: 'rpc-response',
      id: data.id,
      result: {
        workspaceId: data.params?.workspaceId,
        docId: data.params?.docId,
        appliedBytes: data.params?.expectedBytes ?? 0
      }
    })
  })

  const mainFallbackCalls = []
  const router = createAppServerIpcRouter({
    docBridge: new AppServerDocBridgeAdapter({ client }),
    getCutoverState: () => ({
      enabled: true,
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: true }
    }),
    fallbackIpc: {
      nativeWorkspaceMeta: true,
      async invoke(channel, payload) {
        mainFallbackCalls.push({ channel, payload })
        if (channel === 'nativeWorkspaceMeta.available') return true
        return { owner: 'main', channel }
      },
      on: () => () => {},
      send: () => {}
    }
  })

  try {
    // 1. Undecided workspace (no `available` probe yet) MUST route openDoc & commitDoc to Main, never Rust
    assert.deepEqual(
      await router.invoke('nativeWorkspaceMeta.openDoc', {
        workspaceId: 'ws-undecided',
        docId: 'doc-u',
        observationId: 'obs-u'
      }),
      { owner: 'main', channel: 'nativeWorkspaceMeta.openDoc' }
    )
    assert.deepEqual(
      await router.invoke('nativeWorkspaceMeta.commitDoc', {
        workspaceId: 'ws-undecided',
        docId: 'doc-u',
        updates: [new Uint8Array([1, 2])]
      }),
      { owner: 'main', channel: 'nativeWorkspaceMeta.commitDoc' }
    )
    assert.equal(rustDocFrames.length, 0)

    // 2. Decided Main workspace (`activeWorkspace: null`) opens doc on Main
    activeWorkspaceResponse = null
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-main' }),
      true
    )
    assert.deepEqual(
      await router.invoke('nativeWorkspaceMeta.openDoc', {
        workspaceId: 'ws-main',
        docId: 'doc-1',
        observationId: 'obs-1'
      }),
      { owner: 'main', channel: 'nativeWorkspaceMeta.openDoc' }
    )

    // 3. Start an async re-probe (simulating conversation search panel) while activeWorkspace flips to ws-main
    activeWorkspaceResponse = 'ws-main'
    holdNextStatus = true
    const reprobePromise = router.invoke('nativeWorkspaceMeta.available', {
      workspaceId: 'ws-main'
    })

    // While re-probe is IN FLIGHT, commitDoc MUST stay on Main (never flip to Rust!)
    assert.deepEqual(
      await router.invoke('nativeWorkspaceMeta.commitDoc', {
        workspaceId: 'ws-main',
        docId: 'doc-1',
        updates: [new Uint8Array([3, 4])]
      }),
      { owner: 'main', channel: 'nativeWorkspaceMeta.commitDoc' }
    )
    assert.equal(rustDocFrames.length, 0)

    // Resolve re-probe: even though activeWorkspace is now 'ws-main', backend MUST stay pinned to Main
    releaseHeldStatus()
    assert.equal(await reprobePromise, true)
    assert.deepEqual(
      await router.invoke('nativeWorkspaceMeta.commitDoc', {
        workspaceId: 'ws-main',
        docId: 'doc-1',
        updates: [new Uint8Array([5, 6])]
      }),
      { owner: 'main', channel: 'nativeWorkspaceMeta.commitDoc' }
    )
    assert.equal(rustDocFrames.length, 0)
  } finally {
    client.close('test_done')
  }
})

void test('P1-b: app-server-only env (Main nativeWorkspaceMeta=false) reports unavailable instead of throwing Blocked IPC invoke', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  port2.on('message', ({ data }) => {
    if (data.type !== 'rpc-request') return
    if (data.method === METHOD_CLIENT_EXECUTE && data.params?.command?.domain === 'workspace') {
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          reply: {
            kind: 'json',
            data: {
              workspaceId: data.params.command.workspace_id,
              activeWorkspace: data.params.command.workspace_id
            }
          }
        }
      })
      return
    }
    port2.postMessage({ type: 'rpc-response', id: data.id, result: {} })
  })

  // Mirrors preload/ipc-bridge.ts when LODY_DESKTOP_APP_SERVER=1 without LODY_NATIVE_WORKSPACE_META=1
  const router = createAppServerIpcRouter({
    docBridge: new AppServerDocBridgeAdapter({ client }),
    getCutoverState: () => ({
      enabled: true,
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: true }
    }),
    fallbackIpc: {
      nativeWorkspaceMeta: false,
      async invoke(channel) {
        if (channel.startsWith('nativeWorkspaceMeta.')) {
          throw new Error(`Blocked IPC invoke: ${channel}`)
        }
        return { ok: true }
      },
      on: () => () => {},
      send: () => {}
    }
  })

  try {
    assert.equal(router.nativeWorkspaceMeta, false)
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-1' }),
      false
    )
  } finally {
    client.close('test_done')
  }
})

void test('docs needing legacy import in an app-server-active workspace stay on Main for openDoc and commitDoc', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  const rustDocCalls = []
  port2.on('message', ({ data }) => {
    if (data.type === 'binary' && data.kind === 'doc_local_update') {
      rustDocCalls.push({ kind: data.kind, docId: data.header?.streamKey })
      if (data.header?.correlationId) {
        port2.postMessage({
          type: 'rpc-response',
          id: data.header.correlationId,
          result: {
            workspaceId: data.header.workspaceId,
            docId: data.header.streamKey,
            appliedBytes: data.payload.byteLength
          }
        })
      }
      return
    }
    if (data.type !== 'rpc-request') return
    if (data.method === METHOD_CLIENT_EXECUTE && data.params?.command?.domain === 'workspace') {
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          reply: {
            kind: 'json',
            data: {
              workspaceId: data.params.command.workspace_id,
              activeWorkspace: data.params.command.workspace_id
            }
          }
        }
      })
      return
    }
    if (data.method === METHOD_DOC_BRIDGE_OPEN) {
      rustDocCalls.push({ method: data.method, docId: data.params.docId })
      port2.postMessage({
        type: 'binary',
        kind: 'doc_open_snapshot',
        header: { streamKey: data.params.docId, workspaceId: data.params.workspaceId },
        payload: new Uint8Array([9, 9]),
        streamId: 1,
        seqId: 1
      })
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          workspaceId: data.params.workspaceId,
          docId: data.params.docId,
          snapshotBytes: 2,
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
    port2.postMessage({ type: 'rpc-response', id: data.id, result: {} })
  })

  const mainCalls = []
  const router = createAppServerIpcRouter({
    docBridge: new AppServerDocBridgeAdapter({ client }),
    getCutoverState: () => ({
      enabled: true,
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: true }
    }),
    fallbackIpc: {
      nativeWorkspaceMeta: true,
      async invoke(channel, payload) {
        mainCalls.push({ channel, payload })
        if (channel === 'nativeWorkspaceMeta.available') return true
        if (channel === 'nativeWorkspaceMeta.legacyDocState') {
          return payload.docId === 'doc-legacy' ? 'needs-import' : 'not-needed'
        }
        if (channel === 'nativeWorkspaceMeta.importLegacyDoc') {
          return 'imported'
        }
        return { owner: 'main', channel, docId: payload?.docId }
      },
      on: () => () => {},
      send: () => {}
    }
  })

  try {
    // Workspace is active in app-server
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-active' }),
      true
    )

    // 1. Doc needing legacy import: needsLegacyDoc -> importLegacyDoc -> openDoc -> commitDoc MUST all stay on Main
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.needsLegacyDoc', {
        workspaceId: 'ws-active',
        docId: 'doc-legacy',
        source: 'renderer:test'
      }),
      true
    )
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.importLegacyDoc', {
        workspaceId: 'ws-active',
        docId: 'doc-legacy',
        source: 'renderer:test',
        snapshot: new Uint8Array([1, 2, 3]),
        version: {}
      }),
      'imported'
    )
    assert.deepEqual(
      await router.invoke('nativeWorkspaceMeta.openDoc', {
        workspaceId: 'ws-active',
        docId: 'doc-legacy',
        observationId: 'obs-legacy'
      }),
      { owner: 'main', channel: 'nativeWorkspaceMeta.openDoc', docId: 'doc-legacy' }
    )
    assert.deepEqual(
      await router.invoke('nativeWorkspaceMeta.commitDoc', {
        workspaceId: 'ws-active',
        docId: 'doc-legacy',
        updates: [new Uint8Array([4, 5])]
      }),
      { owner: 'main', channel: 'nativeWorkspaceMeta.commitDoc', docId: 'doc-legacy' }
    )
    assert.equal(rustDocCalls.length, 0)

    // 2. Direct importLegacyDoc (even without prior needsLegacyDoc) also keeps that doc on Main
    await router.invoke('nativeWorkspaceMeta.importLegacyDoc', {
      workspaceId: 'ws-active',
      docId: 'doc-direct-import',
      source: 'renderer:test',
      snapshot: new Uint8Array([7]),
      version: {}
    })
    assert.deepEqual(
      await router.invoke('nativeWorkspaceMeta.openDoc', {
        workspaceId: 'ws-active',
        docId: 'doc-direct-import',
        observationId: 'obs-direct'
      }),
      { owner: 'main', channel: 'nativeWorkspaceMeta.openDoc', docId: 'doc-direct-import' }
    )
    assert.equal(rustDocCalls.length, 0)

    // 3. Another doc in the same workspace that does NOT need legacy import still routes through Rust doc-bridge
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.needsLegacyDoc', {
        workspaceId: 'ws-active',
        docId: 'doc-fresh',
        source: 'renderer:test'
      }),
      false
    )
    const openedFresh = await router.invoke('nativeWorkspaceMeta.openDoc', {
      workspaceId: 'ws-active',
      docId: 'doc-fresh',
      observationId: 'obs-fresh'
    })
    assert.deepEqual(openedFresh.snapshot, new Uint8Array([9, 9]))
    const committedFresh = await router.invoke('nativeWorkspaceMeta.commitDoc', {
      workspaceId: 'ws-active',
      docId: 'doc-fresh',
      updates: [new Uint8Array([1, 2])]
    })
    assert.deepEqual(committedFresh, { ok: true })
    assert.deepEqual(rustDocCalls, [
      { method: METHOD_DOC_BRIDGE_OPEN, docId: 'doc-fresh' },
      { kind: 'doc_local_update', docId: 'doc-fresh' }
    ])
  } finally {
    client.close('test_done')
  }
})

void test('binary write receipt requires matching docId and workspaceId (rejects missing fields)', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  let receiptFactory = () => ({})
  port2.on('message', ({ data }) => {
    if (data.type === 'binary' && data.kind === 'doc_local_update' && data.header?.correlationId) {
      port2.postMessage({
        type: 'rpc-response',
        id: data.header.correlationId,
        result: receiptFactory(data)
      })
    }
  })

  const adapter = new AppServerDocBridgeAdapter({ client })
  try {
    // Missing docId must reject
    receiptFactory = (data) => ({
      workspaceId: data.header.workspaceId,
      appliedBytes: data.payload.byteLength
    })
    await assert.rejects(
      () =>
        adapter.applyLocalUpdate({ workspaceId: 'ws-1', docId: 'doc-1' }, new Uint8Array([1, 2])),
      /doc_bridge_missing_receipt/
    )

    // Missing workspaceId must reject
    receiptFactory = (data) => ({
      docId: data.header.streamKey,
      appliedBytes: data.payload.byteLength
    })
    await assert.rejects(
      () =>
        adapter.applyLocalUpdate({ workspaceId: 'ws-1', docId: 'doc-1' }, new Uint8Array([1, 2])),
      /doc_bridge_missing_receipt/
    )

    // Wrong docId must reject
    receiptFactory = (data) => ({
      workspaceId: data.header.workspaceId,
      docId: 'wrong-doc',
      appliedBytes: data.payload.byteLength
    })
    await assert.rejects(
      () =>
        adapter.applyLocalUpdate({ workspaceId: 'ws-1', docId: 'doc-1' }, new Uint8Array([1, 2])),
      /doc_bridge_commit_doc_mismatch/
    )

    // Wrong workspaceId must reject
    receiptFactory = (data) => ({
      workspaceId: 'wrong-ws',
      docId: data.header.streamKey,
      appliedBytes: data.payload.byteLength
    })
    await assert.rejects(
      () =>
        adapter.applyLocalUpdate({ workspaceId: 'ws-1', docId: 'doc-1' }, new Uint8Array([1, 2])),
      /doc_bridge_commit_workspace_mismatch/
    )

    // Complete matching receipt passes
    receiptFactory = (data) => ({
      workspaceId: data.header.workspaceId,
      docId: data.header.streamKey,
      appliedBytes: data.payload.byteLength
    })
    await adapter.applyLocalUpdate({ workspaceId: 'ws-1', docId: 'doc-1' }, new Uint8Array([1, 2]))
  } finally {
    client.close('test_done')
  }
})

void test('recreating router after renderer reload keeps already-imported docs pinned to Main via 3-state legacyDocState', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  const rustDocCalls = []
  port2.on('message', ({ data }) => {
    if (data.type === 'binary' && data.kind === 'doc_local_update') {
      rustDocCalls.push({ kind: 'doc_local_update', docId: data.header?.streamKey })
      if (data.header?.correlationId) {
        port2.postMessage({
          type: 'rpc-response',
          id: data.header.correlationId,
          result: {
            workspaceId: data.header.workspaceId,
            docId: data.header.streamKey,
            appliedBytes: data.payload.byteLength
          }
        })
      }
      return
    }
    if (data.type !== 'rpc-request') return
    if (data.method === METHOD_CLIENT_EXECUTE && data.params?.command?.domain === 'workspace') {
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          reply: {
            kind: 'json',
            schema_version: 1,
            data: {
              workspaceId: data.params.command.workspace_id,
              activeWorkspace: data.params.command.workspace_id
            }
          }
        }
      })
      return
    }
    if (data.method === METHOD_DOC_BRIDGE_OPEN) {
      rustDocCalls.push({ method: data.method, docId: data.params.docId })
      port2.postMessage({
        type: 'binary',
        kind: 'doc_open_snapshot',
        header: { streamKey: data.params.docId, workspaceId: data.params.workspaceId },
        payload: new Uint8Array([9, 9]),
        streamId: 1,
        seqId: 1
      })
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          workspaceId: data.params.workspaceId,
          docId: data.params.docId,
          snapshotBytes: 2,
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
    port2.postMessage({ type: 'rpc-response', id: data.id, result: {} })
  })

  // Simulated persistent Main store across renderer reloads
  const persistedLegacyDocs = new Set()
  const cloudWorkspaces = new Set(['ws-cloud'])
  const makeFallbackIpc = () => ({
    nativeWorkspaceMeta: true,
    async invoke(channel, payload) {
      if (channel === 'nativeWorkspaceMeta.available') return true
      if (channel === 'nativeWorkspaceMeta.legacyDocState') {
        if (cloudWorkspaces.has(payload.workspaceId)) return 'not-needed'
        const key = `${payload.workspaceId}:${payload.docId}:${payload.source}`
        return persistedLegacyDocs.has(key) ? 'already-imported' : 'needs-import'
      }
      if (channel === 'nativeWorkspaceMeta.needsLegacyDoc') {
        if (cloudWorkspaces.has(payload.workspaceId)) return false
        const key = `${payload.workspaceId}:${payload.docId}:${payload.source}`
        return !persistedLegacyDocs.has(key)
      }
      if (channel === 'nativeWorkspaceMeta.importLegacyDoc') {
        const key = `${payload.workspaceId}:${payload.docId}:${payload.source}`
        if (persistedLegacyDocs.has(key)) return 'already-published'
        persistedLegacyDocs.add(key)
        return 'imported'
      }
      return { owner: 'main', channel, docId: payload?.docId }
    },
    on: () => () => {},
    send: () => {}
  })

  const makeRouter = () =>
    createAppServerIpcRouter({
      docBridge: new AppServerDocBridgeAdapter({ client }),
      getCutoverState: () => ({
        enabled: true,
        modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: true }
      }),
      fallbackIpc: makeFallbackIpc()
    })

  try {
    // Session 1: doc needs import -> import persists marker in Main -> open & commit on Main
    const router1 = makeRouter()
    assert.equal(
      await router1.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-local' }),
      true
    )
    assert.equal(
      await router1.invoke('nativeWorkspaceMeta.needsLegacyDoc', {
        workspaceId: 'ws-local',
        docId: 'doc-1',
        source: 'renderer:win1'
      }),
      true
    )
    assert.equal(
      await router1.invoke('nativeWorkspaceMeta.importLegacyDoc', {
        workspaceId: 'ws-local',
        docId: 'doc-1',
        source: 'renderer:win1',
        snapshot: new Uint8Array([1]),
        version: {}
      }),
      'imported'
    )
    assert.deepEqual(
      await router1.invoke('nativeWorkspaceMeta.openDoc', {
        workspaceId: 'ws-local',
        docId: 'doc-1',
        observationId: 'obs-1'
      }),
      { owner: 'main', channel: 'nativeWorkspaceMeta.openDoc', docId: 'doc-1' }
    )
    assert.equal(rustDocCalls.length, 0)

    // Session 2 (renderer reload): brand-new router instance with empty in-memory maps.
    // Main now reports 'already-imported'; needsLegacyDoc returns false (no re-import),
    // but openDoc & commitDoc MUST stay pinned to Main!
    const router2 = makeRouter()
    assert.equal(
      await router2.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-local' }),
      true
    )
    assert.equal(
      await router2.invoke('nativeWorkspaceMeta.needsLegacyDoc', {
        workspaceId: 'ws-local',
        docId: 'doc-1',
        source: 'renderer:win1'
      }),
      false
    )
    assert.deepEqual(
      await router2.invoke('nativeWorkspaceMeta.openDoc', {
        workspaceId: 'ws-local',
        docId: 'doc-1',
        observationId: 'obs-2'
      }),
      { owner: 'main', channel: 'nativeWorkspaceMeta.openDoc', docId: 'doc-1' }
    )
    assert.deepEqual(
      await router2.invoke('nativeWorkspaceMeta.commitDoc', {
        workspaceId: 'ws-local',
        docId: 'doc-1',
        updates: [new Uint8Array([2, 3])]
      }),
      { owner: 'main', channel: 'nativeWorkspaceMeta.commitDoc', docId: 'doc-1' }
    )
    assert.equal(rustDocCalls.length, 0)

    // Cloud workspace ('not-needed') still routes through Rust after reload
    assert.equal(
      await router2.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-cloud' }),
      true
    )
    assert.equal(
      await router2.invoke('nativeWorkspaceMeta.needsLegacyDoc', {
        workspaceId: 'ws-cloud',
        docId: 'doc-cloud',
        source: 'renderer:win1'
      }),
      false
    )
    const openedCloud = await router2.invoke('nativeWorkspaceMeta.openDoc', {
      workspaceId: 'ws-cloud',
      docId: 'doc-cloud',
      observationId: 'obs-cloud'
    })
    assert.deepEqual(openedCloud.snapshot, new Uint8Array([9, 9]))
    assert.deepEqual(
      await router2.invoke('nativeWorkspaceMeta.commitDoc', {
        workspaceId: 'ws-cloud',
        docId: 'doc-cloud',
        updates: [new Uint8Array([4])]
      }),
      { ok: true }
    )
    assert.deepEqual(rustDocCalls, [
      { method: METHOD_DOC_BRIDGE_OPEN, docId: 'doc-cloud' },
      { kind: 'doc_local_update', docId: 'doc-cloud' }
    ])
  } finally {
    client.close('test_done')
  }
})

void test('open doc keeps its backend until released, and failed or already-published imports do not switch backends', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  const rustCalls = []
  port2.on('message', ({ data }) => {
    if (data.type === 'binary' && data.kind === 'doc_local_update') {
      rustCalls.push({ kind: 'doc_local_update', docId: data.header?.streamKey })
      if (data.header?.correlationId) {
        port2.postMessage({
          type: 'rpc-response',
          id: data.header.correlationId,
          result: {
            workspaceId: data.header.workspaceId,
            docId: data.header.streamKey,
            appliedBytes: data.payload.byteLength
          }
        })
      }
      return
    }
    if (data.type !== 'rpc-request') return
    if (data.method === METHOD_CLIENT_EXECUTE && data.params?.command?.domain === 'workspace') {
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          reply: {
            kind: 'json',
            schema_version: 1,
            data: {
              workspaceId: data.params.command.workspace_id,
              activeWorkspace: 'ws-active'
            }
          }
        }
      })
      return
    }
    if (data.method === METHOD_DOC_BRIDGE_OPEN) {
      rustCalls.push({ method: data.method, docId: data.params.docId })
      port2.postMessage({
        type: 'binary',
        kind: 'doc_open_snapshot',
        header: { streamKey: data.params.docId, workspaceId: data.params.workspaceId },
        payload: new Uint8Array([5]),
        streamId: 1,
        seqId: 1
      })
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          workspaceId: data.params.workspaceId,
          docId: data.params.docId,
          snapshotBytes: 1,
          wireFrameKind: 'doc_open_snapshot'
        }
      })
      return
    }
    if (data.method === METHOD_DOC_BRIDGE_CLOSE) {
      rustCalls.push({ method: data.method, docId: data.params.docId })
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: { workspaceId: data.params.workspaceId, docId: data.params.docId, closed: true }
      })
      return
    }
    port2.postMessage({ type: 'rpc-response', id: data.id, result: {} })
  })

  const router = createAppServerIpcRouter({
    docBridge: new AppServerDocBridgeAdapter({ client }),
    getCutoverState: () => ({
      enabled: true,
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: true }
    }),
    fallbackIpc: {
      nativeWorkspaceMeta: true,
      async invoke(channel, payload) {
        if (channel === 'nativeWorkspaceMeta.available') return true
        if (channel === 'nativeWorkspaceMeta.importLegacyDoc') {
          if (payload.docId === 'doc-fail') throw new Error('import_failed')
          if (payload.docId === 'doc-already') return 'already-published'
          return 'imported'
        }
        return { owner: 'main', channel, docId: payload?.docId }
      },
      on: () => () => {},
      send: () => {}
    }
  })

  try {
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-active' }),
      true
    )

    // 1. Open on Rust, then importLegacyDoc returns 'imported' -> writes MUST stay on Rust until released
    const opened = await router.invoke('nativeWorkspaceMeta.openDoc', {
      workspaceId: 'ws-active',
      docId: 'doc-open-rust',
      observationId: 'obs-rust-1'
    })
    assert.deepEqual(opened.snapshot, new Uint8Array([5]))
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.importLegacyDoc', {
        workspaceId: 'ws-active',
        docId: 'doc-open-rust',
        source: 'renderer:test',
        snapshot: new Uint8Array([1]),
        version: {}
      }),
      'imported'
    )
    assert.deepEqual(
      await router.invoke('nativeWorkspaceMeta.commitDoc', {
        workspaceId: 'ws-active',
        docId: 'doc-open-rust',
        updates: [new Uint8Array([8, 9])]
      }),
      { ok: true }
    )
    assert.deepEqual(rustCalls, [
      { method: METHOD_DOC_BRIDGE_OPEN, docId: 'doc-open-rust' },
      { kind: 'doc_local_update', docId: 'doc-open-rust' }
    ])

    // Once released, a fresh openDoc routes to Main because the import succeeded
    await router.invoke('nativeWorkspaceMeta.release', { observationId: 'obs-rust-1' })
    assert.deepEqual(
      await router.invoke('nativeWorkspaceMeta.openDoc', {
        workspaceId: 'ws-active',
        docId: 'doc-open-rust',
        observationId: 'obs-main-2'
      }),
      { owner: 'main', channel: 'nativeWorkspaceMeta.openDoc', docId: 'doc-open-rust' }
    )

    // 2. Failed import must NOT switch backend to Main
    await assert.rejects(
      router.invoke('nativeWorkspaceMeta.importLegacyDoc', {
        workspaceId: 'ws-active',
        docId: 'doc-fail',
        source: 'renderer:test',
        snapshot: new Uint8Array([1]),
        version: {}
      }),
      /import_failed/
    )
    const openedFail = await router.invoke('nativeWorkspaceMeta.openDoc', {
      workspaceId: 'ws-active',
      docId: 'doc-fail',
      observationId: 'obs-fail'
    })
    assert.deepEqual(openedFail.snapshot, new Uint8Array([5]))

    // 3. 'already-published' import must NOT switch backend to Main
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.importLegacyDoc', {
        workspaceId: 'ws-active',
        docId: 'doc-already',
        source: 'renderer:test',
        snapshot: new Uint8Array([1]),
        version: {}
      }),
      'already-published'
    )
    const openedAlready = await router.invoke('nativeWorkspaceMeta.openDoc', {
      workspaceId: 'ws-active',
      docId: 'doc-already',
      observationId: 'obs-already'
    })
    assert.deepEqual(openedAlready.snapshot, new Uint8Array([5]))
  } finally {
    client.close('test_done')
  }
})

void test('applyLocalUpdate requires non-empty workspaceId before sending any binary frame', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  const sentFrames = []
  port2.on('message', ({ data }) => {
    sentFrames.push(data)
    if (data.type === 'binary' && data.kind === 'doc_local_update' && data.header?.correlationId) {
      port2.postMessage({
        type: 'rpc-response',
        id: data.header.correlationId,
        result: {
          workspaceId: 'ws-unexpected',
          docId: data.header.streamKey,
          appliedBytes: data.payload.byteLength
        }
      })
    }
  })

  const adapter = new AppServerDocBridgeAdapter({ client })
  try {
    await assert.rejects(
      () => adapter.applyLocalUpdate({ docId: 'doc-1' }, new Uint8Array([1, 2])),
      /doc_bridge_missing_workspace_id/
    )
    await assert.rejects(
      () =>
        adapter.applyLocalUpdate({ workspaceId: '   ', docId: 'doc-1' }, new Uint8Array([1, 2])),
      /doc_bridge_missing_workspace_id/
    )
    assert.equal(sentFrames.length, 0)
  } finally {
    client.close('test_done')
  }
})

void test('e2eeRuntime cutover routes desktop E2EE lifecycle, iroh unavailable, and E2EE push events through app-server without touching Main IPC', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  const rustCommands = []
  const fallbackCalls = []
  const fallbackListeners = new Map()
  let subscribedEvents = false

  const sampleStatus = {
    workspaceId: 'ws-e2ee-1',
    genesisHash: 'a'.repeat(64),
    length: 1,
    headHash: 'a'.repeat(64),
    stateDigest: 'b'.repeat(64),
    position: null,
    epoch: 0,
    rotationRequired: false,
    readerOwner: 'lease-1',
    signingPublicKey: 'c'.repeat(64),
    deviceId: 'd'.repeat(64),
    membershipId: 'e'.repeat(32),
    memberRole: 'owner',
    deviceKind: 'personal',
    hasCurrentKey: true,
    writeEpoch: 0,
    hasDeviceCredential: true,
    continuityPending: false
  }

  port2.on('message', ({ data }) => {
    if (data.type !== 'rpc-request') return
    if (data.method === 'client/subscribe-events') {
      subscribedEvents = true
      port2.postMessage({ type: 'rpc-response', id: data.id, result: { subscribed: true } })
      return
    }
    if (data.method === 'client/unsubscribe-events') {
      port2.postMessage({ type: 'rpc-response', id: data.id, result: { unsubscribed: true } })
      return
    }
    if (data.method === METHOD_CLIENT_EXECUTE) {
      const cmd = data.params.command
      rustCommands.push(cmd)
      if (cmd.domain !== 'e2ee') {
        port2.postMessage({
          type: 'rpc-response',
          id: data.id,
          error: { code: -32602, message: 'unexpected domain' }
        })
        return
      }
      switch (cmd.action) {
        case 'desktop_prepare_creation':
          port2.postMessage({
            type: 'rpc-response',
            id: data.id,
            result: {
              reply: {
                kind: 'json',
                schema_version: 1,
                data: {
                  ...cmd.payload,
                  genesisRecordHex: 'aa11',
                  genesisHashHex: 'a'.repeat(64),
                  deviceCredentialHash: 'f'.repeat(64)
                }
              }
            }
          })
          return
        case 'desktop_record_created':
        case 'desktop_close':
          port2.postMessage({
            type: 'rpc-response',
            id: data.id,
            result: { reply: { kind: 'json', schema_version: 1, data: { ok: true } } }
          })
          return
        case 'desktop_open':
          if (cmd.workspace_id === 'ws-missing') {
            port2.postMessage({
              type: 'rpc-response',
              id: data.id,
              error: { code: -32004, message: 'not_found: e2ee_missing-binding' }
            })
            return
          }
          port2.postMessage({
            type: 'rpc-response',
            id: data.id,
            result: { reply: { kind: 'json', schema_version: 1, data: sampleStatus } }
          })
          return
        case 'desktop_status':
        case 'desktop_refresh':
        case 'desktop_ingest_ledger_records':
          port2.postMessage({
            type: 'rpc-response',
            id: data.id,
            result: { reply: { kind: 'json', schema_version: 1, data: sampleStatus } }
          })
          return
        case 'desktop_read_identity':
          port2.postMessage({
            type: 'rpc-response',
            id: data.id,
            result: {
              reply: {
                kind: 'json',
                schema_version: 1,
                data: { workspaceId: cmd.workspace_id, genesisHash: 'a'.repeat(64) }
              }
            }
          })
          return
        case 'desktop_upgrade_halt':
          port2.postMessage({
            type: 'rpc-response',
            id: data.id,
            result: {
              reply: { kind: 'json', schema_version: 1, data: { upgradeRequiredAt: 7 } }
            }
          })
          return
        case 'desktop_ledger_view':
          port2.postMessage({
            type: 'rpc-response',
            id: data.id,
            result: {
              reply: {
                kind: 'json',
                schema_version: 1,
                data: {
                  status: sampleStatus,
                  stateHex: '0102',
                  recordsHex: ['aa11'],
                  recordPositions: [0]
                }
              }
            }
          })
          return
        case 'desktop_reset_identity':
          port2.postMessage({
            type: 'rpc-response',
            id: data.id,
            result: {
              reply: { kind: 'json', schema_version: 1, data: { archive: '/tmp/archive' } }
            }
          })
          return
        default:
          port2.postMessage({
            type: 'rpc-response',
            id: data.id,
            error: { code: -32602, message: `unsupported e2ee action '${cmd.action}'` }
          })
      }
    }
  })

  const fallbackIpc = {
    async invoke(channel, ...args) {
      fallbackCalls.push({ channel, args })
      return { via: 'fallback', channel }
    },
    on(channel, listener) {
      fallbackListeners.set(channel, listener)
      return () => fallbackListeners.delete(channel)
    },
    send() {}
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

  try {
    // Lifecycle channels all route to lody-app-server
    const prep = await router.invoke('e2ee.prepareCreation', {
      accountId: 'acct-1',
      requestId: 'req-1234567890123456',
      name: 'Vault',
      slug: 'vault'
    })
    assert.equal(prep.genesisHashHex, 'a'.repeat(64))

    await router.invoke('e2ee.recordCreated', {
      workspaceId: 'ws-e2ee-1',
      genesisHash: 'a'.repeat(64),
      requestId: 'req-1234567890123456'
    })
    const opened = await router.invoke('e2ee.open', 'ws-e2ee-1', undefined, 'acct-1')
    assert.equal(opened.readerOwner, 'lease-1')
    assert.equal(opened.hasCurrentKey, true)

    await assert.rejects(
      () => router.invoke('e2ee.open', 'ws-missing', undefined, 'acct-1'),
      /\be2ee_missing-binding\b/
    )

    const status = await router.invoke('e2ee.status', 'ws-e2ee-1')
    assert.equal(status.epoch, 0)
    const refreshed = await router.invoke('e2ee.refresh', 'ws-e2ee-1', { keyMode: 'receive' })
    assert.equal(refreshed.epoch, 0)
    const identity = await router.invoke('e2ee.readIdentity', {
      accountId: 'acct-1',
      workspaceId: 'ws-e2ee-1'
    })
    assert.equal(identity.genesisHash, 'a'.repeat(64))
    assert.equal(await router.invoke('e2ee.upgradeHalt', 'ws-e2ee-1'), 7)
    const ingested = await router.invoke('e2ee.ingestLedgerRecords', 'ws-e2ee-1', {
      workspaceId: 'ws-e2ee-1',
      genesisHash: 'a'.repeat(64),
      startIndex: 0,
      recordsHex: ['aa11'],
      checkpoint: { headHash: 'a'.repeat(64), length: 1 },
      nextCursor: null,
      position: 'p1:ws-e2ee-1:1:x'
    })
    assert.equal(ingested.length, 1)
    const ledgerView = await router.invoke('e2ee.ledgerView', 'ws-e2ee-1')
    assert.deepEqual(ledgerView.recordsHex, ['aa11'])
    await router.invoke('e2ee.close', 'ws-e2ee-1', 'acct-1', 'lease-1')
    const reset = await router.invoke('e2ee.resetIdentity', {
      workspaceId: 'ws-e2ee-1',
      resetId: '11111111-2222-4333-8444-555555555555',
      confirm: true,
      expectedAccountId: 'acct-1'
    })
    assert.deepEqual(reset, { archive: '/tmp/archive' })

    // iroh returns unavailable without touching Main IPC
    assert.equal(await router.invoke('e2ee.irohReady', 'ws-e2ee-1', 'm-1'), false)
    assert.equal(await router.invoke('e2ee.irohPath', 'ws-e2ee-1', 'm-1'), 'none')
    await assert.rejects(
      () =>
        router.invoke(
          'e2ee.irohCall',
          'ws-e2ee-1',
          'm-1',
          { id: '0'.repeat(32), frame: '00'.repeat(150) },
          1000
        ),
      /e2ee_iroh_unavailable/
    )

    assert.equal(fallbackCalls.length, 0, 'Main IPC fallback must never be invoked')
    assert.deepEqual(
      rustCommands.map((c) => c.action),
      [
        'desktop_prepare_creation',
        'desktop_record_created',
        'desktop_open',
        'desktop_open',
        'desktop_status',
        'desktop_refresh',
        'desktop_read_identity',
        'desktop_upgrade_halt',
        'desktop_ingest_ledger_records',
        'desktop_ledger_view',
        'desktop_close',
        'desktop_reset_identity'
      ]
    )

    // Event bridge translates app-server E2EE notifications into e2ee.accessLost / e2ee.sealingHeld
    const accessLostEvents = []
    const sealingHeldEvents = []
    const stopLost = router.on('e2ee.accessLost', (payload) => accessLostEvents.push(payload))
    const stopHeld = router.on('e2ee.sealingHeld', (payload) => sealingHeldEvents.push(payload))
    assert.equal(fallbackListeners.has('e2ee.accessLost'), false)
    assert.equal(fallbackListeners.has('e2ee.sealingHeld'), false)
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(subscribedEvents, true)

    port2.postMessage({
      type: 'rpc-notification',
      method: 'client/event',
      params: {
        seq: 1,
        timestampMs: 1000,
        kind: {
          category: 'e2ee',
          kind: 'pin_rejected',
          workspace_id: 'ws-e2ee-1',
          reason: 'sealing_held:epoch=1'
        }
      }
    })
    port2.postMessage({
      type: 'rpc-notification',
      method: 'client/event',
      params: {
        seq: 2,
        timestampMs: 1001,
        kind: {
          category: 'e2ee',
          kind: 'unlocked',
          workspace_id: 'ws-e2ee-1',
          genesis_hash: 'a'.repeat(64)
        }
      }
    })
    port2.postMessage({
      type: 'rpc-notification',
      method: 'client/event',
      params: {
        seq: 3,
        timestampMs: 1002,
        kind: {
          category: 'e2ee',
          kind: 'pin_rejected',
          workspace_id: 'ws-e2ee-1',
          reason: 'revoked:device_revoked'
        }
      }
    })
    await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual(sealingHeldEvents, [
      { workspaceId: 'ws-e2ee-1', held: true },
      { workspaceId: 'ws-e2ee-1', held: false }
    ])
    assert.deepEqual(accessLostEvents, [{ workspaceId: 'ws-e2ee-1' }])
    stopLost()
    stopHeld()
  } finally {
    client.close('test_done')
  }
})

void test('e2ee.resetIdentity attaches expectedAccountId from auth.getLoginState when omitted by caller', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  const seenCommands = []
  port2.on('message', (ev) => {
    const msg = ev.data
    if (msg.type !== 'rpc-request') return
    if (msg.method === METHOD_CLIENT_EXECUTE) {
      seenCommands.push(msg.params.command)
      port2.postMessage({
        type: 'rpc-response',
        id: msg.id,
        result: { reply: { kind: 'json', schema_version: 1, data: { archive: '/tmp/arch' } } }
      })
    }
  })

  try {
    const router = createAppServerIpcRouter({
      docBridge: new AppServerDocBridgeAdapter({ client }),
      getCutoverState: () => ({
        enabled: true,
        modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: true }
      }),
      fallbackIpc: {
        invoke: async (channel) => {
          if (channel === 'auth.getLoginState') {
            return { phase: 'authenticated', session: { user: { id: 'acct-from-login-state' } } }
          }
          throw new Error(`unexpected fallback ${channel}`)
        },
        on: () => () => {},
        send() {}
      }
    })
    await router.invoke('e2ee.resetIdentity', {
      resetId: '11111111-2222-4333-8444-555555555555',
      confirm: true
    })
    assert.equal(seenCommands.length, 1)
    assert.equal(seenCommands[0].action, 'desktop_reset_identity')
    assert.equal(
      seenCommands[0].payload.expectedAccountId,
      'acct-from-login-state',
      'e2ee.resetIdentity must attach expectedAccountId from active auth session'
    )
  } finally {
    client.close('test_done')
  }
})
