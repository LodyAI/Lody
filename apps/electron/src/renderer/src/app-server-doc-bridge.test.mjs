import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  JSONRPC_ERROR_CODES,
  METHOD_ATTACHMENT_CANCEL,
  METHOD_ATTACHMENT_STAGE,
  METHOD_CLIENT_EXECUTE,
  METHOD_DOC_CLOSE,
  METHOD_DOC_OPEN,
  METHOD_INPUT_SUBMIT,
  METHOD_SCOPE_INVALIDATED,
  METHOD_TURN_STOP,
  METHOD_VIEW_READ,
  METHOD_VIEW_WATCH,
  METHOD_WATCH_CLOSE,
  METHOD_WORKSPACE_ATTACH,
  METHOD_WORKSPACE_DETACH,
  METHOD_WORKSPACE_SELECT,
  WINDOW_CONNECTION_LOST
} from '@lody/shared/app-server-wire'
import { AppServerBridgeClient } from './app-server-bridge-client.ts'
import {
  E2EE_BRIDGE_ALLOWED_METHODS,
  createAppServerIpcRouter,
  createCanonicalWorkspaceClientRegistry,
  initRendererAppServerBridge,
  isLocalCanonicalWorkspaceId
} from './app-server-doc-bridge.ts'

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createMockRendererPortPair() {
  const port1 = {
    onmessage: null,
    onmessageerror: null,
    started: false,
    closed: false,
    postMessage(msg) {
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
    postMessage(msg) {
      queueMicrotask(() => {
        if (!port1.closed) port1.onmessage?.({ data: msg })
      })
    },
    start() {},
    close() {
      this.closed = true
    }
  })
  return { port1, port2 }
}

function announceReady(port, connectionEpoch = 1) {
  port.postMessage({ type: 'ready', connectionEpoch, accountEpoch: 0, workspaceEpoch: 0 })
}

async function flushMicrotasks(turns = 4) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

function createRouterHarness(options = {}) {
  const client = new AppServerBridgeClient()
  const { port1, port2 } = createMockRendererPortPair()
  client.attachPort(port1)
  if (options.ready !== false) announceReady(port2)

  const seenCommands = []
  const fallbackCalls = []
  const fallbackListeners = new Map()

  const attachServer = (targetPort) => {
    targetPort.on('message', ({ data }) => {
      if (!data || data.type !== 'rpc-request') return
      if (data.method === 'client/unsubscribe-events') {
        targetPort.postMessage({
          type: 'rpc-response',
          id: data.id,
          result: { unsubscribed: true }
        })
        return
      }
      if (data.method !== METHOD_CLIENT_EXECUTE) return
      const cmd = data.params.command
      seenCommands.push(cmd)
      const outcome = options.handleCommand?.(cmd, data.id) ?? {
        data: { echo: cmd.action }
      }
      if (outcome === 'defer') return
      if ('error' in outcome) {
        targetPort.postMessage({ type: 'rpc-response', id: data.id, error: outcome.error })
        return
      }
      targetPort.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: { reply: { kind: 'json', schema_version: 1, data: outcome.data } }
      })
    })
  }
  attachServer(port2)

  const fallbackIpc = {
    async invoke(channel, ...args) {
      if (options.handleFallback) return await options.handleFallback(channel, ...args)
      fallbackCalls.push({ channel, args })
      return { via: 'fallback', channel }
    },
    on(channel, listener) {
      fallbackListeners.set(channel, listener)
      return () => fallbackListeners.delete(channel)
    },
    send() {}
  }

  const router = createAppServerIpcRouter({ client, fallbackIpc })

  return {
    client,
    port2,
    router,
    seenCommands,
    fallbackCalls,
    fallbackListeners,
    reissuePort(connectionEpoch) {
      const next = createMockRendererPortPair()
      attachServer(next.port2)
      client.attachPort(next.port1)
      announceReady(next.port2, connectionEpoch)
      return next.port2
    },
    close() {
      client.close('test_done')
    }
  }
}

