import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import net from 'node:net'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  APP_PROTOCOL_VERSION,
  APP_SERVER_BRIDGE_ACQUIRE_CHANNEL,
  APP_SERVER_BRIDGE_PORT_CHANNEL,
  APP_SERVER_PORT_MAX_QUEUE_BYTES,
  APP_SERVER_PORT_REPLENISH_THRESHOLD,
  APP_SERVER_PORT_WINDOW_BYTES,
  CANONICAL_UI_CLIENT_NOTIFICATIONS,
  CANONICAL_UI_CONTROL_METHODS,
  CANONICAL_UI_REQUEST_METHODS,
  CANONICAL_UI_SERVER_NOTIFICATIONS,
  CreditChannel,
  JSONRPC_ERROR_CODES,
  JSONRPC_VERSION,
  LOCAL_WORKSPACES_SCOPE,
  METHOD_ADMISSION_DECIDE,
  METHOD_AGENT_DELETE,
  METHOD_AGENT_RENAME,
  METHOD_AGENT_SELECT_SESSION_MODEL,
  METHOD_ATTACHMENT_CANCEL,
  METHOD_ATTACHMENT_STAGE,
  METHOD_AUTH_CANCEL,
  METHOD_AUTH_RETRY,
  METHOD_AUTH_SIGN_OUT,
  METHOD_AUTH_START,
  METHOD_AUTOMATION_CANCEL,
  METHOD_AUTOMATION_CONFIGURE,
  METHOD_CALL_CANCEL,
  METHOD_CATALOG_CREATE,
  METHOD_CATALOG_DELETE,
  METHOD_CATALOG_UPDATE,
  METHOD_CLIENT_EXECUTE,
  METHOD_DAEMON_START,
  METHOD_DAEMON_STOP,
  METHOD_DESKTOP_WORKSPACE_EVENT,
  METHOD_DOC_CLOSE,
  METHOD_DOC_EDIT,
  METHOD_DOC_OPEN,
  METHOD_DOC_READ,
  METHOD_DRAFT_CLEAR,
  METHOD_DRAFT_SAVE,
  METHOD_INITIALIZE,
  METHOD_INITIALIZED,
  METHOD_INPUT_ABANDON,
  METHOD_INPUT_RETRY,
  METHOD_INPUT_SUBMIT,
  METHOD_INTERACTION_HOLD,
  METHOD_INTERACTION_RESPOND,
  METHOD_LEDGER_AUDIT,
  METHOD_LEDGER_COMPARE,
  METHOD_MACHINE_PING,
  METHOD_MACHINE_RESOLVE_CONFLICTS,
  METHOD_MACHINE_RESTART,
  METHOD_MACHINE_SAMPLE,
  METHOD_MACHINE_UPGRADE,
  METHOD_NAVIGATION_MOVE_SECTION,
  METHOD_NAVIGATION_MOVE_SESSION,
  METHOD_PAIRING_START,
  METHOD_PLUGIN_INVOKE,
  METHOD_PROJECT_ADD,
  METHOD_PROJECT_ARCHIVE,
  METHOD_PROJECT_ENABLE,
  METHOD_PROJECT_REMOVE,
  METHOD_PROJECT_STOP,
  METHOD_PROPOSAL_DECIDE,
  METHOD_PROVIDER_AUTHENTICATE,
  METHOD_PROVIDER_INSTALL,
  METHOD_PROVIDER_PROBE,
  METHOD_PUSH_REGISTER,
  METHOD_PUSH_UNREGISTER,
  METHOD_QUEUE_EDIT,
  METHOD_QUEUE_MOVE,
  METHOD_QUEUE_PROMOTE,
  METHOD_QUEUE_WITHDRAW,
  METHOD_SCHEDULE_RUN,
  METHOD_SCHEDULE_SAVE,
  METHOD_SCOPE_INVALIDATED,
  METHOD_SESSION_ACKNOWLEDGE_FAILURE,
  METHOD_SESSION_BATCH,
  METHOD_SESSION_CREATE,
  METHOD_SESSION_CREATE_TAB,
  METHOD_SESSION_DELETE,
  METHOD_SESSION_EDIT_AND_RESEND,
  METHOD_SESSION_FORK,
  METHOD_SESSION_GOAL,
  METHOD_SESSION_MARK_READ,
  METHOD_SESSION_MARK_UNREAD,
  METHOD_SESSION_NEW_CHILD,
  METHOD_SESSION_RENAME,
  METHOD_SESSION_RETRY_SYNC,
  METHOD_SESSION_SET_ARCHIVED,
  METHOD_SESSION_SET_COLLABORATION_STOPPED,
  METHOD_SESSION_SET_PARENT,
  METHOD_SESSION_SET_PINNED,
  METHOD_SESSION_SET_STATUS,
  METHOD_SESSION_SET_TAB_CLOSED,
  METHOD_SESSION_SUGGEST_TITLE,
  METHOD_SESSION_TERMINATE,
  METHOD_SESSION_UNDO_STATUS,
  METHOD_SESSION_UPSERT_TURN,
  METHOD_SETTINGS_CHANGE,
  METHOD_SHARE_INTAKE,
  METHOD_SHARE_PUBLISH,
  METHOD_SURFACE_UPDATE,
  METHOD_TURN_STOP,
  METHOD_UI_MINT_TOKEN,
  METHOD_VIEW_ACK,
  METHOD_VIEW_CHANGED,
  METHOD_VIEW_READ,
  METHOD_VIEW_WATCH,
  METHOD_WATCH_CLOSE,
  METHOD_WORKSPACE_ATTACH,
  METHOD_WORKSPACE_CREATE,
  METHOD_WORKSPACE_DETACH,
  METHOD_WORKSPACE_RECONNECT,
  METHOD_WORKSPACE_SELECT,
  WIRE_FLAG_FIN,
  WireFrameReassembler,
  WireFrameStreamDecoder,
  decodeWireText,
  encodeWireFrame,
  encodeWireText,
  splitIntoWireChunks
} from '@lody/shared/app-server-wire'
import { LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION } from '@lody/shared/local-loro-data-plane'
import {
  UI_CLIENT_ALLOWED_E2EE_ACTIONS,
  authorizeUiClientNotification,
  authorizeUiClientRpc,
  isWorkspaceAuthorizedForScope,
  startAppServerBridgeRuntime
} from './app-server-bridge.ts'
import { AppServerHostControl } from './services/app-server-host-control.ts'
import { acquireBridgePortWithIpc } from '../preload/app-server-bridge.ts'
import {
  AppServerBridgeClient,
  BridgePortClosedError,
  BufferedEmitter
} from '../renderer/src/app-server-bridge-client.ts'
import { createAppServerTerminalAndFilesBridge } from '../renderer/src/app-server-terminal-files.ts'

class MockPortPair {
  constructor() {
    this.aEmitter = new EventEmitter()
    this.bEmitter = new EventEmitter()
    this.aStarted = false
    this.bStarted = false
    this.aQueue = []
    this.bQueue = []
    this.closed = false

    this.port1 = {
      onmessage: null,
      onmessageerror: null,
      on: (event, listener) => this.aEmitter.on(event, listener),
      postMessage: (msg) => {
        if (this.closed) return
        if (this.bStarted) {
          this.bEmitter.emit('message', { data: msg })
        } else {
          this.bQueue.push(msg)
        }
      },
      start: () => {
        this.aStarted = true
        this.aEmitter.on('message', (ev) => {
          this.port1.onmessage?.(ev)
        })
        while (this.aQueue.length > 0) {
          const item = this.aQueue.shift()
          this.aEmitter.emit('message', { data: item })
        }
      },
      close: () => {
        if (this.closed) return
        this.closed = true
        this.aEmitter.emit('close')
        this.bEmitter.emit('close')
      }
    }

    this.port2 = {
      onmessage: null,
      onmessageerror: null,
      on: (event, listener) => this.bEmitter.on(event, listener),
      postMessage: (msg) => {
        if (this.closed) return
        if (this.aStarted) {
          this.aEmitter.emit('message', { data: msg })
        } else {
          this.aQueue.push(msg)
        }
      },
      start: () => {
        this.bStarted = true
        this.bEmitter.on('message', (ev) => {
          this.port2.onmessage?.(ev)
        })
        while (this.bQueue.length > 0) {
          const item = this.bQueue.shift()
          this.bEmitter.emit('message', { data: item })
        }
      },
      close: () => {
        if (this.closed) return
        this.closed = true
        this.bEmitter.emit('close')
        this.aEmitter.emit('close')
      }
    }
  }
}

class MockParentPort extends EventEmitter {
  constructor() {
    super()
    this.messages = []
  }

  postMessage(msg) {
    this.messages.push(msg)
    this.emit('sent', msg)
  }

  deliver(data, ports = []) {
    this.emit('message', { data, ports })
  }

  waitForMessage(predicate) {
    const existing = this.messages.find(predicate)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve) => {
      const listener = (msg) => {
        if (predicate(msg)) {
          this.off('sent', listener)
          resolve(msg)
        }
      }
      this.on('sent', listener)
    })
  }
}

class MockBridgeSocket extends EventEmitter {
  constructor() {
    super()
    this.paused = false
    this.pauseCount = 0
    this.resumeCount = 0
    this.written = []
    this.nextWriteOk = true
    this.ended = false
    this.destroyed = false
  }

  write(chunk) {
    this.written.push(chunk)
    return this.nextWriteOk
  }

  pause() {
    this.paused = true
    this.pauseCount += 1
  }

  resume() {
    this.paused = false
    this.resumeCount += 1
  }

  end() {
    this.ended = true
    this.emit('close', false)
  }

  destroy() {
    this.destroyed = true
    this.emit('close', true)
  }
}

function makeFakeUdsServer(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lody-uds-'))
  const sockPath = join(dir, 's.sock')
  const receivedRpcs = []
  const receivedBinary = []
  const receivedFrames = []
  const connections = new Set()
  let deferResponseIds = new Set()
  const deferredReplies = new Map()
  let nextServerSeq = 1

  const server = net.createServer((sock) => {
    connections.add(sock)
    // A window may drop its connection while a reply is still being written.
    sock.on('error', () => {})
    const decoder = new WireFrameStreamDecoder()
    const reassembler = new WireFrameReassembler()
    let boundRole = null

    const sendWire = (kind, payload, header, streamId = 0) => {
      const frames = splitIntoWireChunks({
        kind,
        streamId: payload.byteLength > 64 * 1024 ? streamId || 1 : streamId,
        ackId: 0,
        header,
        payload,
        nextSeq: () => nextServerSeq++
      })
      for (const frame of frames) {
        sock.write(encodeWireFrame(frame))
      }
    }

    const sendRpcResponse = (id, result, error) => {
      const body = encodeWireText(
        JSON.stringify({
          jsonrpc: JSONRPC_VERSION,
          id,
          ...(error ? { error } : { result })
        })
      )
      sendWire('rpc_json', body)
    }

    sock.on('data', (chunk) => {
      for (const frame of decoder.pushChunk(chunk)) {
        receivedFrames.push(frame)
        if (frame.kind === 'ping') {
          sock.write(
            encodeWireFrame({
              kind: 'pong',
              flags: WIRE_FLAG_FIN,
              seqId: 0,
              ackId: frame.seqId,
              streamId: 0,
              payload: new Uint8Array(0)
            })
          )
          continue
        }
        if (frame.kind === 'close') {
          sock.end()
          continue
        }
        const msg = reassembler.push(frame)
        if (!msg) continue
        if (msg.kind === 'rpc_json') {
          const parsed = JSON.parse(decodeWireText(msg.payload))
          receivedRpcs.push(parsed)
          if (parsed.method === METHOD_INITIALIZE) {
            boundRole = parsed.params.role
            sendRpcResponse(parsed.id, {
              protocolVersion: APP_PROTOCOL_VERSION,
              serverName: 'mock-lody-app-server',
              serverVersion: '0.1.0',
              role: boundRole,
              connectionEpoch: 42,
              assignedConnectionId: 'conn-1',
              capabilities: ['wire_v1']
            })
            continue
          }
          if (parsed.method === METHOD_INITIALIZED) {
            continue
          }
          if (options.onRpc?.(parsed, sendRpcResponse, sock)) {
            continue
          }
          if (deferResponseIds.has(String(parsed.id)) || parsed.params?.defer === true) {
            const key = String(parsed.id)
            const list = deferredReplies.get(key) ?? []
            list.push(() => sendRpcResponse(parsed.id, { ok: true, deferred: true }))
            deferredReplies.set(key, list)
            continue
          }
          if (
            parsed.method === METHOD_CLIENT_EXECUTE &&
            parsed.params?.command?.action === 'largeJson'
          ) {
            const payloadText = options.largeJsonText ?? 'z'.repeat(192 * 1024)
            sendRpcResponse(parsed.id, {
              reply: { kind: 'json', schema_version: 1, data: { text: payloadText } }
            })
            continue
          }
          if (parsed.method === METHOD_UI_MINT_TOKEN) {
            sendRpcResponse(parsed.id, {
              uiToken: 'minted-ui-token-xyz',
              role: 'ui_client'
            })
            continue
          }
          if (parsed.method === METHOD_DAEMON_START) {
            sendRpcResponse(parsed.id, {
              running: true,
              state: 'running',
              connectionEpoch: 42
            })
            continue
          }
          if (parsed.method === 'agentSubsystem/enable') {
            sendRpcResponse(parsed.id, { enabled: !parsed.params?.readOnlyOffline })
            continue
          }
          if (parsed.method === 'agentSubsystem/disable') {
            sendRpcResponse(parsed.id, { enabled: false, state: 'stopped' })
            continue
          }
          if (parsed.method === METHOD_DAEMON_STOP) {
            sendRpcResponse(parsed.id, { stopped: true })
            continue
          }
          sendRpcResponse(parsed.id, {
            echoMethod: parsed.method,
            params: parsed.params ?? null,
            role: boundRole
          })
        } else {
          receivedBinary.push(msg)
          options.onBinary?.(msg, sendRpcResponse)
        }
      }
    })

    sock.on('close', () => {
      connections.delete(sock)
    })
  })

  return {
    sockPath,
    receivedRpcs,
    receivedBinary,
    receivedFrames,
    getSockets: () => [...connections],
    sendNotification(sock, method, params) {
      const body = encodeWireText(
        JSON.stringify({
          jsonrpc: JSONRPC_VERSION,
          method,
          ...(params !== undefined ? { params } : {})
        })
      )
      const frames = splitIntoWireChunks({
        kind: 'rpc_json',
        streamId: body.byteLength > 64 * 1024 ? 1 : 0,
        ackId: 0,
        payload: body,
        nextSeq: () => nextServerSeq++
      })
      for (const frame of frames) {
        sock.write(encodeWireFrame(frame))
      }
    },
    sendServerShutdown(reason = 'server_shutdown') {
      const frame = encodeWireFrame({
        kind: 'close',
        flags: WIRE_FLAG_FIN,
        seqId: nextServerSeq++,
        ackId: 0,
        streamId: 0,
        header: { closeReason: reason },
        payload: new Uint8Array(0)
      })
      for (const s of connections) {
        s.write(frame)
        s.end()
      }
    },
    flushDeferred(id) {
      if (id !== undefined) {
        const key = String(id)
        const list = deferredReplies.get(key)
        if (list) {
          for (const fn of list) fn()
          deferredReplies.delete(key)
        }
        return
      }
      for (const list of deferredReplies.values()) {
        for (const fn of list) fn()
      }
      deferredReplies.clear()
    },
    deferAllMatching(predicate) {
      deferResponseIds = predicate
    },
    broadcastBinary(kind, payload, header, streamId = 0) {
      const frames = splitIntoWireChunks({
        kind,
        streamId: payload.byteLength > 64 * 1024 ? streamId || 1 : streamId,
        ackId: 0,
        header,
        payload,
        nextSeq: () => nextServerSeq++
      })
      for (const s of connections) {
        for (const frame of frames) {
          s.write(encodeWireFrame(frame))
        }
      }
    },
    start: () =>
      new Promise((resolve) => {
        server.listen(sockPath, () => resolve())
      }),
    close: () =>
      new Promise((resolve) => {
        for (const s of connections) s.destroy()
        server.close(() => {
          rmSync(dir, { recursive: true, force: true })
          resolve()
        })
      })
  }
}

void test('app-server-bridge drives real socket.pause/resume and single drain listener across MessagePort', async () => {
  const parentPort = new MockParentPort()
  const mockSock = new MockBridgeSocket()
  const runtime = startAppServerBridgeRuntime({
    parentPort,
    createSocket: () => mockSock
  })

  await parentPort.waitForMessage((m) => m.type === 'bridge:ipc-ready')
  parentPort.deliver({
    type: 'bridge:configure',
    endpoint: '/tmp/mock-backpressure.sock',
    uiToken: 'ui-tok-1',
    accountEpoch: 1,
    workspaceEpoch: 1
  })
  await parentPort.waitForMessage((m) => m.type === 'bridge:ready')

  const pair = new MockPortPair()
  const received = []
  pair.port1.onmessage = (ev) => received.push(ev.data)
  pair.port1.start()
  parentPort.deliver(
    {
      type: 'attach-window',
      windowId: 10,
      scope: { accountId: 'acc-1', workspaceIds: ['ws-1'], accountEpoch: 1, workspaceEpoch: 1 }
    },
    [pair.port2]
  )

  mockSock.emit('connect')

  const initFrameRaw = mockSock.written[0]
  assert.ok(initFrameRaw)
  const decoder = new WireFrameStreamDecoder()
  const initFrame = decoder.pushChunk(initFrameRaw)[0]
  const initReq = JSON.parse(decodeWireText(initFrame.payload))
  mockSock.emit(
    'data',
    encodeWireFrame({
      kind: 'rpc_json',
      flags: WIRE_FLAG_FIN,
      seqId: 1,
      ackId: 1,
      streamId: 0,
      payload: encodeWireText(
        JSON.stringify({
          jsonrpc: JSONRPC_VERSION,
          id: initReq.id,
          result: {
            protocolVersion: APP_PROTOCOL_VERSION,
            serverName: 'mock',
            serverVersion: '1',
            role: 'ui_client',
            connectionEpoch: 1,
            assignedConnectionId: 'c-1',
            capabilities: []
          }
        })
      )
    })
  )
  try {
    const ready = await parentPort.waitForMessage(
      (m) => m.type === 'bridge:window-ready' && m.windowId === 10
    )
    assert.equal(ready.assignedConnectionId, 'c-1')

    let serverSeq = 2
    for (let i = 0; i < 16; i += 1) {
      const body = encodeWireText(
        JSON.stringify({
          jsonrpc: JSONRPC_VERSION,
          method: METHOD_DESKTOP_WORKSPACE_EVENT,
          params: { workspaceId: 'ws-1', pad: 'x'.repeat(64 * 1024), seq: i }
        })
      )
      for (const frame of splitIntoWireChunks({
        kind: 'rpc_json',
        streamId: i + 1,
        ackId: 0,
        payload: body,
        nextSeq: () => serverSeq++
      })) {
        mockSock.emit('data', encodeWireFrame(frame))
      }
    }
    assert.equal(mockSock.paused, false)
    assert.equal(mockSock.pauseCount, 0)

    pair.port1.postMessage({
      type: 'credit',
      bytes: 256 * 1024,
      connectionEpoch: 0,
      totalConsumedBytes: 256 * 1024
    })
    assert.equal(mockSock.paused, false)
    assert.equal(mockSock.resumeCount, 0)

    mockSock.nextWriteOk = false
    pair.port1.postMessage({
      type: 'rpc-request',
      id: 'drain-req-1',
      method: METHOD_CLIENT_EXECUTE,
      params: {
        command: {
          domain: 'extended',
          namespace: 'desktopWorkspace',
          action: 'commit',
          schema_version: 1,
          payload: { workspaceId: 'ws-1', pad: 'a'.repeat(260 * 1024) }
        }
      }
    })
    pair.port1.postMessage({
      type: 'rpc-request',
      id: 'drain-req-2',
      method: METHOD_CLIENT_EXECUTE,
      params: {
        command: {
          domain: 'extended',
          namespace: 'desktopWorkspace',
          action: 'commit',
          schema_version: 1,
          payload: { workspaceId: 'ws-1', pad: 'b'.repeat(10 * 1024) }
        }
      }
    })
    assert.equal(mockSock.listenerCount('drain'), 1)
    assert.equal(
      received.some((m) => m.type === 'credit'),
      false
    )

    mockSock.nextWriteOk = true
    mockSock.emit('drain')
    const creditMsg = received.find((m) => m.type === 'credit')
    assert.ok(creditMsg && creditMsg.type === 'credit')
    assert.equal(creditMsg.connectionEpoch, 1)
    assert.equal(creditMsg.bytes, creditMsg.totalConsumedBytes)
    assert.ok(creditMsg.bytes >= 270 * 1024)
  } finally {
    pair.port1.close()
    pair.port2.close()
    runtime.shutdown('test_end')
  }
})

