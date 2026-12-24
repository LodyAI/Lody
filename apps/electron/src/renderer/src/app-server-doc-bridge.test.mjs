import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import {
  METHOD_CLIENT_EXECUTE,
  METHOD_CLIENT_SUBSCRIBE_EVENTS,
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
  isAppServerWorkspaceAttached,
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
  assert.equal(resolveCutoverModuleForIpcChannel('e2ee.seal'), 'e2eeRuntime')
  assert.equal(resolveCutoverModuleForIpcChannel('e2ee.createRecoveryVault'), 'e2eeRuntime')
  assert.equal(resolveCutoverModuleForIpcChannel('e2ee.inviteMember'), null)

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
  // and non-cutover `e2ee.createRecoveryVault` all fall back to Main IPC
  const metaOpenRes = await router.invoke('nativeWorkspaceMeta.open', { workspaceId: 'ws-1' })
  assert.equal(metaOpenRes.via, 'fallback')

  const roostRes = await router.invoke('nativeWorkspaceMeta.roostReadPage', { workspaceId: 'ws-1' })
  assert.equal(roostRes.via, 'fallback')

  assert.equal(router.privateSessions, false)
  const disabledE2eeStatus = await router.invoke('e2ee.status', 'ws-1')
  assert.equal(disabledE2eeStatus.via, 'fallback')

  const memberInviteRes = await router.invoke('e2ee.inviteMember', { workspaceId: 'ws-1' })
  assert.equal(memberInviteRes.via, 'fallback')

  // With `e2eeRuntime` enabled, desktop E2EE lifecycle, pairing, management, & recovery
  // channels route over `METHOD_CLIENT_EXECUTE` (`domain: "e2ee"`), while not-yet-migrated
  // channels (`e2ee.inviteMember`) stay on Main IPC fallback.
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
  // Only the active Rust E2EE host can serve these requests. The reader never
  // receives an encryption key over renderer IPC.
  assert.equal(router.privateSessions, true)
  await router.invoke('e2ee.privateSession', 'ws-1', { op: 'role', session: 'ps1_test' })
  assert.deepEqual(bridgeRpcs.at(-1).params.command, {
    domain: 'e2ee',
    action: 'desktop_private',
    workspace_id: 'ws-1',
    payload: { op: 'role', session: 'ps1_test' }
  })
  const enabledMemberInvite = await router.invoke('e2ee.inviteMember', {})
  assert.equal(enabledMemberInvite.via, 'fallback')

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
  'desktop_reset_identity',
  'desktop_content_streams_token',
  'desktop_seal',
  'desktop_open_content',
  'desktop_prepare_dispatch',
  'desktop_accept_dispatch_response',
  'desktop_prepare_feature_rpc',
  'desktop_accept_feature_rpc_response',
  'desktop_sign_permission_response',
  'desktop_sign_schedule_declaration',
  'desktop_sign_fork_claim_resolution',
  'desktop_prepare_local_agent',
  'desktop_admit_local_agent',
  'desktop_reset_local_agent',
  'desktop_request_account_pairing',
  'desktop_account_pairing_request',
  'desktop_cancel_account_pairing',
  'desktop_account_pairing_code',
  'desktop_inspect_account_pairing',
  'desktop_approve_account_pairing',
  'desktop_decline_account_pairing',
  'desktop_management_state',
  'desktop_update_keys',
  'desktop_revoke_device',
  'desktop_revoke_device_and_rotate',
  'desktop_create_member_invitation',
  'desktop_revoke_member_invitation',
  'desktop_prepare_member_join',
  'desktop_claim_member_join',
  'desktop_pending_member_join',
  'desktop_cancel_pending_member_join',
  'desktop_member_join_requests',
  'desktop_approve_member_join',
  'desktop_reject_member_join',
  'desktop_member_key_deliveries',
  'desktop_retry_member_key_delivery',
  'desktop_remove_member',
  'desktop_set_member_role',
  'desktop_transfer_ownership',
  'desktop_recovery_replacement_plan',
  'desktop_recent_account_security_events',
  'desktop_recovery_passkey_available',
  'desktop_recovery_passkey_default_label',
  'desktop_create_recovery_vault',
  'desktop_save_recovery_vault_file',
  'desktop_set_recovery_password',
  'desktop_remove_recovery_password',
  'desktop_setup_workspace_recovery',
  'desktop_setup_recovery_for_workspaces',
  'desktop_list_recovery_passkeys',
  'desktop_add_recovery_passkey',
  'desktop_remove_recovery_passkey',
  'desktop_begin_recovery_replacement',
  'desktop_replace_recovery_vault',
  'desktop_continue_recovery_replacement',
  'desktop_abandon_recovery_replacement',
  'desktop_inspect_recovery_file',
  'desktop_restore_from_recovery_file'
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
    for (const [channel, args] of [['e2ee.inviteMember', []]]) {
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

void test('E2EE-PR 2: renderer router routes content crypto, signed RPC, and local agent pairing channels through lody-app-server with zero Main fallback', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  const seenCommands = []
  const fallbackInvocations = []
  const fakeIntent = 'A'.repeat(227)

  port2.on('message', (ev) => {
    const msg = ev.data
    if (msg.type !== 'rpc-request' || msg.method !== METHOD_CLIENT_EXECUTE) return
    const cmd = msg.params.command
    assert.equal(cmd.domain, 'e2ee', `expected e2ee domain, got ${cmd.domain}`)
    assert.equal(typeof cmd.workspace_id, 'string', 'e2ee command must carry workspace_id')
    assert.ok(cmd.workspace_id.length > 0, 'workspace_id must be non-empty')
    seenCommands.push(cmd)

    let data = {}
    switch (cmd.action) {
      case 'desktop_content_streams_token':
        data = {
          token: 'tok-e2ee-1',
          bucketId: 'lody-ec',
          gatewayBaseUrl: 'https://streams.lody.example',
          expiresIn: 300,
          expiresAt: 1_800_000_000_000,
          attachmentToken: 'att-tok-1'
        }
        break
      case 'desktop_seal':
        assert.equal(typeof cmd.payload.plaintextB64, 'string')
        assert.equal(typeof cmd.payload.additionalDataB64, 'string')
        data = {
          headerB64: Buffer.from([3]).toString('base64'),
          sealedB64: Buffer.from('sealed-frame-bytes').toString('base64')
        }
        break
      case 'desktop_open_content':
        assert.equal(typeof cmd.payload.sealedB64, 'string')
        assert.equal(typeof cmd.payload.headerB64, 'string')
        assert.equal(typeof cmd.payload.additionalDataB64, 'string')
        if (cmd.workspace_id === 'ws-e2ee-pending') {
          port2.postMessage({
            type: 'rpc-response',
            id: msg.id,
            error: { code: -32005, message: 'e2ee_key-pending' }
          })
          return
        }
        data = {
          plaintextB64: Buffer.from('opened-plaintext-bytes').toString('base64')
        }
        break
      case 'desktop_prepare_dispatch':
        data = {
          requestId: '11'.repeat(16),
          targetMachineId: 'machine-local-1',
          frameHex: 'ab'.repeat(150),
          requesterDevice: '22'.repeat(32),
          requesterDeviceId: '33'.repeat(32),
          expiresAt: 0,
          e2eeIntent: fakeIntent
        }
        break
      case 'desktop_accept_dispatch_response':
        data = {
          type: 'session/dispatch-turn_response',
          sessionId: 'sess-1',
          userTurnId: 'turn-1',
          accepted: true,
          disposition: 'accepted'
        }
        break
      case 'desktop_prepare_feature_rpc':
        data = {
          requestId: '44'.repeat(16),
          targetMachineId: 'machine-local-1',
          frameHex: 'cd'.repeat(150),
          frames: ['cd'.repeat(150)],
          requesterDevice: '22'.repeat(32),
          requesterDeviceId: '33'.repeat(32),
          expiresAt: 1_800_000_000_000
        }
        break
      case 'desktop_accept_feature_rpc_response':
        data = { response: { ok: true, result: { pong: true } } }
        break
      case 'desktop_sign_permission_response':
        data = { e2eeIntent: fakeIntent }
        break
      case 'desktop_sign_schedule_declaration':
        data = { e2eeIntent: fakeIntent }
        break
      case 'desktop_sign_fork_claim_resolution':
        data = { envelopeHex: 'ef'.repeat(64) }
        break
      case 'desktop_prepare_local_agent':
        data = {
          pairingSessionId: '55'.repeat(16),
          protection: 'os-keystore',
          admitted: false,
          deviceId: '66'.repeat(32)
        }
        break
      case 'desktop_admit_local_agent':
        data = { admitted: true, ready: true }
        break
      case 'desktop_reset_local_agent':
        data = { ok: true }
        break
      default:
        port2.postMessage({
          type: 'rpc-response',
          id: msg.id,
          error: { code: -32601, message: `unknown action ${cmd.action}` }
        })
        return
    }
    port2.postMessage({
      type: 'rpc-response',
      id: msg.id,
      result: { reply: { kind: 'json', schema_version: 1, data } }
    })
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
            return { phase: 'authenticated', session: { user: { id: 'acct-e2ee-pr2' } } }
          }
          if (channel === 'cli.getState') {
            return { phase: 'running' }
          }
          fallbackInvocations.push(channel)
          throw new Error(`unexpected Main fallback for ${channel}`)
        },
        on: () => () => {},
        send() {}
      }
    })

    const tok = await router.invoke('e2ee.contentStreamsToken', 'ws-e2ee-2', 'old-tok', true)
    assert.equal(tok.bucketId, 'lody-ec')
    assert.equal(tok.token, 'tok-e2ee-1')

    const sealed = await router.invoke('e2ee.seal', 'ws-e2ee-2', {
      epoch: 0,
      room: { kind: 'doc', docId: 'today-1' },
      context: {
        protocol: 'loro-streams-crdt-payload-protection',
        version: 2,
        kind: 'update_batch'
      },
      plaintext: new Uint8Array([1, 2, 3]),
      additionalData: new Uint8Array([4, 5])
    })
    assert.ok(sealed.header instanceof Uint8Array)
    assert.deepEqual([...sealed.header], [3])
    assert.ok(sealed.sealed instanceof Uint8Array)
    assert.equal(Buffer.from(sealed.sealed).toString('utf8'), 'sealed-frame-bytes')

    const opened = await router.invoke('e2ee.openContent', 'ws-e2ee-2', {
      room: { kind: 'doc', docId: 'today-1' },
      context: {
        protocol: 'loro-streams-crdt-payload-protection',
        version: 2,
        kind: 'update_batch'
      },
      sealed: new Uint8Array([9, 8, 7]),
      header: new Uint8Array([3]),
      additionalData: new Uint8Array([4, 5])
    })
    assert.ok(opened instanceof Uint8Array)
    assert.equal(Buffer.from(opened).toString('utf8'), 'opened-plaintext-bytes')

    // Confirm unknown-signer / key-pending errors arrive in the exact format matched by
    // `packages/components/src/providers/desktop-e2ee-content.ts` (`keyPending` regex).
    const keyPendingRegex =
      /^(?:Error invoking remote method 'e2ee[.:]openContent': Error: )?e2ee_key-pending$/
    await assert.rejects(
      router.invoke('e2ee.openContent', 'ws-e2ee-pending', {
        room: { kind: 'doc', docId: 'today-1' },
        context: {
          protocol: 'loro-streams-crdt-payload-protection',
          version: 2,
          kind: 'update_batch'
        },
        sealed: new Uint8Array([9, 8, 7]),
        header: new Uint8Array([3]),
        additionalData: new Uint8Array([4, 5])
      }),
      (err) => err instanceof Error && keyPendingRegex.test(err.message)
    )

    const dispatchInput = {
      sessionId: 'sess-1',
      userTurnId: 'turn-1',
      userId: 'user-1',
      timestamp: '2026-12-22T00:00:00.000Z',
      inputConfig: { prompt: 'hello', agent: { type: 'acp', id: 'scripted' } }
    }
    const preparedDispatch = await router.invoke(
      'e2ee.prepareDispatch',
      'ws-e2ee-2',
      'machine-local-1',
      dispatchInput
    )
    assert.equal(preparedDispatch.e2eeIntent, fakeIntent)
    assert.equal(preparedDispatch.targetMachineId, 'machine-local-1')

    const ack = await router.invoke(
      'e2ee.acceptDispatchResponse',
      'ws-e2ee-2',
      'machine-local-1',
      dispatchInput,
      'fe'.repeat(150)
    )
    assert.equal(ack.accepted, true)
    assert.equal(ack.disposition, 'accepted')

    const featureInput = {
      requestId: '44'.repeat(16),
      request: {
        machineId: 'machine-local-1',
        workspaceId: 'ws-e2ee-2',
        method: 'machine/ping',
        params: {}
      }
    }
    const preparedFeature = await router.invoke('e2ee.prepareFeatureRpc', 'ws-e2ee-2', featureInput)
    assert.equal(preparedFeature.requestId, '44'.repeat(16))
    assert.deepEqual(preparedFeature.frames, ['cd'.repeat(150)])

    const featureReply = await router.invoke(
      'e2ee.acceptFeatureRpcResponse',
      'ws-e2ee-2',
      featureInput,
      'de'.repeat(150)
    )
    assert.deepEqual(featureReply, { ok: true, result: { pong: true } })

    const permIntent = await router.invoke('e2ee.signPermissionResponse', 'ws-e2ee-2', {
      targetMachineId: 'machine-local-1',
      sessionId: 'sess-1',
      requestId: 'req-perm-1',
      outcome: { kind: 'selected', optionId: 'allow' },
      prompt: {
        toolCallId: 'tc-1',
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }]
      }
    })
    assert.equal(permIntent, fakeIntent)

    const schedIntent = await router.invoke(
      'e2ee.signScheduleDeclaration',
      'ws-e2ee-2',
      { definition: { scheduleId: 'sched-1', machineId: 'machine-local-1' }, prompt: 'hi' },
      'manual-1'
    )
    assert.equal(schedIntent, fakeIntent)

    const forkRes = await router.invoke('e2ee.signForkClaimResolution', 'ws-e2ee-2', {
      targetMachineDeviceIdHex: '11'.repeat(32),
      conflictSignerDeviceIdHex: '22'.repeat(32),
      conflictPosition: 1,
      localHeadHex: '33'.repeat(32),
      claimedHeadHex: '44'.repeat(32)
    })
    assert.deepEqual(forkRes, { envelopeHex: 'ef'.repeat(64) })

    const prepAgent = await router.invoke('e2ee.prepareLocalAgent', 'ws-e2ee-2')
    assert.equal(prepAgent.pairingSessionId, '55'.repeat(16))
    assert.equal(prepAgent.admitted, false)

    const admitAgent = await router.invoke('e2ee.admitLocalAgent', 'ws-e2ee-2', '55'.repeat(16))
    assert.deepEqual(admitAgent, { admitted: true, ready: true })

    await router.invoke('e2ee.resetLocalAgent', {
      workspaceId: 'ws-e2ee-2',
      resetId: '11111111-2222-4333-8444-555555555555',
      confirm: true
    })

    assert.deepEqual(fallbackInvocations, [])
    assert.deepEqual(
      seenCommands.map((c) => c.action),
      [
        'desktop_content_streams_token',
        'desktop_seal',
        'desktop_open_content',
        'desktop_open_content',
        'desktop_prepare_dispatch',
        'desktop_accept_dispatch_response',
        'desktop_prepare_feature_rpc',
        'desktop_accept_feature_rpc_response',
        'desktop_sign_permission_response',
        'desktop_sign_schedule_declaration',
        'desktop_sign_fork_claim_resolution',
        'desktop_prepare_local_agent',
        'desktop_admit_local_agent',
        'desktop_reset_local_agent'
      ]
    )
  } finally {
    client.close('test_done')
  }
})

