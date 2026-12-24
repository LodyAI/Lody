import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import net from 'node:net'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
  CreditChannel,
  JSONRPC_VERSION,
  METHOD_CLIENT_EXECUTE,
  METHOD_CLIENT_SUBSCRIBE_EVENTS,
  METHOD_CLIENT_UNSUBSCRIBE_EVENTS,
  METHOD_DAEMON_START,
  METHOD_DAEMON_STOP,
  METHOD_DESKTOP_WORKSPACE_EVENT,
  METHOD_DOC_BRIDGE_CLOSE,
  METHOD_DOC_BRIDGE_OPEN,
  METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES,
  METHOD_INITIALIZE,
  METHOD_INITIALIZED,
  METHOD_UI_MINT_TOKEN,
  WIRE_FLAG_FIN,
  WireFrameReassembler,
  WireFrameStreamDecoder,
  decodeWireText,
  encodeWireFrame,
  encodeWireText,
  splitIntoWireChunks
} from '../shared/app-server-wire.ts'
import {
  PortBackpressureController,
  authorizeUiClientRpc,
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
  const connections = new Set()
  let deferResponseIds = new Set()
  const deferredReplies = new Map()
  let nextServerSeq = 1

  const server = net.createServer((sock) => {
    connections.add(sock)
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
          if (deferResponseIds.has(String(parsed.id)) || parsed.params?.defer === true) {
            deferredReplies.set(String(parsed.id), () =>
              sendRpcResponse(parsed.id, { ok: true, deferred: true })
            )
            continue
          }
          if (parsed.method === METHOD_DOC_BRIDGE_OPEN) {
            const snapshot = options.snapshotBytes ?? new Uint8Array(192 * 1024)
            sendWire(
              'doc_open_snapshot',
              snapshot,
              { correlationId: String(parsed.id), streamKey: parsed.params.docId },
              17
            )
            sendRpcResponse(parsed.id, {
              docId: parsed.params.docId,
              snapshotBytes: snapshot.byteLength,
              binaryFrameKind: 'doc_open_snapshot'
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
        streamId: 0,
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
        deferredReplies.get(String(id))?.()
        deferredReplies.delete(String(id))
        return
      }
      for (const fn of deferredReplies.values()) fn()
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

void test('PortBackpressureController enforces bidirectional 1MiB window, 256KiB threshold, single drain guard, and immediate close abort', () => {
  const ctrl = new PortBackpressureController(
    APP_SERVER_PORT_WINDOW_BYTES,
    APP_SERVER_PORT_REPLENISH_THRESHOLD
  )
  assert.equal(ctrl.outboundCredit, APP_SERVER_PORT_WINDOW_BYTES)
  assert.equal(ctrl.isPortOutboundBlocked(), false)

  assert.equal(ctrl.consumePortOutbound(512 * 1024), false)
  assert.equal(ctrl.consumePortOutbound(512 * 1024), true)
  assert.equal(ctrl.isPortOutboundBlocked(), true)

  assert.equal(ctrl.addPortOutboundCredit(256 * 1024), true)
  assert.equal(ctrl.isPortOutboundBlocked(), false)

  assert.equal(ctrl.recordSocketWrite(100 * 1024, true), null)
  assert.equal(ctrl.recordSocketWrite(156 * 1024, true), 256 * 1024)
  assert.equal(ctrl.pendingOutboundCredit, 0)

  assert.equal(ctrl.recordSocketWrite(300 * 1024, false), null)
  assert.equal(ctrl.isDrainPending, true)
  assert.equal(ctrl.recordSocketWrite(50 * 1024, true), null)
  assert.equal(ctrl.onSocketDrain(), 350 * 1024)
  assert.equal(ctrl.isDrainPending, false)
  assert.equal(ctrl.onSocketDrain(), null)

  ctrl.recordSocketWrite(64 * 1024, false)
  ctrl.close()
  assert.equal(ctrl.isClosed, true)
  assert.equal(ctrl.onSocketDrain(), null)
  assert.equal(ctrl.recordSocketWrite(1024, true), null)
})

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
  await parentPort.waitForMessage((m) => m.type === 'bridge:window-ready' && m.windowId === 10)

  for (let i = 0; i < 16; i += 1) {
    const chunk = new Uint8Array(64 * 1024).fill(i)
    mockSock.emit(
      'data',
      encodeWireFrame({
        kind: 'doc_remote_update',
        flags: WIRE_FLAG_FIN,
        seqId: i + 2,
        ackId: 0,
        streamId: 0,
        header: { workspaceId: 'ws-1' },
        payload: chunk
      })
    )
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
    type: 'binary',
    kind: 'doc_local_update',
    header: { workspaceId: 'ws-1' },
    payload: new Uint8Array(260 * 1024)
  })
  pair.port1.postMessage({
    type: 'binary',
    kind: 'doc_local_update',
    header: { workspaceId: 'ws-1' },
    payload: new Uint8Array(10 * 1024)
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

  runtime.shutdown('test_end')
})

void test('real UDS mock server <-> app-server-bridge: 3-step handshake, JSON-RPC, >128 KiB binary, fence drop, authz & port teardown', async (t) => {
  const snapshot = new Uint8Array(192 * 1024)
  for (let i = 0; i < snapshot.byteLength; i += 1) {
    snapshot[i] = (i * 13 + 7) & 0xff
  }
  const server = makeFakeUdsServer({ snapshotBytes: snapshot })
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
  const binaryEvents = []
  const fenceEvents = []
  const readyPromise = new Promise((resolve) => {
    client.onReady((ev) => {
      readyEvents.push(ev)
      resolve()
    })
  })
  client.onBinary((ev) => binaryEvents.push(ev))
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
    command: { domain: 'session', action: 'list', workspace_id: 'ws-1' }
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

  const openRes = await client.request(METHOD_DOC_BRIDGE_OPEN, {
    docId: 'today-ws-1',
    workspaceId: 'ws-1'
  })
  assert.equal(openRes.snapshotBytes, snapshot.byteLength)
  await new Promise((r) => setImmediate(r))
  assert.equal(binaryEvents.length, 1)
  assert.equal(binaryEvents[0].kind, 'doc_open_snapshot')
  assert.ok(binaryEvents[0].payload instanceof Uint8Array)
  assert.deepEqual(binaryEvents[0].payload, snapshot)

  const largeUpload = new Uint8Array(160 * 1024)
  for (let i = 0; i < largeUpload.byteLength; i += 1) largeUpload[i] = i & 0xff
  client.sendBinary('doc_local_update', largeUpload, {
    streamKey: 'today-ws-1',
    workspaceId: 'ws-1'
  })
  await new Promise((r) => {
    const check = () => {
      if (server.receivedBinary.length >= 1) return r()
      setImmediate(check)
    }
    check()
  })
  assert.equal(server.receivedBinary[0].kind, 'doc_local_update')
  assert.deepEqual(server.receivedBinary[0].payload, largeUpload)

  await client.request(METHOD_CLIENT_SUBSCRIBE_EVENTS, {})

  const deferredPromise = client.request(METHOD_CLIENT_EXECUTE, {
    command: { domain: 'session', action: 'inspect', workspace_id: 'ws-1' },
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
      command: { domain: 'session', action: 'list', workspace_id: 'ws-1' }
    }),
    (err) => err.code === -32004
  )

  parentPort.deliver({
    type: 'update-window-scope',
    windowId: 77,
    scope: { accountId: 'acc-2', workspaceIds: ['ws-1'], accountEpoch: 6, workspaceEpoch: 4 }
  })
  await client.request(METHOD_DOC_BRIDGE_OPEN, { docId: 'doc-cleanup', workspaceId: 'ws-1' })
  await client.request(METHOD_CLIENT_SUBSCRIBE_EVENTS, {})

  const pendingOnClose = client.request(METHOD_CLIENT_EXECUTE, {
    command: { domain: 'session', action: 'slow', workspace_id: 'ws-1' },
    defer: true
  })
  client.close('window_closed')
  await assert.rejects(pendingOnClose, BridgePortClosedError)

  await new Promise((r) => {
    const check = () => {
      const hasDocClose = server.receivedRpcs.some(
        (rpc) => rpc.method === METHOD_DOC_BRIDGE_CLOSE && rpc.params?.docId === 'doc-cleanup'
      )
      const hasUnsub = server.receivedRpcs.some(
        (rpc) => rpc.method === METHOD_CLIENT_UNSUBSCRIBE_EVENTS
      )
      if (hasDocClose && hasUnsub) return r()
      setImmediate(check)
    }
    check()
  })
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

  pair.port2.postMessage(new Uint8Array(0))
  pair.port2.postMessage({
    type: 'binary',
    kind: 'doc_remote_update',
    streamId: 1,
    seqId: 1,
    payload: new Uint8Array(256 * 1024)
  })
  assert.equal(receivedByBridge.length, 1)
  assert.equal(receivedByBridge[0].type, 'credit')
  assert.equal(receivedByBridge[0].connectionEpoch, 0)
  assert.equal(receivedByBridge[0].bytes, receivedByBridge[0].totalConsumedBytes)
  assert.equal(receivedByBridge[0].bytes, 256 * 1024)
  client.close()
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

void test('slow window overflow emits resubscribe_required without pausing shared UDS socket for healthy windows', async () => {
  const server = makeFakeUdsServer({ snapshotBytes: new Uint8Array(256 * 1024) })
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
        method: METHOD_DOC_BRIDGE_OPEN,
        params: { workspaceId: 'ws-1', docId: `doc-flood-${i}` }
      })
    }
    const deadline = Date.now() + 2000
    while (
      !slowMsgs.some((m) => m.type === 'error' && m.code === 'resubscribe_required') &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setImmediate(resolve))
    }

    const slowResub = slowMsgs.find((m) => m.type === 'error' && m.code === 'resubscribe_required')
    assert.ok(slowResub, 'slow window should receive resubscribe_required on queue overflow')

    healthyMsgs.length = 0
    healthyPair.port1.postMessage({
      type: 'rpc-request',
      id: 'healthy-after-overflow',
      method: METHOD_CLIENT_EXECUTE,
      params: { command: { domain: 'workspaceMeta', action: 'ping', workspaceId: 'ws-1' } }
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
      params: { command: { domain: 'workspaceMeta', action: 'open', workspaceId: 'ws-1' } }
    })
    emptyPair.port1.postMessage({
      type: 'rpc-request',
      id: 'denied-doc',
      method: METHOD_DOC_BRIDGE_OPEN,
      params: { workspaceId: 'ws-1', docId: 'doc-1' }
    })
    const emptyDeadline = Date.now() + 2000
    while (
      (!emptyMsgs.some((m) => m.type === 'rpc-response' && m.id === 'denied-rpc') ||
        !emptyMsgs.some((m) => m.type === 'rpc-response' && m.id === 'denied-doc')) &&
      Date.now() < emptyDeadline
    ) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    const rpcErr = emptyMsgs.find((m) => m.type === 'rpc-response' && m.id === 'denied-rpc')
    const docErr = emptyMsgs.find((m) => m.type === 'rpc-response' && m.id === 'denied-doc')
    assert.equal(rpcErr.error.code, -32002)
    assert.match(rpcErr.error.message, /forbids workspace|workspace scope denied/i)
    assert.match(docErr.error.message, /forbids workspace|workspace scope denied/i)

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

    w1Old.port1.postMessage({
      type: 'rpc-request',
      id: 's1',
      method: METHOD_CLIENT_SUBSCRIBE_EVENTS,
      params: { workspaceId: 'ws-1' }
    })
    w2.port1.postMessage({
      type: 'rpc-request',
      id: 's2',
      method: METHOD_CLIENT_SUBSCRIBE_EVENTS,
      params: { workspaceId: 'ws-1' }
    })
    w1Old.port1.postMessage({
      type: 'rpc-request',
      id: 'd1',
      method: METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES,
      params: { workspaceId: 'ws-1', docId: 'shared-doc' }
    })
    w2.port1.postMessage({
      type: 'rpc-request',
      id: 'd2',
      method: METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES,
      params: { workspaceId: 'ws-1', docId: 'shared-doc' }
    })
    const subDeadline = Date.now() + 2000
    while (
      server.receivedRpcs.filter(
        (r) =>
          r.method === METHOD_CLIENT_SUBSCRIBE_EVENTS ||
          r.method === METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES
      ).length < 4 &&
      Date.now() < subDeadline
    ) {
      await new Promise((resolve) => setImmediate(resolve))
    }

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
      params: { command: { domain: 'workspaceMeta', action: 'ping', workspaceId: 'ws-1' } }
    })
    const probeDeadline = Date.now() + 2000
    while (
      !w1NewMsgs.some((m) => m.type === 'rpc-response' && m.id === 'probe-v2') &&
      Date.now() < probeDeadline
    ) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.ok(w1NewMsgs.some((m) => m.type === 'rpc-response' && m.id === 'probe-v2'))

    // Detaching w1New and w2 closes each window's own connection and sends cleanup for w2.
    parentPort.deliver({ type: 'detach-window', windowId: 300, portLeaseId: 'lease-300-v2' })
    parentPort.deliver({ type: 'detach-window', windowId: 301, portLeaseId: 'lease-301-v1' })
    const unsubDeadline = Date.now() + 2000
    while (
      (server.receivedRpcs.filter((r) => r.method === METHOD_CLIENT_UNSUBSCRIBE_EVENTS).length <
        2 ||
        server.receivedRpcs.filter((r) => r.method === METHOD_DOC_BRIDGE_CLOSE).length < 2) &&
      Date.now() < unsubDeadline
    ) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.equal(
      server.receivedRpcs.filter((r) => r.method === METHOD_CLIENT_UNSUBSCRIBE_EVENTS).length,
      2
    )
    assert.equal(server.receivedRpcs.filter((r) => r.method === METHOD_DOC_BRIDGE_CLOSE).length, 2)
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
      workspaceId: 'ws-1'
    }
  })
  assert.equal(ws1Res.params.command.workspaceId, 'ws-1')
  const ws2Res = await client2.request(METHOD_CLIENT_EXECUTE, {
    command: {
      domain: 'extended',
      namespace: 'desktopWorkspace',
      action: 'list',
      workspaceId: 'ws-2'
    }
  })
  assert.equal(ws2Res.params.command.workspaceId, 'ws-2')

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
      workspaceId: 'ws-2'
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
      workspaceId: 'ws-1'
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

  client.sendBinary('doc_local_update', new Uint8Array(1024 * 1024), { streamKey: 's1' })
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