void test('real UDS mock server <-> app-server-bridge: 3-step handshake, JSON-RPC, >128 KiB chunked JSON, fence drop, authz & port teardown', async (t) => {
  const largeJsonText = 'z'.repeat(192 * 1024)
  const server = makeFakeUdsServer({ largeJsonText })
  await server.start()
  t.after(() => server.close())

  const parentPort = new MockParentPort()
  const runtime = startAppServerBridgeRuntime({ parentPort })
  t.after(() => runtime.shutdown('test_cleanup'))

  await parentPort.waitForMessage((m) => m.type === 'bridge:ipc-ready')
  parentPort.deliver({
    type: 'bridge:configure',
    endpoint: server.sockPath,
    uiToken: 'ui-secret-token',
    accountEpoch: 5,
    workspaceEpoch: 3
  })
  await parentPort.waitForMessage((m) => m.type === 'bridge:ready')

  const pair = new MockPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(pair.port1)

  const readyEvents = []
  const fenceEvents = []
  const readyPromise = new Promise((resolve) => {
    client.onReady((ev) => {
      readyEvents.push(ev)
      resolve()
    })
  })
  client.onFenceUpdated((ev) => fenceEvents.push(ev))

  parentPort.deliver(
    {
      type: 'attach-window',
      windowId: 77,
      scope: { accountId: 'acc-1', workspaceIds: ['ws-1'], accountEpoch: 5, workspaceEpoch: 3 }
    },
    [pair.port2]
  )

  await readyPromise
  assert.equal(readyEvents.length, 1)
  assert.equal(readyEvents[0].connectionEpoch, 42)
  await new Promise((r) => {
    const check = () => (server.receivedRpcs.length >= 2 ? r() : setImmediate(check))
    check()
  })
  assert.equal(server.receivedRpcs[0].method, METHOD_INITIALIZE)
  assert.equal(server.receivedRpcs[0].params.role, 'ui_client')
  assert.equal(server.receivedRpcs[0].params.token, 'ui-secret-token')
  assert.equal(server.receivedRpcs[1].method, METHOD_INITIALIZED)

  const rpcRes = await client.request(METHOD_CLIENT_EXECUTE, {
    command: {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      action: 'available',
      schema_version: 1,
      payload: { workspaceId: 'ws-1' }
    }
  })
  assert.equal(rpcRes.echoMethod, METHOD_CLIENT_EXECUTE)

  await assert.rejects(
    client.request('e2ee/unwrap-kek', { keyId: 'k1' }),
    (err) => err.code === -32002 && /forbidden/.test(err.message)
  )
  await assert.rejects(
    client.request(METHOD_CLIENT_EXECUTE, {
      command: { domain: 'e2ee', action: 'unwrap_kek', workspace_id: 'ws-1' }
    }),
    (err) => err.code === -32002 && /zero-key/.test(err.message)
  )
  await assert.rejects(
    client.request(METHOD_DAEMON_START, {}),
    (err) => err.code === -32002 && /forbidden/.test(err.message)
  )

  const largeRes = await client.request(METHOD_CLIENT_EXECUTE, {
    command: {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      action: 'largeJson',
      schema_version: 1,
      payload: { workspaceId: 'ws-1' }
    }
  })
  assert.equal(largeRes.reply.data.text, largeJsonText)

  const deferredPromise = client.request(METHOD_CLIENT_EXECUTE, {
    command: {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      action: 'inspect',
      schema_version: 1,
      payload: { workspaceId: 'ws-1' }
    },
    defer: true
  })
  await new Promise((r) => {
    const check = () => {
      if (server.receivedRpcs.some((r) => r.params?.defer === true)) return r()
      setImmediate(check)
    }
    check()
  })

  parentPort.deliver({
    type: 'bridge:access-fence',
    accountEpoch: 6,
    workspaceEpoch: 4,
    reason: 'account_switched'
  })
  server.flushDeferred()

  await new Promise((r) => setImmediate(r))
  assert.equal(fenceEvents.length, 1)
  assert.equal(fenceEvents[0].accountEpoch, 6)

  let deferredSettled = false
  void deferredPromise.then(
    () => {
      deferredSettled = true
    },
    () => {
      deferredSettled = true
    }
  )
  await new Promise((r) => setImmediate(r))
  assert.equal(deferredSettled, false)

  await assert.rejects(
    client.request(METHOD_CLIENT_EXECUTE, {
      command: {
        domain: 'extended',
        namespace: 'desktopWorkspace',
        action: 'available',
        schema_version: 1,
        payload: { workspaceId: 'ws-1' }
      }
    }),
    (err) => err.code === -32050
  )

  client.close('window_closed')
})

void test('AppServerHostControl exercises DesktopHost role over UDS independently of UiClient', async (t) => {
  const server = makeFakeUdsServer()
  await server.start()
  t.after(() => server.close())

  const host = new AppServerHostControl({
    endpoint: server.sockPath,
    hostSecret: 'host-master-secret'
  })
  t.after(() => host.close())

  const init = await host.connect()
  assert.equal(init.role, 'desktop_host')

  const enabled = await host.agentSubsystem.setEnabled(true)
  assert.equal(enabled.running, true)
  await assert.rejects(
    host.agentSubsystem.setEnabled(true, { readOnlyOffline: true }),
    /app_server_agent_subsystem_disabled/
  )

  const disabled = await host.agentSubsystem.setEnabled(false)
  assert.equal(disabled.stopped, true)

  const minted = await host.mintUiToken({ windowLabel: 'main' })
  assert.equal(minted.uiToken, 'minted-ui-token-xyz')
  assert.equal(minted.role, 'ui_client')
})

void test('preload acquireBridgePortWithIpc arms ipcRenderer.on before send and forwards port once', () => {
  const listeners = new Map()
  const targetPosts = []
  const portStub = { kind: 'port1' }

  const ipcMock = {
    on: (ch, fn) => {
      const set = listeners.get(ch) ?? new Set()
      set.add(fn)
      listeners.set(ch, set)
    },
    removeListener: (ch, fn) => {
      listeners.get(ch)?.delete(fn)
    },
    send: (ch, nonce) => {
      assert.equal(ch, APP_SERVER_BRIDGE_ACQUIRE_CHANNEL)
      const portListeners = [...(listeners.get(APP_SERVER_BRIDGE_PORT_CHANNEL) ?? [])]
      assert.equal(portListeners.length, 1)
      portListeners[0]({ ports: [portStub] }, 'wrong-nonce')
      assert.equal(targetPosts.length, 0)
      portListeners[0]({ ports: [portStub] }, nonce)
    }
  }
  const winMock = {
    postMessage: (msg, origin, transfer) => {
      targetPosts.push({ msg, origin, transfer })
    }
  }

  acquireBridgePortWithIpc(ipcMock, winMock, 'nonce-123')
  assert.equal(targetPosts.length, 1)
  assert.deepEqual(targetPosts[0], {
    msg: 'nonce-123',
    origin: '*',
    transfer: [portStub]
  })
  assert.equal(listeners.get(APP_SERVER_BRIDGE_PORT_CHANNEL).size, 0)
})

void test('AppServerBridgeClient validates e.source === window && nonce, drops empty frames, and drains BufferedEmitter', async () => {
  const emitter = new BufferedEmitter()
  emitter.emit('early-1')
  emitter.emit('early-2')
  const seen = []
  emitter.on((ev) => seen.push(ev))
  await new Promise((r) => queueMicrotask(r))
  assert.deepEqual(seen, ['early-1', 'early-2'])

  const winListeners = new Set()
  const win = {
    addEventListener: (_type, fn) => winListeners.add(fn),
    removeEventListener: (_type, fn) => winListeners.delete(fn)
  }
  const pair = new MockPortPair()
  const client = new AppServerBridgeClient({
    targetWindow: win,
    windowBytes: APP_SERVER_PORT_WINDOW_BYTES,
    replenishThreshold: APP_SERVER_PORT_REPLENISH_THRESHOLD
  })

  let capturedNonce = ''
  const connectPromise = client.connect((nonce) => {
    capturedNonce = nonce
    const listener = [...winListeners][0]
    listener({ source: {}, data: nonce, ports: [pair.port1] })
    listener({ source: win, data: 'wrong-nonce', ports: [pair.port1] })
    assert.equal(client.isConnected, false)
    listener({ source: win, data: nonce, ports: [pair.port1] })
  })
  await connectPromise
  assert.ok(capturedNonce.length > 0)
  assert.equal(client.isConnected, true)
  assert.equal(winListeners.size, 0)

  const receivedByBridge = []
  pair.port2.onmessage = (ev) => receivedByBridge.push(ev.data)
  pair.port2.start()

  try {
    pair.port2.postMessage(new Uint8Array(0))
    pair.port2.postMessage({
      type: 'rpc-notification',
      method: METHOD_DESKTOP_WORKSPACE_EVENT,
      params: { pad: 'x'.repeat(256 * 1024) }
    })
    assert.equal(receivedByBridge.length, 1)
    assert.equal(receivedByBridge[0].type, 'credit')
    assert.equal(receivedByBridge[0].connectionEpoch, 0)
    assert.equal(receivedByBridge[0].bytes, receivedByBridge[0].totalConsumedBytes)
    assert.ok(receivedByBridge[0].bytes >= 256 * 1024)
  } finally {
    client.close()
  }
})

void test('app-server-bridge parent-PID watchdog exits with 0 when ESRCH is observed', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const parentPort = new MockParentPort()
  const exitCodes = []
  let alive = true

  startAppServerBridgeRuntime({
    parentPort,
    parentPid: 99999,
    watchdogIntervalMs: 5000,
    probePid: () => {
      if (!alive) {
        const err = new Error('No such process')
        err.code = 'ESRCH'
        throw err
      }
    },
    exit: (code) => exitCodes.push(code)
  })

  t.mock.timers.tick(5000)
  assert.deepEqual(exitCodes, [])

  alive = false
  t.mock.timers.tick(5000)
  assert.deepEqual(exitCodes, [0])
})

void test('a window that falls too far behind gets a new connection and does not hold up other windows', async () => {
  const server = makeFakeUdsServer({ largeJsonText: 'z'.repeat(256 * 1024) })
  await server.start()
  const parentPort = new MockParentPort()
  const runtime = startAppServerBridgeRuntime({
    parentPort,
    parentPid: process.pid
  })
  const slowPair = new MockPortPair()
  const healthyPair = new MockPortPair()
  try {
    await parentPort.waitForMessage((m) => m.type === 'bridge:ipc-ready')
    parentPort.deliver({
      type: 'bridge:configure',
      endpoint: server.sockPath,
      uiToken: 'ui-token-valid',
      accountEpoch: 1,
      workspaceEpoch: 1
    })
    await parentPort.waitForMessage((m) => m.type === 'bridge:ready')

    const slowMsgs = []
    slowPair.port1.onmessage = (ev) => slowMsgs.push(ev.data)
    slowPair.port1.start()

    const healthyMsgs = []
    healthyPair.port1.onmessage = (ev) => {
      healthyMsgs.push(ev.data)
      if (ev.data.type !== 'credit' && typeof ev.data.creditBytes === 'number') {
        healthyPair.port1.postMessage({
          type: 'credit',
          bytes: ev.data.creditBytes,
          connectionEpoch: ev.data.creditEpoch ?? 42,
          totalConsumedBytes: ev.data.creditBytes
        })
      }
    }
    healthyPair.port1.start()

    parentPort.deliver(
      {
        type: 'attach-window',
        windowId: 101,
        portLeaseId: 'lease-slow',
        scope: { accountId: 'acc-1', workspaceIds: ['ws-1'], accountEpoch: 1, workspaceEpoch: 1 }
      },
      [slowPair.port2]
    )
    parentPort.deliver(
      {
        type: 'attach-window',
        windowId: 102,
        portLeaseId: 'lease-healthy',
        scope: { accountId: 'acc-1', workspaceIds: ['ws-1'], accountEpoch: 1, workspaceEpoch: 1 }
      },
      [healthyPair.port2]
    )
    await Promise.all([
      parentPort.waitForMessage((m) => m.type === 'bridge:window-ready' && m.windowId === 101),
      parentPort.waitForMessage((m) => m.type === 'bridge:window-ready' && m.windowId === 102)
    ])

    for (let i = 0; i < 26; i += 1) {
      slowPair.port1.postMessage({
        type: 'rpc-request',
        id: `big-slow-${i}`,
        method: METHOD_CLIENT_EXECUTE,
        params: {
          command: {
            domain: 'extended',
            namespace: 'desktopWorkspace',
            action: 'largeJson',
            schema_version: 1,
            payload: { workspaceId: 'ws-1', seq: i }
          }
        }
      })
    }
    // Main answers this message with a new port, so the window starts over with nothing missing.
    await parentPort.waitForMessage(
      (m) => m.type === 'bridge:window-disconnected' && m.windowId === 101
    )
    assert.ok(slowMsgs.some((m) => m.type === 'error' && m.code === 'window_too_slow'))

    healthyMsgs.length = 0
    healthyPair.port1.postMessage({
      type: 'rpc-request',
      id: 'healthy-after-overflow',
      method: METHOD_CLIENT_EXECUTE,
      params: {
        command: {
          domain: 'extended',
          namespace: 'desktopWorkspace',
          action: 'available',
          schema_version: 1,
          payload: { workspaceId: 'ws-1' }
        }
      }
    })
    const healthyDeadline = Date.now() + 2000
    while (
      !healthyMsgs.some((m) => m.type === 'rpc-response' && m.id === 'healthy-after-overflow') &&
      Date.now() < healthyDeadline
    ) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    const healthyReply = healthyMsgs.find(
      (m) => m.type === 'rpc-response' && m.id === 'healthy-after-overflow'
    )
    assert.ok(healthyReply, 'healthy window must remain unblocked after slow window overflows')
  } finally {
    slowPair.port1.close()
    healthyPair.port1.close()
    runtime.shutdown('test_end')
    await server.close()
  }
})

void test('a signed-out window reaches local workspaces and no cloud workspace', () => {
  const scope = {
    accountId: '',
    workspaceIds: [LOCAL_WORKSPACES_SCOPE],
    accountEpoch: 1,
    workspaceEpoch: 1
  }
  assert.equal(isWorkspaceAuthorizedForScope(scope, 'lw_notes'), true)
  assert.equal(isWorkspaceAuthorizedForScope(scope, 'ws-1'), false)
  assert.equal(isWorkspaceAuthorizedForScope(scope, '*'), false)
  assert.equal(
    isWorkspaceAuthorizedForScope({ ...scope, workspaceIds: ['ws-1'] }, 'lw_notes'),
    false
  )
})

void test('empty workspaceIds: [] denies all workspace access, portLeaseId blocks late close, and each window owns its own server connection', async () => {
  const server = makeFakeUdsServer()
  await server.start()
  const parentPort = new MockParentPort()
  const runtime = startAppServerBridgeRuntime({
    parentPort,
    parentPid: process.pid
  })
  const emptyPair = new MockPortPair()
  const w1Old = new MockPortPair()
  const w1New = new MockPortPair()
  const w2 = new MockPortPair()
  try {
    await parentPort.waitForMessage((m) => m.type === 'bridge:ipc-ready')
    parentPort.deliver({
      type: 'bridge:configure',
      endpoint: server.sockPath,
      uiToken: 'ui-token-valid',
      accountEpoch: 1,
      workspaceEpoch: 1
    })
    await parentPort.waitForMessage((m) => m.type === 'bridge:ready')

    const emptyMsgs = []
    emptyPair.port1.onmessage = (ev) => emptyMsgs.push(ev.data)
    emptyPair.port1.start()
    parentPort.deliver(
      {
        type: 'attach-window',
        windowId: 201,
        portLeaseId: 'lease-empty',
        scope: { accountId: 'acc-1', workspaceIds: [], accountEpoch: 1, workspaceEpoch: 1 }
      },
      [emptyPair.port2]
    )
    await parentPort.waitForMessage((m) => m.type === 'bridge:window-ready' && m.windowId === 201)

    emptyPair.port1.postMessage({
      type: 'rpc-request',
      id: 'denied-rpc',
      method: METHOD_CLIENT_EXECUTE,
      params: {
        command: {
          domain: 'extended',
          namespace: 'desktopWorkspace',
          action: 'open',
          schema_version: 1,
          payload: { workspaceId: 'ws-1' },
          workspaceId: 'ws-1'
        }
      }
    })
    emptyPair.port1.postMessage({
      type: 'rpc-request',
      id: 'denied-e2ee',
      method: METHOD_CLIENT_EXECUTE,
      params: { command: { domain: 'e2ee', action: 'desktop_status', workspace_id: 'ws-1' } }
    })
    const emptyDeadline = Date.now() + 2000
    while (
      (!emptyMsgs.some((m) => m.type === 'rpc-response' && m.id === 'denied-rpc') ||
        !emptyMsgs.some((m) => m.type === 'rpc-response' && m.id === 'denied-e2ee')) &&
      Date.now() < emptyDeadline
    ) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    const rpcErr = emptyMsgs.find((m) => m.type === 'rpc-response' && m.id === 'denied-rpc')
    const e2eeErr = emptyMsgs.find((m) => m.type === 'rpc-response' && m.id === 'denied-e2ee')
    assert.equal(rpcErr.error.code, -32002)
    assert.match(rpcErr.error.message, /forbids workspace|workspace scope denied/i)
    assert.match(e2eeErr.error.message, /forbids workspace|workspace scope denied/i)

    w1Old.port1.start()
    w1New.port1.start()
    w2.port1.start()
    const w1NewMsgs = []
    w1New.port1.onmessage = (ev) => w1NewMsgs.push(ev.data)

    parentPort.deliver(
      {
        type: 'attach-window',
        windowId: 300,
        portLeaseId: 'lease-300-v1',
        scope: { accountId: 'acc-1', workspaceIds: ['ws-1'], accountEpoch: 1, workspaceEpoch: 1 }
      },
      [w1Old.port2]
    )
    parentPort.deliver(
      {
        type: 'attach-window',
        windowId: 301,
        portLeaseId: 'lease-301-v1',
        scope: { accountId: 'acc-1', workspaceIds: ['ws-1'], accountEpoch: 1, workspaceEpoch: 1 }
      },
      [w2.port2]
    )
    await Promise.all([
      parentPort.waitForMessage(
        (m) => m.type === 'bridge:window-ready' && m.portLeaseId === 'lease-300-v1'
      ),
      parentPort.waitForMessage(
        (m) => m.type === 'bridge:window-ready' && m.portLeaseId === 'lease-301-v1'
      )
    ])

    parentPort.deliver(
      {
        type: 'attach-window',
        windowId: 300,
        portLeaseId: 'lease-300-v2',
        scope: { accountId: 'acc-1', workspaceIds: ['ws-1'], accountEpoch: 1, workspaceEpoch: 1 }
      },
      [w1New.port2]
    )
    await parentPort.waitForMessage(
      (m) => m.type === 'bridge:window-ready' && m.portLeaseId === 'lease-300-v2'
    )
    w1Old.port1.close()
    await new Promise((resolve) => setImmediate(resolve))

    w1New.port1.postMessage({
      type: 'rpc-request',
      id: 'probe-v2',
      method: METHOD_CLIENT_EXECUTE,
      params: {
        command: {
          domain: 'extended',
          namespace: 'desktopWorkspace',
          action: 'available',
          schema_version: 1,
          payload: { workspaceId: 'ws-1' },
          workspaceId: 'ws-1'
        }
      }
    })
    const probeDeadline = Date.now() + 2000
    while (
      !w1NewMsgs.some((m) => m.type === 'rpc-response' && m.id === 'probe-v2') &&
      Date.now() < probeDeadline
    ) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.ok(w1NewMsgs.some((m) => m.type === 'rpc-response' && m.id === 'probe-v2'))

    parentPort.deliver({ type: 'detach-window', windowId: 300, portLeaseId: 'lease-300-v2' })
    parentPort.deliver({ type: 'detach-window', windowId: 301, portLeaseId: 'lease-301-v1' })
    const closeDeadline = Date.now() + 2000
    while (server.getSockets().length > 1 && Date.now() < closeDeadline) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.equal(server.getSockets().length, 1, 'detached windows must close their server sockets')
  } finally {
    emptyPair.port1.close()
    w1Old.port1.close()
    w1New.port1.close()
    w2.port1.close()
    runtime.shutdown('test_end')
    await server.close()
  }
})