void test('e2eeRuntime routes account pairing and device management channels to lody-app-server without Main fallback', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  const seenCommands = []
  const fallbackInvocations = []
  const sampleHint = {
    workspaceId: 'ws-pair-1',
    name: 'Encrypted Vault',
    genesisHash: 'a'.repeat(64)
  }
  const sampleTransportKey = 'b'.repeat(64)

  port2.on('message', ({ data }) => {
    if (!data || data.type !== 'rpc-request') return
    if (data.method === 'client/execute') {
      const cmd = data.params.command
      seenCommands.push(cmd)
      switch (cmd.action) {
        case 'desktop_request_account_pairing':
          port2.postMessage({
            type: 'rpc-response',
            id: data.id,
            result: {
              reply: {
                kind: 'json',
                schema_version: 1,
                data: {
                  lookupId: '11'.repeat(16),
                  direction: 'requester-shows',
                  pairingString: 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG',
                  expiresAt: 1_800_000_000_000,
                  status: 'waiting',
                  workspaces: [
                    {
                      workspaceId: 'ws-pair-1',
                      name: 'Encrypted Vault',
                      state: 'pending',
                      approval: 'waiting'
                    }
                  ]
                }
              }
            }
          })
          return
        case 'desktop_account_pairing_request':
          port2.postMessage({
            type: 'rpc-response',
            id: data.id,
            result: {
              reply: {
                kind: 'json',
                schema_version: 1,
                data: {
                  lookupId: '11'.repeat(16),
                  direction: 'requester-shows',
                  pairingString: null,
                  expiresAt: 1_800_000_000_000,
                  status: 'joined',
                  workspaces: [
                    {
                      workspaceId: 'ws-pair-1',
                      name: 'Encrypted Vault',
                      state: 'joined',
                      approval: 'approved'
                    }
                  ]
                }
              }
            }
          })
          return
        case 'desktop_cancel_account_pairing':
          port2.postMessage({
            type: 'rpc-response',
            id: data.id,
            result: { reply: { kind: 'json', schema_version: 1, data: { ok: true } } }
          })
          return
        case 'desktop_account_pairing_code':
          port2.postMessage({
            type: 'rpc-response',
            id: data.id,
            result: {
              reply: {
                kind: 'json',
                schema_version: 1,
                data: {
                  pairingString: 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG',
                  expiresAt: 1_800_000_000_000,
                  lookupId: '22'.repeat(16)
                }
              }
            }
          })
          return
        case 'desktop_inspect_account_pairing':
          if (cmd.payload?.pairingString === 'EXPIRED-CODE') {
            port2.postMessage({
              type: 'rpc-response',
              id: data.id,
              error: { code: -32000, message: 'e2ee_pairing-expired' }
            })
            return
          }
          port2.postMessage({
            type: 'rpc-response',
            id: data.id,
            result: {
              reply: {
                kind: 'json',
                schema_version: 1,
                data: {
                  requestId: 'req-pair-1',
                  deviceName: 'MacBook Pro',
                  approximateLocation: null,
                  requestedAt: 1_799_999_400_000,
                  expiresAt: 1_800_000_000_000,
                  workspaces: [
                    {
                      workspaceId: 'ws-pair-1',
                      name: 'Encrypted Vault',
                      deviceId: 'c'.repeat(64)
                    }
                  ],
                  unavailable: []
                }
              }
            }
          })
          return
        case 'desktop_approve_account_pairing':
          port2.postMessage({
            type: 'rpc-response',
            id: data.id,
            result: {
              reply: {
                kind: 'json',
                schema_version: 1,
                data: {
                  workspaces: [{ workspaceId: 'ws-pair-1', outcome: 'admitted' }]
                }
              }
            }
          })
          return
        case 'desktop_decline_account_pairing':
          port2.postMessage({
            type: 'rpc-response',
            id: data.id,
            result: { reply: { kind: 'json', schema_version: 1, data: { ok: true } } }
          })
          return
        case 'desktop_management_state':
          port2.postMessage({
            type: 'rpc-response',
            id: data.id,
            result: {
              reply: {
                kind: 'json',
                schema_version: 1,
                data: {
                  epoch: 2,
                  rotationRequired: false,
                  updatePending: false,
                  updateInProgress: false,
                  mayRotate: true,
                  devices: [
                    {
                      key: sampleTransportKey,
                      deviceId: 'd'.repeat(64),
                      kind: 'personal',
                      cryptoUserId: 'e'.repeat(64),
                      machineId: null,
                      self: true,
                      mayRevoke: true,
                      mayRevokeAndRotate: false,
                      requiresRecoveryConfirmation: false,
                      recoveryDeviceAvailable: false
                    }
                  ]
                }
              }
            }
          })
          return
        case 'desktop_update_keys':
        case 'desktop_revoke_device':
        case 'desktop_revoke_device_and_rotate':
          port2.postMessage({
            type: 'rpc-response',
            id: data.id,
            result: { reply: { kind: 'json', schema_version: 1, data: { ok: true } } }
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
      fallbackInvocations.push({ channel, args })
      return { via: 'fallback', channel }
    },
    on() {
      return () => {}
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

  const prevWindow = globalThis.window
  globalThis.window = {
    __LODY_PLATFORM__: {
      machineName: 'Studio-Mac',
      os: 'darwin',
      osVersion: '15.4.1'
    }
  }
  try {
    const reqState = await router.invoke(
      'e2ee.requestAccountPairing',
      { workspaceId: 'ws-pair-1' },
      [sampleHint]
    )
    assert.equal(reqState.status, 'waiting')
    assert.equal(reqState.lookupId, '11'.repeat(16))
    const reqCmd = seenCommands.find((c) => c.action === 'desktop_request_account_pairing')
    assert.equal(reqCmd?.payload?.deviceName, 'Studio-Mac · macOS 15.4.1')

    const polled = await router.invoke('e2ee.accountPairingRequest', [sampleHint])
    assert.equal(polled.status, 'joined')

    await router.invoke('e2ee.cancelAccountPairing', { expectedLookupId: '11'.repeat(16) })

    const code = await router.invoke('e2ee.accountPairingCode')
    assert.equal(code.lookupId, '22'.repeat(16))

    const preview = await router.invoke(
      'e2ee.inspectAccountPairing',
      'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG',
      [sampleHint]
    )
    assert.equal(preview.requestId, 'req-pair-1')

    await assert.rejects(
      () => router.invoke('e2ee.inspectAccountPairing', 'EXPIRED-CODE', [sampleHint]),
      (err) =>
        err instanceof Error &&
        err.message === 'e2ee_pairing-expired' &&
        err.code === 'pairing-expired'
    )

    const approval = await router.invoke(
      'e2ee.approveAccountPairing',
      {
        pairingString: 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG',
        requestId: 'req-pair-1',
        workspaceIds: ['ws-pair-1']
      },
      [sampleHint]
    )
    assert.deepEqual(approval, {
      workspaces: [{ workspaceId: 'ws-pair-1', outcome: 'admitted' }]
    })

    await router.invoke(
      'e2ee.declineAccountPairing',
      { pairingString: 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG', requestId: 'req-pair-1' },
      [sampleHint]
    )

    const mgmt = await router.invoke('e2ee.managementState', 'ws-pair-1')
    assert.equal(mgmt.epoch, 2)
    assert.equal(mgmt.devices[0].key, sampleTransportKey)

    await router.invoke('e2ee.updateKeys', 'ws-pair-1')
    await router.invoke('e2ee.revokeDevice', 'ws-pair-1', sampleTransportKey, {
      confirmedRecoveryOnly: true
    })
    await router.invoke('e2ee.revokeDeviceAndRotate', 'ws-pair-1', sampleTransportKey)

    assert.deepEqual(fallbackInvocations, [])
    assert.deepEqual(
      seenCommands.map((c) => c.action),
      [
        'desktop_request_account_pairing',
        'desktop_account_pairing_request',
        'desktop_cancel_account_pairing',
        'desktop_account_pairing_code',
        'desktop_inspect_account_pairing',
        'desktop_inspect_account_pairing',
        'desktop_approve_account_pairing',
        'desktop_decline_account_pairing',
        'desktop_management_state',
        'desktop_update_keys',
        'desktop_revoke_device',
        'desktop_revoke_device_and_rotate'
      ]
    )
    assert.equal(seenCommands[0].workspace_id, '__account__')
    assert.equal(seenCommands[8].workspace_id, 'ws-pair-1')
    assert.equal(seenCommands[10].payload.signingPublicKey, sampleTransportKey)
    assert.equal(seenCommands[10].payload.confirmedRecoveryOnly, true)
  } finally {
    if (prevWindow === undefined) {
      delete globalThis.window
    } else {
      globalThis.window = prevWindow
    }
    client.close('test_done')
  }
})

void test('e2eeRuntime routes member management channels to lody-app-server without Main fallback', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)
  const seen = []
  const fallbackInvocations = []
  let joinError = null
  port2.on('message', ({ data }) => {
    if (!data || data.type !== 'rpc-request' || data.method !== 'client/execute') return
    const cmd = data.params.command
    seen.push([cmd.action, cmd.workspace_id, cmd.payload])
    port2.postMessage(
      joinError && cmd.action === 'desktop_prepare_member_join'
        ? { type: 'rpc-response', id: data.id, error: { code: -32000, message: joinError } }
        : {
            type: 'rpc-response',
            id: data.id,
            result: {
              reply: { kind: 'json', schema_version: 1, data: { echo: cmd.action } }
            }
          }
    )
  })
  const router = createAppServerIpcRouter({
    docBridge: new AppServerDocBridgeAdapter({ client }),
    fallbackIpc: {
      async invoke(channel, ...args) {
        fallbackInvocations.push({ channel, args })
        return { via: 'fallback' }
      },
      on() {
        return () => {}
      },
      send() {}
    },
    getCutoverState: () => ({
      enabled: true,
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: true }
    })
  })
  const offer = { workspaceId: 'ws-m', token: 'f'.repeat(64) }
  const anchor = { checkpointPosition: 3, checkpointHash: 'a'.repeat(64) }
  const member = '1'.repeat(32)
  const cases = [
    [
      'createMemberInvitation',
      [{ workspaceId: 'ws-m', mode: 'email', email: 'bob@example.test' }],
      'desktop_create_member_invitation',
      { mode: 'email', email: 'bob@example.test' }
    ],
    [
      'revokeMemberInvitation',
      ['ws-m', 'tok'],
      'desktop_revoke_member_invitation',
      { token: 'tok' }
    ],
    [
      'prepareMemberJoin',
      [offer, { linkSecret: 'secret' }],
      'desktop_prepare_member_join',
      { offer, linkSecret: 'secret' }
    ],
    [
      'claimMemberJoin',
      ['ws-m', 'req', anchor],
      'desktop_claim_member_join',
      { requestId: 'req', recoveryAnchor: anchor }
    ],
    ['pendingMemberJoin', ['ws-m'], 'desktop_pending_member_join', {}],
    [
      'cancelPendingMemberJoin',
      ['ws-m', 'req'],
      'desktop_cancel_pending_member_join',
      { expectedRequestId: 'req' }
    ],
    ['memberJoinRequests', ['ws-m'], 'desktop_member_join_requests', {}],
    [
      'approveMemberJoin',
      ['ws-m', 'req', 'explicit'],
      'desktop_approve_member_join',
      { requestId: 'req', mode: 'explicit' }
    ],
    ['rejectMemberJoin', ['ws-m', 'req'], 'desktop_reject_member_join', { requestId: 'req' }],
    ['memberKeyDeliveries', ['ws-m'], 'desktop_member_key_deliveries', {}],
    [
      'retryMemberKeyDelivery',
      ['ws-m', 'req'],
      'desktop_retry_member_key_delivery',
      { requestId: 'req' }
    ],
    ['removeMember', ['ws-m', member], 'desktop_remove_member', { membershipId: member }],
    [
      'setMemberRole',
      ['ws-m', member, 'admin'],
      'desktop_set_member_role',
      { membershipId: member, role: 'admin' }
    ],
    ['transferOwnership', ['ws-m', member], 'desktop_transfer_ownership', { membershipId: member }]
  ]
  const voidMethods = new Set(['removeMember', 'setMemberRole', 'transferOwnership'])

  try {
    for (const [method, args, action, payload] of cases) {
      const result = await router.invoke(`e2ee.${method}`, ...args)
      assert.deepEqual(result, voidMethods.has(method) ? undefined : { echo: action }, method)
      const [seenAction, workspaceId, seenPayload] = seen.at(-1)
      assert.equal(seenAction, action)
      assert.equal(workspaceId, 'ws-m', method)
      assert.deepEqual(JSON.parse(JSON.stringify(seenPayload)), payload, method)
    }
    joinError = 'e2eeMembers:submit refused (already_member)'
    await assert.rejects(
      () => router.invoke('e2ee.prepareMemberJoin', offer),
      (err) => err instanceof Error && err.message === 'already_member'
    )
    assert.deepEqual(fallbackInvocations, [])
  } finally {
    client.close('test_done')
  }
})

void test('e2eeRuntime routes machine sharing and remote pairing to lody-app-server without Main fallback', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)
  const seen = []
  const fallbackInvocations = []
  port2.on('message', ({ data }) => {
    if (!data || data.type !== 'rpc-request' || data.method !== 'client/execute') return
    const cmd = data.params.command
    seen.push([cmd.action, cmd.workspace_id, cmd.payload])
    port2.postMessage({
      type: 'rpc-response',
      id: data.id,
      result: { reply: { kind: 'json', schema_version: 1, data: { echo: cmd.action } } }
    })
  })
  const router = createAppServerIpcRouter({
    docBridge: new AppServerDocBridgeAdapter({ client }),
    fallbackIpc: {
      async invoke(channel, ...args) {
        fallbackInvocations.push({ channel, args })
        return { via: 'fallback' }
      },
      on() {
        return () => {}
      },
      send() {}
    },
    getCutoverState: () => ({
      enabled: true,
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: true }
    })
  })
  const session = '2'.repeat(32)
  const change = { kind: 'machine', sharedWithTeam: true }
  const cases = [
    [
      'readMachineSharing',
      ['ws-s', 'machine-1'],
      'desktop_read_machine_sharing',
      { machineId: 'machine-1' }
    ],
    [
      'updateMachineSharing',
      ['ws-s', 'machine-1', 'gen', 'req', change],
      'desktop_update_machine_sharing',
      { machineId: 'machine-1', generation: 'gen', requestId: 'req', change }
    ],
    [
      'beginRemoteMachinePairing',
      ['ws-s'],
      'desktop_begin_remote_machine_pairing',
      { deploymentUrl: 'https://deploy.example.test', ingressUrl: 'https://site.example.test' }
    ],
    [
      'inspectRemoteMachinePairing',
      ['ws-s', session],
      'desktop_inspect_remote_machine_pairing',
      { pairingSessionId: session }
    ],
    [
      'approveRemoteMachinePairing',
      ['ws-s', session, 'summary'],
      'desktop_approve_remote_machine_pairing',
      { pairingSessionId: session, summary: 'summary' }
    ],
    [
      'cancelRemoteMachinePairing',
      ['ws-s', session],
      'desktop_cancel_remote_machine_pairing',
      { pairingSessionId: session }
    ]
  ]
  globalThis.__LODY_CLOUD_ENDPOINTS__ = {
    VITE_CONVEX_DEPLOY_URL: 'https://deploy.example.test',
    VITE_SERVER_URL: 'https://site.example.test'
  }
  try {
    for (const [method, args, action] of cases) {
      assert.deepEqual(await router.invoke('e2ee.' + method, ...args), { echo: action }, method)
    }
  } finally {
    delete globalThis.__LODY_CLOUD_ENDPOINTS__
  }
  assert.deepEqual(
    seen,
    cases.map(([, , action, payload]) => [action, 'ws-s', payload])
  )
  assert.deepEqual(fallbackInvocations, [])
})