void test('real UDS app-server-bridge routes correlated doc_local_update binary receipts and errors back to renderer', async (t) => {
  const server = makeFakeUdsServer({
    onBinary(frame, sendRpcResponse) {
      if (frame.kind !== 'doc_local_update') return
      const corrId = frame.header?.correlationId
      if (!corrId) return
      if (frame.header?.streamKey === 'doc-err') {
        sendRpcResponse(corrId, undefined, { code: -32010, message: 'disk_full' })
        return
      }
      sendRpcResponse(corrId, {
        workspaceId: frame.header.workspaceId,
        docId: frame.header.streamKey,
        appliedBytes: frame.payload.byteLength
      })
    }
  })
  await server.start()
  t.after(() => server.close())

  const parentPort = new MockParentPort()
  const runtime = startAppServerBridgeRuntime({ parentPort })
  t.after(() => runtime.shutdown('test_cleanup'))

  await parentPort.waitForMessage((m) => m.type === 'bridge:ipc-ready')
  parentPort.deliver({
    type: 'bridge:configure',
    endpoint: server.sockPath,
    uiToken: 'tok-bin-ack',
    accountEpoch: 1,
    workspaceEpoch: 1
  })
  await parentPort.waitForMessage((m) => m.type === 'bridge:ready', 2000)

  const pair = new MockPortPair()
  const client = new AppServerBridgeClient()
  t.after(() => client.close('test_done'))
  client.attachPort(pair.port1)
  const readyPromise = new Promise((resolve) => client.onReady(() => resolve()))

  parentPort.deliver(
    {
      type: 'attach-window',
      windowId: 1,
      scope: { accountId: 'acc-1', accountEpoch: 1, workspaceEpoch: 1, workspaceIds: ['ws-1'] }
    },
    [pair.port2]
  )
  await readyPromise

  const okReceipt = await client.sendBinaryWithAck(
    'doc_local_update',
    new Uint8Array([10, 20, 30, 40]),
    { workspaceId: 'ws-1', streamKey: 'doc-ok' }
  )
  assert.deepEqual(okReceipt, {
    workspaceId: 'ws-1',
    docId: 'doc-ok',
    appliedBytes: 4
  })

  await assert.rejects(
    () =>
      client.sendBinaryWithAck('doc_local_update', new Uint8Array([1, 2]), {
        workspaceId: 'ws-1',
        streamKey: 'doc-err'
      }),
    /disk_full/
  )

  await assert.rejects(
    () =>
      client.sendBinaryWithAck('doc_local_update', new Uint8Array([1]), {
        workspaceId: 'ws-forbidden',
        streamKey: 'doc-ok'
      }),
    /forbids workspace/i
  )
})