void test('two windows own independent sockets: failing or closing one leaves the other working, forwards desktop-workspace/event, switches workspace, and propagates server shutdown to all', async (t) => {
  const server = makeFakeUdsServer()
  await server.start()
  t.after(() => server.close())

  const parentPort = new MockParentPort()
  const runtime = startAppServerBridgeRuntime({ parentPort })
  t.after(() => runtime.shutdown('test_cleanup'))

  await parentPort.waitForMessage((m) => m.type === 'bridge:ipc-ready')
  parentPort.deliver({
    type: 'bridge:configure',
    endpoint: server.sockPath,
    uiToken: 'ui-shared-token',
    accountEpoch: 1,
    workspaceEpoch: 1
  })
  await parentPort.waitForMessage((m) => m.type === 'bridge:ready')

  const pair1 = new MockPortPair()
  const pair2 = new MockPortPair()
  const client1 = new AppServerBridgeClient()
  const client2 = new AppServerBridgeClient()
  t.after(() => {
    client1.close('test_done')
    client2.close('test_done')
  })
  client1.attachPort(pair1.port1)
  client2.attachPort(pair2.port1)

  const ready1 = new Promise((resolve) => client1.onReady(resolve))
  const ready2 = new Promise((resolve) => client2.onReady(resolve))

  parentPort.deliver(
    {
      type: 'attach-window',
      windowId: 501,
      portLeaseId: 'lease-501-a',
      scope: { accountId: 'acc-1', workspaceIds: ['*'], accountEpoch: 1, workspaceEpoch: 1 }
    },
    [pair1.port2]
  )
  await ready1
  const sock1 = server.getSockets()[0]
  assert.ok(sock1, 'window 1 must open its own server socket')

  parentPort.deliver(
    {
      type: 'attach-window',
      windowId: 502,
      portLeaseId: 'lease-502-a',
      scope: { accountId: 'acc-1', workspaceIds: ['*'], accountEpoch: 1, workspaceEpoch: 1 }
    },
    [pair2.port2]
  )
  await ready2
  const sock2 = server.getSockets().find((s) => s !== sock1)
  assert.ok(sock2, 'window 2 must open a second independent server socket')
  assert.equal(server.getSockets().length, 2)

  // Both handshakes used the same uiToken with distinct clientInstanceIds.
  const initRpcs = server.receivedRpcs.filter((r) => r.method === METHOD_INITIALIZE)
  assert.equal(initRpcs.length, 2)
  assert.equal(initRpcs[0].params.token, 'ui-shared-token')
  assert.equal(initRpcs[1].params.token, 'ui-shared-token')
  assert.notEqual(initRpcs[0].params.clientInstanceId, initRpcs[1].params.clientInstanceId)

  // Window 2 switches workspace (ws-1 -> ws-2) on the same window/connection without re-attaching.
  const ws1Res = await client2.request(METHOD_CLIENT_EXECUTE, {
    command: {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      action: 'list',
      payload: { workspaceId: 'ws-1' }
    }
  })
  assert.equal(ws1Res.params.command.payload.workspaceId, 'ws-1')
  const ws2Res = await client2.request(METHOD_CLIENT_EXECUTE, {
    command: {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      action: 'list',
      payload: { workspaceId: 'ws-2' }
    }
  })
  assert.equal(ws2Res.params.command.payload.workspaceId, 'ws-2')

  // Forward desktop-workspace/event unchanged without requiring client/subscribe-events.
  const notes1 = []
  const notes2 = []
  const errors1 = []
  const errors2 = []
  client1.onNotification((ev) => notes1.push(ev))
  client2.onNotification((ev) => notes2.push(ev))
  client1.onError((ev) => errors1.push(ev))
  client2.onError((ev) => errors2.push(ev))

  server.sendNotification(sock2, METHOD_DESKTOP_WORKSPACE_EVENT, {
    workspaceId: 'ws-2',
    kind: 'meta_changed',
    seq: 7
  })
  const waitUntil = async (pred) => {
    const deadline = Date.now() + 2000
    while (!pred() && Date.now() < deadline) {
      await new Promise((r) => setImmediate(r))
    }
  }
  await waitUntil(() => notes2.length === 1)
  assert.deepEqual(notes2[0], {
    method: METHOD_DESKTOP_WORKSPACE_EVENT,
    params: { workspaceId: 'ws-2', kind: 'meta_changed', seq: 7 }
  })
  assert.equal(notes1.length, 0, 'window 2 push must not leak to window 1')

  // Drop window 1's socket abruptly: window 1 reports disconnect, window 2 keeps working.
  sock1.destroy()
  await parentPort.waitForMessage(
    (m) => m.type === 'bridge:window-disconnected' && m.windowId === 501
  )
  await waitUntil(() => errors1.length >= 1)
  assert.equal(errors2.length, 0, 'window 1 socket drop must not emit error to window 2')
  assert.equal(
    parentPort.messages.some((m) => m.type === 'bridge:disconnected'),
    false,
    'single-window socket drop must not trigger global bridge:disconnected'
  )

  const stillAliveRes = await client2.request(METHOD_CLIENT_EXECUTE, {
    command: {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      action: 'ping',
      payload: { workspaceId: 'ws-2' }
    }
  })
  assert.equal(stillAliveRes.echoMethod, METHOD_CLIENT_EXECUTE)

  server.sendNotification(sock2, METHOD_DESKTOP_WORKSPACE_EVENT, {
    workspaceId: 'ws-2',
    kind: 'session_updated',
    seq: 8
  })
  await waitUntil(() => notes2.length === 2)
  assert.equal(notes2[1].params.seq, 8)

  // Reconnect window 1 via fresh attach-window without disturbing window 2.
  const pair1b = new MockPortPair()
  client1.attachPort(pair1b.port1)
  const ready1b = new Promise((resolve) => client1.onReady(resolve))
  parentPort.deliver(
    {
      type: 'attach-window',
      windowId: 501,
      portLeaseId: 'lease-501-b',
      scope: { accountId: 'acc-1', workspaceIds: ['*'], accountEpoch: 1, workspaceEpoch: 1 }
    },
    [pair1b.port2]
  )
  await ready1b
  const reconnRes = await client1.request(METHOD_CLIENT_EXECUTE, {
    command: {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      action: 'ping',
      payload: { workspaceId: 'ws-1' }
    }
  })
  assert.equal(reconnRes.echoMethod, METHOD_CLIENT_EXECUTE)

  // Server shutdown notifies all windows and emits global bridge:disconnected.
  server.sendServerShutdown('server_shutdown')
  await parentPort.waitForMessage((m) => m.type === 'bridge:disconnected')
  await waitUntil(
    () =>
      errors1.some((e) => e.code === 'server_closed') &&
      errors2.some((e) => e.code === 'server_closed')
  )
  assert.ok(errors1.some((e) => e.code === 'server_closed'))
  assert.ok(errors2.some((e) => e.code === 'server_closed'))
})

void test('AppServerHostControl handles server reverse RPCs (kek/wrap, kek/unwrap, passkey, auth/token) and refuses reconnect when preempted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-host-rev-'))
  const sockPath = join(dir, 'host.sock')
  const serverResponses = []
  let activeSocket = null

  const server = net.createServer((sock) => {
    activeSocket = sock
    const decoder = new WireFrameStreamDecoder()
    const reassembler = new WireFrameReassembler()
    let seq = 1
    const sendRpc = (payload) => {
      sock.write(
        encodeWireFrame({
          kind: 'rpc_json',
          flags: WIRE_FLAG_FIN,
          seqId: seq++,
          ackId: 0,
          streamId: 1,
          payload: encodeWireText(JSON.stringify(payload))
        })
      )
    }

    sock.on('data', (chunk) => {
      for (const frame of decoder.pushChunk(chunk)) {
        if (frame.kind === 'close') {
          sock.end()
          continue
        }
        const msg = reassembler.push(frame)
        if (!msg || msg.kind !== 'rpc_json') continue
        const parsed = JSON.parse(decodeWireText(msg.payload))
        if (parsed.method && parsed.id !== undefined) {
          if (parsed.method === METHOD_INITIALIZE) {
            sendRpc({
              jsonrpc: JSONRPC_VERSION,
              id: parsed.id,
              result: {
                protocolVersion: APP_PROTOCOL_VERSION,
                serverName: 'mock-lody-app-server',
                serverVersion: '0.2.0',
                serverInstanceId: 'srv-rev-1',
                role: 'desktop_host',
                connectionEpoch: 7,
                assignedConnectionId: 'conn-host-7',
                capabilities: ['wire_v1']
              }
            })
            continue
          }
          sendRpc({
            jsonrpc: JSONRPC_VERSION,
            id: parsed.id,
            result: { ok: true, method: parsed.method }
          })
        } else if (!parsed.method && parsed.id !== undefined) {
          serverResponses.push(parsed)
        }
      }
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(sockPath, () => {
      server.off('error', reject)
      resolve()
    })
  })

  let preemptNotice = null
  const host = new AppServerHostControl({
    endpoint: sockPath,
    hostSecret: 'secret-host',
    onPreempted: (n) => {
      preemptNotice = n
    },
    requestHandlers: {
      'kek/unwrap': async (params) => ({ unwrappedKey: `plain-${params.keyId}` }),
      'auth/token': async () => ({ token: 'fresh-bearer' })
    }
  })

  try {
    const init = await host.connect()
    assert.equal(init.serverInstanceId, 'srv-rev-1')

    const sendFromServer = (payload) =>
      activeSocket.write(
        encodeWireFrame({
          kind: 'rpc_json',
          flags: WIRE_FLAG_FIN,
          seqId: 900,
          ackId: 0,
          streamId: 1,
          payload: encodeWireText(JSON.stringify(payload))
        })
      )
    sendFromServer({
      jsonrpc: JSONRPC_VERSION,
      id: 'k1',
      method: 'kek/unwrap',
      params: { keyId: 'k42' }
    })
    sendFromServer({ jsonrpc: JSONRPC_VERSION, id: 'a1', method: 'auth/token', params: {} })
    const hostRevDeadline = Date.now() + 2000
    while (serverResponses.length < 2 && Date.now() < hostRevDeadline) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.deepEqual(serverResponses, [
      { jsonrpc: JSONRPC_VERSION, id: 'k1', result: { unwrappedKey: 'plain-k42' } },
      { jsonrpc: JSONRPC_VERSION, id: 'a1', result: { token: 'fresh-bearer' } }
    ])

    sendFromServer({
      jsonrpc: JSONRPC_VERSION,
      method: 'host/preempted',
      params: { reason: 'newer_host_took_over' }
    })
    const preemptDeadline = Date.now() + 2000
    while (!host.isPreempted && Date.now() < preemptDeadline) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.equal(host.isPreempted, true)
    assert.equal(preemptNotice.reason, 'newer_host_took_over')
    await assert.rejects(() => host.agentSubsystem.status(), /preempted/i)
    await assert.rejects(() => host.connect(), /preempted/i)
  } finally {
    host.close('test_done')
    await new Promise((resolve) => server.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('AppServerBridgeClient withdraws unsent queued RPC when RPC timeout fires', async () => {
  const pair = new MockPortPair()
  const client = new AppServerBridgeClient({ requestTimeoutMs: 25 })
  const postedToServer = []
  pair.port2.onmessage = (ev) => {
    postedToServer.push(ev.data)
  }
  pair.port2.start()
  client.attachPort(pair.port1)

  const firstPromise = client.request('large_rpc', { payload: 'x'.repeat(1024 * 1024) }, 200)
  firstPromise.catch(() => {})
  assert.equal(postedToServer.length, 1)

  const queuedPromise = client.request('never_sent_due_to_credit', { x: 1 }, 20)
  await assert.rejects(queuedPromise, /timed out/)

  pair.port2.postMessage({
    type: 'credit',
    connectionEpoch: 0,
    totalConsumedBytes: 1024 * 1024,
    bytes: 1024 * 1024
  })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(
    postedToServer.some((m) => m.type === 'rpc-request' && m.method === 'never_sent_due_to_credit'),
    false
  )
  client.close('test_done')
})

void test('authorizeUiClientRpc permits zero-key desktop signing and recovery passkey E2EE actions while rejecting key-bearing actions and legacy domains', () => {
  const scope = { accountId: 'acct-1', workspaceIds: ['ws-a'], accountEpoch: 1, workspaceEpoch: 1 }
  for (const action of [
    'desktop_sign_permission_response',
    'desktop_sign_schedule_declaration',
    'desktop_sign_fork_claim_resolution',
    'desktop_recovery_passkey_available',
    'desktop_recovery_passkey_default_label',
    'desktop_list_recovery_passkeys',
    'desktop_add_recovery_passkey',
    'desktop_remove_recovery_passkey'
  ]) {
    assert.deepEqual(
      authorizeUiClientRpc(
        METHOD_CLIENT_EXECUTE,
        { command: { domain: 'e2ee', action, workspace_id: 'ws-a', payload: {} } },
        scope
      ),
      { ok: true, workspaceId: 'ws-a' },
      `expected UiClient to permit zero-key action '${action}'`
    )
  }

  for (const forbiddenAction of [
    'read_kek',
    'unwrap_kek',
    'wrap_kek',
    'export_private_key',
    'export_notification_keys',
    'sign_raw_bytes',
    'local_only_custody_read',
    'get_state',
    'unlock',
    'rewrap_kek',
    'desktop_export_private_key',
    'desktop_unknown_future_action',
    '',
    '   '
  ]) {
    assert.equal(
      authorizeUiClientRpc(
        METHOD_CLIENT_EXECUTE,
        { command: { domain: 'e2ee', action: forbiddenAction, workspace_id: 'ws-a', payload: {} } },
        scope
      ).ok,
      false,
      `expected UiClient to forbid action '${forbiddenAction}'`
    )
  }

  for (const command of [
    { domain: 'auth', action: 'current_token_status' },
    { domain: 'workspace', action: 'sync', workspace_id: 'ws-a' },
    { domain: 'session', action: 'list', workspace_id: 'ws-a' },
    { domain: 'machine', action: 'read_presence' },
    { domain: 'extended', namespace: 'today', action: 'open_page', schema_version: 1, payload: {} },
    {
      domain: 'extended',
      namespace: 'runtime',
      action: 'e2eeCreateWorkspace',
      schema_version: 1,
      payload: {}
    }
  ]) {
    assert.equal(
      authorizeUiClientRpc(METHOD_CLIENT_EXECUTE, { command }, scope).ok,
      false,
      `expected UiClient to forbid command ${JSON.stringify(command)}`
    )
  }
  assert.equal(
    authorizeUiClientRpc(
      METHOD_CLIENT_EXECUTE,
      {
        command: {
          domain: 'extended',
          namespace: 'desktopWorkspace',
          action: 'available',
          schema_version: 1,
          payload: { workspaceId: 'ws-a' }
        }
      },
      scope
    ).ok,
    true
  )
})

void test('UI_CLIENT_ALLOWED_E2EE_ACTIONS matches lody-app-protocol ui-allowed-e2ee-actions.json 1:1', () => {
  const contractPath = new URL(
    '../../../cli-rs/crates/lody-app-protocol/contracts/ui-allowed-e2ee-actions.json',
    import.meta.url
  )
  const contractActions = JSON.parse(readFileSync(contractPath, 'utf8'))
  assert.ok(Array.isArray(contractActions))
  const sortedContract = [...contractActions].sort()
  assert.deepEqual(contractActions, sortedContract)
  assert.deepEqual([...UI_CLIENT_ALLOWED_E2EE_ACTIONS].sort(), contractActions)

  const scope = { accountId: 'acct-1', workspaceIds: ['ws-a'], accountEpoch: 1, workspaceEpoch: 1 }
  for (const action of contractActions) {
    assert.deepEqual(
      authorizeUiClientRpc(
        METHOD_CLIENT_EXECUTE,
        { command: { domain: 'e2ee', action, workspace_id: 'ws-a', payload: {} } },
        scope
      ),
      { ok: true, workspaceId: 'ws-a' },
      `expected contract action '${action}' to be authorized`
    )
  }
})

void test('terminal and read-only project files bypass Main over per-window MessagePort sockets, isolate windows, release on reload, and fall back when Rust mode is off', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-term-files-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const appServer = makeFakeUdsServer()
  await appServer.start()
  t.after(() => appServer.close())

  // Real UDS NDJSON terminal server
  const terminalSockPath = join(dir, 'term.sock')
  const terminalSockets = new Set()
  const terminalClosedSockets = []
  const receivedTerminalMessages = []
  let nextTermId = 1

  const terminalServer = net.createServer((sock) => {
    terminalSockets.add(sock)
    let buf = ''
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      let nl = buf.indexOf('\n')
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (line) {
          const msg = JSON.parse(line)
          receivedTerminalMessages.push({ sock, msg })
          if (msg.type === 'list') {
            sock.write(
              `${JSON.stringify({
                type: 'terminals',
                requestId: msg.requestId,
                sessionId: msg.sessionId,
                terminals: [{ terminalId: 'term-existing', title: 'zsh' }]
              })}\n`
            )
          } else if (msg.type === 'open') {
            const termId = `term-${nextTermId++}`
            sock.write(
              `${JSON.stringify({
                type: 'opened',
                requestId: msg.requestId,
                terminalId: termId,
                cwd: '/tmp/repo'
              })}\n`
            )
          } else if (msg.type === 'input') {
            sock.write(
              `${JSON.stringify({
                type: 'data',
                terminalId: msg.terminalId,
                data: `echo:${msg.data}`
              })}\n`
            )
          }
        }
        nl = buf.indexOf('\n')
      }
    })
    sock.on('close', () => {
      terminalSockets.delete(sock)
      terminalClosedSockets.push(sock)
    })
  })
  await new Promise((resolve) => terminalServer.listen(terminalSockPath, resolve))
  t.after(
    () =>
      new Promise((resolve) => {
        for (const s of terminalSockets) s.destroy()
        terminalServer.close(() => resolve())
      })
  )

  // Real UDS probe + control HTTP servers
  const probeSockPath = join(dir, 'probe.sock')
  const controlSockPath = join(dir, 'control.sock')
  const daemonToken = 'a'.repeat(64)
  const receivedControlRequests = []

  const probeServer = http.createServer((req, res) => {
    assert.equal(req.headers['x-lody-local-token'], daemonToken)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        ok: true,
        machineId: 'mach-local-1',
        pid: process.pid,
        cliVersion: '1.0.0',
        homeDir: dir
      })
    )
  })
  await new Promise((resolve) => probeServer.listen(probeSockPath, resolve))
  t.after(() => new Promise((resolve) => probeServer.close(() => resolve())))

  const controlServer = http.createServer((req, res) => {
    assert.equal(req.url, '/project-control')
    assert.equal(req.headers['x-lody-local-control'], '1')
    assert.equal(req.headers['x-lody-local-token'], daemonToken)
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      receivedControlRequests.push(body)
      res.writeHead(200, { 'content-type': 'application/json' })
      if (body.type === 'local-project/list-dir') {
        res.end(
          JSON.stringify({
            ok: true,
            type: 'local-project/list-dir',
            result: { entries: [{ name: 'README.md', kind: 'file' }] }
          })
        )
      } else if (body.type === 'local-project/read-file') {
        res.end(
          JSON.stringify({
            ok: true,
            type: 'local-project/read-file',
            result: { content: 'hello from daemon', truncated: false }
          })
        )
      } else if (body.type === 'worktree/list-files') {
        res.end(
          JSON.stringify({
            ok: true,
            type: 'worktree/list-files',
            result: { files: ['src/index.ts'] }
          })
        )
      } else if (body.type === 'local-project/search-files') {
        res.end(
          JSON.stringify({
            ok: true,
            type: 'local-project/search-files',
            result: { files: ['src/app.ts'] }
          })
        )
      } else {
        res.end(JSON.stringify({ ok: false, type: body.type, error: 'unsupported' }))
      }
    })
  })
  await new Promise((resolve) => controlServer.listen(controlSockPath, resolve))
  t.after(() => new Promise((resolve) => controlServer.close(() => resolve())))

  const daemonRunFilePath = join(dir, 'daemon.json')
  writeFileSync(
    daemonRunFilePath,
    JSON.stringify({
      pid: process.pid,
      version: '1.0.0',
      startedAt: '2026-12-28T00:00:00.000Z',
      socketPath: probeSockPath,
      controlSocketPath: controlSockPath,
      terminalSocketPath: terminalSockPath,
      token: daemonToken
    })
  )

  const parentPort = new MockParentPort()
  const runtime = startAppServerBridgeRuntime({ parentPort })
  t.after(() => runtime.shutdown('test_cleanup'))

  await parentPort.waitForMessage((m) => m.type === 'bridge:ipc-ready')
  parentPort.deliver({
    type: 'bridge:configure',
    endpoint: appServer.sockPath,
    uiToken: 'ui-tok-tf',
    daemonRunFilePath,
    accountEpoch: 1,
    workspaceEpoch: 1
  })
  await parentPort.waitForMessage((m) => m.type === 'bridge:ready')

  const pair1 = new MockPortPair()
  const pair2 = new MockPortPair()
  const client1 = new AppServerBridgeClient()
  const client2 = new AppServerBridgeClient()
  t.after(() => {
    client1.close('test_done')
    client2.close('test_done')
  })
  client1.attachPort(pair1.port1)
  client2.attachPort(pair2.port1)
  const ready1 = new Promise((resolve) => client1.onReady(resolve))
  const ready2 = new Promise((resolve) => client2.onReady(resolve))

  parentPort.deliver(
    {
      type: 'attach-window',
      windowId: 701,
      portLeaseId: 'lease-701',
      scope: { accountId: 'acc-1', workspaceIds: ['*'], accountEpoch: 1, workspaceEpoch: 1 }
    },
    [pair1.port2]
  )
  parentPort.deliver(
    {
      type: 'attach-window',
      windowId: 702,
      portLeaseId: 'lease-702',
      scope: { accountId: 'acc-1', workspaceIds: ['*'], accountEpoch: 1, workspaceEpoch: 1 }
    },
    [pair2.port2]
  )
  await Promise.all([ready1, ready2])

  const bridge1 = createAppServerTerminalAndFilesBridge({
    client: client1,
    whenConnected: async () => {}
  })
  const bridge2 = createAppServerTerminalAndFilesBridge({
    client: client2,
    whenConnected: async () => {}
  })

  const events1 = []
  const events2 = []
  const stop1 = bridge1.handleOn('terminal.event', (ev) => events1.push(ev))
  const stop2 = bridge2.handleOn('terminal.event', (ev) => events2.push(ev))
  assert.ok(stop1 && stop2)
  t.after(() => {
    stop1()
    stop2()
  })

  // Open and attach a terminal in each window — each gets its own terminal socket.
  const open1 = await bridge1.handleInvoke('terminal.open', [
    { sessionId: 'sess-1', cols: 80, rows: 24 }
  ])
  const open2 = await bridge2.handleInvoke('terminal.open', [
    { sessionId: 'sess-2', cols: 80, rows: 24 }
  ])
  assert.equal(open1.terminalId, 'term-1')
  assert.equal(open2.terminalId, 'term-2')
  assert.equal(terminalSockets.size, 2)

  assert.equal(
    bridge1.handleSend('terminal.attach', { terminalId: 'term-1', cols: 80, rows: 24 }),
    true
  )
  assert.equal(
    bridge2.handleSend('terminal.attach', { terminalId: 'term-2', cols: 80, rows: 24 }),
    true
  )

  // Input sent over MessagePort arrives and echoes ONLY to the owning window.
  assert.equal(bridge1.handleSend('terminal.input', { terminalId: 'term-1', data: 'ls\n' }), true)
  assert.equal(bridge2.handleSend('terminal.input', { terminalId: 'term-2', data: 'pwd\n' }), true)

  const waitUntil = async (pred) => {
    const deadline = Date.now() + 2000
    while (!pred() && Date.now() < deadline) {
      await new Promise((r) => setImmediate(r))
    }
  }
  await waitUntil(() => events1.length >= 1 && events2.length >= 1)
  assert.deepEqual(events1, [{ type: 'data', terminalId: 'term-1', data: 'echo:ls\n' }])
  assert.deepEqual(events2, [{ type: 'data', terminalId: 'term-2', data: 'echo:pwd\n' }])

  // Unsolicited event for term-2 written on window 1's socket is filtered out,
  // while a subsequent event for term-1 on the same stream arrives in order.
  const sock1 = receivedTerminalMessages.find((m) => m.msg.sessionId === 'sess-1').sock
  sock1.write(`${JSON.stringify({ type: 'data', terminalId: 'term-2', data: 'leak' })}\n`)
  sock1.write(`${JSON.stringify({ type: 'data', terminalId: 'term-1', data: 'ok-after-leak' })}\n`)
  await waitUntil(() => events1.length >= 2)
  assert.deepEqual(events1[1], { type: 'data', terminalId: 'term-1', data: 'ok-after-leak' })

  // Read-only project file reads flow directly to daemon control socket with machineId from probe.
  const dirRes = await bridge1.handleInvoke('localProjects.listDir', ['ws-1', 'proj-1', ''])
  assert.deepEqual(dirRes, { entries: [{ name: 'README.md', kind: 'file' }] })
  const fileRes = await bridge1.handleInvoke('localProjects.readFile', [
    'ws-1',
    'proj-1',
    'README.md'
  ])
  assert.deepEqual(fileRes, { content: 'hello from daemon', truncated: false })
  const wtRes = await bridge1.handleInvoke('localProjects.listSessionWorktreeFiles', [
    'org/repo',
    'sess-1'
  ])
  assert.deepEqual(wtRes, { files: ['src/index.ts'] })
  const searchRes = await bridge1.handleInvoke('localProjects.control', [
    {
      type: 'local-project/search-files',
      workspaceId: 'ws-1',
      localProjectId: 'proj-1',
      query: 'app'
    }
  ])
  assert.deepEqual(searchRes, {
    ok: true,
    type: 'local-project/search-files',
    result: { files: ['src/app.ts'] }
  })
  assert.equal(receivedControlRequests.length, 4)
  assert.ok(receivedControlRequests.every((r) => r.machineId === 'mach-local-1'))

  // Mutating project actions and clipboard stay on Main fallback, and direct bridge calls are forbidden.
  assert.equal(
    bridge1.handleInvoke('localProjects.checkoutBranch', ['ws-1', 'proj-1', 'main']),
    undefined
  )
  assert.equal(
    bridge1.handleInvoke('localProjects.control', [
      { type: 'local-project/checkout-branch', workspaceId: 'ws-1', localProjectId: 'proj-1' }
    ]),
    undefined
  )
  assert.equal(bridge1.handleInvoke('terminal.readClipboardText', []), undefined)
  await assert.rejects(
    client1.request('local-project/read', {
      request: {
        type: 'local-project/checkout-branch',
        workspaceId: 'ws-1',
        localProjectId: 'proj-1',
        branchName: 'main'
      }
    }),
    (err) => err.code === -32002
  )

  // Reloading window 1 releases ONLY window 1's terminal socket; window 2 keeps working.
  parentPort.deliver({
    type: 'detach-window',
    windowId: 701,
    portLeaseId: 'lease-701',
    reason: 'did-navigate'
  })
  await waitUntil(() => terminalClosedSockets.length === 1)
  assert.equal(terminalSockets.size, 1)

  bridge2.handleSend('terminal.input', { terminalId: 'term-2', data: 'still-alive\n' })
  await waitUntil(() => events2.length >= 2)
  assert.deepEqual(events2[1], {
    type: 'data',
    terminalId: 'term-2',
    data: 'echo:still-alive\n'
  })

  // Fail-closed Zod validation rejects malformed terminal server events and tears down the socket.
  const sock2 = receivedTerminalMessages.find((m) => m.msg.sessionId === 'sess-2').sock
  sock2.write(`${JSON.stringify({ type: 'opened', terminalId: 123 })}\n`)
  await waitUntil(() => terminalClosedSockets.length === 2)
  assert.equal(terminalSockets.size, 0)
  assert.equal(events2.length, 2)
})