void test('createAppServerIpcRouter admits multiple attached workspaces concurrently regardless of activeWorkspace and resets on fence update', async () => {
  assert.equal(
    isAppServerWorkspaceAttached(
      {
        workspaceId: 'ws-b',
        attached: true,
        attachedWorkspaces: ['ws-a', 'ws-b'],
        activeWorkspace: 'ws-a'
      },
      'ws-b'
    ),
    true
  )
  assert.equal(
    isAppServerWorkspaceAttached(
      {
        workspaceId: 'ws-b',
        attached: false,
        attachedWorkspaces: ['ws-a'],
        activeWorkspace: 'ws-b'
      },
      'ws-b'
    ),
    false
  )
  assert.equal(
    isAppServerWorkspaceAttached(
      { workspaceId: 'ws-b', attachedWorkspaces: ['ws-a', 'ws-b'], activeWorkspace: 'ws-a' },
      'ws-b'
    ),
    true
  )
  assert.equal(
    isAppServerWorkspaceAttached({ workspaceId: 'ws-a', activeWorkspace: 'ws-a' }, 'ws-a'),
    true
  )

  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  const attachedSet = new Set(['ws-a', 'ws-b'])
  const bridgeOpenedDocs = []
  const bridgeCommittedDocs = []

  port2.on('message', ({ data }) => {
    if (data.type === 'binary' && data.kind === 'doc_local_update' && data.header?.correlationId) {
      bridgeCommittedDocs.push({
        workspaceId: data.header.workspaceId,
        docId: data.header.streamKey,
        bytes: data.payload.byteLength
      })
      port2.postMessage({
        type: 'rpc-response',
        id: data.header.correlationId,
        result: {
          workspaceId: data.header.workspaceId,
          docId: data.header.streamKey,
          appliedBytes: data.payload.byteLength
        }
      })
      return
    }
    if (data.type !== 'rpc-request') return
    if (data.method === METHOD_CLIENT_EXECUTE && data.params.command.domain === 'workspace') {
      const wsId = data.params.command.workspace_id
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          reply: {
            kind: 'json',
            schema_version: 1,
            data: {
              workspaceId: wsId,
              attached: attachedSet.has(wsId),
              attachedWorkspaces: [...attachedSet],
              activeWorkspace: 'ws-a'
            }
          }
        }
      })
      return
    }
    if (data.method === METHOD_DOC_BRIDGE_OPEN) {
      bridgeOpenedDocs.push({
        workspaceId: data.params.workspaceId,
        docId: data.params.docId
      })
      port2.postMessage({
        type: 'binary',
        kind: 'doc_open_snapshot',
        header: { streamKey: data.params.docId, workspaceId: data.params.workspaceId },
        payload: new Uint8Array([1, 2]),
        streamId: 1,
        seqId: 1
      })
      port2.postMessage({ type: 'rpc-response', id: data.id, result: { ok: true } })
      return
    }
    if (
      data.method === METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES ||
      data.method === METHOD_DOC_BRIDGE_CLOSE
    ) {
      port2.postMessage({ type: 'rpc-response', id: data.id, result: { ok: true } })
    }
  })

  const fallbackCalls = []
  const router = createAppServerIpcRouter({
    docBridge: new AppServerDocBridgeAdapter({ client }),
    getCutoverState: () => ({
      enabled: true,
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: false }
    }),
    fallbackIpc: {
      nativeWorkspaceMeta: true,
      async invoke(channel, input) {
        fallbackCalls.push({ channel, workspaceId: input?.workspaceId })
        if (channel === 'nativeWorkspaceMeta.available') return true
        return { via: 'fallback', channel, workspaceId: input?.workspaceId }
      },
      on: () => () => {},
      send: () => {}
    }
  })

  try {
    // Probe ws-a (activeWorkspace), ws-b (attached but NOT activeWorkspace), and ws-c (unattached).
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-a' }),
      true
    )
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-b' }),
      true
    )
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-c' }),
      true
    )

    // Both ws-a and ws-b must route openDoc and commitDoc through Rust docBridge.
    await router.invoke('nativeWorkspaceMeta.openDoc', {
      workspaceId: 'ws-a',
      docId: 'today-1',
      observationId: 'obs-a'
    })
    await router.invoke('nativeWorkspaceMeta.openDoc', {
      workspaceId: 'ws-b',
      docId: 'today-1',
      observationId: 'obs-b'
    })
    await router.invoke('nativeWorkspaceMeta.commitDoc', {
      workspaceId: 'ws-b',
      docId: 'today-1',
      updates: [new Uint8Array([7, 8, 9])]
    })

    assert.deepEqual(bridgeOpenedDocs, [
      { workspaceId: 'ws-a', docId: 'today-1' },
      { workspaceId: 'ws-b', docId: 'today-1' }
    ])
    assert.deepEqual(bridgeCommittedDocs, [{ workspaceId: 'ws-b', docId: 'today-1', bytes: 3 }])

    // Unattached ws-c must stay on Main IPC fallback.
    const unattachedOpen = await router.invoke('nativeWorkspaceMeta.openDoc', {
      workspaceId: 'ws-c',
      docId: 'today-1',
      observationId: 'obs-c'
    })
    assert.deepEqual(unattachedOpen, {
      via: 'fallback',
      channel: 'nativeWorkspaceMeta.openDoc',
      workspaceId: 'ws-c'
    })

    // Access fence bump clears cached attached workspace ownership until re-probed.
    port2.postMessage({
      type: 'fence-updated',
      accountEpoch: 2,
      workspaceEpoch: 1,
      reason: 'account_switched'
    })
    await new Promise((r) => setImmediate(r))

    const postFenceOpen = await router.invoke('nativeWorkspaceMeta.openDoc', {
      workspaceId: 'ws-b',
      docId: 'today-2',
      observationId: 'obs-b-post-fence'
    })
    assert.deepEqual(postFenceOpen, {
      via: 'fallback',
      channel: 'nativeWorkspaceMeta.openDoc',
      workspaceId: 'ws-b'
    })
  } finally {
    client.close('test_done')
  }
})