void test('app-server-bridge isolates doc subscriptions and close refcounts per (workspaceId, docId) across concurrent windows', async (t) => {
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
    uiToken: 'tok-multi-ws',
    accountEpoch: 1,
    workspaceEpoch: 1
  })
  await parentPort.waitForMessage((m) => m.type === 'bridge:ready', 2000)

  const pairA = new MockPortPair()
  const pairB = new MockPortPair()
  const clientA = new AppServerBridgeClient()
  const clientB = new AppServerBridgeClient()
  t.after(() => {
    clientA.close('test_done')
    clientB.close('test_done')
  })
  clientA.attachPort(pairA.port1)
  clientB.attachPort(pairB.port1)

  const readyA = new Promise((resolve) => clientA.onReady(() => resolve()))
  const readyB = new Promise((resolve) => clientB.onReady(() => resolve()))

  // Both windows have cloud wildcard scope `['*']` (real desktop cloud multi-window setup).
  parentPort.deliver(
    {
      type: 'attach-window',
      windowId: 401,
      scope: { accountId: 'acc-1', accountEpoch: 1, workspaceEpoch: 1, workspaceIds: ['*'] }
    },
    [pairA.port2]
  )
  parentPort.deliver(
    {
      type: 'attach-window',
      windowId: 402,
      scope: { accountId: 'acc-1', accountEpoch: 1, workspaceEpoch: 1, workspaceIds: ['*'] }
    },
    [pairB.port2]
  )
  await Promise.all([readyA, readyB])

  const updatesA = []
  const updatesB = []
  clientA.onBinary((ev) => {
    if (ev.kind === 'doc_remote_update') updatesA.push(ev)
  })
  clientB.onBinary((ev) => {
    if (ev.kind === 'doc_remote_update') updatesB.push(ev)
  })

  // Both windows open and subscribe to the same docId (`today-2026-12-22`) in different workspaces.
  await clientA.request(METHOD_DOC_BRIDGE_OPEN, { workspaceId: 'ws-a', docId: 'today-2026-12-22' })
  await clientA.request(METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES, {
    workspaceId: 'ws-a',
    docId: 'today-2026-12-22'
  })
  await clientB.request(METHOD_DOC_BRIDGE_OPEN, { workspaceId: 'ws-b', docId: 'today-2026-12-22' })
  await clientB.request(METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES, {
    workspaceId: 'ws-b',
    docId: 'today-2026-12-22'
  })

  // Remote update for ws-a must reach ONLY Window A, never Window B.
  server.broadcastBinary(
    'doc_remote_update',
    new Uint8Array([1, 2, 3]),
    { workspaceId: 'ws-a', streamKey: 'today-2026-12-22' },
    0
  )
  const waitForUpdates = async (list, expectedCount) => {
    const deadline = Date.now() + 2000
    while (list.length < expectedCount && Date.now() < deadline) {
      await new Promise((r) => setImmediate(r))
    }
  }
  await waitForUpdates(updatesA, 1)
  await new Promise((r) => setImmediate(r))
  assert.equal(updatesA.length, 1)
  assert.equal(updatesA[0].header?.workspaceId, 'ws-a')
  assert.equal(updatesB.length, 0)

  // Closing ws-a's doc in Window A must immediately forward docBridge/close for ws-a
  // (not be suppressed by Window B's subscription on ws-b).
  await clientA.request(METHOD_DOC_BRIDGE_CLOSE, {
    workspaceId: 'ws-a',
    docId: 'today-2026-12-22'
  })
  const closeWsA = server.receivedRpcs.find(
    (rpc) =>
      rpc.method === METHOD_DOC_BRIDGE_CLOSE &&
      rpc.params?.workspaceId === 'ws-a' &&
      rpc.params?.docId === 'today-2026-12-22'
  )
  assert.ok(closeWsA, 'expected docBridge/close forwarded for ws-a')

  // Window B's subscription on ws-b remains intact and receives ws-b updates.
  server.broadcastBinary(
    'doc_remote_update',
    new Uint8Array([4, 5, 6]),
    { workspaceId: 'ws-b', streamKey: 'today-2026-12-22' },
    0
  )
  await waitForUpdates(updatesB, 1)
  assert.equal(updatesB.length, 1)
  assert.equal(updatesB[0].header?.workspaceId, 'ws-b')
  assert.equal(updatesA.length, 1)

  // Disconnecting Window B sends a cleanup docBridge/close carrying ws-b's workspaceId.
  clientB.close('window_b_closed')
  const cleanupDeadline = Date.now() + 2000
  while (
    !server.receivedRpcs.some(
      (rpc) =>
        rpc.method === METHOD_DOC_BRIDGE_CLOSE &&
        rpc.params?.workspaceId === 'ws-b' &&
        rpc.params?.docId === 'today-2026-12-22'
    ) &&
    Date.now() < cleanupDeadline
  ) {
    await new Promise((r) => setImmediate(r))
  }
  assert.ok(
    server.receivedRpcs.some(
      (rpc) =>
        rpc.method === METHOD_DOC_BRIDGE_CLOSE &&
        rpc.params?.workspaceId === 'ws-b' &&
        rpc.params?.docId === 'today-2026-12-22'
    ),
    'expected cleanup docBridge/close to include workspaceId=ws-b'
  )
})