void test('per-window Loro data plane authenticates over MessagePort, isolates windows, closes on reload, honors enable/wake, redials after daemon restart, and falls back when Rust mode is off', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-dp-bridge-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const appServer = makeFakeUdsServer()
  await appServer.start()
  t.after(() => appServer.close())

  const makeDataPlaneServer = async (sockPath, expectedToken) => {
    const sockets = new Set()
    const closedSockets = []
    const received = []
    const server = net.createServer((sock) => {
      sockets.add(sock)
      let buf = ''
      let authed = false
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let nl = buf.indexOf('\n')
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (line) {
            const msg = JSON.parse(line)
            if (!authed) {
              if (msg.type === 'authenticate' && msg.token === expectedToken) {
                authed = true
                sock.write(`${JSON.stringify({ type: 'authenticated' })}\n`)
              } else {
                sock.destroy()
              }
            } else {
              received.push({ sock, msg })
              if (msg.type === 'machine-monitor') {
                sock.write(
                  `${JSON.stringify({
                    type: 'update',
                    protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
                    workspaceId: msg.workspaceId,
                    peerId: msg.peerId,
                    room: { scope: 'meta' },
                    payload: { kind: 'doc-update', dataBase64: msg.dataBase64 }
                  })}\n`
                )
              }
            }
          }
          nl = buf.indexOf('\n')
        }
      })
      sock.on('close', () => {
        sockets.delete(sock)
        closedSockets.push(sock)
      })
    })
    await new Promise((resolve) => server.listen(sockPath, resolve))
    return {
      sockets,
      closedSockets,
      received,
      close: () =>
        new Promise((resolve) => {
          for (const s of sockets) s.destroy()
          server.close(() => resolve())
        })
    }
  }

  const dpSock1 = join(dir, 'dp1.sock')
  const token1 = 'b'.repeat(64)
  const dpServer1 = await makeDataPlaneServer(dpSock1, token1)
  t.after(() => dpServer1.close())

  const daemonRunFilePath = join(dir, 'daemon.json')
  writeFileSync(
    daemonRunFilePath,
    JSON.stringify({
      pid: process.pid,
      version: '1.0.0',
      startedAt: '2026-12-28T00:00:00.000Z',
      socketPath: join(dir, 'probe.sock'),
      controlSocketPath: join(dir, 'control.sock'),
      dataPlaneSocketPath: dpSock1,
      token: token1
    })
  )

  const parentPort = new MockParentPort()
  const runtime = startAppServerBridgeRuntime({ parentPort })
  t.after(() => runtime.shutdown('test_cleanup'))

  await parentPort.waitForMessage((m) => m.type === 'bridge:ipc-ready')
  parentPort.deliver({
    type: 'bridge:configure',
    endpoint: appServer.sockPath,
    uiToken: 'ui-tok-dp',
    daemonRunFilePath,
    localAgentEnabled: true,
    accountEpoch: 1,
    workspaceEpoch: 1
  })
  await parentPort.waitForMessage((m) => m.type === 'bridge:ready')

  const pair1 = new MockPortPair()
  const pair2 = new MockPortPair()
  const client1 = new AppServerBridgeClient()
  const client2 = new AppServerBridgeClient()
  t.after(() => {
    client1.close('test_done')
    client2.close('test_done')
  })
  client1.attachPort(pair1.port1)
  client2.attachPort(pair2.port1)
  const ready1 = new Promise((resolve) => client1.onReady(resolve))
  const ready2 = new Promise((resolve) => client2.onReady(resolve))

  parentPort.deliver(
    {
      type: 'attach-window',
      windowId: 801,
      portLeaseId: 'lease-801',
      scope: { accountId: 'acc-1', workspaceIds: ['*'], accountEpoch: 1, workspaceEpoch: 1 }
    },
    [pair1.port2]
  )
  parentPort.deliver(
    {
      type: 'attach-window',
      windowId: 802,
      portLeaseId: 'lease-802',
      scope: { accountId: 'acc-1', workspaceIds: ['*'], accountEpoch: 1, workspaceEpoch: 1 }
    },
    [pair2.port2]
  )
  await Promise.all([ready1, ready2])

  const bridge1 = createAppServerTerminalAndFilesBridge({
    client: client1,
    whenConnected: async () => {}
  })
  const bridge2 = createAppServerTerminalAndFilesBridge({
    client: client2,
    whenConnected: async () => {}
  })

  const status1 = []
  const status2 = []
  const events1 = []
  const events2 = []
  const stops = [
    bridge1.handleOn('loro.status', (s) => status1.push(s)),
    bridge2.handleOn('loro.status', (s) => status2.push(s)),
    bridge1.handleOn('loro.event', (e) => events1.push(e)),
    bridge2.handleOn('loro.event', (e) => events2.push(e))
  ]
  t.after(() => stops.forEach((s) => s?.()))

  const waitUntil = async (pred) => {
    const deadline = Date.now() + 2000
    while (!pred() && Date.now() < deadline) {
      await new Promise((r) => setImmediate(r))
    }
  }

  assert.equal(bridge1.handleSend('loro.subscribe', null), true)
  assert.equal(bridge2.handleSend('loro.subscribe', null), true)
  await waitUntil(() => status1.at(-1) === true && status2.at(-1) === true)
  assert.equal(dpServer1.sockets.size, 2)
  assert.equal(await bridge1.handleInvoke('loro.isConnected', []), true)
  assert.equal(await bridge2.handleInvoke('loro.isConnected', []), true)

  // Window 1 and Window 2 send and receive events only on their own sockets.
  const payload1 = Buffer.from('from-w1').toString('base64')
  const payload2 = Buffer.from('from-w2').toString('base64')
  bridge1.handleSend('loro.send', {
    type: 'machine-monitor',
    protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
    workspaceId: 'ws-1',
    peerId: 'p1',
    dataBase64: payload1
  })
  bridge2.handleSend('loro.send', {
    type: 'machine-monitor',
    protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
    workspaceId: 'ws-1',
    peerId: 'p2',
    dataBase64: payload2
  })
  await waitUntil(() => events1.length === 1 && events2.length === 1)
  assert.equal(events1[0].payload.dataBase64, payload1)
  assert.equal(events2[0].payload.dataBase64, payload2)

  // Fail-closed Zod validation drops invalid inbound data-plane frames and rejects invalid outbound payloads.
  const w2Errors = []
  const stopW2Error = client2.onError((err) => w2Errors.push(err))
  t.after(() => stopW2Error())
  const w2Socket = [...dpServer1.sockets].find((s) =>
    dpServer1.received.some((r) => r.sock === s && r.msg.peerId === 'p2')
  )
  assert.ok(w2Socket)
  w2Socket.write(
    `${JSON.stringify({
      type: 'update',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION - 1,
      workspaceId: 'ws-1',
      peerId: 'p2',
      room: { scope: 'meta' },
      payload: { kind: 'doc-update', dataBase64: payload1 }
    })}\n`
  )
  w2Socket.write(`${JSON.stringify({ type: 'unknown_legacy_event', workspaceId: 'ws-1' })}\n`)
  w2Socket.write(
    `${JSON.stringify({
      type: 'update',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId: 'ws-1',
      peerId: 'p2',
      room: { scope: 'meta' },
      payload: { kind: 'doc-update', dataBase64: payload2 }
    })}\n`
  )
  await waitUntil(() => events2.length === 2)
  assert.equal(events2[1].type, 'update')
  assert.equal(events2[1].payload.dataBase64, payload2)

  const receivedBeforeInvalid = dpServer1.received.length
  bridge2.handleSend('loro.send', {
    type: 'machine-monitor',
    protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION - 1,
    workspaceId: 'ws-1',
    peerId: 'p2',
    dataBase64: payload2
  })
  await waitUntil(() => w2Errors.length === 1)
  assert.equal(w2Errors[0].code, 'invalid_message')
  assert.equal(dpServer1.received.length, receivedBeforeInvalid)

  // Reloading window 1 closes ONLY window 1's data-plane socket (detaching its peers).
  parentPort.deliver({
    type: 'detach-window',
    windowId: 801,
    portLeaseId: 'lease-801',
    reason: 'did-navigate'
  })
  await waitUntil(() => dpServer1.closedSockets.length === 1)
  assert.equal(dpServer1.sockets.size, 1)

  // Disabling local agent drops window 2's data-plane socket and flips status false.
  parentPort.deliver({ type: 'bridge:data-plane-control', enabled: false })
  await waitUntil(() => status2.at(-1) === false && dpServer1.sockets.size === 0)
  assert.equal(await bridge2.handleInvoke('loro.isConnected', []), false)

  // Re-enabling local agent reconnects window 2.
  parentPort.deliver({ type: 'bridge:data-plane-control', enabled: true })
  await waitUntil(() => status2.at(-1) === true && dpServer1.sockets.size === 1)

  // Daemon restart with a new socket + token: wake redials immediately.
  const dpSock2 = join(dir, 'dp2.sock')
  const token2 = 'c'.repeat(64)
  const dpServer2 = await makeDataPlaneServer(dpSock2, token2)
  t.after(() => dpServer2.close())
  writeFileSync(
    daemonRunFilePath,
    JSON.stringify({
      pid: process.pid,
      version: '1.0.0',
      startedAt: '2026-12-28T00:00:01.000Z',
      socketPath: join(dir, 'probe.sock'),
      controlSocketPath: join(dir, 'control.sock'),
      dataPlaneSocketPath: dpSock2,
      token: token2
    })
  )
  await dpServer1.close()
  await waitUntil(() => status2.at(-1) === false)

  parentPort.deliver({ type: 'bridge:data-plane-control', wake: true })
  await waitUntil(() => status2.at(-1) === true && dpServer2.sockets.size === 1)
  assert.equal(await bridge2.handleInvoke('loro.isConnected', []), true)
})

void test('authorizeUiClientRpc extracts desktopWorkspace payload workspaceId and enforces window scope', () => {
  const localScope = {
    accountId: 'local:u1',
    workspaceIds: [LOCAL_WORKSPACES_SCOPE],
    accountEpoch: 1,
    workspaceEpoch: 1
  }
  const explicitScope = {
    accountId: 'acc-1',
    workspaceIds: ['ws-allowed'],
    accountEpoch: 1,
    workspaceEpoch: 1
  }

  // camelCase payload.workspaceId
  assert.deepEqual(
    authorizeUiClientRpc(
      METHOD_CLIENT_EXECUTE,
      {
        command: {
          domain: 'extended',
          namespace: 'desktopWorkspace',
          action: 'available',
          payload: { workspaceId: 'lw_local_1' }
        }
      },
      localScope
    ),
    { ok: true, workspaceId: 'lw_local_1' }
  )
  assert.equal(
    authorizeUiClientRpc(
      METHOD_CLIENT_EXECUTE,
      {
        command: {
          domain: 'extended',
          namespace: 'desktopWorkspace',
          action: 'available',
          payload: { workspaceId: 'ws-cloud-denied' }
        }
      },
      localScope
    ).ok,
    false
  )

  // Non-canonical payload.workspace_id without canonical payload.workspaceId is rejected.
  assert.equal(
    authorizeUiClientRpc(
      METHOD_CLIENT_EXECUTE,
      {
        command: {
          domain: 'extended',
          namespace: 'desktopWorkspace',
          action: 'available',
          payload: { workspace_id: 'ws-allowed' }
        }
      },
      explicitScope
    ).ok,
    false
  )

  // Matching secondary fields are allowed; conflicting or non-string fields are rejected.
  assert.deepEqual(
    authorizeUiClientRpc(
      METHOD_CLIENT_EXECUTE,
      {
        command: {
          domain: 'extended',
          namespace: 'desktopWorkspace',
          action: 'available',
          workspaceId: 'ws-allowed',
          payload: { workspaceId: 'ws-allowed' }
        }
      },
      explicitScope
    ),
    { ok: true, workspaceId: 'ws-allowed' }
  )
  const conflictingDesktopCommands = [
    {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      action: 'available',
      workspaceId: 'lw_ok',
      payload: { workspaceId: 'ws-secret' }
    },
    {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      action: 'available',
      workspace_id: 'lw_ok',
      payload: { workspaceId: 'ws-secret' }
    },
    {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      action: 'available',
      payload: { workspaceId: 'ws-allowed', workspace_id: 'ws-secret' }
    },
    {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      action: 'available',
      workspaceId: 'ws-allowed',
      payload: {}
    },
    {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      action: 'available',
      payload: { workspaceId: 123 }
    },
    {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      action: 'available',
      workspaceId: null,
      payload: { workspaceId: 'ws-allowed' }
    }
  ]
  for (const command of conflictingDesktopCommands) {
    assert.equal(
      authorizeUiClientRpc(
        METHOD_CLIENT_EXECUTE,
        { command },
        { ...explicitScope, workspaceIds: ['*'] }
      ).ok,
      false,
      `expected rejection for desktopWorkspace command: ${JSON.stringify(command)}`
    )
  }

  // e2ee commands use cmd.workspace_id as canonical and reject conflicting/non-string fields.
  const conflictingE2eeCommands = [
    { domain: 'e2ee', action: 'desktop_status', workspace_id: 'lw_ok', workspaceId: 'ws-secret' },
    {
      domain: 'e2ee',
      action: 'desktop_status',
      workspace_id: 'lw_ok',
      payload: { workspaceId: 'ws-secret' }
    },
    {
      domain: 'e2ee',
      action: 'desktop_status',
      workspace_id: 'lw_ok',
      payload: { workspace_id: 'ws-secret' }
    },
    { domain: 'e2ee', action: 'desktop_status', workspace_id: 42 },
    { domain: 'e2ee', action: 'desktop_status', payload: { workspaceId: 'ws-secret' } }
  ]
  for (const command of conflictingE2eeCommands) {
    assert.equal(
      authorizeUiClientRpc(
        METHOD_CLIENT_EXECUTE,
        { command },
        { ...explicitScope, workspaceIds: ['*'] }
      ).ok,
      false,
      `expected rejection for e2ee command: ${JSON.stringify(command)}`
    )
  }
})