void test('createAppServerIpcRouter auto-attaches verified cold-start workspaces and falls back safely on unverified or failed attach', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  const attachedSet = new Set()
  const modes = new Map([
    ['ws-plain', { mode: 'plaintext' }],
    ['ws-e2ee', { mode: 'encrypted', genesis_hash: 'aa'.repeat(32) }],
    ['ws-unknown', { mode: 'unknown' }],
    ['ws-attach-fail', { mode: 'encrypted', genesis_hash: 'bb'.repeat(32) }],
    ['ws-denied', { mode: 'plaintext' }]
  ])
  const attachCommands = []
  const bridgeOpenedDocs = []
  const bridgeCommittedDocs = []

  port2.on('message', ({ data }) => {
    if (data.type === 'binary' && data.kind === 'doc_local_update' && data.header?.correlationId) {
      bridgeCommittedDocs.push({
        workspaceId: data.header.workspaceId,
        docId: data.header.streamKey,
        bytes: data.payload.byteLength
      })
      port2.postMessage({
        type: 'rpc-response',
        id: data.header.correlationId,
        result: {
          workspaceId: data.header.workspaceId,
          docId: data.header.streamKey,
          appliedBytes: data.payload.byteLength
        }
      })
      return
    }
    if (data.type !== 'rpc-request') return
    if (data.method === METHOD_CLIENT_EXECUTE && data.params.command.domain === 'workspace') {
      const cmd = data.params.command
      const wsId = cmd.workspace_id
      if (cmd.action === 'status') {
        port2.postMessage({
          type: 'rpc-response',
          id: data.id,
          result: {
            reply: {
              kind: 'json',
              schema_version: 1,
              data: {
                workspaceId: wsId,
                securityMode: modes.get(wsId) ?? { mode: 'unknown' },
                attached: attachedSet.has(wsId),
                attachedWorkspaces: [...attachedSet],
                activeWorkspace: null
              }
            }
          }
        })
        return
      }
      if (cmd.action === 'attach') {
        attachCommands.push(cmd)
        if (wsId === 'ws-attach-fail') {
          port2.postMessage({
            type: 'rpc-response',
            id: data.id,
            error: { code: -32001, message: 'e2ee_locked' }
          })
          return
        }
        attachedSet.add(wsId)
        port2.postMessage({
          type: 'rpc-response',
          id: data.id,
          result: {
            reply: {
              kind: 'json',
              schema_version: 1,
              data: {
                workspaceId: wsId,
                securityMode: modes.get(wsId),
                attached: true
              }
            }
          }
        })
        return
      }
    }
    if (data.method === METHOD_DOC_BRIDGE_OPEN) {
      bridgeOpenedDocs.push({
        workspaceId: data.params.workspaceId,
        docId: data.params.docId
      })
      port2.postMessage({
        type: 'binary',
        kind: 'doc_open_snapshot',
        header: { streamKey: data.params.docId, workspaceId: data.params.workspaceId },
        payload: new Uint8Array([9, 8]),
        streamId: 1,
        seqId: 1
      })
      port2.postMessage({ type: 'rpc-response', id: data.id, result: { ok: true } })
      return
    }
    if (
      data.method === METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES ||
      data.method === METHOD_DOC_BRIDGE_CLOSE
    ) {
      port2.postMessage({ type: 'rpc-response', id: data.id, result: { ok: true } })
    }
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
        if (channel === 'nativeWorkspaceMeta.available') {
          return input?.workspaceId !== 'ws-denied'
        }
        return { via: 'fallback', channel, workspaceId: input?.workspaceId }
      },
      on: () => () => {},
      send: () => {}
    }
  })

  try {
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-plain' }),
      true
    )
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-e2ee' }),
      true
    )
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-unknown' }),
      true
    )
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-attach-fail' }),
      true
    )
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-denied' }),
      false
    )

    // Only Main-admitted workspaces with verified securityMode trigger workspace/attach,
    // and never with a Renderer-supplied mode override payload.
    assert.deepEqual(
      attachCommands.map((cmd) => ({ workspaceId: cmd.workspace_id, payload: cmd.payload })),
      [
        { workspaceId: 'ws-plain', payload: undefined },
        { workspaceId: 'ws-e2ee', payload: undefined },
        { workspaceId: 'ws-attach-fail', payload: undefined }
      ]
    )

    // Both cold-start workspaces route docs through Rust docBridge concurrently.
    await router.invoke('nativeWorkspaceMeta.openDoc', {
      workspaceId: 'ws-plain',
      docId: 'today-1',
      observationId: 'obs-plain'
    })
    await router.invoke('nativeWorkspaceMeta.openDoc', {
      workspaceId: 'ws-e2ee',
      docId: 'today-1',
      observationId: 'obs-e2ee'
    })
    await router.invoke('nativeWorkspaceMeta.commitDoc', {
      workspaceId: 'ws-e2ee',
      docId: 'today-1',
      updates: [new Uint8Array([4, 5])]
    })
    assert.deepEqual(bridgeOpenedDocs, [
      { workspaceId: 'ws-plain', docId: 'today-1' },
      { workspaceId: 'ws-e2ee', docId: 'today-1' }
    ])
    assert.deepEqual(bridgeCommittedDocs, [{ workspaceId: 'ws-e2ee', docId: 'today-1', bytes: 2 }])

    // Session-scoped and preview-comment docs stay on Main IPC even for attached workspaces.
    for (const sessionDocId of ['preview-comment-sess-1', 'session-sess-1']) {
      assert.deepEqual(
        await router.invoke('nativeWorkspaceMeta.openDoc', {
          workspaceId: 'ws-e2ee',
          docId: sessionDocId,
          observationId: `obs-${sessionDocId}`
        }),
        { via: 'fallback', channel: 'nativeWorkspaceMeta.openDoc', workspaceId: 'ws-e2ee' }
      )
      assert.deepEqual(
        await router.invoke('nativeWorkspaceMeta.commitDoc', {
          workspaceId: 'ws-e2ee',
          docId: sessionDocId,
          updates: [new Uint8Array([1])]
        }),
        { via: 'fallback', channel: 'nativeWorkspaceMeta.commitDoc', workspaceId: 'ws-e2ee' }
      )
    }
    assert.equal(bridgeOpenedDocs.length, 2)
    assert.equal(bridgeCommittedDocs.length, 1)

    // Unverified and attach-failed workspaces stay on Main IPC fallback.
    assert.deepEqual(
      await router.invoke('nativeWorkspaceMeta.openDoc', {
        workspaceId: 'ws-unknown',
        docId: 'today-1',
        observationId: 'obs-unknown'
      }),
      { via: 'fallback', channel: 'nativeWorkspaceMeta.openDoc', workspaceId: 'ws-unknown' }
    )
    assert.deepEqual(
      await router.invoke('nativeWorkspaceMeta.openDoc', {
        workspaceId: 'ws-attach-fail',
        docId: 'today-1',
        observationId: 'obs-fail'
      }),
      { via: 'fallback', channel: 'nativeWorkspaceMeta.openDoc', workspaceId: 'ws-attach-fail' }
    )
  } finally {
    client.close('test_done')
  }
})