void test('initRendererAppServerBridge stays idle when cutover switch is disabled', async () => {
  let acquireCalled = false
  const session = await initRendererAppServerBridge({
    async invoke(channel) {
      return channel === 'app.getAppServerCutoverSwitch' ? { enabled: false } : null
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

void test('E2EE_BRIDGE_ALLOWED_METHODS matches preload ipc-invoke-policy e2ee allowlist with explicit diffs', () => {
  const policySource = readFileSync(
    new URL('../../preload/ipc-invoke-policy.ts', import.meta.url),
    'utf8'
  )
  const block = /if \(group === 'e2ee'\)[\s\S]*?new Set\(\[([\s\S]*?)\]\)/.exec(policySource)
  assert.ok(block, 'expected e2ee allowlist in preload/ipc-invoke-policy.ts')
  const preloadE2eeMethods = new Set([...block[1].matchAll(/'([^']+)'/g)].map((match) => match[1]))

  // Channels intentionally kept on Electron Main rather than routed to lody-app-server.
  const expectedPreloadOnly = new Set([
    // Account-level desktop shell state stays on Electron Main.
    'account',
    // Legacy Electron Main personal-join IPCs (superseded on app-server by account pairing).
    'personalPairingOffer',
    'pendingPersonalJoin',
    'preparePersonalJoin',
    'inspectPersonalJoin',
    'approvePersonalJoin',
    'claimPersonalJoin',
    'cancelPersonalJoin',
    // Local Electron Main cached-state diagnostic probe.
    'inspectCachedState',
    // Stream GC is disabled when metadataMode === 'external'.
    'contentStreamGcToken'
  ])

  // Channels routed only to lody-app-server in Rust mode (no preload IPC channel).
  const expectedBridgeOnly = new Set([
    // Private sessions require the Rust host and are never exposed through Electron Main IPC.
    'privateSession'
  ])

  const actualPreloadOnly = [...preloadE2eeMethods]
    .filter((method) => !E2EE_BRIDGE_ALLOWED_METHODS.has(method))
    .sort()
  const actualBridgeOnly = [...E2EE_BRIDGE_ALLOWED_METHODS]
    .filter((method) => !preloadE2eeMethods.has(method))
    .sort()

  assert.deepEqual(
    actualPreloadOnly,
    [...expectedPreloadOnly].sort(),
    'new e2ee preload IPC channel must be routed in E2EE_METHOD_ROUTES or explicitly classified here'
  )
  assert.deepEqual(
    actualBridgeOnly,
    [...expectedBridgeOnly].sort(),
    'new e2ee bridge-only method must be explicitly classified here'
  )
})

void test('routes table-driven e2ee actions to lody-app-server with exact payloads, error mapping, and zero Main fallback', async () => {
  const sampleHint = {
    workspaceId: 'ws-pair-1',
    name: 'Encrypted Vault',
    genesisHash: 'a'.repeat(64)
  }
  const sampleKey = 'b'.repeat(64)
  const sampleEntryId = 'a'.repeat(64)
  const offer = { workspaceId: 'ws-m', token: 'f'.repeat(64) }
  const anchor = { checkpointPosition: 3, checkpointHash: 'a'.repeat(64) }
  const member = '1'.repeat(32)
  const session = '2'.repeat(32)
  const change = { kind: 'machine', sharedWithTeam: true }
  const fakeIntent = 'A'.repeat(227)
  const dispatchInput = { sessionId: 'sess-1', userTurnId: 'turn-1' }
  const featureInput = { requestId: '44'.repeat(16), request: { method: 'machine/ping' } }

  const responses = {
    desktop_upgrade_halt: { upgradeRequiredAt: 7 },
    desktop_accept_feature_rpc_response: { response: { ok: true, result: { pong: true } } },
    desktop_sign_permission_response: { e2eeIntent: fakeIntent },
    desktop_sign_schedule_declaration: { e2eeIntent: fakeIntent },
    desktop_recovery_passkey_available: { available: true },
    desktop_recovery_passkey_default_label: { label: 'Mac · macOS 15.0' },
    desktop_restore_from_recovery_file: {
      outcome: 'restored',
      results: [{ workspaceId: 'ws-rec-1', name: 'Alpha', outcome: 'Committed' }]
    }
  }

  const prevWindow = globalThis.window
  globalThis.window = {
    __LODY_PLATFORM__: { machineName: 'Studio-Mac', os: 'darwin', osVersion: '15.4.1' }
  }
  globalThis.__LODY_CLOUD_ENDPOINTS__ = {
    VITE_CONVEX_DEPLOY_URL: 'https://deploy.example.test',
    VITE_SERVER_URL: 'https://site.example.test'
  }

  const harness = createRouterHarness({
    handleCommand(cmd) {
      if (cmd.workspace_id === 'ws-missing') {
        return { error: { code: -32004, message: 'not_found: e2ee_missing-binding' } }
      }
      if (cmd.workspace_id === 'ws-e2ee-pending') {
        return { error: { code: -32005, message: 'e2ee_key-pending' } }
      }
      if (
        cmd.action === 'desktop_inspect_account_pairing' &&
        cmd.payload?.pairingString === 'OLD'
      ) {
        return { error: { code: -32000, message: 'e2ee_pairing-expired' } }
      }
      if (cmd.action === 'desktop_prepare_member_join' && cmd.payload?.linkSecret === 'dup') {
        return { error: { code: -32000, message: 'e2eeMembers:submit refused (already_member)' } }
      }
      if (cmd.action === 'desktop_remove_recovery_password' && cmd.payload?.method === 'last') {
        return { error: { code: -32005, message: 'e2ee_recovery_last-method' } }
      }
      if (cmd.action === 'desktop_seal') {
        assert.equal(typeof cmd.payload.plaintextB64, 'string')
        assert.equal(typeof cmd.payload.additionalDataB64, 'string')
        return {
          data: {
            headerB64: Buffer.from([3]).toString('base64'),
            sealedB64: Buffer.from('sealed-frame-bytes').toString('base64')
          }
        }
      }
      if (cmd.action === 'desktop_open_content') {
        return { data: { plaintextB64: Buffer.from('opened-plaintext-bytes').toString('base64') } }
      }
      return { data: responses[cmd.action] ?? { echo: cmd.action } }
    }
  })

  // [method, args, expectedAction, expectedWorkspaceId, expectedPayload?, expectedResult?]
  const cases = [
    // Lifecycle & ledger
    [
      'prepareCreation',
      [{ accountId: 'acct-1', requestId: 'req-1' }],
      'desktop_prepare_creation',
      '__account__',
      { accountId: 'acct-1', requestId: 'req-1' }
    ],
    [
      'recordCreated',
      [{ workspaceId: 'ws-1', genesisHash: 'a'.repeat(64) }],
      'desktop_record_created',
      'ws-1',
      { workspaceId: 'ws-1', genesisHash: 'a'.repeat(64) },
      undefined
    ],
    [
      'open',
      ['ws-1', { cursor: 1 }, 'acct-1', 'lease-1'],
      'desktop_open',
      'ws-1',
      { observed: { cursor: 1 }, expectedAccountId: 'acct-1', readerOwner: 'lease-1' }
    ],
    ['status', ['ws-1'], 'desktop_status', 'ws-1', {}],
    [
      'refresh',
      ['ws-1', { keyMode: 'receive' }],
      'desktop_refresh',
      'ws-1',
      { keyMode: 'receive' }
    ],
    [
      'readIdentity',
      [{ workspaceId: 'ws-1', accountId: 'acct-1' }],
      'desktop_read_identity',
      'ws-1',
      { workspaceId: 'ws-1', accountId: 'acct-1' }
    ],
    ['upgradeHalt', ['ws-1'], 'desktop_upgrade_halt', 'ws-1', {}, 7],
    [
      'ingestLedgerRecords',
      ['ws-1', { startIndex: 0 }],
      'desktop_ingest_ledger_records',
      'ws-1',
      { page: { startIndex: 0 } }
    ],
    ['ledgerView', ['ws-1'], 'desktop_ledger_view', 'ws-1', {}],
    [
      'resetIdentity',
      [{ workspaceId: 'ws-1', expectedAccountId: 'acct-1' }],
      'desktop_reset_identity',
      'ws-1',
      { workspaceId: 'ws-1', expectedAccountId: 'acct-1' }
    ],

    // Content streams & signed RPC
    [
      'contentStreamsToken',
      ['ws-2', 'old-tok', true],
      'desktop_content_streams_token',
      'ws-2',
      { rejectedToken: 'old-tok', rpcOnly: true }
    ],
    [
      'privateSession',
      ['ws-2', { op: 'role', session: 'ps1_test' }],
      'desktop_private',
      'ws-2',
      { op: 'role', session: 'ps1_test' }
    ],
    [
      'prepareDispatch',
      ['ws-2', 'm-1', dispatchInput],
      'desktop_prepare_dispatch',
      'ws-2',
      { targetMachineId: 'm-1', input: dispatchInput }
    ],
    [
      'acceptDispatchResponse',
      ['ws-2', 'm-1', dispatchInput, 'fe'.repeat(8)],
      'desktop_accept_dispatch_response',
      'ws-2',
      { targetMachineId: 'm-1', input: dispatchInput, frameHex: 'fe'.repeat(8) }
    ],
    [
      'prepareFeatureRpc',
      ['ws-2', featureInput],
      'desktop_prepare_feature_rpc',
      'ws-2',
      { input: featureInput }
    ],
    [
      'acceptFeatureRpcResponse',
      ['ws-2', featureInput, 'de'.repeat(8)],
      'desktop_accept_feature_rpc_response',
      'ws-2',
      { input: featureInput, frameHex: 'de'.repeat(8) },
      { ok: true, result: { pong: true } }
    ],
    [
      'signPermissionResponse',
      ['ws-2', { requestId: 'perm-1' }],
      'desktop_sign_permission_response',
      'ws-2',
      { input: { requestId: 'perm-1' } },
      fakeIntent
    ],
    [
      'signScheduleDeclaration',
      ['ws-2', { definition: { id: 's-1' } }, 'manual-1'],
      'desktop_sign_schedule_declaration',
      'ws-2',
      { document: { definition: { id: 's-1' } }, manualRunKey: 'manual-1' },
      fakeIntent
    ],
    [
      'signForkClaimResolution',
      ['ws-2', { conflictPosition: 1 }],
      'desktop_sign_fork_claim_resolution',
      'ws-2',
      { input: { conflictPosition: 1 } }
    ],
    ['prepareLocalAgent', ['ws-2'], 'desktop_prepare_local_agent', 'ws-2', {}],

    // Account pairing & device management
    [
      'requestAccountPairing',
      [{ workspaceId: 'ws-pair-1' }, [sampleHint]],
      'desktop_request_account_pairing',
      '__account__',
      { workspaceId: 'ws-pair-1', deviceName: 'Studio-Mac · macOS 15.4.1', hints: [sampleHint] }
    ],
    [
      'accountPairingRequest',
      [[sampleHint]],
      'desktop_account_pairing_request',
      '__account__',
      { hints: [sampleHint] }
    ],
    [
      'cancelAccountPairing',
      [{ expectedLookupId: '11'.repeat(16) }],
      'desktop_cancel_account_pairing',
      '__account__',
      { expectedLookupId: '11'.repeat(16) },
      undefined
    ],
    ['accountPairingCode', [], 'desktop_account_pairing_code', '__account__', {}],
    [
      'inspectAccountPairing',
      ['AAAA-BBBB', [sampleHint]],
      'desktop_inspect_account_pairing',
      '__account__',
      { pairingString: 'AAAA-BBBB', hints: [sampleHint] }
    ],
    [
      'approveAccountPairing',
      [{ requestId: 'req-1' }, [sampleHint]],
      'desktop_approve_account_pairing',
      '__account__',
      { requestId: 'req-1', hints: [sampleHint] }
    ],
    [
      'declineAccountPairing',
      [{ requestId: 'req-1' }, [sampleHint]],
      'desktop_decline_account_pairing',
      '__account__',
      { requestId: 'req-1', hints: [sampleHint] },
      undefined
    ],
    ['managementState', ['ws-pair-1'], 'desktop_management_state', 'ws-pair-1', {}],
    ['updateKeys', ['ws-pair-1'], 'desktop_update_keys', 'ws-pair-1', {}, undefined],
    [
      'revokeDevice',
      ['ws-pair-1', sampleKey, { confirmedRecoveryOnly: true }],
      'desktop_revoke_device',
      'ws-pair-1',
      { signingPublicKey: sampleKey, confirmedRecoveryOnly: true },
      undefined
    ],
    [
      'revokeDeviceAndRotate',
      ['ws-pair-1', sampleKey],
      'desktop_revoke_device_and_rotate',
      'ws-pair-1',
      { signingPublicKey: sampleKey },
      undefined
    ],

    // Member management
    [
      'createMemberInvitation',
      [{ workspaceId: 'ws-m', mode: 'email', email: 'bob@example.test' }],
      'desktop_create_member_invitation',
      'ws-m',
      { mode: 'email', email: 'bob@example.test' }
    ],
    [
      'revokeMemberInvitation',
      ['ws-m', 'tok'],
      'desktop_revoke_member_invitation',
      'ws-m',
      { token: 'tok' }
    ],
    [
      'prepareMemberJoin',
      [offer, { linkSecret: 'secret' }],
      'desktop_prepare_member_join',
      'ws-m',
      { offer, linkSecret: 'secret' }
    ],
    [
      'claimMemberJoin',
      ['ws-m', 'req', anchor],
      'desktop_claim_member_join',
      'ws-m',
      { requestId: 'req', recoveryAnchor: anchor }
    ],
    ['pendingMemberJoin', ['ws-m'], 'desktop_pending_member_join', 'ws-m', {}],
    [
      'cancelPendingMemberJoin',
      ['ws-m', 'req'],
      'desktop_cancel_pending_member_join',
      'ws-m',
      { expectedRequestId: 'req' }
    ],
    ['memberJoinRequests', ['ws-m'], 'desktop_member_join_requests', 'ws-m', {}],
    [
      'approveMemberJoin',
      ['ws-m', 'req', 'explicit'],
      'desktop_approve_member_join',
      'ws-m',
      { requestId: 'req', mode: 'explicit' }
    ],
    [
      'rejectMemberJoin',
      ['ws-m', 'req'],
      'desktop_reject_member_join',
      'ws-m',
      { requestId: 'req' }
    ],
    ['memberKeyDeliveries', ['ws-m'], 'desktop_member_key_deliveries', 'ws-m', {}],
    [
      'retryMemberKeyDelivery',
      ['ws-m', 'req'],
      'desktop_retry_member_key_delivery',
      'ws-m',
      { requestId: 'req' }
    ],
    [
      'removeMember',
      ['ws-m', member],
      'desktop_remove_member',
      'ws-m',
      { membershipId: member },
      undefined
    ],
    [
      'setMemberRole',
      ['ws-m', member, 'admin'],
      'desktop_set_member_role',
      'ws-m',
      { membershipId: member, role: 'admin' },
      undefined
    ],
    [
      'transferOwnership',
      ['ws-m', member],
      'desktop_transfer_ownership',
      'ws-m',
      { membershipId: member },
      undefined
    ],

    // Machine sharing & remote pairing
    [
      'readMachineSharing',
      ['ws-s', 'machine-1'],
      'desktop_read_machine_sharing',
      'ws-s',
      { machineId: 'machine-1' }
    ],
    [
      'updateMachineSharing',
      ['ws-s', 'machine-1', 'gen', 'req', change],
      'desktop_update_machine_sharing',
      'ws-s',
      { machineId: 'machine-1', generation: 'gen', requestId: 'req', change }
    ],
    [
      'beginRemoteMachinePairing',
      ['ws-s'],
      'desktop_begin_remote_machine_pairing',
      'ws-s',
      { deploymentUrl: 'https://deploy.example.test', ingressUrl: 'https://site.example.test' }
    ],
    [
      'inspectRemoteMachinePairing',
      ['ws-s', session],
      'desktop_inspect_remote_machine_pairing',
      'ws-s',
      { pairingSessionId: session }
    ],
    [
      'approveRemoteMachinePairing',
      ['ws-s', session, 'summary'],
      'desktop_approve_remote_machine_pairing',
      'ws-s',
      { pairingSessionId: session, summary: 'summary' }
    ],
    [
      'cancelRemoteMachinePairing',
      ['ws-s', session],
      'desktop_cancel_remote_machine_pairing',
      'ws-s',
      { pairingSessionId: session }
    ],

    // Recovery & security events
    [
      'recentAccountSecurityEvents',
      [],
      'desktop_recent_account_security_events',
      '__account__',
      {}
    ],
    ['recoveryReplacementPlan', [], 'desktop_recovery_replacement_plan', '__account__', {}],
    ['recoveryPasskeyAvailable', [], 'desktop_recovery_passkey_available', '__account__', {}, true],
    [
      'recoveryPasskeyDefaultLabel',
      [],
      'desktop_recovery_passkey_default_label',
      '__account__',
      {},
      'Mac · macOS 15.0'
    ],
    [
      'createRecoveryVault',
      [{ method: 'file' }],
      'desktop_create_recovery_vault',
      '__account__',
      { method: 'file' }
    ],
    [
      'saveRecoveryVaultFile',
      ['password', { password: 'pw-1' }],
      'desktop_save_recovery_vault_file',
      '__account__',
      { method: 'password', options: { password: 'pw-1' } }
    ],
    [
      'setRecoveryPassword',
      [{ password: 'pw-2', method: 'file' }],
      'desktop_set_recovery_password',
      '__account__',
      { password: 'pw-2', method: 'file' }
    ],
    [
      'removeRecoveryPassword',
      ['file'],
      'desktop_remove_recovery_password',
      '__account__',
      { method: 'file' }
    ],
    [
      'setupWorkspaceRecovery',
      ['ws-rec-1', 'file'],
      'desktop_setup_workspace_recovery',
      'ws-rec-1',
      { method: 'file' }
    ],
    [
      'setupRecoveryForWorkspaces',
      [['ws-rec-1'], 'file'],
      'desktop_setup_recovery_for_workspaces',
      '__account__',
      { workspaceIds: ['ws-rec-1'], method: 'file' }
    ],
    [
      'listRecoveryPasskeys',
      ['passkey'],
      'desktop_list_recovery_passkeys',
      '__account__',
      { method: 'passkey' }
    ],
    [
      'addRecoveryPasskey',
      ['Spare Mac', 'passkey'],
      'desktop_add_recovery_passkey',
      '__account__',
      { label: 'Spare Mac', method: 'passkey' }
    ],
    [
      'removeRecoveryPasskey',
      [sampleEntryId, 'passkey'],
      'desktop_remove_recovery_passkey',
      '__account__',
      { entryId: sampleEntryId, method: 'passkey' }
    ],
    ['beginRecoveryReplacement', [], 'desktop_begin_recovery_replacement', '__account__', {}],
    [
      'replaceRecoveryVault',
      [{ method: 'file', compromised: false }],
      'desktop_replace_recovery_vault',
      '__account__',
      { method: 'file', compromised: false }
    ],
    [
      'continueRecoveryReplacement',
      [{ compromised: true, method: 'file' }],
      'desktop_continue_recovery_replacement',
      '__account__',
      { compromised: true, method: 'file' }
    ],
    ['abandonRecoveryReplacement', [], 'desktop_abandon_recovery_replacement', '__account__', {}],
    ['inspectRecoveryFile', [], 'desktop_inspect_recovery_file', '__account__', {}]
  ]

  try {
    for (const [method, args, action, workspaceId, payload, expected] of cases) {
      const result = await harness.router.invoke(`e2ee.${method}`, ...args)
      const want =
        expected === undefined && cases.find((c) => c[0] === method).length >= 6
          ? undefined
          : (expected ?? { echo: action })
      assert.deepEqual(result, want, method)
      const cmd = harness.seenCommands.at(-1)
      assert.equal(cmd.domain, 'e2ee', method)
      assert.equal(cmd.action, action, method)
      assert.equal(cmd.workspace_id, workspaceId, method)
      assert.deepEqual(JSON.parse(JSON.stringify(cmd.payload)), payload, method)
    }

    // Recovery restore emits progress events.
    const progressEvents = []
    const stopProgress = harness.router.on('e2ee.recoveryProgress', (ev) => progressEvents.push(ev))
    const restored = await harness.router.invoke(
      'e2ee.restoreFromRecoveryFile',
      'file',
      undefined,
      'op-1'
    )
    stopProgress()
    assert.equal(restored.outcome, 'restored')
    assert.deepEqual(progressEvents, [
      {
        operationId: 'op-1',
        result: { workspaceId: 'ws-rec-1', name: 'Alpha', outcome: 'Committed' }
      }
    ])

    // Content crypto base64 round-trip.
    const sealed = await harness.router.invoke('e2ee.seal', 'ws-2', {
      epoch: 0,
      room: { kind: 'doc', docId: 'today-1' },
      context: { kind: 'update_batch' },
      plaintext: new Uint8Array([1, 2, 3]),
      additionalData: new Uint8Array([4, 5])
    })
    assert.deepEqual([...sealed.header], [3])
    assert.equal(Buffer.from(sealed.sealed).toString('utf8'), 'sealed-frame-bytes')

    const opened = await harness.router.invoke('e2ee.openContent', 'ws-2', {
      room: { kind: 'doc', docId: 'today-1' },
      context: { kind: 'update_batch' },
      sealed: new Uint8Array([9, 8, 7]),
      header: new Uint8Array([3]),
      additionalData: new Uint8Array([4, 5])
    })
    assert.equal(Buffer.from(opened).toString('utf8'), 'opened-plaintext-bytes')

    // Error code mapping invariants.
    await assert.rejects(
      () => harness.router.invoke('e2ee.open', 'ws-missing', undefined, 'acct-1'),
      (err) =>
        err instanceof Error &&
        err.message === 'e2ee_missing-binding' &&
        err.code === 'missing-binding'
    )
    const keyPendingRegex =
      /^(?:Error invoking remote method 'e2ee[.:]openContent': Error: )?e2ee_key-pending$/
    await assert.rejects(
      () =>
        harness.router.invoke('e2ee.openContent', 'ws-e2ee-pending', {
          room: { kind: 'doc', docId: 'today-1' },
          context: { kind: 'update_batch' },
          sealed: new Uint8Array([9]),
          header: new Uint8Array([3]),
          additionalData: new Uint8Array([4])
        }),
      (err) => err instanceof Error && keyPendingRegex.test(err.message)
    )
    await assert.rejects(
      () => harness.router.invoke('e2ee.inspectAccountPairing', 'OLD', [sampleHint]),
      (err) =>
        err instanceof Error &&
        err.message === 'e2ee_pairing-expired' &&
        err.code === 'pairing-expired'
    )
    await assert.rejects(
      () => harness.router.invoke('e2ee.prepareMemberJoin', offer, { linkSecret: 'dup' }),
      (err) => err instanceof Error && err.message === 'already_member'
    )
    await assert.rejects(
      () => harness.router.invoke('e2ee.removeRecoveryPassword', 'last'),
      (err) => err instanceof Error && err.message === 'e2ee_recovery_last-method'
    )
    await assert.rejects(
      () => harness.router.invoke('e2ee.setupWorkspaceRecovery', ''),
      (err) => err instanceof Error && err.message === 'e2ee_recovery_invalid-input'
    )

    // iroh stubs never touch Main IPC.
    assert.equal(await harness.router.invoke('e2ee.irohReady', 'ws-1', 'm-1'), false)
    assert.equal(await harness.router.invoke('e2ee.irohPath', 'ws-1', 'm-1'), 'none')
    await assert.rejects(
      () => harness.router.invoke('e2ee.irohCall', 'ws-1', 'm-1', {}, 1000),
      /e2ee_iroh_unavailable/
    )

    // Router flags and nativeWorkspaceMeta forwarding.
    assert.equal(harness.router.privateSessions, true)
    assert.equal(harness.router.ownerRemovalRotatesKey, true)
    assert.equal(harness.router.nativeWorkspaceMeta, true)
    assert.equal(harness.router.appServerStreams, true)
    await harness.router.invoke('nativeWorkspaceMeta.observeEphemeral', {
      workspaceId: 'ws-1',
      observationId: 'obs-1',
      channel: 'presence'
    })
    const lastCmd = harness.seenCommands.at(-1)
    assert.deepEqual(lastCmd, {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      action: 'observeEphemeral',
      schema_version: 1,
      payload: { workspaceId: 'ws-1', observationId: 'obs-1', channel: 'presence' }
    })

    assert.deepEqual(harness.fallbackCalls, [], 'Main IPC fallback must never be invoked')
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
    delete globalThis.__LODY_CLOUD_ENDPOINTS__
    harness.close()
  }
})

void test('resetIdentity and resetLocalAgent attach expectedAccountId from auth.getLoginState and refresh cli state', async () => {
  const fallbackChannels = []
  const harness = createRouterHarness({
    handleFallback: async (channel) => {
      fallbackChannels.push(channel)
      if (channel === 'auth.getLoginState') {
        return { phase: 'authenticated', session: { user: { id: 'acct-from-login-state' } } }
      }
      if (channel === 'cli.getState') return { phase: 'running' }
      throw new Error(`unexpected fallback ${channel}`)
    }
  })

  try {
    await harness.router.invoke('e2ee.resetIdentity', { resetId: 'r-1', confirm: true })
    assert.equal(harness.seenCommands[0].action, 'desktop_reset_identity')
    assert.equal(harness.seenCommands[0].workspace_id, '__account__')
    assert.equal(harness.seenCommands[0].payload.expectedAccountId, 'acct-from-login-state')

    await harness.router.invoke('e2ee.admitLocalAgent', 'ws-2', '55'.repeat(16))
    assert.equal(harness.seenCommands[1].action, 'desktop_admit_local_agent')

    await harness.router.invoke('e2ee.resetLocalAgent', {
      workspaceId: 'ws-2',
      resetId: 'r-2',
      confirm: true
    })
    assert.equal(harness.seenCommands[2].action, 'desktop_reset_local_agent')
    assert.equal(harness.seenCommands[2].workspace_id, 'ws-2')
    assert.equal(harness.seenCommands[2].payload.expectedAccountId, 'acct-from-login-state')
    assert.deepEqual(fallbackChannels, [
      'auth.getLoginState',
      'cli.getState',
      'auth.getLoginState',
      'cli.getState'
    ])
  } finally {
    harness.close()
  }
})

void test('desktop_close calls forgetWorkspace so closed workspaces are not reopened on reconnect', async () => {
  const reopened = createDeferred()
  let keepOpens = 0
  const harness = createRouterHarness({
    handleCommand(cmd) {
      if (cmd.domain === 'e2ee' && cmd.action === 'desktop_open') {
        if (cmd.workspace_id === 'ws-keep') {
          keepOpens += 1
          if (keepOpens === 2) {
            reopened.resolve()
          }
        }
        return {
          data: {
            ok: true,
            readerOwner: cmd.workspace_id === 'ws-closed' ? 'lease-1' : 'lease-keep'
          }
        }
      }
      return { data: { ok: true } }
    }
  })

  try {
    await harness.router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-closed' })
    await harness.router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-keep' })
    await harness.router.invoke('e2ee.open', 'ws-closed', undefined, 'acct-1')
    await harness.router.invoke('e2ee.open', 'ws-keep', undefined, 'acct-1')

    harness.seenCommands.length = 0
    await harness.router.invoke('e2ee.close', 'ws-closed', 'acct-1', 'lease-1')
    assert.equal(harness.seenCommands[0].action, 'desktop_close')
    assert.equal(harness.seenCommands[0].workspace_id, 'ws-closed')

    // Reconnect: only ws-keep may be reopened; ws-closed was forgotten by desktop_close.
    harness.seenCommands.length = 0
    harness.reissuePort(2)
    await reopened.promise
    await flushMicrotasks()

    const reopenedOpens = harness.seenCommands
      .filter((cmd) => cmd.domain === 'e2ee' && cmd.action === 'desktop_open')
      .map((cmd) => cmd.workspace_id)
    assert.deepEqual(reopenedOpens, ['ws-keep'])
  } finally {
    harness.close()
  }
})

void test('human-paced recovery actions survive past 30s renderer timeout while ordinary calls still time out at 30s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = new Map()
  const harness = createRouterHarness({
    handleCommand(cmd, id) {
      pending.set(cmd.action, id)
      return 'defer'
    }
  })

  try {
    const createPromise = harness.router.invoke('e2ee.createRecoveryVault', { method: 'file' })
    const restorePromise = harness.router.invoke('e2ee.restoreFromRecoveryFile', 'password', {
      password: 'pw-1'
    })
    const addPasskeyPromise = harness.router.invoke('e2ee.addRecoveryPasskey', 'MacBook', 'passkey')
    const replacePromise = harness.router.invoke('e2ee.replaceRecoveryVault', { method: 'passkey' })
    const statusPromise = harness.router.invoke('e2ee.status', 'ws-1')
    const passkeyAvailPromise = harness.router.invoke('e2ee.recoveryPasskeyAvailable')

    await flushMicrotasks()
    assert.ok(pending.has('desktop_create_recovery_vault'))
    assert.ok(pending.has('desktop_restore_from_recovery_file'))
    assert.ok(pending.has('desktop_add_recovery_passkey'))
    assert.ok(pending.has('desktop_replace_recovery_vault'))
    assert.ok(pending.has('desktop_status'))
    assert.ok(pending.has('desktop_recovery_passkey_available'))

    t.mock.timers.tick(35_000)

    await assert.rejects(
      () => statusPromise,
      (err) => err instanceof Error && /timed out/i.test(err.message)
    )
    await assert.rejects(
      () => passkeyAvailPromise,
      (err) => err instanceof Error && /timed out/i.test(err.message)
    )

    const reply = (action, data) =>
      harness.port2.postMessage({
        type: 'rpc-response',
        id: pending.get(action),
        result: { reply: { kind: 'json', schema_version: 1, data } }
      })

    reply('desktop_create_recovery_vault', { outcome: 'created', vaultId: 'v-late' })
    reply('desktop_restore_from_recovery_file', { outcome: 'restored', results: [] })
    reply('desktop_add_recovery_passkey', { outcome: 'added', passkeys: 2 })
    reply('desktop_replace_recovery_vault', { outcome: 'Committed' })

    assert.deepEqual(await createPromise, { outcome: 'created', vaultId: 'v-late' })
    assert.deepEqual(await restorePromise, { outcome: 'restored', results: [] })
    assert.deepEqual(await addPasskeyPromise, { outcome: 'added', passkeys: 2 })
    assert.deepEqual(await replacePromise, { outcome: 'Committed' })
  } finally {
    harness.close()
  }
})

void test('desktop-workspace/event e2ee pushes translate to accessLost and sealingHeld before ready and across port reissue', async () => {
  const client = new AppServerBridgeClient()
  const fallbackOnCalls = []
  const router = createAppServerIpcRouter({
    client,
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

  const firstLost = createDeferred()
  const secondLost = createDeferred()
  const heldEvents = []
  const accessLost = []
  const stopLost = router.on('e2ee.accessLost', (payload) => {
    accessLost.push(payload)
    if (accessLost.length === 1) firstLost.resolve()
    if (accessLost.length === 2) secondLost.resolve()
  })
  const stopHeld = router.on('e2ee.sealingHeld', (payload) => heldEvents.push(payload))
  assert.deepEqual(fallbackOnCalls, [])

  const attach = (connectionEpoch) => {
    const { port1, port2 } = createMockRendererPortPair()
    client.attachPort(port1)
    announceReady(port2, connectionEpoch)
    return port2
  }

  try {
    const first = attach(1)
    first.postMessage({
      type: 'rpc-notification',
      method: 'desktop-workspace/event',
      params: { channel: 'e2ee', payload: { kind: 'sealingHeld', workspaceId: 'ws-1', held: true } }
    })
    first.postMessage({
      type: 'rpc-notification',
      method: 'desktop-workspace/event',
      params: {
        channel: 'e2ee',
        payload: { kind: 'sealingHeld', workspaceId: 'ws-1', held: false }
      }
    })
    first.postMessage({
      type: 'rpc-notification',
      method: 'desktop-workspace/event',
      params: { channel: 'e2ee', payload: { kind: 'accessLost', workspaceId: 'ws-1' } }
    })
    await firstLost.promise
    assert.deepEqual(heldEvents, [
      { workspaceId: 'ws-1', held: true },
      { workspaceId: 'ws-1', held: false }
    ])
    assert.deepEqual(accessLost, [{ workspaceId: 'ws-1' }])

    // Port reissue / reconnect continues delivering without re-subscribe RPC.
    const second = attach(2)
    second.postMessage({
      type: 'rpc-notification',
      method: 'desktop-workspace/event',
      params: { channel: 'e2ee', payload: { kind: 'accessLost', workspaceId: 'ws-2' } }
    })
    await secondLost.promise
    assert.deepEqual(accessLost, [{ workspaceId: 'ws-1' }, { workspaceId: 'ws-2' }])
  } finally {
    stopLost()
    stopHeld()
    client.close('test_done')
  }
})

void test('e2ee.open without caller readerOwner persists server-assigned readerOwner across bridge reconnect', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)
  announceReady(port2)

  const openPayloads = []
  let nextMint = 1
  port2.on('message', ({ data }) => {
    if (data.type !== 'rpc-request') return
    const cmd = data.params?.command
    if (cmd?.domain === 'e2ee' && cmd.action === 'desktop_open') {
      openPayloads.push(cmd.payload)
      const assigned = cmd.payload?.readerOwner ?? `server-owner-${nextMint++}`
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: { reply: { kind: 'json', schema_version: 1, data: { readerOwner: assigned } } }
      })
      return
    }
    port2.postMessage({
      type: 'rpc-response',
      id: data.id,
      result: { reply: { kind: 'json', schema_version: 1, data: { ok: true } } }
    })
  })

  const router = createAppServerIpcRouter({
    client,
    fallbackIpc: {
      invoke: async () => assert.fail('must not fall back to Main'),
      on: () => () => {},
      send() {}
    }
  })

  const opened = await router.invoke('e2ee.open', 'ws-reader-1', { length: 1 }, 'acct-1')
  assert.deepEqual(opened, { readerOwner: 'server-owner-1' })
  await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-reader-1' })

  port2.postMessage({ type: 'ready', connectionEpoch: 2, accountEpoch: 0, workspaceEpoch: 0 })
  await new Promise((r) => setTimeout(r, 20))

  assert.equal(openPayloads.length, 2)
  assert.equal(openPayloads[0].readerOwner, undefined)
  assert.equal(openPayloads[1].readerOwner, 'server-owner-1')
  assert.equal(openPayloads[1].expectedAccountId, 'acct-1')
  client.close('test_done')
})

void test('PR1 P1-3: closing one E2EE reader in a window preserves sibling reader leases across bridge reconnect', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)
  announceReady(port2)

  const openPayloads = []
  const closePayloads = []
  let nextMint = 1
  port2.on('message', ({ data }) => {
    if (data.type !== 'rpc-request') return
    const cmd = data.params?.command
    if (cmd?.domain === 'e2ee' && cmd.action === 'desktop_open') {
      openPayloads.push(cmd.payload)
      const assigned = cmd.payload?.readerOwner ?? `reader-${nextMint++}`
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: { reply: { kind: 'json', schema_version: 1, data: { readerOwner: assigned } } }
      })
      return
    }
    if (cmd?.domain === 'e2ee' && cmd.action === 'desktop_close') {
      closePayloads.push(cmd.payload)
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: { reply: { kind: 'json', schema_version: 1, data: { closed: true } } }
      })
      return
    }
    port2.postMessage({
      type: 'rpc-response',
      id: data.id,
      result: { reply: { kind: 'json', schema_version: 1, data: { ok: true } } }
    })
  })

  const router = createAppServerIpcRouter({
    client,
    fallbackIpc: {
      invoke: async () => assert.fail('must not fall back to Main'),
      on: () => () => {},
      send() {}
    }
  })

  const openedA = await router.invoke('e2ee.open', 'ws-multi-reader', { length: 1 }, 'acct-1')
  assert.deepEqual(openedA, { readerOwner: 'reader-1' })
  await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-multi-reader' })
  const openedB = await router.invoke(
    'e2ee.open',
    'ws-multi-reader',
    { length: 1 },
    'acct-1',
    'settings-reader-b'
  )
  assert.deepEqual(openedB, { readerOwner: 'settings-reader-b' })

  await router.invoke('e2ee.close', 'ws-multi-reader', 'acct-1', 'settings-reader-b')
  assert.equal(closePayloads.length, 1)
  assert.equal(closePayloads[0].readerOwner, 'settings-reader-b')

  port2.postMessage({ type: 'ready', connectionEpoch: 2, accountEpoch: 0, workspaceEpoch: 0 })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(openPayloads.length, 3)
  assert.equal(openPayloads[2].readerOwner, 'reader-1')

  await router.invoke('e2ee.close', 'ws-multi-reader', 'acct-1', 'reader-1')
  port2.postMessage({ type: 'ready', connectionEpoch: 3, accountEpoch: 0, workspaceEpoch: 0 })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(openPayloads.length, 3)
  client.close('test_done')
})