void test('authorizeUiClientRpc keeps targeted account pairing scoped to the account', () => {
  const hint = { workspaceId: 'ws-pair-1', name: 'Encrypted Vault', genesisHash: 'a'.repeat(64) }
  const command = {
    domain: 'e2ee',
    action: 'desktop_request_account_pairing',
    workspace_id: '__account__',
    payload: { workspaceId: hint.workspaceId, deviceName: 'Studio-Mac', hints: [hint] }
  }
  const authorize = (cmd, workspaceIds = ['*']) =>
    authorizeUiClientRpc(
      METHOD_CLIENT_EXECUTE,
      { command: cmd },
      {
        accountId: 'acct-1',
        workspaceIds,
        accountEpoch: 1,
        workspaceEpoch: 1
      }
    )

  assert.deepEqual(authorize(command), { ok: true, workspaceId: '__account__' })
  assert.equal(authorize(command, [hint.workspaceId]).ok, false)
  for (const invalid of [
    { ...command, action: 'desktop_approve_account_pairing' },
    { ...command, workspace_id: 'ws-other' },
    { ...command, workspaceId: hint.workspaceId },
    { ...command, payload: { workspace_id: hint.workspaceId } },
    { ...command, payload: { workspaceId: 42 } },
    { ...command, payload: { workspaceId: ' ' } }
  ]) {
    assert.equal(authorize(invalid).ok, false, JSON.stringify(invalid))
  }
})

void test('workspace-scoped bridge:access-fence isolates Window A (ws-a) from Window B (ws-b)', async (t) => {
  const server = makeFakeUdsServer()
  await server.start()
  t.after(() => server.close())

  const parentPort = new MockParentPort()
  const runtime = startAppServerBridgeRuntime({
    parentPort,
    parentPid: process.pid,
    probePid: () => {},
    exit: () => {}
  })
  t.after(() => runtime.shutdown('test_done'))

  parentPort.deliver({
    type: 'bridge:configure',
    endpoint: server.sockPath,
    uiToken: 'ui-scoped-fence-token',
    accountEpoch: 5,
    workspaceEpoch: 3
  })
  await parentPort.waitForMessage((m) => m.type === 'bridge:ready')

  const attach = async (windowId, workspaceIds) => {
    const pair = new MockPortPair()
    const client = new AppServerBridgeClient()
    client.attachPort(pair.port1)
    const fences = []
    const ready = new Promise((resolve) => client.onReady(resolve))
    client.onFenceUpdated((ev) => fences.push(ev))
    parentPort.deliver(
      {
        type: 'attach-window',
        windowId,
        scope: { accountId: 'acc-1', workspaceIds, accountEpoch: 5, workspaceEpoch: 3 }
      },
      [pair.port2]
    )
    await ready
    return { client, fences }
  }

  const winA = await attach(101, ['*'])
  const winB = await attach(102, ['*'])
  t.after(() => {
    winA.client.close('test_done')
    winB.client.close('test_done')
  })

  // Record accessed workspaces and hold one in-flight request per window.
  const pendingA = winA.client
    .request(METHOD_CLIENT_EXECUTE, {
      command: {
        domain: 'extended',
        namespace: 'desktopWorkspace',
        action: 'inspect',
        schema_version: 1,
        payload: { workspaceId: 'ws-a' }
      },
      defer: true,
      tag: 'a'
    })
    .catch((err) => {
      throw err
    })
  // Attach rejection handler so closing winA during teardown never emits unhandledRejection.
  pendingA.catch(() => {})
  const pendingB = winB.client.request(METHOD_CLIENT_EXECUTE, {
    command: {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      action: 'inspect',
      schema_version: 1,
      payload: { workspaceId: 'ws-b' }
    },
    defer: true,
    tag: 'b'
  })
  await new Promise((r) => {
    const check = () => {
      const seenA = server.receivedRpcs.some((rpc) => rpc.params?.tag === 'a')
      const seenB = server.receivedRpcs.some((rpc) => rpc.params?.tag === 'b')
      if (seenA && seenB) return r()
      setImmediate(check)
    }
    check()
  })

  // A spoofed desktopWorkspace call (conflicting top-level workspaceId vs payload.workspaceId)
  // on Window B must be rejected before forwarding and must never poison accessedWorkspaceIds.
  await assert.rejects(
    winB.client.request(METHOD_CLIENT_EXECUTE, {
      command: {
        domain: 'extended',
        namespace: 'desktopWorkspace',
        action: 'available',
        schema_version: 1,
        workspaceId: 'lw_ok',
        payload: { workspaceId: 'ws-a' }
      }
    }),
    (err) => err.code === -32002
  )

  const appliedPromise = parentPort.waitForMessage((m) => m.type === 'bridge:access-fence-applied')
  parentPort.deliver({
    type: 'bridge:access-fence',
    accountEpoch: 5,
    workspaceEpoch: 4,
    workspaceId: 'ws-a',
    reason: 'member_removed'
  })
  const applied = await appliedPromise
  assert.deepEqual(applied.fencedWindowIds, [101])
  assert.equal(applied.workspaceId, 'ws-a')

  server.flushDeferred()

  // Window B completes its in-flight ws-b RPC and subsequent ws-b RPCs uninterrupted.
  const resB = await pendingB
  assert.equal(resB.deferred, true)
  assert.equal(winB.fences.length, 0)
  const followUpB = await winB.client.request(METHOD_CLIENT_EXECUTE, {
    command: {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      action: 'available',
      schema_version: 1,
      payload: { workspaceId: 'ws-b' }
    }
  })
  assert.equal(followUpB.echoMethod, METHOD_CLIENT_EXECUTE)

  // Window A received fence-updated, dropped its in-flight reply, and rejects new RPCs on old port.
  let settledA = false
  void pendingA.then(
    () => {
      settledA = true
    },
    () => {
      settledA = true
    }
  )
  await new Promise((r) => setImmediate(r))
  assert.equal(winA.fences.length, 1)
  assert.equal(winA.fences[0].workspaceEpoch, 4)
  assert.equal(settledA, false)
  await assert.rejects(
    winA.client.request(METHOD_CLIENT_EXECUTE, {
      command: {
        domain: 'extended',
        namespace: 'desktopWorkspace',
        action: 'available',
        schema_version: 1,
        payload: { workspaceId: 'ws-a' }
      }
    }),
    (err) => err.code === -32050
  )
})

void test('WindowBridgeConnection sends periodic Ack frames during server push bursts and suppresses redundant Acks during bidirectional traffic', async (t) => {
  const appServer = makeFakeUdsServer()
  await appServer.start()
  t.after(() => appServer.close())

  const parentPort = new MockParentPort()
  const runtime = startAppServerBridgeRuntime({ parentPort })
  t.after(() => runtime.shutdown('test_cleanup'))

  await parentPort.waitForMessage((m) => m.type === 'bridge:ipc-ready')
  parentPort.deliver({
    type: 'bridge:configure',
    endpoint: appServer.sockPath,
    uiToken: 'ui-tok-ack',
    accountEpoch: 1,
    workspaceEpoch: 1
  })
  await parentPort.waitForMessage((m) => m.type === 'bridge:ready')

  const pair = new MockPortPair()
  const client = new AppServerBridgeClient()
  t.after(() => client.close('test_done'))
  client.attachPort(pair.port1)
  const ready = new Promise((resolve) => client.onReady(resolve))
  const receivedNotes = []
  client.onNotification((note) => receivedNotes.push(note))

  parentPort.deliver(
    {
      type: 'attach-window',
      windowId: 901,
      portLeaseId: 'lease-901',
      scope: { accountId: 'acc-1', workspaceIds: ['ws-1'], accountEpoch: 1, workspaceEpoch: 1 }
    },
    [pair.port2]
  )
  await ready

  const sock = appServer.getSockets()[0]
  assert.ok(sock)

  const waitUntil = async (pred) => {
    const deadline = Date.now() + 2000
    while (!pred() && Date.now() < deadline) {
      await new Promise((r) => setImmediate(r))
    }
  }

  // Wait for initial handshake initialized notification before counting standalone Acks.
  await waitUntil(() => appServer.receivedRpcs.some((r) => r.method === METHOD_INITIALIZED))
  appServer.receivedFrames.length = 0

  // Push 32 server notifications with zero outbound RPCs -> bridge must emit 2 Ack frames (seqId 17 and 33, i.e., +16 each).
  const initialAckCount = () => appServer.receivedFrames.filter((f) => f.kind === 'ack').length
  for (let i = 0; i < 32; i += 1) {
    appServer.sendNotification(sock, METHOD_DESKTOP_WORKSPACE_EVENT, {
      workspaceId: 'ws-1',
      channel: 'update',
      payload: { idx: i }
    })
  }
  await waitUntil(() => receivedNotes.length === 32 && initialAckCount() === 2)
  const ackFrames = appServer.receivedFrames.filter((f) => f.kind === 'ack')
  assert.equal(ackFrames.length, 2)
  assert.ok(ackFrames[1].ackId >= ackFrames[0].ackId + 16)

  // Bidirectional traffic: alternate server push and client RPC -> ackId piggybacks and markAckSent prevents standalone Ack frames.
  appServer.receivedFrames.length = 0
  for (let i = 0; i < 20; i += 1) {
    const prevLen = receivedNotes.length
    appServer.sendNotification(sock, METHOD_DESKTOP_WORKSPACE_EVENT, {
      workspaceId: 'ws-1',
      channel: 'update',
      payload: { bi: i }
    })
    await waitUntil(() => receivedNotes.length === prevLen + 1)
    await client.request(METHOD_CLIENT_EXECUTE, {
      command: {
        domain: 'extended',
        namespace: 'desktopWorkspace',
        action: 'ping',
        payload: { workspaceId: 'ws-1' }
      }
    })
  }
  const biAcks = appServer.receivedFrames.filter((f) => f.kind === 'ack')
  const biRpcs = appServer.receivedFrames.filter((f) => f.kind === 'rpc_json')
  assert.equal(biAcks.length, 0)
  assert.equal(biRpcs.length, 20)
  assert.ok(biRpcs[19].ackId > biRpcs[0].ackId)
})

void test('non-JSON payloads (BigInt and cyclic objects) fail locally in AppServerBridgeClient and are isolated in WindowBridgeConnection without affecting sibling windows', async (t) => {
  const appServer = makeFakeUdsServer()
  await appServer.start()
  t.after(() => appServer.close())

  const parentPort = new MockParentPort()
  const runtime = startAppServerBridgeRuntime({ parentPort })
  t.after(() => runtime.shutdown('test_cleanup'))

  await parentPort.waitForMessage((m) => m.type === 'bridge:ipc-ready')
  parentPort.deliver({
    type: 'bridge:configure',
    endpoint: appServer.sockPath,
    uiToken: 'ui-tok-isolation',
    accountEpoch: 1,
    workspaceEpoch: 1
  })
  await parentPort.waitForMessage((m) => m.type === 'bridge:ready')

  const pair1 = new MockPortPair()
  const pair2 = new MockPortPair()
  const client2 = new AppServerBridgeClient()
  t.after(() => {
    pair1.port1.close()
    client2.close('test_done')
  })
  client2.attachPort(pair2.port1)
  const ready2 = new Promise((resolve) => client2.onReady(resolve))

  const w1Messages = []
  pair1.port1.onmessage = (ev) => w1Messages.push(ev.data)
  pair1.port1.start()

  parentPort.deliver(
    {
      type: 'attach-window',
      windowId: 911,
      portLeaseId: 'lease-911',
      scope: { accountId: 'acc-1', workspaceIds: ['ws-1'], accountEpoch: 1, workspaceEpoch: 1 }
    },
    [pair1.port2]
  )
  parentPort.deliver(
    {
      type: 'attach-window',
      windowId: 912,
      portLeaseId: 'lease-912',
      scope: { accountId: 'acc-1', workspaceIds: ['ws-1'], accountEpoch: 1, workspaceEpoch: 1 }
    },
    [pair2.port2]
  )
  await ready2

  const waitUntil = async (pred) => {
    const deadline = Date.now() + 2000
    while (!pred() && Date.now() < deadline) {
      await new Promise((r) => setImmediate(r))
    }
  }
  await waitUntil(() => w1Messages.some((m) => m.type === 'ready'))

  // Client-side parity: AppServerBridgeClient rejects request() and throws notify() on BigInt/cyclic.
  const cyclic = { ok: true }
  cyclic.self = cyclic
  await assert.rejects(
    client2.request(METHOD_CLIENT_EXECUTE, {
      command: {
        domain: 'extended',
        namespace: 'desktopWorkspace',
        action: 'commit',
        payload: { patch: { seq: 1n } }
      }
    }),
    TypeError
  )
  await assert.rejects(
    client2.request(METHOD_CLIENT_EXECUTE, {
      command: {
        domain: 'extended',
        namespace: 'desktopWorkspace',
        action: 'commit',
        payload: cyclic
      }
    }),
    TypeError
  )
  assert.throws(
    () =>
      client2.notify(METHOD_CLIENT_EXECUTE, {
        command: {
          domain: 'extended',
          namespace: 'desktopWorkspace',
          action: 'ping',
          payload: { seq: 1n }
        }
      }),
    TypeError
  )
  assert.throws(
    () =>
      client2.notify(METHOD_CLIENT_EXECUTE, {
        command: {
          domain: 'extended',
          namespace: 'desktopWorkspace',
          action: 'ping',
          payload: cyclic
        }
      }),
    TypeError
  )

  // Raw MessagePort bypass: Window 1 sends BigInt & cyclic rpc-request and rpc-notification straight to the bridge.
  const largeCredit = APP_SERVER_PORT_REPLENISH_THRESHOLD + 64
  const badCommand = (payload) => ({
    command: {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      action: 'commit',
      payload:
        payload === cyclic
          ? Object.assign({ workspaceId: 'ws-1' }, payload)
          : { workspaceId: 'ws-1', ...payload }
    }
  })
  pair1.port1.postMessage({
    type: 'rpc-request',
    id: 'bad-bigint',
    method: METHOD_CLIENT_EXECUTE,
    params: badCommand({ patch: { seq: 1n } }),
    creditBytes: largeCredit,
    creditEpoch: 42
  })
  pair1.port1.postMessage({
    type: 'rpc-request',
    id: 'bad-cyclic',
    method: METHOD_CLIENT_EXECUTE,
    params: badCommand(cyclic),
    creditBytes: 64,
    creditEpoch: 42
  })
  pair1.port1.postMessage({
    type: 'rpc-notification',
    method: METHOD_CLIENT_EXECUTE,
    params: badCommand({ patch: { seq: 1n } }),
    creditBytes: 64,
    creditEpoch: 42
  })
  pair1.port1.postMessage({
    type: 'rpc-notification',
    method: METHOD_CLIENT_EXECUTE,
    params: badCommand(cyclic),
    creditBytes: 64,
    creditEpoch: 42
  })

  await waitUntil(
    () =>
      w1Messages.filter((m) => m.type === 'rpc-response').length === 2 &&
      w1Messages.filter((m) => m.type === 'error').length === 2 &&
      w1Messages.some((m) => m.type === 'credit')
  )

  const rpcResponses = w1Messages.filter((m) => m.type === 'rpc-response')
  assert.deepEqual(
    rpcResponses.map((r) => ({ id: r.id, code: r.error?.code })),
    [
      { id: 'bad-bigint', code: -32602 },
      { id: 'bad-cyclic', code: -32602 }
    ]
  )
  const errors = w1Messages.filter((m) => m.type === 'error')
  assert.deepEqual(
    errors.map((e) => e.code),
    ['invalid_message', 'invalid_message']
  )
  const creditAck = w1Messages.find((m) => m.type === 'credit')
  assert.ok(creditAck && creditAck.bytes >= largeCredit)

  // Window 2 stays completely healthy on the same shared bridge process.
  const okReply = await client2.request(METHOD_CLIENT_EXECUTE, {
    command: {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      action: 'ping',
      payload: { workspaceId: 'ws-1' }
    }
  })
  assert.equal(okReply.echoMethod, METHOD_CLIENT_EXECUTE)
  assert.equal(appServer.receivedRpcs.filter((r) => r.method === METHOD_CLIENT_EXECUTE).length, 1)
})