void test('app-server-bridge rejects session-scoped and preview-comment docs on RPC and binary doc_local_update', async (t) => {
  const scope = { accountId: 'acct-1', workspaceIds: ['ws-a'], accountEpoch: 1, workspaceEpoch: 1 }
  assert.equal(
    authorizeUiClientRpc(METHOD_DOC_BRIDGE_OPEN, { workspaceId: 'ws-a', docId: 'session-1' }, scope)
      .ok,
    false
  )
  assert.equal(
    authorizeUiClientRpc(
      METHOD_DOC_BRIDGE_OPEN,
      { workspaceId: 'ws-a', docId: 'preview-comment-1' },
      scope
    ).ok,
    false
  )
  assert.equal(
    authorizeUiClientRpc(
      METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES,
      { workspaceId: 'ws-a', docId: 'preview-comment-1' },
      scope
    ).ok,
    false
  )
  assert.equal(
    authorizeUiClientRpc(
      METHOD_DOC_BRIDGE_OPEN,
      { workspaceId: 'ws-a', docId: 'session-comment-legacy' },
      scope
    ).ok,
    true
  )
  assert.equal(
    authorizeUiClientRpc(METHOD_DOC_BRIDGE_OPEN, { workspaceId: 'ws-a', docId: 'today-1' }, scope)
      .ok,
    true
  )

  const receivedBinaryDocs = []
  const server = makeFakeUdsServer({
    onBinary(frame, sendRpcResponse) {
      receivedBinaryDocs.push(frame.header?.streamKey)
      if (frame.header?.correlationId) {
        sendRpcResponse(frame.header.correlationId, {
          workspaceId: frame.header.workspaceId,
          docId: frame.header.streamKey,
          appliedBytes: frame.payload.byteLength
        })
      }
    }
  })
  await server.start()
  t.after(() => server.close())

  const parentPort = new MockParentPort()
  const runtime = startAppServerBridgeRuntime({ parentPort })
  t.after(() => runtime.shutdown('test_cleanup'))

  await parentPort.waitForMessage((m) => m.type === 'bridge:ipc-ready')
  parentPort.deliver({
    type: 'bridge:configure',
    endpoint: server.sockPath,
    uiToken: 'tok-session-guard',
    accountEpoch: 1,
    workspaceEpoch: 1
  })
  await parentPort.waitForMessage((m) => m.type === 'bridge:ready', 2000)

  const pair = new MockPortPair()
  const client = new AppServerBridgeClient()
  t.after(() => client.close('test_done'))
  client.attachPort(pair.port1)
  parentPort.deliver({ type: 'attach-window', windowId: 50, scope }, [pair.port2])
  await new Promise((resolve) => {
    const off = client.onReady(() => {
      off()
      resolve()
    })
  })

  await assert.rejects(
    client.request(METHOD_DOC_BRIDGE_OPEN, { workspaceId: 'ws-a', docId: 'preview-comment-9' }),
    /Session-scoped document/
  )
  await assert.rejects(
    client.sendBinaryWithAck('doc_local_update', new Uint8Array([1, 2]), {
      workspaceId: 'ws-a',
      streamKey: 'preview-comment-9'
    }),
    /Session-scoped document/
  )
  await assert.rejects(
    client.sendBinaryWithAck('doc_local_update', new Uint8Array([1, 2]), {
      workspaceId: 'ws-a',
      streamKey: 'session-9'
    }),
    /Session-scoped document/
  )
  assert.deepEqual(receivedBinaryDocs, [])
})