void test('PR1 round-2 P1-2: close while disconnected skips reopen and close during in-flight reopen sends compensating desktop_close', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)
  announceReady(port2)

  const events = []
  let holdNextReopen = null
  port2.on('message', ({ data }) => {
    if (data.type !== 'rpc-request') return
    const cmd = data.params?.command
    if (cmd?.domain === 'e2ee' && cmd.action === 'desktop_open') {
      events.push({ action: 'open', owner: cmd.payload?.readerOwner })
      const respond = () =>
        port2.postMessage({
          type: 'rpc-response',
          id: data.id,
          result: {
            reply: {
              kind: 'json',
              schema_version: 1,
              data: { readerOwner: cmd.payload?.readerOwner }
            }
          }
        })
      if (holdNextReopen && cmd.payload?.readerOwner === holdNextReopen.owner) {
        const release = holdNextReopen
        holdNextReopen = null
        release.started()
        release.done.then(respond)
        return
      }
      respond()
      return
    }
    if (cmd?.domain === 'e2ee' && cmd.action === 'desktop_close') {
      events.push({ action: 'close', owner: cmd.payload?.readerOwner })
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: { reply: { kind: 'json', schema_version: 1, data: { closed: true } } }
      })
      return
    }
    port2.postMessage({
      type: 'rpc-response',
      id: data.id,
      result: { reply: { kind: 'json', schema_version: 1, data: { ok: true } } }
    })
  })

  const router = createAppServerIpcRouter({
    client,
    fallbackIpc: {
      invoke: async () => assert.fail('must not fall back to Main'),
      on: () => () => {},
      send() {}
    }
  })

  await router.invoke('e2ee.open', 'ws-race', { length: 1 }, 'acct-1', 'reader-a')
  await router.invoke('nativeWorkspaceMeta.available', { workspaceId: 'ws-race' })
  await router.invoke('e2ee.open', 'ws-race', { length: 1 }, 'acct-1', 'reader-b')
  events.length = 0

  port2.postMessage({ type: 'fence-updated', accountEpoch: 1, workspaceEpoch: 1 })
  await new Promise((r) => setTimeout(r, 10))
  const closeBPromise = router.invoke('e2ee.close', 'ws-race', 'acct-1', 'reader-b')
  await new Promise((r) => setTimeout(r, 10))
  port2.postMessage({ type: 'ready', connectionEpoch: 2, accountEpoch: 1, workspaceEpoch: 1 })
  await closeBPromise
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(
    events.filter((e) => e.action === 'open'),
    [{ action: 'open', owner: 'reader-a' }]
  )
  assert.deepEqual(
    events.filter((e) => e.action === 'close'),
    [{ action: 'close', owner: 'reader-b' }]
  )

  events.length = 0
  let markStarted
  let releaseOpen
  const openStarted = new Promise((r) => {
    markStarted = r
  })
  const openDone = new Promise((r) => {
    releaseOpen = r
  })
  holdNextReopen = { owner: 'reader-a', started: markStarted, done: openDone }
  port2.postMessage({ type: 'ready', connectionEpoch: 3, accountEpoch: 1, workspaceEpoch: 1 })
  await openStarted
  await router.invoke('e2ee.close', 'ws-race', 'acct-1', 'reader-a')
  releaseOpen()
  await new Promise((r) => setTimeout(r, 20))

  const closesForA = events.filter((e) => e.action === 'close' && e.owner === 'reader-a')
  assert.equal(closesForA.length, 2, `expected compensating close, got ${JSON.stringify(events)}`)

  events.length = 0
  port2.postMessage({ type: 'ready', connectionEpoch: 4, accountEpoch: 1, workspaceEpoch: 1 })
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(events, [])
  client.close('test_done')
})