void test('fence updates release open binary listeners, re-subscribe valid docs on ready, and never switch Rust docs to Main IPC', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  const attachedSet = new Set(['ws-b', 'ws-revoked'])
  const availableSet = new Set(['ws-b', 'ws-revoked'])
  const openCount = new Map()
  const closedDocs = []
  const committedDocs = []
  let nextSeq = 1

  port2.on('message', ({ data }) => {
    if (data.type === 'binary' && data.kind === 'doc_local_update' && data.header?.correlationId) {
      committedDocs.push({
        workspaceId: data.header.workspaceId,
        docId: data.header.streamKey,
        bytes: data.payload.byteLength
      })
      port2.postMessage({
        type: 'rpc-response',
        id: data.header.correlationId,
        result: {
          workspaceId: data.header.workspaceId,
          docId: data.header.streamKey,
          appliedBytes: data.payload.byteLength
        }
      })
      return
    }
    if (data.type !== 'rpc-request') return
    if (data.method === METHOD_CLIENT_EXECUTE && data.params.command.domain === 'workspace') {
      const wsId = data.params.command.workspace_id
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          reply: {
            kind: 'json',
            schema_version: 1,
            data: {
              workspaceId: wsId,
              securityMode: { mode: 'plaintext' },
              attached: attachedSet.has(wsId),
              attachedWorkspaces: [...attachedSet],
              activeWorkspace: 'ws-a'
            }
          }
        }
      })
      return
    }
    if (data.method === METHOD_DOC_BRIDGE_OPEN) {
      const key = `${data.params.workspaceId}:${data.params.docId}`
      const count = (openCount.get(key) ?? 0) + 1
      openCount.set(key, count)
      port2.postMessage({
        type: 'binary',
        kind: 'doc_open_snapshot',
        header: { streamKey: data.params.docId, workspaceId: data.params.workspaceId },
        payload: new Uint8Array([count, 10]),
        streamId: 1,
        seqId: nextSeq++
      })
      port2.postMessage({ type: 'rpc-response', id: data.id, result: { ok: true } })
      return
    }
    if (data.method === METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES) {
      port2.postMessage({ type: 'rpc-response', id: data.id, result: { ok: true } })
      return
    }
    if (data.method === METHOD_DOC_BRIDGE_CLOSE) {
      closedDocs.push({ workspaceId: data.params.workspaceId, docId: data.params.docId })
      port2.postMessage({ type: 'rpc-response', id: data.id, result: { ok: true } })
    }
  })

  const fallbackCalls = []
  const router = createAppServerIpcRouter({
    docBridge: new AppServerDocBridgeAdapter({ client }),
    getCutoverState: () => ({
      enabled: true,
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: false }
    }),
    fallbackIpc: {
      nativeWorkspaceMeta: true,
      async invoke(channel, input) {
        fallbackCalls.push({ channel, input })
        if (channel === 'nativeWorkspaceMeta.available') {
          return availableSet.has(input?.workspaceId)
        }
        return { via: 'fallback', channel, input }
      },
      on: () => () => {},
      send: () => {}
    }
  })

  const docEvents = []
  const offDoc = router.on(NATIVE_DOC_IPC_CHANNEL, (payload) => docEvents.push(payload))

  try {
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-b' }),
      true
    )
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-revoked' }),
      true
    )

    await router.invoke('nativeWorkspaceMeta.openDoc', {
      workspaceId: 'ws-b',
      docId: 'today-release',
      observationId: 'obs-release'
    })
    await router.invoke('nativeWorkspaceMeta.openDoc', {
      workspaceId: 'ws-b',
      docId: 'today-live',
      observationId: 'obs-live'
    })
    await router.invoke('nativeWorkspaceMeta.openDoc', {
      workspaceId: 'ws-revoked',
      docId: 'today-revoked',
      observationId: 'obs-revoked'
    })
    assert.equal(client.binaryEmitter.listeners.size, 3)

    // 1. Fence update (e.g. another workspace changed) immediately releases all binary listeners.
    availableSet.delete('ws-revoked')
    attachedSet.delete('ws-revoked')
    const fenceObserved = new Promise((resolve) => {
      const offFence = client.onFenceUpdated(() => {
        offFence()
        resolve()
      })
    })
    port2.postMessage({
      type: 'fence-updated',
      accountEpoch: 1,
      workspaceEpoch: 2,
      reason: 'workspace_access_changed'
    })
    await fenceObserved
    assert.equal(client.binaryEmitter.listeners.size, 0)

    const eventsBeforeStale = docEvents.length
    const staleDelivered = new Promise((resolve) => {
      const offProbe = client.onBinary(() => {
        offProbe()
        resolve()
      })
    })
    port2.postMessage({
      type: 'binary',
      kind: 'doc_remote_update',
      header: { streamKey: 'today-release', workspaceId: 'ws-b' },
      payload: new Uint8Array([99]),
      streamId: 2,
      seqId: nextSeq++
    })
    await staleDelivered
    assert.equal(docEvents.length, eventsBeforeStale)
    assert.equal(client.binaryEmitter.listeners.size, 0)

    // 2. Releasing a fenced doc cleans up locally without falling back to Main IPC.
    fallbackCalls.length = 0
    await router.invoke('nativeWorkspaceMeta.release', { observationId: 'obs-release' })
    assert.equal(fallbackCalls.filter((c) => c.channel === 'nativeWorkspaceMeta.release').length, 0)

    // 3. Port reissue `ready` re-subscribes still-valid `obs-live`, delivering fresh snapshot & live updates.
    const liveRecovered = new Promise((resolve) => {
      const offWait = router.on(NATIVE_DOC_IPC_CHANNEL, (ev) => {
        if (
          ev.observationId === 'obs-live' &&
          ev.event.kind === 'snapshot' &&
          ev.event.file[0] === 2
        ) {
          offWait()
          resolve()
        }
      })
    })
    port2.postMessage({
      type: 'ready',
      connectionEpoch: 2,
      accountEpoch: 1,
      workspaceEpoch: 2
    })
    await liveRecovered

    assert.equal(openCount.get('ws-b:today-live'), 2)
    assert.equal(openCount.get('ws-b:today-release'), 1)
    assert.equal(openCount.get('ws-revoked:today-revoked'), 1)
    assert.equal(client.binaryEmitter.listeners.size, 1)

    const liveChangeDelivered = new Promise((resolve) => {
      const offWait = router.on(NATIVE_DOC_IPC_CHANNEL, (ev) => {
        if (
          ev.observationId === 'obs-live' &&
          ev.event.kind === 'changes' &&
          ev.event.updates[0][0] === 42
        ) {
          offWait()
          resolve()
        }
      })
    })
    port2.postMessage({
      type: 'binary',
      kind: 'doc_remote_update',
      header: { streamKey: 'today-live', workspaceId: 'ws-b' },
      payload: new Uint8Array([42, 43]),
      streamId: 3,
      seqId: nextSeq++
    })
    await liveChangeDelivered

    // 4. Writes on recovered `obs-live` stay on Rust; writes on revoked `obs-revoked` reject
    //    instead of silently switching to Main IPC.
    fallbackCalls.length = 0
    const liveCommit = await router.invoke('nativeWorkspaceMeta.commitDoc', {
      workspaceId: 'ws-b',
      docId: 'today-live',
      updates: [new Uint8Array([7, 8, 9])]
    })
    assert.equal(liveCommit.ok, true)
    assert.deepEqual(committedDocs, [{ workspaceId: 'ws-b', docId: 'today-live', bytes: 3 }])

    await assert.rejects(
      router.invoke('nativeWorkspaceMeta.commitDoc', {
        workspaceId: 'ws-revoked',
        docId: 'today-revoked',
        updates: [new Uint8Array([5, 6])]
      }),
      /app_server_workspace_fenced/
    )
    assert.equal(
      fallbackCalls.filter((c) => c.channel === 'nativeWorkspaceMeta.commitDoc').length,
      0
    )

    // 5. Releasing both remaining docs leaves zero binary listeners and no fallback release calls.
    await router.invoke('nativeWorkspaceMeta.release', { observationId: 'obs-live' })
    await router.invoke('nativeWorkspaceMeta.release', { observationId: 'obs-revoked' })
    assert.equal(client.binaryEmitter.listeners.size, 0)
    assert.deepEqual(closedDocs, [{ workspaceId: 'ws-b', docId: 'today-live' }])
    assert.equal(fallbackCalls.filter((c) => c.channel === 'nativeWorkspaceMeta.release').length, 0)
  } finally {
    offDoc()
    client.close('test_done')
  }
})