void test('authorizeUiClientRpc permits zero-key desktop signing and recovery passkey E2EE actions while rejecting key-bearing actions', () => {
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
      { ok: true, workspaceId: 'ws-a', docId: undefined },
      `expected UiClient to permit zero-key action '${action}'`
    )
  }

  for (const forbiddenAction of [
    'unwrap_kek',
    'export_private_key',
    'sign_raw_bytes',
    'local_only_custody_read'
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
                terminals: [{ terminalId: 'term-existing', sessionId: msg.sessionId, title: 'zsh' }]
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

  let rustModeEnabled = true
  const bridge1 = createAppServerTerminalAndFilesBridge({
    client: client1,
    isActive: () => rustModeEnabled && client1.isConnected
  })
  const bridge2 = createAppServerTerminalAndFilesBridge({
    client: client2,
    isActive: () => rustModeEnabled && client2.isConnected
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

  // With Rust mode OFF, every terminal and local project call falls back to Main IPC.
  rustModeEnabled = false
  assert.equal(bridge2.handleInvoke('terminal.list', ['sess-2']), undefined)
  assert.equal(bridge2.handleInvoke('localProjects.listDir', ['ws-1', 'proj-1', '']), undefined)
  assert.equal(
    bridge2.handleOn('terminal.event', () => {}),
    undefined
  )
  assert.equal(bridge2.handleSend('terminal.input', { terminalId: 'term-2', data: 'x' }), false)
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
              if (msg.type === 'presence_update') {
                sock.write(
                  `${JSON.stringify({
                    type: 'presence_event',
                    workspaceId: msg.workspaceId,
                    peerId: msg.peerId,
                    payload: msg.payload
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
  writeFileSync(daemonRunFilePath, JSON.stringify({ dataPlaneSocketPath: dpSock1, token: token1 }))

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

  let rustModeEnabled = true
  const bridge1 = createAppServerTerminalAndFilesBridge({
    client: client1,
    isActive: () => rustModeEnabled && client1.isConnected
  })
  const bridge2 = createAppServerTerminalAndFilesBridge({
    client: client2,
    isActive: () => rustModeEnabled && client2.isConnected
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
  bridge1.handleSend('loro.send', {
    type: 'presence_update',
    workspaceId: 'ws-1',
    peerId: 'p1',
    payload: 'from-w1'
  })
  bridge2.handleSend('loro.send', {
    type: 'presence_update',
    workspaceId: 'ws-1',
    peerId: 'p2',
    payload: 'from-w2'
  })
  await waitUntil(() => events1.length === 1 && events2.length === 1)
  assert.equal(events1[0].payload, 'from-w1')
  assert.equal(events2[0].payload, 'from-w2')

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
  writeFileSync(daemonRunFilePath, JSON.stringify({ dataPlaneSocketPath: dpSock2, token: token2 }))
  await dpServer1.close()
  await waitUntil(() => status2.at(-1) === false)

  parentPort.deliver({ type: 'bridge:data-plane-control', wake: true })
  await waitUntil(() => status2.at(-1) === true && dpServer2.sockets.size === 1)
  assert.equal(await bridge2.handleInvoke('loro.isConnected', []), true)

  // With Rust mode OFF, loro.* falls back to Main IPC.
  rustModeEnabled = false
  assert.equal(bridge2.handleInvoke('loro.isConnected', []), undefined)
  assert.equal(
    bridge2.handleOn('loro.event', () => {}),
    undefined
  )
  assert.equal(
    bridge2.handleOn('loro.status', () => {}),
    undefined
  )
  assert.equal(bridge2.handleSend('loro.subscribe', null), false)
  assert.equal(bridge2.handleSend('loro.send', { type: 'ping' }), false)
})