function createMockCanonicalWasmModule() {
  let nextId = 1
  let freedCount = 0
  const createdScopes = []
  return {
    getFreedCount: () => freedCount,
    createdScopes,
    createClient(scopeId) {
      createdScopes.push(scopeId)
      const pending = new Map()
      let closed = false
      const allocId = () => {
        const id = nextId
        nextId += 1
        return id
      }
      return {
        watch(json) {
          const id = allocId()
          pending.set(id, 'watch')
          return JSON.stringify({ id, method: 'view/watch', params: JSON.parse(json) })
        },
        read(json) {
          const id = allocId()
          pending.set(id, 'read')
          return JSON.stringify({ id, method: METHOD_VIEW_READ, params: JSON.parse(json) })
        },
        submit(json) {
          const id = allocId()
          pending.set(id, 'submit')
          return JSON.stringify({ id, method: 'input/submit', params: JSON.parse(json) })
        },
        lookup(json) {
          const id = allocId()
          pending.set(id, 'lookup')
          return JSON.stringify({ id, method: METHOD_VIEW_READ, params: JSON.parse(json) })
        },
        stop(json) {
          const id = allocId()
          pending.set(id, 'stop')
          return JSON.stringify({ id, method: 'turn/stop', params: JSON.parse(json) })
        },
        finish(id, json) {
          pending.delete(id)
          return JSON.stringify(JSON.parse(json).result)
        },
        receive(json) {
          const reply = JSON.parse(json)
          pending.delete(reply.id)
          if (reply.result?.scopeId !== scopeId) throw 'unauthorized'
          return JSON.stringify(reply.result.page)
        },
        notice(json) {
          const notice = JSON.parse(json)
          if (notice.method === METHOD_SCOPE_INVALIDATED) {
            return JSON.stringify({ invalidated: notice.params?.scopeId === scopeId })
          }
          return JSON.stringify({})
        },
        close() {},
        fail(id) {
          pending.delete(id)
        },
        free() {
          if (!closed) {
            closed = true
            freedCount += 1
          }
        }
      }
    }
  }
}