void test('commitDoc retries and deduplicates recovery when initial ready resubscribe fails transiently', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  let subscribeAttempts = 0
  let openAttempts = 0
  let nextSeq = 1
  const committedDocs = []
  let firstSubscribeFailedResolve
  const firstSubscribeFailed = new Promise((resolve) => {
    firstSubscribeFailedResolve = resolve
  })

  port2.on('message', ({ data }) => {
    if (data.type === 'binary' && data.kind === 'doc_local_update' && data.header?.correlationId) {
      committedDocs.push({
        workspaceId: data.header.workspaceId,
        docId: data.header.streamKey,
        bytes: data.payload.byteLength
      })
      port2.postMessage({
        type: 'rpc-response',
        id: data.header.correlationId,
        result: {
          workspaceId: data.header.workspaceId,
          docId: data.header.streamKey,
          appliedBytes: data.payload.byteLength
        }
      })
      return
    }
    if (data.type !== 'rpc-request') return
    if (data.method === METHOD_CLIENT_EXECUTE && data.params.command.domain === 'workspace') {
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          reply: {
            kind: 'json',
            schema_version: 1,
            data: {
              workspaceId: data.params.command.workspace_id,
              securityMode: { mode: 'plaintext' },
              attached: true,
              attachedWorkspaces: ['ws-b'],
              activeWorkspace: 'ws-a'
            }
          }
        }
      })
      return
    }
    if (data.method === METHOD_DOC_BRIDGE_OPEN) {
      openAttempts += 1
      port2.postMessage({
        type: 'binary',
        kind: 'doc_open_snapshot',
        header: { streamKey: data.params.docId, workspaceId: data.params.workspaceId },
        payload: new Uint8Array([openAttempts, 77]),
        streamId: 1,
        seqId: nextSeq++
      })
      port2.postMessage({ type: 'rpc-response', id: data.id, result: { ok: true } })
      return
    }
    if (data.method === METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES) {
      subscribeAttempts += 1
      if (subscribeAttempts === 2) {
        port2.postMessage({
          type: 'rpc-response',
          id: data.id,
          error: { code: -32001, message: 'busy' }
        })
        firstSubscribeFailedResolve()
        return
      }
      port2.postMessage({ type: 'rpc-response', id: data.id, result: { ok: true } })
      return
    }
    if (data.method === METHOD_DOC_BRIDGE_CLOSE) {
      port2.postMessage({ type: 'rpc-response', id: data.id, result: { ok: true } })
    }
  })

  const router = createAppServerIpcRouter({
    docBridge: new AppServerDocBridgeAdapter({ client }),
    getCutoverState: () => ({
      enabled: true,
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: false }
    }),
    fallbackIpc: {
      nativeWorkspaceMeta: true,
      async invoke(channel) {
        if (channel === 'nativeWorkspaceMeta.available') return true
        return { via: 'fallback', channel }
      },
      on: () => () => {},
      send: () => {}
    }
  })

  const docEvents = []
  const offDoc = router.on(NATIVE_DOC_IPC_CHANNEL, (ev) => docEvents.push(ev))

  try {
    assert.equal(
      await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-b' }),
      true
    )
    await router.invoke('nativeWorkspaceMeta.openDoc', {
      workspaceId: 'ws-b',
      docId: 'today-busy',
      observationId: 'obs-busy'
    })
    assert.equal(client.binaryEmitter.listeners.size, 1)

    const fenceObserved = new Promise((resolve) => {
      const off = client.onFenceUpdated(() => {
        off()
        resolve()
      })
    })
    port2.postMessage({
      type: 'fence-updated',
      accountEpoch: 1,
      workspaceEpoch: 2,
      reason: 'workspace_access_changed'
    })
    await fenceObserved
    assert.equal(client.binaryEmitter.listeners.size, 0)

    // First ready recovery fails transiently with `busy`: workspace is re-verified,
    // but binary listener stays 0 and session remains fenced.
    port2.postMessage({
      type: 'ready',
      connectionEpoch: 2,
      accountEpoch: 1,
      workspaceEpoch: 2
    })
    await firstSubscribeFailed
    await new Promise((r) => setImmediate(r))
    assert.equal(client.binaryEmitter.listeners.size, 0)

    // Concurrent commits re-trigger recovery ONCE (deduplicated), restore subscription,
    // and both commits succeed on Rust docBridge.
    const [c1, c2] = await Promise.all([
      router.invoke('nativeWorkspaceMeta.commitDoc', {
        workspaceId: 'ws-b',
        docId: 'today-busy',
        updates: [new Uint8Array([1, 2])]
      }),
      router.invoke('nativeWorkspaceMeta.commitDoc', {
        workspaceId: 'ws-b',
        docId: 'today-busy',
        updates: [new Uint8Array([3, 4, 5])]
      })
    ])
    assert.equal(c1.ok, true)
    assert.equal(c2.ok, true)
    assert.equal(openAttempts, 3)
    assert.equal(subscribeAttempts, 3)
    assert.equal(client.binaryEmitter.listeners.size, 1)
    assert.equal(committedDocs.length, 2)

    // Remote updates resume flowing to the recovered observation.
    const remoteReceived = new Promise((resolve) => {
      const off = router.on(NATIVE_DOC_IPC_CHANNEL, (ev) => {
        if (
          ev.observationId === 'obs-busy' &&
          ev.event.kind === 'changes' &&
          ev.event.updates[0][0] === 88
        ) {
          off()
          resolve()
        }
      })
    })
    port2.postMessage({
      type: 'binary',
      kind: 'doc_remote_update',
      header: { streamKey: 'today-busy', workspaceId: 'ws-b' },
      payload: new Uint8Array([88]),
      streamId: 2,
      seqId: nextSeq++
    })
    await remoteReceived
    assert.ok(
      docEvents.some(
        (ev) =>
          ev.observationId === 'obs-busy' && ev.event.kind === 'snapshot' && ev.event.file[0] === 3
      )
    )
  } finally {
    offDoc()
    client.close('test_done')
  }
})