void test('next build restricts UiClient to canonical RPCs and remaining next* actions while rejecting removed legacy next RPCs', async (t) => {
  const localScope = {
    accountId: 'acc-1',
    workspaceIds: [LOCAL_WORKSPACES_SCOPE],
    accountEpoch: 1,
    workspaceEpoch: 1
  }
  const emptyScope = { ...localScope, workspaceIds: [] }
  const nextCmd = (action, payload = {}, extra = {}) => ({
    command: {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      schema_version: 1,
      action,
      payload,
      ...extra
    }
  })

  // Removed legacy next RPC wrappers are rejected even with a valid local workspaceId.
  for (const action of [
    'nextAttach',
    'nextCall',
    'nextReady',
    'nextAck',
    'nextClose',
    'nextStop',
    'nextLookup'
  ]) {
    assert.equal(
      authorizeUiClientRpc(METHOD_CLIENT_EXECUTE, nextCmd(action), localScope, true).ok,
      false,
      `expected ${action} without workspaceId to be rejected`
    )
    assert.equal(
      authorizeUiClientRpc(
        METHOD_CLIENT_EXECUTE,
        nextCmd(action, { workspaceId: 'lw_1' }),
        localScope,
        true
      ).ok,
      false,
      `expected removed legacy action ${action} to be rejected`
    )
    assert.equal(
      authorizeUiClientRpc(METHOD_CLIENT_EXECUTE, nextCmd(action), emptyScope, true).ok,
      false,
      `expected ${action} with empty scope to be rejected`
    )
  }

  // All retired local next* actions are rejected in both Next and normal builds.
  for (const action of ['nextManage', 'nextDrafts', 'nextBlocks', 'nextStatus', 'nextBody']) {
    assert.equal(
      authorizeUiClientRpc(
        METHOD_CLIENT_EXECUTE,
        nextCmd(action, { workspaceId: 'lw_1' }),
        localScope,
        true
      ).ok,
      false,
      `expected retired action ${action} to be rejected in Next build`
    )
    assert.equal(
      authorizeUiClientRpc(
        METHOD_CLIENT_EXECUTE,
        nextCmd(action, { workspaceId: 'lw_1' }),
        localScope,
        false
      ).ok,
      false,
      `expected retired action ${action} to be rejected in normal build`
    )
    assert.equal(
      authorizeUiClientRpc(METHOD_CLIENT_EXECUTE, nextCmd(action, {}), localScope, true).ok,
      false,
      `expected ${action} without workspaceId to be rejected`
    )
    assert.equal(
      authorizeUiClientRpc(
        METHOD_CLIENT_EXECUTE,
        nextCmd(action, { workspaceId: 'ws-cloud' }),
        localScope,
        true
      ).ok,
      false,
      `expected ${action} outside scope to be rejected`
    )
  }

  // Canonical workspace/attach allows omitted workspaceId for local scope and rejects empty scope.
  assert.deepEqual(authorizeUiClientRpc(METHOD_WORKSPACE_ATTACH, {}, localScope, true), {
    ok: true,
    workspaceId: undefined
  })
  assert.equal(authorizeUiClientRpc(METHOD_WORKSPACE_ATTACH, {}, emptyScope, true).ok, false)

  // Reject legacy desktopWorkspace, malformed next names, e2ee, other domains, and non-execute methods.
  for (const action of [
    'available',
    'roostReadTurns',
    'ping',
    'next',
    'NextAttach',
    ' nextAttach',
    'next_foo',
    'next-foo'
  ]) {
    assert.equal(
      authorizeUiClientRpc(
        METHOD_CLIENT_EXECUTE,
        nextCmd(action, { workspaceId: 'lw_1' }),
        localScope,
        true
      ).ok,
      false,
      `expected next build to reject action '${action}'`
    )
  }
  assert.equal(
    authorizeUiClientRpc(
      METHOD_CLIENT_EXECUTE,
      { command: { domain: 'e2ee', action: 'desktop_status', workspace_id: 'lw_1', payload: {} } },
      localScope,
      true
    ).ok,
    false
  )
  assert.equal(
    authorizeUiClientRpc(
      METHOD_CLIENT_EXECUTE,
      {
        command: {
          domain: 'extended',
          namespace: 'today',
          action: 'nextOpen',
          payload: { workspaceId: 'lw_1' }
        }
      },
      localScope,
      true
    ).ok,
    false
  )
  for (const [method, params] of [
    ['terminal/list', { sessionId: 's1' }],
    ['local-project/read', { request: { type: 'local-project/list-dir', workspaceId: 'lw_1' } }],
    ['loro/is-connected', undefined],
    ['loro/subscribe', undefined],
    ['loro/send', { type: 'sync', workspaceId: 'lw_1' }],
    [METHOD_INITIALIZE, {}]
  ]) {
    assert.equal(
      authorizeUiClientRpc(method, params, localScope, true).ok,
      false,
      `expected next build to reject method '${method}'`
    )
  }

  // Normal build retains legacy behavior.
  assert.equal(
    authorizeUiClientRpc(
      METHOD_CLIENT_EXECUTE,
      nextCmd('available', { workspaceId: 'lw_1' }),
      localScope,
      false
    ).ok,
    true
  )
  assert.equal(
    authorizeUiClientRpc(
      METHOD_CLIENT_EXECUTE,
      { command: { domain: 'e2ee', action: 'desktop_status', workspace_id: 'lw_1', payload: {} } },
      localScope,
      false
    ).ok,
    true
  )
  assert.equal(
    authorizeUiClientRpc(
      'local-project/read',
      { request: { type: 'local-project/list-dir', workspaceId: 'lw_1' } },
      localScope,
      false
    ).ok,
    true
  )

  // Notification filter permits only desktop-workspace/event channel 'next' for authorized workspaces.
  assert.equal(
    authorizeUiClientNotification(
      METHOD_DESKTOP_WORKSPACE_EVENT,
      { channel: 'next', payload: { workspaceId: 'lw_1', scopeId: 1, notice: {} } },
      localScope,
      true
    ),
    true
  )
  for (const [method, params] of [
    [METHOD_DESKTOP_WORKSPACE_EVENT, { channel: 'e2ee', payload: { workspaceId: 'lw_1' } }],
    [METHOD_DESKTOP_WORKSPACE_EVENT, { channel: 'doc', payload: { workspaceId: 'lw_1' } }],
    [METHOD_DESKTOP_WORKSPACE_EVENT, { channel: 'flock', payload: { workspaceId: 'lw_1' } }],
    [METHOD_DESKTOP_WORKSPACE_EVENT, { workspaceId: 'lw_1', kind: 'meta_changed' }],
    [METHOD_DESKTOP_WORKSPACE_EVENT, { channel: 'next', payload: { scopeId: 1 } }],
    [METHOD_DESKTOP_WORKSPACE_EVENT, { channel: 'next', payload: { workspaceId: 'ws-cloud' } }],
    ['loro/event', { workspaceId: 'lw_1' }],
    ['terminal/event', { type: 'output' }]
  ]) {
    assert.equal(
      authorizeUiClientNotification(method, params, localScope, true),
      false,
      `expected next build to drop notification ${method} ${JSON.stringify(params)}`
    )
  }

  // End-to-end runtime check: handshake succeeds, canonical top-level RPCs + remaining next* actions pass,
  // and removed legacy next RPCs are rejected.
  const server = makeFakeUdsServer({
    onRpc(parsed, sendRpcResponse) {
      if (parsed.method === METHOD_WORKSPACE_ATTACH) {
        sendRpcResponse(parsed.id, {
          scopeId: 7,
          workspaceId: 'lw_1',
          machineId: 'm1',
          userId: 'u1',
          capabilities: {
            pageReplace: true,
            viewDelta: 1,
            turnStop: true,
            inputSubmit: true,
            inputReceipt: true
          }
        })
        return true
      }
      if (parsed.method === METHOD_VIEW_WATCH || parsed.method === METHOD_VIEW_READ) {
        sendRpcResponse(parsed.id, {
          scopeId: 7,
          page: {
            revision: 1,
            items: [],
            before: null,
            after: null,
            consistency: 'snapshot',
            coverage: 'complete',
            sync: 'local'
          }
        })
        return true
      }
      if (parsed.method === METHOD_WATCH_CLOSE) {
        sendRpcResponse(parsed.id, { closed: true })
        return true
      }
      return false
    }
  })
  await server.start()
  t.after(() => server.close())

  const parentPort = new MockParentPort()
  const runtime = startAppServerBridgeRuntime({ parentPort, isNextBuild: true })
  t.after(() => runtime.shutdown('test_cleanup'))

  await parentPort.waitForMessage((m) => m.type === 'bridge:ipc-ready')
  parentPort.deliver({
    type: 'bridge:configure',
    endpoint: server.sockPath,
    uiToken: 'ui-next-token',
    accountEpoch: 1,
    workspaceEpoch: 1
  })
  await parentPort.waitForMessage((m) => m.type === 'bridge:ready')

  const pair = new MockPortPair()
  const client = new AppServerBridgeClient()
  t.after(() => client.close('test_done'))
  const notes = []
  client.onNotification((ev) => notes.push(ev))
  client.attachPort(pair.port1)
  const ready = new Promise((resolve) => client.onReady(resolve))
  parentPort.deliver(
    {
      type: 'attach-window',
      windowId: 901,
      scope: localScope
    },
    [pair.port2]
  )
  await ready
  const sock = server.getSockets()[0]
  assert.ok(sock)

  // Canonical workspace/attach with omitted workspaceId succeeds and records the attached scope.
  const attachReply = await client.request(METHOD_WORKSPACE_ATTACH, {}, { id: 1 })
  assert.equal(attachReply.scopeId, 7)
  assert.equal(attachReply.workspaceId, 'lw_1')

  const watchReply = await client.request(
    METHOD_VIEW_WATCH,
    {
      query: { kind: 'history', workspaceId: 'lw_1', sessionId: 's1', projection: 'messages' },
      window: { at: 'tail', rows: 20, bytes: 65536 },
      push: { frames: 1, bytes: 65536, replace: true }
    },
    { id: 2 }
  )
  assert.equal(watchReply.scopeId, 7)

  const readReply = await client.request(
    METHOD_VIEW_READ,
    {
      query: { kind: 'history', workspaceId: 'lw_1', sessionId: 's1', projection: 'messages' },
      window: { at: 'tail', rows: 20, bytes: 65536 }
    },
    { id: 3 }
  )
  assert.equal(readReply.scopeId, 7)

  // Canonical view/ack notification works on the active watch.
  client.notify(METHOD_VIEW_ACK, { watchId: 2, seenSeq: 1, revision: 1 }, { control: true })

  for (const retired of [
    'nextManage',
    'nextDrafts',
    'nextBlocks',
    'nextStatus',
    'nextBody',
    'nextAttach',
    'nextCall',
    'nextReady',
    'nextAck',
    'nextClose',
    'nextStop',
    'nextLookup'
  ]) {
    await assert.rejects(
      client.request(METHOD_CLIENT_EXECUTE, nextCmd(retired, { workspaceId: 'lw_1', data: {} })),
      (err) => err.code === -32002,
      `expected runtime rejection for retired action ${retired}`
    )
  }

  await assert.rejects(
    client.request(METHOD_CLIENT_EXECUTE, nextCmd('available', { workspaceId: 'lw_1' })),
    (err) => err.code === -32002
  )
  await assert.rejects(
    client.request(METHOD_CLIENT_EXECUTE, {
      command: { domain: 'e2ee', action: 'desktop_status', workspace_id: 'lw_1', payload: {} }
    }),
    (err) => err.code === -32002
  )
  await assert.rejects(
    client.request('local-project/read', {
      request: { type: 'local-project/list-dir', workspaceId: 'lw_1' }
    }),
    (err) => err.code === -32002
  )

  assert.deepEqual(
    server.receivedRpcs
      .filter((r) => r.method === METHOD_CLIENT_EXECUTE)
      .map((r) => r.params.command.action),
    []
  )

  // Canonical inbound view/changed (active watch) and scope/invalidated (attached scope) pass;
  // unknown watch/scope and non-next desktop-workspace/event notifications are dropped.
  server.sendNotification(sock, METHOD_DESKTOP_WORKSPACE_EVENT, {
    channel: 'e2ee',
    payload: { workspaceId: 'lw_1', secret: 'denied' }
  })
  server.sendNotification(sock, METHOD_VIEW_CHANGED, {
    watchId: 999,
    seq: 1,
    state: 'dirty'
  })
  server.sendNotification(sock, METHOD_SCOPE_INVALIDATED, {
    scopeId: 999
  })
  server.sendNotification(sock, METHOD_VIEW_CHANGED, {
    watchId: 2,
    seq: 1,
    state: 'dirty'
  })
  server.sendNotification(sock, METHOD_SCOPE_INVALIDATED, {
    scopeId: 7
  })

  const waitUntil = async (pred) => {
    const deadline = Date.now() + 2000
    while (!pred() && Date.now() < deadline) {
      await new Promise((r) => setImmediate(r))
    }
  }
  await waitUntil(() => notes.length >= 2)
  assert.deepEqual(notes, [
    {
      method: METHOD_VIEW_CHANGED,
      params: { watchId: 2, seq: 1, state: 'dirty' }
    },
    {
      method: METHOD_SCOPE_INVALIDATED,
      params: { scopeId: 7 }
    }
  ])
})

test('explicit Next cloud restricts UiClient to nextCloud, validates envelope, and local Next rejects nextCloud', () => {
  const emptyScope = {
    windowId: 1,
    workspaceIds: [],
    accountEpoch: 1,
    workspaceEpoch: 1
  }
  const cloudScope = {
    windowId: 2,
    workspaceIds: ['ws-allowed'],
    accountEpoch: 1,
    workspaceEpoch: 1
  }
  const nextCmd = (action, payload = {}, extra = {}) => ({
    command: {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      schema_version: 1,
      action,
      payload,
      ...extra
    }
  })

  // Directory/status/close ops allow omitted workspaceId even with an empty window scope.
  for (const payload of [
    { op: 'list' },
    { op: 'accountProfile' },
    { op: 'status' },
    { op: 'close', scopeId: 's-1' },
    { op: 'historyClose', scopeId: 's-1', historyId: 'h1' }
  ]) {
    assert.equal(
      authorizeUiClientRpc(
        METHOD_CLIENT_EXECUTE,
        nextCmd('nextCloud', payload),
        emptyScope,
        true,
        true
      ).ok,
      true,
      `expected empty scope to allow ${JSON.stringify(payload)}`
    )
  }

  // Workspace-scoped ops require matching authorized workspaceId.
  for (const payload of [
    { op: 'accountEntitlement', workspaceId: 'ws-allowed' },
    { op: 'accountUsage', workspaceId: 'ws-allowed', range: 'week' },
    { op: 'status', workspaceId: 'ws-allowed' },
    { op: 'open', workspaceId: 'ws-allowed' },
    { op: 'sessions', workspaceId: 'ws-allowed', scopeId: 's-1' },
    { op: 'sessionsWait', workspaceId: 'ws-allowed', scopeId: 's-1' },
    { op: 'reconnect', workspaceId: 'ws-allowed' },
    ...[
      'history',
      'historyWait',
      'inputState',
      'inputSubmit',
      'inputReceipt',
      'turnStop',
      'createOptions',
      'createSubmit',
      'createReceipt',
      'encryptedStatus',
      'encryptedReceive',
      'encryptedOpen',
      'encryptedWait',
      'pairStart',
      'pairCheck',
      'pairCancel',
      'pairInspect'
    ].map((op) => ({ op, workspaceId: 'ws-allowed', scopeId: 's-1' }))
  ]) {
    assert.equal(
      authorizeUiClientRpc(
        METHOD_CLIENT_EXECUTE,
        nextCmd('nextCloud', payload),
        cloudScope,
        true,
        true
      ).ok,
      true,
      `expected cloud scope to allow ${JSON.stringify(payload)}`
    )
    assert.equal(
      authorizeUiClientRpc(
        METHOD_CLIENT_EXECUTE,
        nextCmd('nextCloud', payload),
        emptyScope,
        true,
        true
      ).ok,
      false,
      `expected empty scope to reject ${JSON.stringify(payload)}`
    )
  }

  // Rejects conflicts, wrong workspace, missing/extraneous workspaceId, unknown ops, and non-nextCloud actions.
  const deniedCloud = [
    nextCmd('nextCloud', { op: 'accountProfile', workspaceId: 'ws-allowed' }),
    nextCmd('nextCloud', { op: 'accountEntitlement' }),
    nextCmd('nextCloud', { op: 'accountUsage', range: 'month' }),
    nextCmd('nextCloud', { op: 'accountUsage', workspaceId: 'ws-other' }),
    nextCmd('nextCloud', { op: 'accountEntitlement', workspaceId: 'ws-other' }),
    nextCmd('nextCloud', { op: 'createBillingPortalSession', workspaceId: 'ws-allowed' }),
    nextCmd('nextCloud', { op: 'createCheckoutSession', workspaceId: 'ws-allowed' }),
    nextCmd('nextCloud', { op: 'open', workspaceId: 'ws-other' }),
    nextCmd('nextCloud', { op: 'status', workspaceId: 'ws-other' }),
    nextCmd('nextCloud', { op: 'open' }),
    nextCmd('nextCloud', { op: 'sessions', scopeId: 's-1' }),
    nextCmd('nextCloud', { op: 'sessionsWait', scopeId: 's-1' }),
    nextCmd('nextCloud', { op: 'sessionsWait', workspaceId: 'ws-other', scopeId: 's-1' }),
    nextCmd('nextCloud', { op: 'reconnect' }),
    nextCmd('nextCloud', { op: 'list', workspaceId: 'ws-allowed' }),
    nextCmd('nextCloud', { op: 'close', scopeId: 's-1', workspaceId: 'ws-allowed' }),
    nextCmd('nextCloud', { op: 'open', workspaceId: 'ws-allowed' }, { workspaceId: 'ws-other' }),
    nextCmd('nextCloud', { op: 'open', workspaceId: 'ws-allowed', workspace_id: 'ws-other' }),
    nextCmd('nextCloud', { op: 'delete', workspaceId: 'ws-allowed' }),
    nextCmd('nextCloud', null),
    nextCmd('nextAttach', {}),
    nextCmd('nextCall', { workspaceId: 'ws-allowed', data: {} }),
    {
      command: { domain: 'e2ee', action: 'desktop_status', workspace_id: 'ws-allowed', payload: {} }
    }
  ]
  for (const params of deniedCloud) {
    assert.equal(
      authorizeUiClientRpc(METHOD_CLIENT_EXECUTE, params, cloudScope, true, true).ok,
      false,
      `expected Next cloud to reject ${JSON.stringify(params)}`
    )
  }

  // Local Next strictly rejects nextCloud.
  for (const payload of [
    { op: 'sessionsWait', workspaceId: 'ws-allowed', scopeId: 's-1' },
    { op: 'accountProfile' },
    { op: 'accountEntitlement', workspaceId: 'ws-allowed' },
    { op: 'accountUsage', workspaceId: 'ws-allowed', range: 'week' }
  ]) {
    assert.equal(
      authorizeUiClientRpc(
        METHOD_CLIENT_EXECUTE,
        nextCmd('nextCloud', payload),
        cloudScope,
        true,
        false
      ).ok,
      false
    )
  }
  assert.equal(
    authorizeUiClientRpc(
      METHOD_CLIENT_EXECUTE,
      nextCmd('nextCloud', { op: 'list' }),
      { windowId: 3, workspaceIds: ['lw_1'], accountEpoch: 1, workspaceEpoch: 1 },
      true,
      false
    ).ok,
    false
  )

  // Next cloud drops push notifications.
  assert.equal(
    authorizeUiClientNotification(
      METHOD_DESKTOP_WORKSPACE_EVENT,
      { channel: 'next', payload: { workspaceId: 'ws-allowed', scopeId: 1 } },
      cloudScope,
      true,
      true
    ),
    false
  )
})