void test('createCanonicalWorkspaceClientRegistry lazily attaches per workspace, shares clients across sessions, detaches cleanly, and isolates scopes', async () => {
  const client = new AppServerBridgeClient()
  const { port1, port2 } = createMockRendererPortPair()
  client.attachPort(port1)
  announceReady(port2)

  const attachCalls = []
  const detachCalls = []
  const readCalls = []
  const scopeByWorkspace = new Map()
  let nextScopeId = 10

  port2.on('message', ({ data }) => {
    if (!data || data.type !== 'rpc-request') return
    if (data.method === METHOD_WORKSPACE_ATTACH) {
      const { workspaceId } = data.params
      attachCalls.push(workspaceId)
      const scopeId = nextScopeId
      nextScopeId += 1
      scopeByWorkspace.set(workspaceId, scopeId)
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          scopeId,
          workspaceId,
          machineId: 'machine-1',
          userId: 'user-1',
          capabilities: {
            history: true,
            inputSubmit: true,
            inputReceipt: true,
            turnStop: true
          }
        }
      })
      return
    }
    if (data.method === METHOD_WORKSPACE_DETACH) {
      detachCalls.push(data.params.scopeId)
      port2.postMessage({ type: 'rpc-response', id: data.id, result: { detached: true } })
      return
    }
    if (data.method === METHOD_VIEW_READ) {
      const { query } = data.params
      readCalls.push(query)
      const scopeId = scopeByWorkspace.get(query.workspaceId)
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          scopeId,
          page: {
            revision: 1,
            items: [
              {
                id: `row-${query.workspaceId}-${query.sessionId}`,
                version: 1,
                body: 'ok',
                detail: { kind: 'unavailable' }
              }
            ],
            before: null,
            after: null,
            consistency: 'live',
            coverage: 'complete',
            sync: 'local'
          }
        }
      })
    }
  })

  const wasm = createMockCanonicalWasmModule()
  const registry = createCanonicalWorkspaceClientRegistry({ client, wasm })

  const ws1Sess1 = registry.createHistoryTransport('ws-1', 'sess-1')
  const ws1Sess2 = registry.createHistoryTransport('ws-1', 'sess-2')
  const ws2Sess1 = registry.createHistoryTransport('ws-2', 'sess-1')

  // No eager attach before the first history call.
  assert.deepEqual(attachCalls, [])

  // Concurrent reads from two sessions in ws-1 share a single workspace/attach.
  const [p1, p2] = await Promise.all([
    ws1Sess1.readHistoryPage({
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      projection: 'turns',
      at: 'tail',
      rows: 20,
      bytes: 65_536
    }),
    ws1Sess2.readHistoryPage({
      workspaceId: 'ws-1',
      sessionId: 'sess-2',
      projection: 'turns',
      at: 'tail',
      rows: 20,
      bytes: 65_536
    })
  ])
  assert.equal(p1.items[0].id, 'row-ws-1-sess-1')
  assert.equal(p2.items[0].id, 'row-ws-1-sess-2')
  assert.deepEqual(attachCalls, ['ws-1'])

  // Cross-workspace calls on a bound transport are rejected without touching ws-2.
  await assert.rejects(
    () =>
      ws1Sess1.readHistoryPage({
        workspaceId: 'ws-2',
        sessionId: 'sess-1',
        projection: 'turns',
        at: 'tail',
        rows: 20,
        bytes: 65_536
      }),
    /canonical_workspace_scope_mismatch:ws-2:ws-1/
  )
  assert.deepEqual(attachCalls, ['ws-1'])

  // Separate workspace attaches its own isolated client and scopeId.
  const p3 = await ws2Sess1.readHistoryPage({
    workspaceId: 'ws-2',
    sessionId: 'sess-1',
    projection: 'turns',
    at: 'tail',
    rows: 20,
    bytes: 65_536
  })
  assert.equal(p3.items[0].id, 'row-ws-2-sess-1')
  assert.deepEqual(attachCalls, ['ws-1', 'ws-2'])
  assert.deepEqual(wasm.createdScopes, [10, 11])

  // forgetWorkspace('ws-1') detaches only scopeId 10 and leaves ws-2 attached.
  registry.forgetWorkspace('ws-1')
  await flushMicrotasks(8)
  assert.deepEqual(detachCalls, [10])
  assert.equal(wasm.getFreedCount(), 1)

  const ws2Client = await registry.getClient('ws-2')
  assert.equal(ws2Client.isAttached(), true)

  // Re-reading ws-1 after forget attaches a fresh scope.
  await ws1Sess1.readHistoryPage({
    workspaceId: 'ws-1',
    sessionId: 'sess-1',
    projection: 'turns',
    at: 'tail',
    rows: 20,
    bytes: 65_536
  })
  assert.deepEqual(attachCalls, ['ws-1', 'ws-2', 'ws-1'])

  // dispose() detaches all remaining workspaces and closes the provider.
  registry.dispose()
  await flushMicrotasks(8)
  assert.deepEqual(detachCalls, [10, 11, 12])
  assert.equal(wasm.getFreedCount(), 3)
  assert.equal(registry.provider.createHistoryTransport('ws-1', 'sess-1'), null)
  await assert.rejects(() => registry.getClient('ws-1'), /canonical_workspace_registry_disposed/)
  assert.equal(readCalls.length, 4)

  client.close('test_done')
})

void test('initRendererAppServerBridge exposes canonicalProvider only when canonicalWasm is supplied and detaches on dispose', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const detachCalls = []
  port2.on('message', ({ data }) => {
    if (!data || data.type !== 'rpc-request') return
    if (data.method === METHOD_WORKSPACE_ATTACH) {
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          scopeId: 77,
          workspaceId: data.params.workspaceId,
          machineId: 'machine-1',
          userId: 'user-1',
          capabilities: {
            history: true,
            inputSubmit: true,
            inputReceipt: true,
            turnStop: true
          }
        }
      })
      return
    }
    if (data.method === METHOD_WORKSPACE_DETACH) {
      detachCalls.push(data.params.scopeId)
      port2.postMessage({ type: 'rpc-response', id: data.id, result: { detached: true } })
      return
    }
    if (data.method === METHOD_VIEW_READ) {
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          scopeId: 77,
          page: {
            revision: 1,
            items: [],
            before: null,
            after: null,
            consistency: 'live',
            coverage: 'complete',
            sync: 'local'
          }
        }
      })
    }
  })

  const ipc = {
    async invoke(channel) {
      return channel === 'app.getAppServerCutoverSwitch'
        ? { enabled: true, cloudCanonicalEnabled: true }
        : null
    },
    on: () => () => {},
    send: () => {},
    acquireBridgePort(nonce) {
      port1.postMessage({ type: 'init', nonce })
      queueMicrotask(() => {
        globalThis.dispatchEvent?.(new Event('message'))
      })
      queueMicrotask(() => {
        announceReady(port2)
      })
    }
  }

  // Without canonicalWasm, canonicalProvider is null.
  const withoutWasm = await initRendererAppServerBridge({
    ...ipc,
    acquireBridgePort: () => {}
  })
  assert.ok(withoutWasm)
  assert.equal(withoutWasm.canonicalProvider, null)
  withoutWasm.dispose()

  // With canonicalWasm, canonicalProvider attaches lazily and detaches on session.dispose().
  const wasm = createMockCanonicalWasmModule()
  const session = await initRendererAppServerBridge(
    {
      ...ipc,
      acquireBridgePort: () => {}
    },
    { canonicalWasm: wasm, enableCanonicalHistory: true }
  )
  assert.ok(session)
  assert.ok(session.canonicalProvider)
  session.client.attachPort(port1)
  announceReady(port2)

  const transport = session.canonicalProvider.createHistoryTransport('ws-bridge', 'sess-1')
  assert.ok(transport)
  await transport.readHistoryPage({
    workspaceId: 'ws-bridge',
    sessionId: 'sess-1',
    projection: 'turns',
    at: 'tail',
    rows: 10,
    bytes: 65_536
  })
  assert.deepEqual(wasm.createdScopes, [77])

  session.dispose()
  await flushMicrotasks(8)
  assert.deepEqual(detachCalls, [77])
})

void test('createAppServerIpcRouter forgets canonical workspace scope when last e2ee lease closes', async () => {
  const client = new AppServerBridgeClient()
  const { port1, port2 } = createMockRendererPortPair()
  client.attachPort(port1)
  announceReady(port2)

  const detachCalls = []
  port2.on('message', ({ data }) => {
    if (!data || data.type !== 'rpc-request') return
    if (data.method === METHOD_CLIENT_EXECUTE) {
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: { reply: { kind: 'json', schema_version: 1, data: { ok: true } } }
      })
      return
    }
    if (data.method === METHOD_WORKSPACE_ATTACH) {
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          scopeId: 88,
          workspaceId: data.params.workspaceId,
          machineId: 'machine-1',
          userId: 'user-1',
          capabilities: {
            history: true,
            inputSubmit: true,
            inputReceipt: true,
            turnStop: true
          }
        }
      })
      return
    }
    if (data.method === METHOD_WORKSPACE_DETACH) {
      detachCalls.push(data.params.scopeId)
      port2.postMessage({ type: 'rpc-response', id: data.id, result: { detached: true } })
    }
  })

  const wasm = createMockCanonicalWasmModule()
  const canonicalRegistry = createCanonicalWorkspaceClientRegistry({ client, wasm })
  const router = createAppServerIpcRouter({
    client,
    fallbackIpc: {
      invoke: async () => assert.fail('must not fall back to Main'),
      on: () => () => {},
      send() {}
    },
    canonicalRegistry
  })

  await router.invoke('e2ee.open', 'ws-close', { length: 1 }, 'acct-1', 'reader-a')
  await canonicalRegistry.getClient('ws-close')
  assert.deepEqual(wasm.createdScopes, [88])

  await router.invoke('e2ee.close', 'ws-close', 'acct-1', 'reader-a')
  await flushMicrotasks(8)
  assert.deepEqual(detachCalls, [88])
  client.close('test_done')
})