void test('E2EE recovery: renderer router routes all 19 recovery channels through lody-app-server with zero Main fallback', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  const seenCommands = []
  const fallbackInvocations = []
  const sampleEntryId = 'a'.repeat(64)

  port2.on('message', (ev) => {
    const msg = ev.data
    if (msg.type !== 'rpc-request' || msg.method !== METHOD_CLIENT_EXECUTE) return
    const cmd = msg.params.command
    assert.equal(cmd.domain, 'e2ee')
    seenCommands.push(cmd)

    let data = {}
    switch (cmd.action) {
      case 'desktop_recovery_replacement_plan':
        data = {
          hasVault: true,
          replacing: false,
          methods: { hasFile: true, hasPassword: false, hasPasskey: null },
          covered: [{ id: 'ws-rec-1', name: 'Alpha', status: { kind: 'verified', update: 1700 } }],
          uncovered: []
        }
        break
      case 'desktop_recent_account_security_events':
        data = [{ id: 'ev-1', kind: 'vault_replacement_finished', occurredAt: 1700 }]
        break
      case 'desktop_recovery_passkey_available':
        data = { available: true }
        break
      case 'desktop_recovery_passkey_default_label':
        data = { label: 'Mac · macOS 15.0' }
        break
      case 'desktop_create_recovery_vault':
        data = { outcome: 'created', vaultId: 'v-1' }
        break
      case 'desktop_save_recovery_vault_file':
        data = { outcome: 'saved', vaultId: 'v-1' }
        break
      case 'desktop_set_recovery_password':
        data = { outcome: 'updated' }
        break
      case 'desktop_remove_recovery_password':
        if (cmd.payload?.options?.password === 'trigger-last-method') {
          port2.postMessage({
            type: 'rpc-response',
            id: msg.id,
            error: { code: -32005, message: 'e2ee_recovery_last-method' }
          })
          return
        }
        data = { outcome: 'removed', pending: false }
        break
      case 'desktop_setup_workspace_recovery':
        data = { outcome: 'Committed', recoverable: true }
        break
      case 'desktop_setup_recovery_for_workspaces':
        data = {
          outcome: 'settled',
          results: [{ workspaceId: 'ws-rec-1', outcome: 'Committed', recoverable: true }]
        }
        break
      case 'desktop_list_recovery_passkeys':
        data = {
          outcome: 'listed',
          passkeys: [{ entryId: sampleEntryId, label: 'Mac' }],
          pending: []
        }
        break
      case 'desktop_add_recovery_passkey':
        data = { outcome: 'added', passkeys: 2 }
        break
      case 'desktop_remove_recovery_passkey':
        data = { outcome: 'removed', passkeys: [], pending: [] }
        break
      case 'desktop_begin_recovery_replacement':
        data = { outcome: 'begun', vaultId: 'v-2' }
        break
      case 'desktop_replace_recovery_vault':
      case 'desktop_continue_recovery_replacement':
      case 'desktop_abandon_recovery_replacement':
        data = { outcome: 'Committed' }
        break
      case 'desktop_inspect_recovery_file':
        data = { outcome: 'opened', vaultId: 'v-1', workspaces: 1 }
        break
      case 'desktop_restore_from_recovery_file':
        data = {
          outcome: 'restored',
          results: [{ workspaceId: 'ws-rec-1', name: 'Alpha', outcome: 'Committed' }]
        }
        break
      default:
        throw new Error(`unexpected recovery action ${cmd.action}`)
    }
    port2.postMessage({
      type: 'rpc-response',
      id: msg.id,
      result: { reply: { kind: 'json', schema_version: 1, data } }
    })
  })

  const docBridge = new AppServerDocBridgeAdapter({ client })
  const router = createAppServerIpcRouter({
    docBridge,
    fallbackIpc: {
      invoke: async (channel, ...args) => {
        fallbackInvocations.push({ channel, args })
        return { fallback: true }
      },
      on: () => () => {},
      send: () => {}
    },
    getCutoverState: () => ({
      enabled: true,
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: true }
    })
  })

  try {
    assert.equal((await router.invoke('e2ee.recoveryReplacementPlan')).hasVault, true)
    assert.equal((await router.invoke('e2ee.recentAccountSecurityEvents'))[0].id, 'ev-1')
    assert.equal(await router.invoke('e2ee.recoveryPasskeyAvailable'), true)
    assert.equal(await router.invoke('e2ee.recoveryPasskeyDefaultLabel'), 'Mac · macOS 15.0')
    assert.deepEqual(await router.invoke('e2ee.createRecoveryVault', { method: 'file' }), {
      outcome: 'created',
      vaultId: 'v-1'
    })
    assert.deepEqual(
      await router.invoke('e2ee.saveRecoveryVaultFile', 'password', { password: 'pw-1' }),
      { outcome: 'saved', vaultId: 'v-1' }
    )
    assert.deepEqual(
      await router.invoke('e2ee.setRecoveryPassword', { password: 'pw-2', method: 'file' }),
      { outcome: 'updated' }
    )
    await assert.rejects(
      () =>
        router.invoke('e2ee.removeRecoveryPassword', 'password', {
          password: 'trigger-last-method'
        }),
      (err) => err instanceof Error && err.message === 'e2ee_recovery_last-method'
    )
    assert.deepEqual(await router.invoke('e2ee.removeRecoveryPassword', 'file'), {
      outcome: 'removed',
      pending: false
    })
    assert.deepEqual(await router.invoke('e2ee.setupWorkspaceRecovery', 'ws-rec-1', 'file'), {
      outcome: 'Committed',
      recoverable: true
    })
    assert.deepEqual(await router.invoke('e2ee.setupRecoveryForWorkspaces', ['ws-rec-1'], 'file'), {
      outcome: 'settled',
      results: [{ workspaceId: 'ws-rec-1', outcome: 'Committed', recoverable: true }]
    })
    assert.equal((await router.invoke('e2ee.listRecoveryPasskeys', 'passkey')).outcome, 'listed')
    assert.equal(
      (await router.invoke('e2ee.addRecoveryPasskey', 'Spare Mac', 'passkey')).outcome,
      'added'
    )
    assert.equal(
      (await router.invoke('e2ee.removeRecoveryPasskey', sampleEntryId, 'passkey')).outcome,
      'removed'
    )
    assert.deepEqual(await router.invoke('e2ee.beginRecoveryReplacement'), {
      outcome: 'begun',
      vaultId: 'v-2'
    })
    assert.deepEqual(
      await router.invoke('e2ee.replaceRecoveryVault', { method: 'file', compromised: false }),
      { outcome: 'Committed' }
    )
    assert.deepEqual(
      await router.invoke('e2ee.continueRecoveryReplacement', {
        compromised: true,
        method: 'file'
      }),
      { outcome: 'Committed' }
    )
    assert.deepEqual(await router.invoke('e2ee.abandonRecoveryReplacement'), {
      outcome: 'Committed'
    })
    assert.deepEqual(await router.invoke('e2ee.inspectRecoveryFile'), {
      outcome: 'opened',
      vaultId: 'v-1',
      workspaces: 1
    })
    const progressEvents = []
    const stopProgress = router.on('e2ee.recoveryProgress', (ev) => progressEvents.push(ev))
    const restored = await router.invoke('e2ee.restoreFromRecoveryFile', 'file', undefined, 'op-1')
    stopProgress()
    assert.equal(restored.outcome, 'restored')
    assert.equal(progressEvents.length, 1)
    assert.equal(progressEvents[0].operationId, 'op-1')

    assert.deepEqual(fallbackInvocations, [])
    assert.equal(seenCommands.length, 20)
  } finally {
    client.close('test_done')
  }
})