void test('Phase 1C: canonical wire constants and strict fail-closed auth matrix', () => {
  assert.equal(JSONRPC_ERROR_CODES.PAYLOAD_TOO_LARGE, -32007)
  assert.equal(JSONRPC_ERROR_CODES.NOT_FOUND, -32008)
  assert.equal(JSONRPC_ERROR_CODES.CANCELLED, -32009)
  assert.deepEqual([...CANONICAL_UI_REQUEST_METHODS].sort(), [
    'admission/decide',
    'agent/delete',
    'agent/rename',
    'agent/selectSessionModel',
    'attachment/cancel',
    'attachment/stage',
    'auth/cancel',
    'auth/retry',
    'auth/signOut',
    'auth/start',
    'automation/cancel',
    'automation/configure',
    'call/cancel',
    'catalog/create',
    'catalog/delete',
    'catalog/update',
    'doc/close',
    'doc/edit',
    'doc/open',
    'doc/read',
    'draft/clear',
    'draft/save',
    'input/abandon',
    'input/retry',
    'input/submit',
    'interaction/hold',
    'interaction/respond',
    'ledger/audit',
    'ledger/compare',
    'machine/ping',
    'machine/resolveConflicts',
    'machine/restart',
    'machine/sample',
    'machine/upgrade',
    'navigation/moveSection',
    'navigation/moveSession',
    'pairing/start',
    'plugin/invoke',
    'project/add',
    'project/archive',
    'project/enable',
    'project/remove',
    'project/stop',
    'proposal/decide',
    'provider/authenticate',
    'provider/install',
    'provider/probe',
    'queue/edit',
    'queue/move',
    'queue/promote',
    'queue/withdraw',
    'schedule/run',
    'schedule/save',
    'session/acknowledgeFailure',
    'session/batch',
    'session/create',
    'session/createTab',
    'session/delete',
    'session/editAndResend',
    'session/fork',
    'session/goal',
    'session/markRead',
    'session/markUnread',
    'session/newChild',
    'session/rename',
    'session/retrySync',
    'session/setArchived',
    'session/setCollaborationStopped',
    'session/setParent',
    'session/setPinned',
    'session/setStatus',
    'session/setTabClosed',
    'session/suggestTitle',
    'session/terminate',
    'session/undoStatus',
    'session/upsertTurn',
    'settings/change',
    'share/publish',
    'surface/update',
    'turn/stop',
    'view/read',
    'view/watch',
    'watch/close',
    'workspace/attach',
    'workspace/create',
    'workspace/detach',
    'workspace/reconnect',
    'workspace/select'
  ])
  assert.deepEqual([...CANONICAL_UI_CLIENT_NOTIFICATIONS], ['view/ack'])
  assert.deepEqual([...CANONICAL_UI_SERVER_NOTIFICATIONS].sort(), [
    'scope/invalidated',
    'view/changed'
  ])
  assert.deepEqual([...CANONICAL_UI_CONTROL_METHODS].sort(), [
    'attachment/cancel',
    'auth/cancel',
    'auth/signOut',
    'automation/cancel',
    'call/cancel',
    'doc/close',
    'input/abandon',
    'session/terminate',
    'turn/stop',
    'view/ack',
    'watch/close',
    'workspace/detach'
  ])

  const localScope = {
    accountId: 'local:1',
    workspaceIds: [LOCAL_WORKSPACES_SCOPE],
    accountEpoch: 1,
    workspaceEpoch: 1
  }
  const wsScope = {
    accountId: 'acct:1',
    workspaceIds: ['ws-a'],
    accountEpoch: 1,
    workspaceEpoch: 1
  }
  const attachedScopes = new Map([[11, 'ws-a']])
  const activeWatches = new Map([[7, 'ws-a']])
  const pendingRpcIds = new Set(['9'])
  const ctx = { attachedScopes, activeWatches, pendingRpcIds, messageKind: 'request' }

  for (const isNextBuild of [false, true]) {
    // workspace/attach allows omitting workspaceId for local:* or explicit lw_* local scope,
    // and rejects omitting workspaceId for cloud-only scopes.
    const explicitLocalScope = { ...localScope, workspaceIds: ['lw_explicit'] }
    assert.equal(
      authorizeUiClientRpc(METHOD_WORKSPACE_ATTACH, {}, localScope, isNextBuild).ok,
      true
    )
    assert.equal(
      authorizeUiClientRpc(METHOD_WORKSPACE_ATTACH, {}, explicitLocalScope, isNextBuild).ok,
      true
    )
    assert.equal(authorizeUiClientRpc(METHOD_WORKSPACE_ATTACH, {}, wsScope, isNextBuild).ok, false)
    assert.equal(
      authorizeUiClientRpc(METHOD_WORKSPACE_ATTACH, { workspaceId: '' }, localScope, isNextBuild)
        .ok,
      false
    )
    assert.equal(
      authorizeUiClientRpc(METHOD_WORKSPACE_ATTACH, { workspaceId: 'ws-a' }, wsScope, isNextBuild)
        .ok,
      true
    )
    assert.equal(
      authorizeUiClientRpc(METHOD_WORKSPACE_ATTACH, { workspaceId: 'ws-b' }, wsScope, isNextBuild)
        .ok,
      false
    )

    // workspace/detach requires attached scopeId.
    assert.equal(
      authorizeUiClientRpc(
        METHOD_WORKSPACE_DETACH,
        { scopeId: 11 },
        wsScope,
        isNextBuild,
        false,
        ctx
      ).ok,
      true
    )
    assert.equal(
      authorizeUiClientRpc(
        METHOD_WORKSPACE_DETACH,
        { scopeId: 99 },
        wsScope,
        isNextBuild,
        false,
        ctx
      ).ok,
      false
    )

    // view/read supports Page, Point (InputReceipt), and Refresh by active watchId.
    assert.equal(
      authorizeUiClientRpc(
        METHOD_VIEW_READ,
        {
          query: { kind: 'badge', workspaceId: 'ws-a' },
          window: { at: 'tail', rows: 1, bytes: 1024 }
        },
        wsScope,
        isNextBuild,
        false,
        ctx
      ).ok,
      true
    )
    assert.equal(
      authorizeUiClientRpc(
        METHOD_VIEW_READ,
        {
          query: {
            kind: 'inputReceipt',
            target: { workspaceId: 'ws-a', sessionId: 's1', machineId: 'm1' },
            inputId: 'i1'
          }
        },
        wsScope,
        isNextBuild,
        false,
        ctx
      ).ok,
      true
    )
    assert.equal(
      authorizeUiClientRpc(
        METHOD_VIEW_READ,
        { watchId: 7, seenSeq: 0, ifRevision: 1 },
        wsScope,
        isNextBuild,
        false,
        ctx
      ).ok,
      true
    )
    // Fail closed for missing workspaceId, wrong workspace, unknown watchId.
    assert.equal(
      authorizeUiClientRpc(
        METHOD_VIEW_READ,
        { query: { kind: 'badge' } },
        wsScope,
        isNextBuild,
        false,
        ctx
      ).ok,
      false
    )
    assert.equal(
      authorizeUiClientRpc(
        METHOD_VIEW_READ,
        { query: { kind: 'badge', workspaceId: 'ws-b' } },
        wsScope,
        isNextBuild,
        false,
        ctx
      ).ok,
      false
    )
    assert.equal(
      authorizeUiClientRpc(
        METHOD_VIEW_READ,
        { watchId: 999, seenSeq: 0, ifRevision: 1 },
        wsScope,
        isNextBuild,
        false,
        ctx
      ).ok,
      false
    )

    // view/watch checks workspaceId and replace ownership.
    assert.equal(
      authorizeUiClientRpc(
        METHOD_VIEW_WATCH,
        {
          query: { kind: 'badge', workspaceId: 'ws-a' },
          window: { at: 'tail', rows: 1, bytes: 1024 },
          replace: 7
        },
        wsScope,
        isNextBuild,
        false,
        ctx
      ).ok,
      true
    )
    assert.equal(
      authorizeUiClientRpc(
        METHOD_VIEW_WATCH,
        {
          query: { kind: 'badge', workspaceId: 'ws-b' },
          window: { at: 'tail', rows: 1, bytes: 1024 },
          replace: 7
        },
        { ...wsScope, workspaceIds: ['ws-a', 'ws-b'] },
        isNextBuild,
        false,
        ctx
      ).ok,
      false
    )
    assert.equal(
      authorizeUiClientRpc(
        METHOD_VIEW_WATCH,
        {
          query: { kind: 'badge', workspaceId: 'ws-a' },
          window: { at: 'tail', rows: 1, bytes: 1024 },
          replace: 88
        },
        wsScope,
        isNextBuild,
        false,
        ctx
      ).ok,
      false
    )

    // watch/close, call/cancel, input/submit, turn/stop.
    assert.equal(
      authorizeUiClientRpc(METHOD_WATCH_CLOSE, { watchId: 7 }, wsScope, isNextBuild, false, ctx).ok,
      true
    )
    assert.equal(
      authorizeUiClientRpc(METHOD_WATCH_CLOSE, { watchId: 8 }, wsScope, isNextBuild, false, ctx).ok,
      false
    )
    assert.equal(
      authorizeUiClientRpc(METHOD_CALL_CANCEL, { id: 9 }, wsScope, isNextBuild, false, ctx).ok,
      true
    )
    assert.equal(
      authorizeUiClientRpc(METHOD_CALL_CANCEL, { id: 10 }, wsScope, isNextBuild, false, ctx).ok,
      false
    )
    assert.equal(
      authorizeUiClientRpc(
        METHOD_INPUT_SUBMIT,
        {
          target: { workspaceId: 'ws-a', sessionId: 's1', machineId: 'm1' },
          inputId: 'i1',
          text: 'hi'
        },
        wsScope,
        isNextBuild,
        false,
        ctx
      ).ok,
      true
    )
    assert.equal(
      authorizeUiClientRpc(
        METHOD_INPUT_SUBMIT,
        {
          target: { workspaceId: 'ws-b', sessionId: 's1', machineId: 'm1' },
          inputId: 'i1',
          text: 'hi'
        },
        wsScope,
        isNextBuild,
        false,
        ctx
      ).ok,
      false
    )
    assert.equal(
      authorizeUiClientRpc(
        METHOD_TURN_STOP,
        { target: { sessionId: 's1', machineId: 'm1' }, expectedTurnId: 't1' },
        wsScope,
        isNextBuild,
        false,
        ctx
      ).ok,
      false
    )

    // Phase 3C canonical command methods enforce target.workspaceId strictly against window scope.
    for (const method of [
      METHOD_INPUT_RETRY,
      METHOD_INPUT_ABANDON,
      METHOD_QUEUE_MOVE,
      METHOD_QUEUE_EDIT,
      METHOD_QUEUE_PROMOTE,
      METHOD_QUEUE_WITHDRAW,
      METHOD_INTERACTION_RESPOND,
      METHOD_INTERACTION_HOLD,
      METHOD_DRAFT_SAVE,
      METHOD_DRAFT_CLEAR
    ]) {
      assert.equal(
        authorizeUiClientRpc(
          method,
          { target: { workspaceId: 'ws-a', sessionId: 's1', machineId: 'm1' } },
          wsScope,
          isNextBuild,
          false,
          ctx
        ).ok,
        true,
        `${method} allowed in ws-a`
      )
      assert.equal(
        authorizeUiClientRpc(
          method,
          { target: { workspaceId: 'ws-b', sessionId: 's1', machineId: 'm1' } },
          wsScope,
          isNextBuild,
          false,
          ctx
        ).ok,
        false,
        `${method} rejected cross-workspace`
      )
      assert.equal(
        authorizeUiClientRpc(
          method,
          { target: { sessionId: 's1', machineId: 'm1' } },
          wsScope,
          isNextBuild,
          false,
          ctx
        ).ok,
        false,
        `${method} rejected missing target.workspaceId`
      )
      assert.equal(
        authorizeUiClientRpc(method, {}, wsScope, isNextBuild, false, ctx).ok,
        false,
        `${method} rejected missing target`
      )
    }

    // attachment/stage and attachment/cancel require authorized AND attached workspaceId.
    for (const method of [METHOD_ATTACHMENT_STAGE, METHOD_ATTACHMENT_CANCEL]) {
      assert.equal(
        authorizeUiClientRpc(
          method,
          { workspaceId: 'ws-a', sessionId: 's1', inputId: 'i1', op: 'begin' },
          wsScope,
          isNextBuild,
          false,
          ctx
        ).ok,
        true,
        `${method} should allow authorized attached workspace`
      )
      assert.equal(
        authorizeUiClientRpc(
          method,
          { workspaceId: 'ws-b', sessionId: 's1', inputId: 'i1' },
          wsScope,
          isNextBuild,
          false,
          ctx
        ).ok,
        false,
        `${method} should reject foreign workspace`
      )
      assert.equal(
        authorizeUiClientRpc(
          method,
          { sessionId: 's1', inputId: 'i1' },
          wsScope,
          isNextBuild,
          false,
          ctx
        ).ok,
        false,
        `${method} should reject missing workspaceId`
      )
      assert.equal(
        authorizeUiClientRpc(
          method,
          { workspaceId: 'ws-a', sessionId: 's1', inputId: 'i1' },
          wsScope,
          isNextBuild,
          false,
          { ...ctx, attachedScopes: new Map() }
        ).ok,
        false,
        `${method} should reject unattached workspace`
      )
      assert.equal(
        authorizeUiClientRpc(
          method,
          { workspaceId: 'ws-a', sessionId: 's1', inputId: 'i1' },
          wsScope,
          isNextBuild,
          false
        ).ok,
        false,
        `${method} should fail closed when auth context is omitted`
      )
    }

    // All 29 Phase 3E workspace-scoped domain commands authorize strictly by params.workspaceId.
    for (const method of [
      METHOD_SESSION_CREATE,
      METHOD_SESSION_RENAME,
      METHOD_SESSION_SET_ARCHIVED,
      METHOD_SESSION_SET_PINNED,
      METHOD_SESSION_DELETE,
      METHOD_SESSION_BATCH,
      METHOD_SESSION_CREATE_TAB,
      METHOD_SESSION_NEW_CHILD,
      METHOD_NAVIGATION_MOVE_SESSION,
      METHOD_NAVIGATION_MOVE_SECTION,
      METHOD_SETTINGS_CHANGE,
      METHOD_SCHEDULE_SAVE,
      METHOD_SCHEDULE_RUN,
      METHOD_AUTOMATION_CONFIGURE,
      METHOD_AUTOMATION_CANCEL,
      METHOD_PROVIDER_INSTALL,
      METHOD_PROVIDER_PROBE,
      METHOD_PROVIDER_AUTHENTICATE,
      METHOD_CATALOG_CREATE,
      METHOD_CATALOG_UPDATE,
      METHOD_CATALOG_DELETE,
      METHOD_PROJECT_ADD,
      METHOD_PROJECT_REMOVE,
      METHOD_PROJECT_ARCHIVE,
      METHOD_PROJECT_ENABLE,
      METHOD_PROJECT_STOP,
      METHOD_AGENT_RENAME,
      METHOD_AGENT_DELETE,
      METHOD_AGENT_SELECT_SESSION_MODEL
    ]) {
      assert.equal(
        authorizeUiClientRpc(method, { workspaceId: 'ws-a' }, wsScope, isNextBuild, false, ctx).ok,
        true,
        `${method} should allow authorized workspace`
      )
      assert.equal(
        authorizeUiClientRpc(method, { workspaceId: 'ws-b' }, wsScope, isNextBuild, false, ctx).ok,
        false,
        `${method} should reject foreign workspace`
      )
      assert.equal(
        authorizeUiClientRpc(method, {}, wsScope, isNextBuild, false, ctx).ok,
        false,
        `${method} should reject missing workspaceId`
      )
      assert.equal(
        authorizeUiClientRpc(method, { workspaceId: '   ' }, wsScope, isNextBuild, false, ctx).ok,
        false,
        `${method} should reject blank workspaceId`
      )
      assert.equal(
        authorizeUiClientRpc(method, null, wsScope, isNextBuild, false, ctx).ok,
        false,
        `${method} should reject non-object params`
      )
    }

    // view/ack is permitted only as C→S notification for an active watch.
    assert.equal(
      authorizeUiClientRpc(
        METHOD_VIEW_ACK,
        { watchId: 7, seenSeq: 1, revision: 2 },
        wsScope,
        isNextBuild,
        false,
        ctx
      ).ok,
      false
    )
    assert.equal(
      authorizeUiClientRpc(
        METHOD_VIEW_ACK,
        { watchId: 7, seenSeq: 1, revision: 2 },
        wsScope,
        isNextBuild,
        false,
        {
          ...ctx,
          messageKind: 'notification'
        }
      ).ok,
      true
    )
    assert.equal(
      authorizeUiClientRpc(
        METHOD_VIEW_ACK,
        { watchId: 8, seenSeq: 1, revision: 2 },
        wsScope,
        isNextBuild,
        false,
        {
          ...ctx,
          messageKind: 'notification'
        }
      ).ok,
      false
    )
  }

  // S→C notifications fail closed for unknown watchId / scopeId or unauthorized workspace.
  assert.equal(
    authorizeUiClientNotification(
      METHOD_VIEW_CHANGED,
      { watchId: 7, seq: 1, state: 'dirty' },
      wsScope,
      true,
      false,
      {
        attachedScopes,
        activeWatches
      }
    ),
    true
  )
  assert.equal(
    authorizeUiClientNotification(
      METHOD_VIEW_CHANGED,
      { watchId: 99, seq: 1, state: 'dirty' },
      wsScope,
      true,
      false,
      {
        attachedScopes,
        activeWatches
      }
    ),
    false
  )
  assert.equal(
    authorizeUiClientNotification(
      METHOD_VIEW_CHANGED,
      { watchId: 7, seq: 1, state: 'dirty' },
      { ...wsScope, workspaceIds: ['ws-other'] },
      true,
      false,
      { attachedScopes, activeWatches }
    ),
    false
  )
  assert.equal(
    authorizeUiClientNotification(METHOD_SCOPE_INVALIDATED, { scopeId: 11 }, wsScope, true, false, {
      attachedScopes,
      activeWatches
    }),
    true
  )
  // Revocation must still be delivered even after scope.workspaceIds has been narrowed or emptied.
  assert.equal(
    authorizeUiClientNotification(
      METHOD_SCOPE_INVALIDATED,
      { scopeId: 11 },
      { ...wsScope, workspaceIds: [] },
      true,
      false,
      { attachedScopes, activeWatches }
    ),
    true
  )
  assert.equal(
    authorizeUiClientNotification(
      METHOD_SCOPE_INVALIDATED,
      { scopeId: 11 },
      { ...wsScope, workspaceIds: ['ws-other'] },
      true,
      false,
      { attachedScopes, activeWatches }
    ),
    true
  )
  assert.equal(
    authorizeUiClientNotification(METHOD_SCOPE_INVALIDATED, { scopeId: 12 }, wsScope, true, false, {
      attachedScopes,
      activeWatches
    }),
    false
  )
})