void test('initRendererAppServerBridge skips loadCanonicalWasm when cutover disabled and loads once when enabled', async () => {
  let loadCalls = 0
  const wasm = createMockCanonicalWasmModule()
  const loadCanonicalWasm = async () => {
    loadCalls += 1
    return wasm
  }

  const disabledSession = await initRendererAppServerBridge(
    {
      async invoke(channel) {
        return channel === 'app.getAppServerCutoverSwitch' ? { enabled: false } : null
      },
      on: () => () => {},
      send: () => {},
      acquireBridgePort() {}
    },
    { loadCanonicalWasm }
  )
  assert.equal(disabledSession, null)
  assert.equal(loadCalls, 0)

  const { port1, port2 } = createMockRendererPortPair()
  const seen = []
  port2.on('message', ({ data }) => {
    if (!data || data.type !== 'rpc-request') return
    seen.push({ method: data.method, params: data.params, control: data.control })
    if (data.method === METHOD_WORKSPACE_ATTACH) {
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          scopeId: 91,
          workspaceId: data.params.workspaceId,
          machineId: 'm-91',
          userId: 'u-91',
          capabilities: {
            history: true,
            inputSubmit: true,
            inputReceipt: true,
            turnStop: true
          }
        }
      })
    } else if (data.method === METHOD_INPUT_SUBMIT) {
      port2.postMessage({ type: 'rpc-response', id: data.id, result: 'accepted' })
    } else if (data.method === METHOD_VIEW_READ) {
      if (data.params?.query?.kind === 'session') {
        const sid = data.params.query.sessionId
        port2.postMessage({
          type: 'rpc-response',
          id: data.id,
          result: {
            scopeId: 91,
            page: {
              revision: 1,
              before: null,
              after: null,
              items: [
                {
                  id: sid,
                  version: 1,
                  body: 'S',
                  detail: {
                    kind: 'session',
                    machineId: 'm-91',
                    updatedAt: 1,
                    createdAt: 1,
                    status: 'idle',
                    archived: false,
                    isPinned: false,
                    unread: false,
                    readOnly: false
                  }
                }
              ]
            }
          }
        })
      } else {
        port2.postMessage({ type: 'rpc-response', id: data.id, result: 'savedInOrder' })
      }
    } else if (data.method === METHOD_TURN_STOP) {
      port2.postMessage({ type: 'rpc-response', id: data.id, result: 'applied' })
    } else if (data.method === METHOD_ATTACHMENT_STAGE) {
      port2.postMessage({ type: 'rpc-response', id: data.id, result: { ready: true } })
    } else if (data.method === METHOD_ATTACHMENT_CANCEL) {
      port2.postMessage({ type: 'rpc-response', id: data.id, result: true })
    } else if (data.method === METHOD_WORKSPACE_DETACH) {
      port2.postMessage({ type: 'rpc-response', id: data.id, result: {} })
    }
  })

  const enabledSession = await initRendererAppServerBridge(
    {
      async invoke(channel) {
        return channel === 'app.getAppServerCutoverSwitch'
          ? { enabled: true, cloudCanonicalEnabled: true }
          : null
      },
      on: () => () => {},
      send: () => {},
      acquireBridgePort() {}
    },
    { loadCanonicalWasm }
  )
  assert.ok(enabledSession)
  assert.ok(enabledSession.canonicalProvider)
  assert.equal(loadCalls, 1)
  enabledSession.client.attachPort(port1)
  announceReady(port2)

  const input = enabledSession.canonicalProvider.createInputTransport?.('ws-input')
  assert.ok(input)

  await input.stageAttachments({
    sessionId: 'sess-91',
    inputId: 'inp-91',
    text: 'hi',
    mode: 'steer',
    expectedTurnId: 'turn-run',
    attachments: [
      {
        kind: 'image',
        fileName: 'shot.png',
        mimeType: 'image/png',
        sizeBytes: 3,
        bytes: new Uint8Array([1, 2, 3])
      }
    ]
  })
  assert.equal(
    await input.submit({
      sessionId: 'sess-91',
      inputId: 'inp-91',
      text: 'hi',
      mode: 'steer',
      expectedTurnId: 'turn-run',
      attachments: [
        {
          kind: 'image',
          fileName: 'shot.png',
          mimeType: 'image/png',
          sizeBytes: 3
        }
      ]
    }),
    'accepted'
  )
  assert.equal(await input.lookupReceipt('sess-91', 'inp-91'), 'savedInOrder')
  assert.equal(await input.stopTurn('sess-91', 'turn-run'), 'applied')
  assert.equal(await input.cancelAttachmentStaging('sess-91', 'inp-91'), true)

  const submitMsg = seen.find((m) => m.method === METHOD_INPUT_SUBMIT)
  assert.deepEqual(submitMsg?.params.target, {
    workspaceId: 'ws-input',
    sessionId: 'sess-91',
    machineId: 'm-91'
  })
  assert.equal(submitMsg?.params.mode, 'steer')
  assert.equal(submitMsg?.params.expectedTurnId, 'turn-run')
  const stopMsg = seen.find((m) => m.method === METHOD_TURN_STOP)
  assert.equal(stopMsg?.control, true)
  const cancelMsg = seen.find((m) => m.method === METHOD_ATTACHMENT_CANCEL)
  assert.equal(cancelMsg?.control, true)

  enabledSession.dispose()
  await flushMicrotasks(8)
})

void test('initRendererAppServerBridge fails closed when requireCanonicalWasm is true and bundle is missing', async () => {
  await assert.rejects(
    () =>
      initRendererAppServerBridge(
        {
          async invoke(channel) {
            return channel === 'app.getAppServerCutoverSwitch' ? { enabled: true } : null
          },
          on: () => () => {},
          send: () => {},
          acquireBridgePort() {}
        },
        {
          requireCanonicalWasm: true,
          loadCanonicalWasm: async (opts) => {
            assert.equal(opts?.required, true)
            throw new Error('canonical_wasm_bundle_missing')
          }
        }
      ),
    /canonical_wasm_bundle_missing/
  )
})

void test('initRendererAppServerBridge exposes canonicalCloudTransport, routes workspace/select, and fails closed on dispose', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const selectCalls = []
  let deferSelect = false
  const deferredSelect = createDeferred()

  port2.on('message', ({ data }) => {
    if (!data || data.type !== 'rpc-request') return
    if (data.method === METHOD_WORKSPACE_SELECT) {
      selectCalls.push(data.params)
      if (deferSelect) {
        void deferredSelect.promise.then(() => {
          port2.postMessage({
            type: 'rpc-response',
            id: data.id,
            result: {
              workspaceId: data.params.workspaceId,
              selected: true,
              accessState: 'authorized',
              encrypted: true
            }
          })
        })
        return
      }
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          workspaceId: data.params.workspaceId,
          selected: true,
          accessState: 'authorized',
          encrypted: true
        }
      })
    }
  })

  const session = await initRendererAppServerBridge({
    async invoke(channel) {
      return channel === 'app.getAppServerCutoverSwitch' ? { enabled: true } : null
    },
    on: () => () => {},
    send: () => {},
    acquireBridgePort() {}
  })
  assert.ok(session)
  assert.equal(session.canonicalProvider, null)
  assert.ok(session.canonicalCloudTransport)
  assert.ok(session.canonicalDocTransport)

  const docCalls = []
  port2.on('message', ({ data }) => {
    if (!data || data.type !== 'rpc-request') return
    if (data.method === METHOD_DOC_OPEN) {
      docCalls.push({ method: data.method, params: data.params })
      port2.postMessage({ type: 'rpc-response', id: data.id, result: { handle: 'doc-h-1' } })
    } else if (data.method === METHOD_DOC_CLOSE) {
      docCalls.push({ method: data.method, params: data.params })
      port2.postMessage({ type: 'rpc-response', id: data.id, result: null })
    }
  })

  session.client.attachPort(port1)
  announceReady(port2)

  const openedDoc = await session.canonicalDocTransport.open({
    workspaceId: 'lw_doc_1',
    binding: 'dailyOutline',
    date: '2026-12-31'
  })
  assert.deepEqual(openedDoc, { handle: 'doc-h-1' })
  await session.canonicalDocTransport.close({ workspaceId: 'lw_doc_1', handle: 'doc-h-1' })
  assert.deepEqual(docCalls, [
    {
      method: METHOD_DOC_OPEN,
      params: { workspaceId: 'lw_doc_1', binding: 'dailyOutline', date: '2026-12-31' }
    },
    {
      method: METHOD_DOC_CLOSE,
      params: { workspaceId: 'lw_doc_1', handle: 'doc-h-1' }
    }
  ])

  const selected = await session.canonicalCloudTransport.workspaceSelect({
    workspaceId: 'ws-cloud-1'
  })
  assert.deepEqual(selected, {
    workspaceId: 'ws-cloud-1',
    selected: true,
    accessState: 'authorized',
    encrypted: true
  })
  assert.deepEqual(selectCalls, [{ workspaceId: 'ws-cloud-1' }])

  // In-flight request fails closed if session.dispose() is called before reply resolves.
  deferSelect = true
  const inFlight = session.canonicalCloudTransport.workspaceSelect({
    workspaceId: 'ws-cloud-inflight'
  })
  await flushMicrotasks(4)
  session.dispose()
  deferredSelect.resolve()
  await assert.rejects(
    () => inFlight,
    (err) => err && err.code === 'closed'
  )

  // Subsequent calls after dispose fail closed without touching the bridge.
  const callsBeforePostDispose = selectCalls.length
  await assert.rejects(
    () => session.canonicalCloudTransport.workspaceSelect({ workspaceId: 'ws-cloud-after' }),
    (err) => err && err.code === 'closed'
  )
  assert.equal(selectCalls.length, callsBeforePostDispose)
  await assert.rejects(
    () =>
      session.canonicalDocTransport.open({
        workspaceId: 'lw_doc_after',
        binding: 'dailyOutline',
        date: '2026-12-31'
      }),
    (err) => err && err.code === 'closed'
  )
})

void test('createCanonicalWorkspaceClientRegistry honors supportsWorkspace gate for local vs cloud workspaces', () => {
  const client = new AppServerBridgeClient()
  const wasm = createMockCanonicalWasmModule()
  const registry = createCanonicalWorkspaceClientRegistry({
    client,
    wasm,
    supportsWorkspace: isLocalCanonicalWorkspaceId
  })

  assert.equal(isLocalCanonicalWorkspaceId('local'), true)
  assert.equal(isLocalCanonicalWorkspaceId('lw_abc123'), true)
  assert.equal(isLocalCanonicalWorkspaceId('jx7cloudorg'), false)

  assert.ok(registry.provider.createHistoryTransport('lw_abc123', 'sess-1'))
  assert.ok(registry.provider.createInputTransport('local'))
  assert.ok(registry.provider.createNavigationTransport('lw_abc123'))
  assert.ok(registry.provider.createWorkspaceDataTransport('lw_abc123'))
  assert.ok(registry.provider.createWorkspaceCommandTransport('lw_abc123'))

  assert.equal(registry.provider.createHistoryTransport('jx7cloudorg', 'sess-1'), null)
  assert.equal(registry.provider.createInputTransport('jx7cloudorg'), null)
  assert.equal(registry.provider.createNavigationTransport('jx7cloudorg'), null)
  assert.equal(registry.provider.createWorkspaceDataTransport('jx7cloudorg'), null)
  assert.equal(registry.provider.createWorkspaceCommandTransport('jx7cloudorg'), null)

  registry.dispose()
  client.close('test_done')
})

void test('initRendererAppServerBridge derives default supportsWorkspace from localCanonicalEnabled and cloudCanonicalEnabled', async () => {
  const wasm = createMockCanonicalWasmModule()
  const runCase = async (cutover) => {
    const session = await initRendererAppServerBridge(
      {
        async invoke(channel) {
          return channel === 'app.getAppServerCutoverSwitch' ? cutover : null
        },
        on: () => () => {},
        send: () => {},
        acquireBridgePort() {}
      },
      { canonicalWasm: wasm }
    )
    assert.ok(session?.canonicalProvider)
    const result = {
      localHist: Boolean(session.canonicalProvider.createHistoryTransport('lw_local_1', 's1')),
      cloudHist: Boolean(session.canonicalProvider.createHistoryTransport('jx7cloudorg', 's1')),
      localInputDirectOnly:
        session.canonicalProvider.createInputTransport('lw_local_1')?.cloudDirectOnly ?? null,
      cloudInputDirectOnly:
        session.canonicalProvider.createInputTransport('jx7cloudorg')?.cloudDirectOnly ?? null
    }
    session.dispose()
    await flushMicrotasks(4)
    return result
  }

  // Local Desktop: local workspaces enabled (full canonical), cloud blocked.
  assert.deepEqual(
    await runCase({ enabled: true, localCanonicalEnabled: true, cloudCanonicalEnabled: false }),
    {
      localHist: true,
      cloudHist: false,
      localInputDirectOnly: false,
      cloudInputDirectOnly: null
    }
  )

  // Cloud Desktop in default ~/.lody: both local and cloud stay closed.
  assert.deepEqual(
    await runCase({ enabled: true, localCanonicalEnabled: false, cloudCanonicalEnabled: false }),
    {
      localHist: false,
      cloudHist: false,
      localInputDirectOnly: null,
      cloudInputDirectOnly: null
    }
  )

  // Cloud Desktop in isolated LODY_DATA_DIR: plaintext cloud enabled (cloudDirectOnly: true), lw_* stays off.
  assert.deepEqual(
    await runCase({ enabled: true, localCanonicalEnabled: false, cloudCanonicalEnabled: true }),
    {
      localHist: false,
      cloudHist: true,
      localInputDirectOnly: null,
      cloudInputDirectOnly: true
    }
  )
})