void test('human-paced recovery actions survive past 30s renderer timeout while ordinary calls still time out at 30s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)

  const pending = new Map()
  port2.on('message', ({ data: msg }) => {
    if (msg.type !== 'rpc-request') return
    const action = msg.params?.command?.action
    pending.set(action, msg.id)
  })

  const docBridge = new AppServerDocBridgeAdapter({ client })
  const router = createAppServerIpcRouter({
    docBridge,
    fallbackIpc: {
      invoke: async () => {
        throw new Error('unexpected Main fallback')
      },
      on: () => () => {},
      send: () => {}
    },
    getCutoverState: () => ({
      enabled: true,
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: true }
    })
  })

  try {
    const createPromise = router.invoke('e2ee.createRecoveryVault', { method: 'file' })
    const restorePromise = router.invoke('e2ee.restoreFromRecoveryFile', 'password', {
      password: 'pw-1'
    })
    const addPasskeyPromise = router.invoke('e2ee.addRecoveryPasskey', 'MacBook', 'passkey')
    const replacePromise = router.invoke('e2ee.replaceRecoveryVault', { method: 'passkey' })
    const statusPromise = router.invoke('e2ee.status', 'ws-1')
    const passkeyAvailPromise = router.invoke('e2ee.recoveryPasskeyAvailable')

    await Promise.resolve()
    assert.ok(pending.has('desktop_create_recovery_vault'))
    assert.ok(pending.has('desktop_restore_from_recovery_file'))
    assert.ok(pending.has('desktop_add_recovery_passkey'))
    assert.ok(pending.has('desktop_replace_recovery_vault'))
    assert.ok(pending.has('desktop_status'))
    assert.ok(pending.has('desktop_recovery_passkey_available'))

    // Advance past the default 30s renderer timeout.
    t.mock.timers.tick(35_000)

    await assert.rejects(
      () => statusPromise,
      (err) => err instanceof Error && /timed out/i.test(err.message)
    )
    await assert.rejects(
      () => passkeyAvailPromise,
      (err) => err instanceof Error && /timed out/i.test(err.message)
    )

    // Reply after 35s: human-paced / multi-workspace recovery actions must still resolve.
    port2.postMessage({
      type: 'rpc-response',
      id: pending.get('desktop_create_recovery_vault'),
      result: {
        reply: { kind: 'json', schema_version: 1, data: { outcome: 'created', vaultId: 'v-late' } }
      }
    })
    port2.postMessage({
      type: 'rpc-response',
      id: pending.get('desktop_restore_from_recovery_file'),
      result: {
        reply: { kind: 'json', schema_version: 1, data: { outcome: 'restored', results: [] } }
      }
    })
    port2.postMessage({
      type: 'rpc-response',
      id: pending.get('desktop_add_recovery_passkey'),
      result: {
        reply: { kind: 'json', schema_version: 1, data: { outcome: 'added', passkeys: 2 } }
      }
    })
    port2.postMessage({
      type: 'rpc-response',
      id: pending.get('desktop_replace_recovery_vault'),
      result: {
        reply: { kind: 'json', schema_version: 1, data: { outcome: 'Committed' } }
      }
    })

    assert.deepEqual(await createPromise, { outcome: 'created', vaultId: 'v-late' })
    assert.deepEqual(await restorePromise, { outcome: 'restored', results: [] })
    assert.deepEqual(await addPasskeyPromise, { outcome: 'added', passkeys: 2 })
    assert.deepEqual(await replacePromise, { outcome: 'Committed' })
  } finally {
    client.close('test_done')
  }
})

void test('E2EE push listeners subscribed before bridge ready receive events and re-subscribe after port reissue', async () => {
  const client = new AppServerBridgeClient()
  const docBridge = new AppServerDocBridgeAdapter({ client })
  const fallbackOnCalls = []
  const router = createAppServerIpcRouter({
    docBridge,
    getCutoverState: () => ({
      enabled: true,
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: true }
    }),
    fallbackIpc: {
      async invoke() {
        return null
      },
      on(channel) {
        fallbackOnCalls.push(channel)
        return () => {}
      },
      send() {}
    }
  })

  // Subscribe BEFORE any port is attached (bridge is inactive).
  const accessLost = []
  const stop = router.on('e2ee.accessLost', (payload) => accessLost.push(payload))
  assert.deepEqual(
    fallbackOnCalls,
    [],
    'e2ee.accessLost must not fall back to Main IPC while e2eeRuntime cutover is enabled'
  )

  const attachAndCollectSubscribes = (connectionEpoch) => {
    const { port1, port2 } = createMockRendererPortPair()
    const subscribes = []
    port2.on('message', (ev) => {
      const msg = ev.data
      if (msg.type === 'rpc-request') {
        if (msg.method === METHOD_CLIENT_SUBSCRIBE_EVENTS) subscribes.push(msg)
        port2.postMessage({ type: 'rpc-response', id: msg.id, result: { ok: true } })
      }
    })
    client.attachPort(port1)
    port2.postMessage({
      type: 'ready',
      connectionEpoch,
      accountEpoch: 1,
      workspaceEpoch: 1
    })
    return { port2, subscribes }
  }

  try {
    // 1. Initial port attach -> must issue client/subscribe_events and deliver event.
    const first = attachAndCollectSubscribes(1)
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(first.subscribes.length, 1, 'initial ready must send client/subscribe_events')
    first.port2.postMessage({
      type: 'rpc-notification',
      method: 'client/event',
      params: {
        seq: 1,
        timestampMs: 1000,
        kind: { category: 'e2ee', kind: 'pin_rejected', workspace_id: 'ws-1', reason: 'revoked:1' }
      }
    })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(accessLost.length, 1)
    assert.equal(accessLost[0].workspaceId, 'ws-1')

    // 2. Port reissue / reconnect -> must re-issue client/subscribe_events and keep delivering.
    const second = attachAndCollectSubscribes(2)
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(
      second.subscribes.length,
      1,
      'reconnect ready must re-send client/subscribe_events'
    )
    second.port2.postMessage({
      type: 'rpc-notification',
      method: 'client/event',
      params: {
        seq: 2,
        timestampMs: 1001,
        kind: {
          category: 'e2ee',
          kind: 'pin_rejected',
          workspace_id: 'ws-2',
          reason: 'pending_wipe:1'
        }
      }
    })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(accessLost.length, 2)
    assert.equal(accessLost[1].workspaceId, 'ws-2')
  } finally {
    stop()
    client.close('test_done')
  }
})