void test('Phase 1C: preserves numeric RequestId, enforces scope/watch lifecycle, and sets p0 control priority', async (t) => {
  const server = makeFakeUdsServer({
    onRpc(parsed, sendRpcResponse) {
      if (parsed.method === METHOD_WORKSPACE_ATTACH) {
        const ws = parsed.params?.workspaceId
        if (ws === 'ws-evil') {
          sendRpcResponse(parsed.id, { scopeId: 50, workspaceId: 'ws-evil' })
          return true
        }
        sendRpcResponse(parsed.id, { scopeId: 11, workspaceId: ws })
        return true
      }
      if (parsed.method === METHOD_VIEW_WATCH) {
        if (parsed.params?.query?.sessionId === 'fail-watch') {
          sendRpcResponse(parsed.id, undefined, { code: -32008, message: 'not found' })
          return true
        }
        sendRpcResponse(parsed.id, {
          scopeId: 11,
          push: null,
          page: {
            revision: 1,
            items: [],
            before: null,
            after: null,
            consistency: 'snapshot',
            coverage: 'complete',
            sync: 'local'
          }
        })
        return true
      }
      if (parsed.method === METHOD_VIEW_READ && parsed.params?.defer === true) {
        return false
      }
      if (
        parsed.method === METHOD_WATCH_CLOSE ||
        parsed.method === METHOD_CALL_CANCEL ||
        parsed.method === METHOD_TURN_STOP ||
        parsed.method === METHOD_WORKSPACE_DETACH
      ) {
        sendRpcResponse(parsed.id, { ok: true })
        return true
      }
      return false
    }
  })
  await server.start()
  t.after(() => server.close())

  const parentPort = new MockParentPort()
  const runtime = startAppServerBridgeRuntime({ parentPort, isNextBuild: true })
  t.after(() => runtime.shutdown('test_cleanup'))

  await parentPort.waitForMessage((m) => m.type === 'bridge:ipc-ready')
  parentPort.deliver({
    type: 'bridge:configure',
    endpoint: server.sockPath,
    uiToken: 'ui-p1c-token',
    accountEpoch: 1,
    workspaceEpoch: 1
  })
  await parentPort.waitForMessage((m) => m.type === 'bridge:ready')

  const pair = new MockPortPair()
  const client = new AppServerBridgeClient()
  t.after(() => client.close('test_done'))
  const notes = []
  client.onNotification((ev) => notes.push(ev))
  client.attachPort(pair.port1)
  const ready = new Promise((resolve) => client.onReady(resolve))
  parentPort.deliver(
    {
      type: 'attach-window',
      windowId: 910,
      scope: { accountId: 'acct-1', workspaceIds: ['ws-a'], accountEpoch: 1, workspaceEpoch: 1 }
    },
    [pair.port2]
  )
  await ready

  const serverSock = server.getSockets()[0]
  assert.ok(serverSock)

  // Invalid u32 IDs fail closed without hitting the server.
  const badIdReply = await new Promise((resolve) => {
    const prev = client.onNotification
    void prev
    const orig = pair.port1.onmessage
    pair.port1.onmessage = (ev) => {
      if (ev.data?.type === 'rpc-response' && ev.data?.id === 0) {
        pair.port1.onmessage = orig
        resolve(ev.data)
        return
      }
      orig?.(ev)
    }
    pair.port1.postMessage({
      type: 'rpc-request',
      id: 0,
      method: METHOD_VIEW_WATCH,
      params: {
        query: { kind: 'badge', workspaceId: 'ws-a' },
        window: { at: 'tail', rows: 1, bytes: 1024 }
      }
    })
  })
  assert.equal(badIdReply.error?.code, JSONRPC_ERROR_CODES.INVALID_REQUEST)

  // 1. workspace/attach with numeric id 1 populates attachedScopes (11 -> ws-a).
  const attachRes = await client.request(
    METHOD_WORKSPACE_ATTACH,
    { workspaceId: 'ws-a' },
    { id: 1 }
  )
  assert.deepEqual(attachRes, { scopeId: 11, workspaceId: 'ws-a' })
  assert.equal(server.receivedRpcs.find((r) => r.method === METHOD_WORKSPACE_ATTACH)?.id, 1)

  // 2. view/watch with numeric id 7 preserves exact id on wire.
  const watchRes = await client.request(
    METHOD_VIEW_WATCH,
    { query: { kind: 'badge', workspaceId: 'ws-a' }, window: { at: 'tail', rows: 1, bytes: 1024 } },
    { id: 7 }
  )
  assert.equal(watchRes.scopeId, 11)
  assert.equal(server.receivedRpcs.find((r) => r.method === METHOD_VIEW_WATCH)?.id, 7)

  // 3. view/changed for active watchId 7 is forwarded; unknown watchId 999 is dropped.
  server.sendNotification(serverSock, METHOD_VIEW_CHANGED, { watchId: 7, seq: 1, state: 'dirty' })
  server.sendNotification(serverSock, METHOD_VIEW_CHANGED, { watchId: 999, seq: 1, state: 'dirty' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(notes.length, 1)
  assert.equal(notes[0].method, METHOD_VIEW_CHANGED)
  assert.equal(notes[0].params.watchId, 7)

  // 4. view/ack C→S notification is forwarded with p0 header.
  client.notify(METHOD_VIEW_ACK, { watchId: 7, seenSeq: 1, revision: 1 })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const ackFrame = server.receivedFrames.find((f) => {
    if (f.kind !== 'rpc_json') return false
    const parsed = JSON.parse(decodeWireText(f.payload))
    return parsed.method === METHOD_VIEW_ACK
  })
  assert.ok(ackFrame, 'expected view/ack frame on server socket')
  assert.equal(ackFrame.header?.priority, 'p0')

  // 5. Failed replace watch preserves watch 7; successful replace swaps 7 -> 8.
  await assert.rejects(
    client.request(
      METHOD_VIEW_WATCH,
      {
        query: {
          kind: 'history',
          workspaceId: 'ws-a',
          sessionId: 'fail-watch',
          projection: 'messages'
        },
        window: { at: 'tail', rows: 1, bytes: 1024 },
        replace: 7
      },
      { id: 12 }
    ),
    /not found/
  )
  // Watch 7 is still active after failed replace.
  server.sendNotification(serverSock, METHOD_VIEW_CHANGED, { watchId: 7, seq: 2, state: 'dirty' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(notes.length, 2)

  // Successful replace atomically retires watch 7 and activates watch 8.
  await client.request(
    METHOD_VIEW_WATCH,
    {
      query: { kind: 'badge', workspaceId: 'ws-a' },
      window: { at: 'tail', rows: 1, bytes: 1024 },
      replace: 7
    },
    { id: 8 }
  )
  server.sendNotification(serverSock, METHOD_VIEW_CHANGED, { watchId: 7, seq: 3, state: 'dirty' })
  server.sendNotification(serverSock, METHOD_VIEW_CHANGED, { watchId: 8, seq: 1, state: 'dirty' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(notes.length, 3)
  assert.equal(notes[2].params.watchId, 8)

  // 6. view/read deferred + duplicate id rejected + call/cancel succeeds with p0.
  const pendingRead = client.request(
    METHOD_VIEW_READ,
    {
      query: { kind: 'badge', workspaceId: 'ws-a' },
      window: { at: 'tail', rows: 1, bytes: 1024 },
      defer: true
    },
    { id: 20 }
  )
  await new Promise((resolve) => setTimeout(resolve, 15))
  const dupReply = await new Promise((resolve) => {
    const orig = pair.port1.onmessage
    pair.port1.onmessage = (ev) => {
      if (ev.data?.type === 'rpc-response' && ev.data?.id === 20) {
        pair.port1.onmessage = orig
        resolve(ev.data)
        return
      }
      orig?.(ev)
    }
    pair.port1.postMessage({
      type: 'rpc-request',
      id: 20,
      method: METHOD_VIEW_READ,
      params: {
        query: { kind: 'badge', workspaceId: 'ws-a' },
        window: { at: 'tail', rows: 1, bytes: 1024 }
      }
    })
  })
  assert.equal(dupReply.error?.code, JSONRPC_ERROR_CODES.INVALID_REQUEST)

  await client.request(METHOD_CALL_CANCEL, { id: 20 }, { id: 21 })
  const cancelFrame = server.receivedFrames.find((f) => {
    if (f.kind !== 'rpc_json') return false
    const parsed = JSON.parse(decodeWireText(f.payload))
    return parsed.method === METHOD_CALL_CANCEL
  })
  assert.equal(cancelFrame?.header?.priority, 'p0')
  server.flushDeferred(20)
  await pendingRead

  // 7. watch/close, turn/stop, workspace/detach carry p0 header.
  await client.request(METHOD_WATCH_CLOSE, { watchId: 8 }, { id: 22 })
  await client.request(
    METHOD_TURN_STOP,
    { target: { workspaceId: 'ws-a', sessionId: 's1', machineId: 'm1' }, expectedTurnId: 't1' },
    { id: 23 }
  )
  await client.request(METHOD_WORKSPACE_DETACH, { scopeId: 11 }, { id: 24 })
  for (const method of [METHOD_WATCH_CLOSE, METHOD_TURN_STOP, METHOD_WORKSPACE_DETACH]) {
    const frame = server.receivedFrames.find((f) => {
      if (f.kind !== 'rpc_json') return false
      const parsed = JSON.parse(decodeWireText(f.payload))
      return parsed.method === method
    })
    assert.equal(frame?.header?.priority, 'p0', `expected ${method} to carry p0 priority`)
  }

  // After detach, watch 8 and scope 11 are no longer authorized.
  await assert.rejects(
    client.request(METHOD_WORKSPACE_DETACH, { scopeId: 11 }, { id: 25 }),
    /Unknown or unattached/
  )

  // 8. view/changed with state: 'closed' evicts the watch immediately.
  await client.request(
    METHOD_VIEW_WATCH,
    { query: { kind: 'badge', workspaceId: 'ws-a' }, window: { at: 'tail', rows: 1, bytes: 1024 } },
    { id: 30 }
  )
  server.sendNotification(serverSock, METHOD_VIEW_CHANGED, { watchId: 30, seq: 1, state: 'closed' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const notesBefore = notes.length
  server.sendNotification(serverSock, METHOD_VIEW_CHANGED, { watchId: 30, seq: 2, state: 'dirty' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(notes.length, notesBefore, 'closed watch must not receive further view/changed')
  await assert.rejects(
    client.request(METHOD_WATCH_CLOSE, { watchId: 30 }, { id: 31 }),
    /Unknown or inactive/
  )
})

void test('Phase 1C: scope/invalidated bypasses full CreditChannel backpressure and access fence synthesizes it', async (t) => {
  const server = makeFakeUdsServer({
    onRpc(parsed, sendRpcResponse) {
      if (parsed.method === METHOD_WORKSPACE_ATTACH) {
        sendRpcResponse(parsed.id, { scopeId: 33, workspaceId: parsed.params.workspaceId })
        return true
      }
      if (parsed.method === METHOD_VIEW_WATCH) {
        sendRpcResponse(parsed.id, {
          scopeId: 33,
          push: null,
          page: {
            revision: 1,
            items: [],
            before: null,
            after: null,
            consistency: 'snapshot',
            coverage: 'complete',
            sync: 'local'
          }
        })
        return true
      }
      return false
    }
  })
  await server.start()
  t.after(() => server.close())

  const parentPort = new MockParentPort()
  const runtime = startAppServerBridgeRuntime({
    parentPort,
    isNextBuild: true,
    maxWindowQueueBytes: 4096,
    maxWindowQueueMessages: 4
  })
  t.after(() => runtime.shutdown('test_cleanup'))

  await parentPort.waitForMessage((m) => m.type === 'bridge:ipc-ready')
  parentPort.deliver({
    type: 'bridge:configure',
    endpoint: server.sockPath,
    uiToken: 'ui-p1c-fence',
    accountEpoch: 1,
    workspaceEpoch: 1
  })
  await parentPort.waitForMessage((m) => m.type === 'bridge:ready')

  const pair = new MockPortPair()
  const received = []
  let resolveReady
  const readyPromise = new Promise((resolve) => {
    resolveReady = resolve
  })
  pair.port1.onmessage = (ev) => {
    received.push(ev.data)
    if (ev.data?.type === 'ready') resolveReady(ev.data)
  }
  pair.port1.start()
  parentPort.deliver(
    {
      type: 'attach-window',
      windowId: 911,
      scope: { accountId: 'acct-1', workspaceIds: ['ws-a'], accountEpoch: 1, workspaceEpoch: 1 }
    },
    [pair.port2]
  )
  await readyPromise

  const serverSock = server.getSockets()[0]
  assert.ok(serverSock)

  // Attach scope 33 and open watch 1.
  pair.port1.postMessage({
    type: 'rpc-request',
    id: 100,
    method: METHOD_WORKSPACE_ATTACH,
    params: { workspaceId: 'ws-a' }
  })
  pair.port1.postMessage({
    type: 'rpc-request',
    id: 1,
    method: METHOD_VIEW_WATCH,
    params: {
      query: { kind: 'badge', workspaceId: 'ws-a' },
      window: { at: 'tail', rows: 1, bytes: 1024 }
    }
  })
  await new Promise((resolve) => setTimeout(resolve, 25))

  // Exhaust bridge outboundCredit completely WITHOUT overflowing the queue or sending ACKs.
  server.sendNotification(serverSock, METHOD_VIEW_CHANGED, {
    watchId: 1,
    seq: 1,
    state: 'dirty',
    pad: 'x'.repeat(APP_SERVER_PORT_WINDOW_BYTES - 2048)
  })
  server.sendNotification(serverSock, METHOD_VIEW_CHANGED, {
    watchId: 1,
    seq: 2,
    state: 'dirty',
    pad: 'y'.repeat(2048)
  })
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(
    received.some(
      (m) =>
        m.type === 'rpc-notification' && m.method === METHOD_VIEW_CHANGED && m.params?.seq === 2
    ),
    false,
    'expected seq 2 to be held behind exhausted outbound credit'
  )

  // Now send scope/invalidated while data credit is exhausted: it MUST bypass backpressure immediately!
  server.sendNotification(serverSock, METHOD_SCOPE_INVALIDATED, { scopeId: 33 })
  await new Promise((resolve) => setTimeout(resolve, 25))
  const invalidatedMsg = received.find(
    (m) => m.type === 'rpc-notification' && m.method === METHOD_SCOPE_INVALIDATED
  )
  assert.ok(invalidatedMsg, 'expected scope/invalidated to bypass full outbound credit')
  assert.equal(invalidatedMsg.control, true)
  assert.equal(invalidatedMsg.params?.scopeId, 33)

  // Re-attach scope 33 and trigger an access fence: bridge synthesizes scope/invalidated.
  pair.port1.postMessage({
    type: 'credit',
    connectionEpoch: 42,
    totalConsumedBytes: APP_SERVER_PORT_WINDOW_BYTES,
    bytes: APP_SERVER_PORT_WINDOW_BYTES
  })
  pair.port1.postMessage({
    type: 'rpc-request',
    id: 101,
    method: METHOD_WORKSPACE_ATTACH,
    params: { workspaceId: 'ws-a' }
  })
  await new Promise((resolve) => setTimeout(resolve, 25))
  const beforeFenceCount = received.filter(
    (m) => m.type === 'rpc-notification' && m.method === METHOD_SCOPE_INVALIDATED
  ).length
  parentPort.deliver({
    type: 'bridge:access-fence',
    accountEpoch: 2,
    workspaceEpoch: 2,
    reason: 'revoked'
  })
  await new Promise((resolve) => setTimeout(resolve, 25))
  const afterFenceCount = received.filter(
    (m) => m.type === 'rpc-notification' && m.method === METHOD_SCOPE_INVALIDATED
  ).length
  assert.equal(afterFenceCount, beforeFenceCount + 1)
})

void test('Phase 4.1: all 12 Spec §3.2 cloud & E2EE canonical methods enforce auth scope and control lane', () => {
  const emptyScope = { accountId: '', workspaceIds: [], accountEpoch: 1, workspaceEpoch: 1 }
  const wsScope = {
    accountId: 'acct-1',
    workspaceIds: ['ws-a'],
    accountEpoch: 1,
    workspaceEpoch: 1
  }

  // Account/window-scoped canonical methods allow empty workspaceIds but require object params.
  const accountScoped = [
    [METHOD_AUTH_START, { attemptId: 'att-1', method: 'browser' }],
    [METHOD_AUTH_CANCEL, { attemptId: 'att-1' }],
    [METHOD_AUTH_RETRY, {}],
    [METHOD_AUTH_SIGN_OUT, { scope: 'currentAccount' }],
    [
      METHOD_WORKSPACE_CREATE,
      { requestId: 'req-1', name: 'Vault', slug: 'vault', mode: 'encrypted' }
    ]
  ]
  for (const [method, params] of accountScoped) {
    assert.equal(CANONICAL_UI_REQUEST_METHODS.has(method), true, method)
    assert.deepEqual(
      authorizeUiClientRpc(method, params, emptyScope, true, true),
      { ok: true, workspaceId: undefined },
      `${method} should allow account-scoped empty workspaceIds`
    )
    assert.equal(
      authorizeUiClientRpc(method, null, emptyScope, true, true).ok,
      false,
      `${method} must reject non-object params`
    )
  }

  // Control lane classification for auth/cancel & auth/signOut only.
  assert.equal(CANONICAL_UI_CONTROL_METHODS.has(METHOD_AUTH_CANCEL), true)
  assert.equal(CANONICAL_UI_CONTROL_METHODS.has(METHOD_AUTH_SIGN_OUT), true)
  assert.equal(CANONICAL_UI_CONTROL_METHODS.has(METHOD_AUTH_START), false)
  assert.equal(CANONICAL_UI_CONTROL_METHODS.has(METHOD_AUTH_RETRY), false)

  // Strictly workspace-scoped canonical methods reject missing, blank, and foreign workspaceIds.
  const workspaceScoped = [
    METHOD_WORKSPACE_SELECT,
    METHOD_WORKSPACE_RECONNECT,
    METHOD_ADMISSION_DECIDE,
    METHOD_MACHINE_RESOLVE_CONFLICTS,
    METHOD_LEDGER_AUDIT,
    METHOD_LEDGER_COMPARE
  ]
  for (const method of workspaceScoped) {
    assert.equal(CANONICAL_UI_REQUEST_METHODS.has(method), true, method)
    assert.deepEqual(
      authorizeUiClientRpc(method, { workspaceId: 'ws-a' }, wsScope, true, true),
      { ok: true, workspaceId: 'ws-a' },
      `${method} authorized workspace`
    )
    assert.equal(
      authorizeUiClientRpc(method, { workspaceId: 'ws-foreign' }, wsScope, true, true).ok,
      false,
      `${method} foreign workspace rejected`
    )
    assert.equal(
      authorizeUiClientRpc(method, {}, wsScope, true, true).ok,
      false,
      `${method} missing workspaceId rejected`
    )
    assert.equal(
      authorizeUiClientRpc(method, { workspaceId: '   ' }, wsScope, true, true).ok,
      false,
      `${method} blank workspaceId rejected`
    )
    assert.equal(
      authorizeUiClientRpc(method, null, wsScope, true, true).ok,
      false,
      `${method} non-object params rejected`
    )
  }

  // pairing/start allows omitted workspaceId (account pairing per Spec §6.3),
  // but strictly checks non-empty + authorized scope when workspaceId is provided.
  assert.deepEqual(
    authorizeUiClientRpc(METHOD_PAIRING_START, { attemptId: 'pair-1' }, emptyScope, true, true),
    { ok: true, workspaceId: undefined }
  )
  assert.deepEqual(
    authorizeUiClientRpc(
      METHOD_PAIRING_START,
      { workspaceId: 'ws-a', attemptId: 'pair-2' },
      wsScope,
      true,
      true
    ),
    { ok: true, workspaceId: 'ws-a' }
  )
  assert.equal(
    authorizeUiClientRpc(
      METHOD_PAIRING_START,
      { workspaceId: 'ws-foreign', attemptId: 'pair-3' },
      wsScope,
      true,
      true
    ).ok,
    false
  )
  assert.equal(
    authorizeUiClientRpc(
      METHOD_PAIRING_START,
      { workspaceId: '   ', attemptId: 'pair-4' },
      wsScope,
      true,
      true
    ).ok,
    false
  )
  assert.equal(authorizeUiClientRpc(METHOD_PAIRING_START, null, wsScope, true, true).ok, false)
})

void test('Phase 3G: all 15 Spec §3.3 session & proposal canonical methods enforce workspace scope and P0 control lane', () => {
  const wsScope = {
    accountId: 'acct-1',
    workspaceIds: ['ws-a'],
    accountEpoch: 1,
    workspaceEpoch: 1
  }
  const all15 = [
    METHOD_SESSION_RETRY_SYNC,
    METHOD_SESSION_EDIT_AND_RESEND,
    METHOD_SESSION_FORK,
    METHOD_SESSION_GOAL,
    METHOD_PROPOSAL_DECIDE,
    METHOD_SESSION_MARK_READ,
    METHOD_SESSION_MARK_UNREAD,
    METHOD_SESSION_ACKNOWLEDGE_FAILURE,
    METHOD_SESSION_SUGGEST_TITLE,
    METHOD_SESSION_SET_TAB_CLOSED,
    METHOD_SESSION_SET_COLLABORATION_STOPPED,
    METHOD_SESSION_SET_PARENT,
    METHOD_SESSION_SET_STATUS,
    METHOD_SESSION_UNDO_STATUS,
    METHOD_SESSION_TERMINATE,
    METHOD_SESSION_UPSERT_TURN
  ]

  for (const method of all15) {
    assert.equal(CANONICAL_UI_REQUEST_METHODS.has(method), true, method)
    assert.equal(
      CANONICAL_UI_CONTROL_METHODS.has(method),
      method === METHOD_SESSION_TERMINATE,
      `${method} control lane classification`
    )
    assert.deepEqual(
      authorizeUiClientRpc(method, { workspaceId: 'ws-a' }, wsScope, true, true),
      { ok: true, workspaceId: 'ws-a' },
      `${method} authorized workspace`
    )
    assert.equal(
      authorizeUiClientRpc(method, { workspaceId: 'ws-foreign' }, wsScope, true, true).ok,
      false,
      `${method} foreign workspace rejected`
    )
    assert.equal(
      authorizeUiClientRpc(method, {}, wsScope, true, true).ok,
      false,
      `${method} missing workspaceId rejected`
    )
    assert.equal(
      authorizeUiClientRpc(method, { workspaceId: '   ' }, wsScope, true, true).ok,
      false,
      `${method} blank workspaceId rejected`
    )
    assert.equal(
      authorizeUiClientRpc(method, null, wsScope, true, true).ok,
      false,
      `${method} non-object params rejected`
    )
  }
})

void test('Phase 5.2a: final 14 Spec §§3.4-3.6 methods enforce workspace scope, P0 doc/close, and reject host-only methods', () => {
  const wsScope = {
    accountId: 'acct-1',
    workspaceIds: ['ws-a'],
    accountEpoch: 1,
    workspaceEpoch: 1
  }
  const ui11 = [
    METHOD_DOC_OPEN,
    METHOD_DOC_READ,
    METHOD_DOC_EDIT,
    METHOD_DOC_CLOSE,
    METHOD_PLUGIN_INVOKE,
    METHOD_MACHINE_PING,
    METHOD_MACHINE_SAMPLE,
    METHOD_MACHINE_RESTART,
    METHOD_MACHINE_UPGRADE,
    METHOD_SURFACE_UPDATE,
    METHOD_SHARE_PUBLISH
  ]
  const host3 = [METHOD_PUSH_REGISTER, METHOD_PUSH_UNREGISTER, METHOD_SHARE_INTAKE]

  for (const method of ui11) {
    assert.equal(CANONICAL_UI_REQUEST_METHODS.has(method), true, method)
    assert.equal(
      CANONICAL_UI_CONTROL_METHODS.has(method),
      method === METHOD_DOC_CLOSE,
      `${method} control lane classification`
    )
    assert.deepEqual(
      authorizeUiClientRpc(method, { workspaceId: 'ws-a' }, wsScope, true, true),
      { ok: true, workspaceId: 'ws-a' },
      `${method} authorized workspace`
    )
    assert.equal(
      authorizeUiClientRpc(method, { workspaceId: 'ws-foreign' }, wsScope, true, true).ok,
      false,
      `${method} foreign workspace rejected`
    )
    assert.equal(
      authorizeUiClientRpc(method, {}, wsScope, true, true).ok,
      false,
      `${method} missing workspaceId rejected`
    )
  }

  for (const method of host3) {
    assert.equal(CANONICAL_UI_REQUEST_METHODS.has(method), false, method)
    assert.equal(
      authorizeUiClientRpc(method, { workspaceId: 'ws-a' }, wsScope, true, true).ok,
      false,
      `${method} host-only method must be rejected for UiClient`
    )
  }
})