void test('cloud createInputTransport routes commands to session remote machineId instead of local attach machineId', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const seenTargets = []
  let sessionMetaMachineId = 'm-remote-b'
  port2.on('message', ({ data }) => {
    if (!data || data.type !== 'rpc-request') return
    if (data.method === METHOD_WORKSPACE_ATTACH) {
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          scopeId: 77,
          workspaceId: data.params.workspaceId,
          machineId: 'm-local-desktop',
          userId: 'u-cloud',
          capabilities: {
            history: true,
            inputSubmit: true,
            inputReceipt: true,
            turnStop: true
          }
        }
      })
    } else if (data.method === METHOD_VIEW_READ && data.params?.query?.kind === 'session') {
      const sid = data.params.query.sessionId
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          scopeId: 77,
          page: {
            revision: 1,
            before: null,
            after: null,
            items: sessionMetaMachineId
              ? [
                  {
                    id: sid,
                    version: 1,
                    body: 'Remote Session',
                    detail: {
                      kind: 'session',
                      machineId: sessionMetaMachineId,
                      updatedAt: 1,
                      createdAt: 1,
                      status: 'idle',
                      archived: false,
                      isPinned: false,
                      unread: false,
                      readOnly: false
                    }
                  }
                ]
              : []
          }
        }
      })
    } else if (data.method === METHOD_INPUT_SUBMIT) {
      seenTargets.push({ op: 'submit', target: data.params.target })
      port2.postMessage({ type: 'rpc-response', id: data.id, result: 'accepted' })
    } else if (data.method === METHOD_VIEW_READ) {
      seenTargets.push({ op: 'receipt', target: data.params.target ?? data.params.query?.target })
      port2.postMessage({ type: 'rpc-response', id: data.id, result: 'accepted' })
    } else if (data.method === METHOD_TURN_STOP) {
      seenTargets.push({ op: 'stop', target: data.params.target })
      port2.postMessage({ type: 'rpc-response', id: data.id, result: 'applied' })
    } else if (data.method === METHOD_WORKSPACE_DETACH) {
      port2.postMessage({ type: 'rpc-response', id: data.id, result: {} })
    }
  })

  const client = new AppServerBridgeClient()
  client.attachPort(port1)
  announceReady(port2)
  const registry = createCanonicalWorkspaceClientRegistry({
    client,
    wasm: createMockCanonicalWasmModule()
  })
  const input = registry.provider.createInputTransport('jx7cloudorg')
  assert.ok(input)

  await input.submit({
    sessionId: 'sess-remote',
    inputId: '11111111-1111-4111-8111-111111111111',
    text: 'hello remote',
    mode: 'send'
  })
  await input.submit({
    sessionId: 'sess-remote',
    machineId: 'm-remote-explicit',
    inputId: '22222222-2222-4222-8222-222222222222',
    text: 'hello explicit',
    mode: 'send'
  })
  await input.lookupReceipt('sess-remote', '11111111-1111-4111-8111-111111111111')
  await input.stopTurn('sess-remote', 'turn-active')

  assert.deepEqual(seenTargets, [
    {
      op: 'submit',
      target: { workspaceId: 'jx7cloudorg', sessionId: 'sess-remote', machineId: 'm-remote-b' }
    },
    {
      op: 'submit',
      target: {
        workspaceId: 'jx7cloudorg',
        sessionId: 'sess-remote',
        machineId: 'm-remote-explicit'
      }
    },
    {
      op: 'receipt',
      target: { workspaceId: 'jx7cloudorg', sessionId: 'sess-remote', machineId: 'm-remote-b' }
    },
    {
      op: 'stop',
      target: { workspaceId: 'jx7cloudorg', sessionId: 'sess-remote', machineId: 'm-remote-b' }
    }
  ])

  sessionMetaMachineId = ''
  await assert.rejects(
    () => input.stopTurn('sess-missing', 'turn-active'),
    /Target session metadata is unavailable/
  )

  registry.dispose()
  client.close('test_done')
})

void test('initRendererAppServerBridge immediately re-acquires with a fresh nonce on scope_changed_while_waiting without waiting 15s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const winListeners = new Set()
  const targetWindow = {
    addEventListener: (_type, fn) => winListeners.add(fn),
    removeEventListener: (_type, fn) => winListeners.delete(fn),
    dispatch: (data, ports = []) => {
      for (const fn of [...winListeners]) {
        fn({ source: targetWindow, data, ports })
      }
    }
  }
  const previousWindow = globalThis.window
  globalThis.window = targetWindow
  const seenNonces = []
  const { port1, port2 } = createMockRendererPortPair()

  const ipc = {
    async invoke(channel) {
      if (channel === 'app.getAppServerCutoverSwitch') {
        return {
          enabled: true,
          localCanonicalEnabled: true,
          cloudCanonicalEnabled: false
        }
      }
      return null
    },
    on() {
      return () => {}
    },
    send() {},
    acquireBridgePort(nonce) {
      seenNonces.push(nonce)
      if (seenNonces.length <= 2) {
        // Main rejects first two attempts because account/workspace scope changed mid-wait.
        queueMicrotask(() => {
          targetWindow.dispatch(
            {
              type: 'lody:bridge-port',
              nonce,
              ok: false,
              reason: 'scope_changed_while_waiting'
            },
            []
          )
        })
      } else {
        queueMicrotask(() => {
          targetWindow.dispatch(nonce, [port1])
          announceReady(port2)
        })
      }
    }
  }

  let session = null
  try {
    session = await initRendererAppServerBridge(ipc, {
      enableCanonicalHistory: false
    })
    assert.ok(session)

    // Drain microtasks with ZERO timer advance: first rejection retries immediately (0ms),
    // while a repeated rejection falls back to bounded backoff (25ms) instead of spinning.
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve()
    }
    assert.equal(seenNonces.length, 2, 'first scope_changed_while_waiting must retry immediately')
    assert.notEqual(seenNonces[0], seenNonces[1])

    // Ticking 25ms (<< 15_000ms) completes the backed-off third attempt.
    t.mock.timers.tick(25)
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve()
    }

    assert.equal(seenNonces.length, 3, 'second rejection must retry after 25ms bounded backoff')
    assert.notEqual(seenNonces[1], seenNonces[2])
    assert.equal(session.client.isConnected, true)
  } finally {
    session?.dispose()
    t.mock.timers.reset()
    if (previousWindow === undefined) {
      delete globalThis.window
    } else {
      globalThis.window = previousWindow
    }
  }
})

void test('createCanonicalWorkspaceClientRegistry auto-rebinds watches across bridge port reissue when account still has workspace access', async () => {
  const client = new AppServerBridgeClient()
  const wasm = createMockCanonicalWasmModule()
  const registry = createCanonicalWorkspaceClientRegistry({ client, wasm })

  let nextScopeId = 11
  let attachCalls = 0
  let watchCalls = 0
  let oldPortFenced = false

  const attachServerToPort = (serverPort, { isOldPort = false } = {}) => {
    serverPort.on('message', ({ data }) => {
      if (!data || data.type !== 'rpc-request') return
      if (isOldPort && oldPortFenced) {
        serverPort.postMessage({
          type: 'rpc-response',
          id: data.id,
          error: { code: WINDOW_CONNECTION_LOST, message: 'Access fence invalidated' }
        })
        return
      }
      if (data.method === METHOD_WORKSPACE_ATTACH) {
        attachCalls += 1
        const scopeId = nextScopeId
        nextScopeId += 11
        serverPort.postMessage({
          type: 'rpc-response',
          id: data.id,
          result: {
            scopeId,
            workspaceId: data.params.workspaceId,
            machineId: 'm-cloud',
            userId: 'u-cloud',
            capabilities: {
              history: true,
              inputSubmit: true,
              inputReceipt: true,
              turnStop: true
            }
          }
        })
        return
      }
      if (data.method === METHOD_VIEW_WATCH) {
        watchCalls += 1
        const kind = data.params?.query?.kind
        const currentScope = nextScopeId - 11
        const items =
          kind === 'navigation'
            ? [
                {
                  id: 'focus',
                  version: 1,
                  body: 'Focus',
                  detail: {
                    kind: 'navGroup',
                    groupKind: 'focus',
                    label: 'Focus',
                    count: 1,
                    countKind: 'exact'
                  }
                }
              ]
            : kind === 'workspaceCatalog'
              ? [
                  {
                    id: 'ps-1',
                    version: 1,
                    body: 'Pinned',
                    detail: {
                      kind: 'pinSection',
                      label: 'Pinned',
                      orderKey: '0A',
                      collapsedByDefault: false,
                      revision: 1
                    }
                  }
                ]
              : [
                  {
                    id: 'turn-1',
                    version: 1,
                    body: 'hello',
                    detail: {
                      kind: 'message',
                      role: 'user',
                      createdAtMs: 1,
                      truncated: false
                    }
                  }
                ]
        serverPort.postMessage({
          type: 'rpc-response',
          id: data.id,
          result: {
            scopeId: currentScope,
            page: {
              revision: watchCalls,
              items,
              before: null,
              after: null,
              consistency: 'live',
              coverage: 'complete',
              sync: 'local'
            }
          }
        })
        return
      }
      if (data.method === METHOD_WORKSPACE_DETACH || data.method === METHOD_WATCH_CLOSE) {
        serverPort.postMessage({ type: 'rpc-response', id: data.id, result: {} })
      }
    })
  }

  const pair1 = createMockRendererPortPair()
  attachServerToPort(pair1.port2, { isOldPort: true })
  client.attachPort(pair1.port1)
  announceReady(pair1.port2, 1)

  const wsId = 'jx7cloud_rebind'
  const navEvents = []
  const histEvents = []
  const catEvents = []

  const navHandle = await registry.provider
    .createNavigationTransport(wsId)
    .watchGroups(
      { list: { kind: 'active', scope: 'mine', groupBy: 'status', zone: 'UTC' }, limit: 20 },
      (ev) => navEvents.push(ev)
    )
  const histHandle = await registry.provider
    .createHistoryTransport(wsId, 'sess-1')
    .watchHistory(
      { workspaceId: wsId, sessionId: 'sess-1', projection: 'turns', rows: 20, bytes: 65_536 },
      (ev) => histEvents.push(ev)
    )
  const catHandle = await registry.provider
    .createWorkspaceDataTransport(wsId)
    .watchWorkspaceCatalog((ev) => catEvents.push(ev))

  assert.equal(attachCalls, 1)
  assert.equal(navEvents.at(-1)?.kind, 'snapshot')
  assert.equal(histEvents.at(-1)?.kind, 'snapshot')
  assert.equal(catEvents.at(-1)?.kind, 'snapshot')

  // Simulate bridge applyAccessFence: scope/invalidated + fence-updated on old port, then new port.
  oldPortFenced = true
  pair1.port2.postMessage({
    type: 'rpc-notification',
    method: METHOD_SCOPE_INVALIDATED,
    params: { scopeId: 11 }
  })
  pair1.port2.postMessage({
    type: 'fence-updated',
    accountEpoch: 1,
    workspaceEpoch: 2,
    reason: 'workspace_epoch_changed'
  })
  await flushMicrotasks(4)

  // Before replacement port arrives, none of the watches should be poisoned with invalidated.
  assert.equal(
    navEvents.some((ev) => ev.kind === 'invalidated'),
    false
  )
  assert.equal(
    histEvents.some((ev) => ev.kind === 'invalidated'),
    false
  )
  assert.equal(
    catEvents.some((ev) => ev.kind === 'invalidated'),
    false
  )

  // Main reissues a fresh port with updated epochs.
  const pair2 = createMockRendererPortPair()
  attachServerToPort(pair2.port2)
  client.attachPort(pair2.port1)
  pair2.port2.postMessage({
    type: 'ready',
    connectionEpoch: 2,
    accountEpoch: 1,
    workspaceEpoch: 2
  })
  await flushMicrotasks(8)

  // All three watches must receive recoverable closed(scope_rebound), never invalidated,
  // and only ONE deduplicated workspace/attach probe should have occurred for the rebind.
  assert.equal(attachCalls, 2)
  assert.deepEqual(navEvents.at(-1), { kind: 'closed', reason: 'scope_rebound' })
  assert.deepEqual(histEvents.at(-1), { kind: 'closed', reason: 'scope_rebound' })
  assert.deepEqual(catEvents.at(-1), { kind: 'closed', reason: 'scope_rebound' })
  assert.equal(
    navEvents.some((ev) => ev.kind === 'invalidated'),
    false
  )
  assert.equal(
    histEvents.some((ev) => ev.kind === 'invalidated'),
    false
  )
  assert.equal(
    catEvents.some((ev) => ev.kind === 'invalidated'),
    false
  )

  // Consumers immediately reopen watches using the newly bound scope without extra attach.
  const reopenedNav = []
  const navHandle2 = await registry.provider
    .createNavigationTransport(wsId)
    .watchGroups(
      { list: { kind: 'active', scope: 'mine', groupBy: 'status', zone: 'UTC' }, limit: 20 },
      (ev) => reopenedNav.push(ev)
    )
  assert.equal(attachCalls, 2)
  assert.equal(reopenedNav.at(-1)?.kind, 'snapshot')

  await navHandle.close()
  await histHandle.close()
  await catHandle.close()
  await navHandle2.close()
  registry.dispose()
  client.close('test_done')
})

