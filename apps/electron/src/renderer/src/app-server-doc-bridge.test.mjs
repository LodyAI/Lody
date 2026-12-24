import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import {
  METHOD_CLIENT_EXECUTE,
  METHOD_CLIENT_SUBSCRIBE_EVENTS
} from '../../shared/app-server-wire.ts'
import { AppServerBridgeClient } from './app-server-bridge-client.ts'
import {
  AppServerDocBridgeAdapter,
  createAppServerIpcRouter,
  initRendererAppServerBridge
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

const announceReady = (port) =>
  port.postMessage({ type: 'ready', connectionEpoch: 1, accountEpoch: 0, workspaceEpoch: 0 })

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

void test('e2eeRuntime cutover routes desktop E2EE lifecycle, iroh unavailable, and E2EE push events through app-server without touching Main IPC', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)
  announceReady(port2)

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
    client,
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
  announceReady(port2)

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
      client,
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
  announceReady(port2)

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
      client,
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
  announceReady(port2)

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
    client,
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
  announceReady(port2)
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
    client,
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
  announceReady(port2)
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
    client,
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

void test('E2EE recovery: renderer router routes all 19 recovery channels through lody-app-server with zero Main fallback', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)
  announceReady(port2)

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
    client,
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
  announceReady(port2)

  const pending = new Map()
  port2.on('message', ({ data: msg }) => {
    if (msg.type !== 'rpc-request') return
    const action = msg.params?.command?.action
    pending.set(action, msg.id)
  })

  const docBridge = new AppServerDocBridgeAdapter({ client })
  const router = createAppServerIpcRouter({
    client,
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

    await new Promise((resolve) => setImmediate(resolve))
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
    client,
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

void test('private chats are offered in Rust mode and go to the app server', async () => {
  const { port1, port2 } = createMockRendererPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(port1)
  announceReady(port2)
  const commands = []
  port2.on('message', ({ data }) => {
    if (data.type !== 'rpc-request') return
    commands.push(data.params.command)
    port2.postMessage({
      type: 'rpc-response',
      id: data.id,
      result: { reply: { kind: 'json', schema_version: 1, data: 'owner' } }
    })
  })
  const router = createAppServerIpcRouter({
    client,
    docBridge: new AppServerDocBridgeAdapter({ client }),
    getCutoverState: () => ({ enabled: true, modules: { e2eeRuntime: true } }),
    fallbackIpc: {
      invoke: async () => assert.fail('a private chat must not reach Main'),
      on: () => () => {}
    }
  })
  assert.equal(router.privateSessions, true)
  const input = { op: 'role', session: 'ps1_test' }
  assert.equal(await router.invoke('e2ee.privateSession', 'ws-1', input), 'owner')
  assert.deepEqual(commands, [
    { domain: 'e2ee', action: 'desktop_private', workspace_id: 'ws-1', payload: input }
  ])
  client.close('test_done')
})