void test('createCanonicalWorkspaceClientRegistry permanently invalidates watches when rebind confirms workspace removal or unauthorized', async () => {
  const client = new AppServerBridgeClient()
  const wasm = createMockCanonicalWasmModule()
  const registry = createCanonicalWorkspaceClientRegistry({ client, wasm })

  let allowAttach = true
  let oldPortFenced = false

  const attachServer = (serverPort, { isOldPort = false } = {}) => {
    serverPort.on('message', ({ data }) => {
      if (!data || data.type !== 'rpc-request') return
      if (isOldPort && oldPortFenced) {
        serverPort.postMessage({
          type: 'rpc-response',
          id: data.id,
          error: { code: WINDOW_CONNECTION_LOST, message: 'Access fence invalidated' }
        })
        return
      }
      if (data.method === METHOD_WORKSPACE_ATTACH) {
        if (!allowAttach) {
          serverPort.postMessage({
            type: 'rpc-response',
            id: data.id,
            error: {
              code: JSONRPC_ERROR_CODES.FORBIDDEN,
              message: `Workspace '${data.params.workspaceId}' is outside the window scope`
            }
          })
          return
        }
        serverPort.postMessage({
          type: 'rpc-response',
          id: data.id,
          result: {
            scopeId: 31,
            workspaceId: data.params.workspaceId,
            machineId: 'm-cloud',
            userId: 'u-cloud',
            capabilities: {
              history: true,
              inputSubmit: true,
              inputReceipt: true,
              turnStop: true
            }
          }
        })
        return
      }
      if (data.method === METHOD_VIEW_WATCH) {
        serverPort.postMessage({
          type: 'rpc-response',
          id: data.id,
          result: {
            scopeId: 31,
            page: {
              revision: 1,
              items: [],
              before: null,
              after: null,
              consistency: 'live',
              coverage: 'complete',
              sync: 'local'
            }
          }
        })
      }
    })
  }

  const pair1 = createMockRendererPortPair()
  attachServer(pair1.port2, { isOldPort: true })
  client.attachPort(pair1.port1)
  announceReady(pair1.port2, 1)

  const wsId = 'jx7cloud_removed'
  const navEvents = []
  const histEvents = []
  const navHandle = await registry.provider
    .createNavigationTransport(wsId)
    .watchGroups(
      { list: { kind: 'active', scope: 'mine', groupBy: 'status', zone: 'UTC' }, limit: 20 },
      (ev) => navEvents.push(ev)
    )
  const histHandle = await registry.provider
    .createHistoryTransport(wsId, 'sess-1')
    .watchHistory(
      { workspaceId: wsId, sessionId: 'sess-1', projection: 'turns', rows: 20, bytes: 65_536 },
      (ev) => histEvents.push(ev)
    )

  oldPortFenced = true
  allowAttach = false
  pair1.port2.postMessage({
    type: 'rpc-notification',
    method: METHOD_SCOPE_INVALIDATED,
    params: { scopeId: 31 }
  })
  pair1.port2.postMessage({
    type: 'fence-updated',
    accountEpoch: 1,
    workspaceEpoch: 2,
    reason: 'member_removed'
  })
  await flushMicrotasks(4)

  const pair2 = createMockRendererPortPair()
  attachServer(pair2.port2)
  client.attachPort(pair2.port1)
  pair2.port2.postMessage({
    type: 'ready',
    connectionEpoch: 2,
    accountEpoch: 1,
    workspaceEpoch: 2
  })
  await flushMicrotasks(8)

  assert.equal(navEvents.at(-1)?.kind, 'invalidated')
  assert.equal(histEvents.at(-1)?.kind, 'invalidated')

  await navHandle.close()
  await histHandle.close()
  registry.dispose()
  client.close('test_done')
})

void test('createCanonicalWorkspaceClientRegistry invalidates cloud workspace immediately on account_signed_out while rebinding local workspace on reissued port', async () => {
  const client = new AppServerBridgeClient()
  const wasm = createMockCanonicalWasmModule()
  const registry = createCanonicalWorkspaceClientRegistry({ client, wasm })

  let oldPortFenced = false
  let localScopeId = 42
  const attachServer = (serverPort, { isOldPort = false } = {}) => {
    serverPort.on('message', ({ data }) => {
      if (!data || data.type !== 'rpc-request') return
      if (isOldPort && oldPortFenced) {
        serverPort.postMessage({
          type: 'rpc-response',
          id: data.id,
          error: { code: WINDOW_CONNECTION_LOST, message: 'Access fence invalidated' }
        })
        return
      }
      if (data.method === METHOD_WORKSPACE_ATTACH) {
        const wsId = data.params.workspaceId
        if (!isOldPort && !isLocalCanonicalWorkspaceId(wsId)) {
          serverPort.postMessage({
            type: 'rpc-response',
            id: data.id,
            error: {
              code: JSONRPC_ERROR_CODES.FORBIDDEN,
              message: `Workspace '${wsId}' is outside the window scope`
            }
          })
          return
        }
        const scopeId = isLocalCanonicalWorkspaceId(wsId) ? localScopeId++ : 41
        serverPort.postMessage({
          type: 'rpc-response',
          id: data.id,
          result: {
            scopeId,
            workspaceId: wsId,
            machineId: 'm-local',
            userId: 'u-local',
            capabilities: {
              history: true,
              inputSubmit: true,
              inputReceipt: true,
              turnStop: true
            }
          }
        })
        return
      }
      if (data.method === METHOD_VIEW_WATCH) {
        const wsId = data.params?.query?.workspaceId
        serverPort.postMessage({
          type: 'rpc-response',
          id: data.id,
          result: {
            scopeId: isLocalCanonicalWorkspaceId(wsId) ? localScopeId - 1 : 41,
            page: {
              revision: 1,
              items: [],
              before: null,
              after: null,
              consistency: 'live',
              coverage: 'complete',
              sync: 'local'
            }
          }
        })
      }
    })
  }

  const pair1 = createMockRendererPortPair()
  attachServer(pair1.port2, { isOldPort: true })
  client.attachPort(pair1.port1)
  announceReady(pair1.port2, 1)

  const cloudEvents = []
  const localEvents = []
  const cloudHandle = await registry.provider
    .createHistoryTransport('jx7cloud_signout', 's-cloud')
    .watchHistory(
      {
        workspaceId: 'jx7cloud_signout',
        sessionId: 's-cloud',
        projection: 'turns',
        rows: 20,
        bytes: 65_536
      },
      (ev) => cloudEvents.push(ev)
    )
  const localHandle = await registry.provider
    .createHistoryTransport('lw_local_signout', 's-local')
    .watchHistory(
      {
        workspaceId: 'lw_local_signout',
        sessionId: 's-local',
        projection: 'turns',
        rows: 20,
        bytes: 65_536
      },
      (ev) => localEvents.push(ev)
    )

  oldPortFenced = true
  pair1.port2.postMessage({
    type: 'rpc-notification',
    method: METHOD_SCOPE_INVALIDATED,
    params: { scopeId: 41 }
  })
  pair1.port2.postMessage({
    type: 'rpc-notification',
    method: METHOD_SCOPE_INVALIDATED,
    params: { scopeId: 42 }
  })
  pair1.port2.postMessage({
    type: 'fence-updated',
    accountEpoch: 2,
    workspaceEpoch: 1,
    reason: 'account_signed_out'
  })
  await flushMicrotasks(6)

  // Cloud workspace invalidates immediately without waiting for any replacement port.
  assert.equal(cloudEvents.at(-1)?.kind, 'invalidated')
  // Local workspace has NOT been permanently poisoned while waiting for local port reissue.
  assert.equal(
    localEvents.some((ev) => ev.kind === 'invalidated'),
    false
  )

  // Reissue port with local scope intact -> local workspace recovers cleanly.
  const pair2 = createMockRendererPortPair()
  attachServer(pair2.port2)
  client.attachPort(pair2.port1)
  pair2.port2.postMessage({
    type: 'ready',
    connectionEpoch: 2,
    accountEpoch: 2,
    workspaceEpoch: 1
  })
  await flushMicrotasks(8)

  assert.deepEqual(localEvents.at(-1), { kind: 'closed', reason: 'scope_rebound' })
  assert.equal(
    localEvents.some((ev) => ev.kind === 'invalidated'),
    false
  )

  await cloudHandle.close()
  await localHandle.close()
  registry.dispose()
  client.close('test_done')
})

void test('createCanonicalWorkspaceClientRegistry rebinds on direct server scope/invalidated when still authorized and invalidates on -32006 unauthorized', async () => {
  const client = new AppServerBridgeClient()
  const wasm = createMockCanonicalWasmModule()
  const registry = createCanonicalWorkspaceClientRegistry({ client, wasm })

  let nextScopeId = 51
  let denyNextAttach = false
  const { port1, port2 } = createMockRendererPortPair()
  port2.on('message', ({ data }) => {
    if (!data || data.type !== 'rpc-request') return
    if (data.method === METHOD_WORKSPACE_ATTACH) {
      if (denyNextAttach) {
        port2.postMessage({
          type: 'rpc-response',
          id: data.id,
          error: { code: JSONRPC_ERROR_CODES.UNAUTHORIZED, message: 'unauthorized' }
        })
        return
      }
      const scopeId = nextScopeId++
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          scopeId,
          workspaceId: data.params.workspaceId,
          machineId: 'm-1',
          userId: 'u-1',
          capabilities: { history: true, inputSubmit: true, inputReceipt: true, turnStop: true }
        }
      })
      return
    }
    if (data.method === METHOD_VIEW_WATCH) {
      port2.postMessage({
        type: 'rpc-response',
        id: data.id,
        result: {
          scopeId: nextScopeId - 1,
          page: {
            revision: 1,
            items: [],
            before: null,
            after: null,
            consistency: 'live',
            coverage: 'complete',
            sync: 'local'
          }
        }
      })
    }
  })

  client.attachPort(port1)
  announceReady(port2, 1)

  const wsId = 'jx7cloud_direct_inv'
  const events1 = []
  const h1 = await registry.provider
    .createWorkspaceDataTransport(wsId)
    .watchSchedules((ev) => events1.push(ev))

  // Server invalidates scope 51 while account still has access -> recovers via closed(scope_rebound).
  port2.postMessage({
    type: 'rpc-notification',
    method: METHOD_SCOPE_INVALIDATED,
    params: { scopeId: 51 }
  })
  await flushMicrotasks(8)
  assert.deepEqual(events1.at(-1), { kind: 'closed', reason: 'scope_rebound' })

  // Reopen on scope 52, then server revokes with -32006 -> must emit invalidated.
  const events2 = []
  const h2 = await registry.provider
    .createWorkspaceDataTransport(wsId)
    .watchSchedules((ev) => events2.push(ev))
  denyNextAttach = true
  port2.postMessage({
    type: 'rpc-notification',
    method: METHOD_SCOPE_INVALIDATED,
    params: { scopeId: 52 }
  })
  await flushMicrotasks(8)
  assert.equal(events2.at(-1)?.kind, 'invalidated')

  await h1.close()
  await h2.close()
  registry.dispose()
  client.close('test_done')
})
