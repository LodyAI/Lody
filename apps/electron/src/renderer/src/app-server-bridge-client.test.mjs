import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import {
  APP_SERVER_PORT_WINDOW_BYTES,
  JSONRPC_ERROR_CODES,
  METHOD_CALL_CANCEL,
  METHOD_SCOPE_INVALIDATED,
  METHOD_TURN_STOP,
  METHOD_VIEW_ACK,
  METHOD_VIEW_CHANGED,
  METHOD_VIEW_READ,
  METHOD_VIEW_WATCH,
  METHOD_WATCH_CLOSE
} from '@lody/shared/app-server-wire'
import {
  AppServerBridgeClient,
  BridgeRpcClientError,
  BufferedEmitter
} from './app-server-bridge-client.ts'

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

void test('AppServerBridgeClient preserves explicit u32 IDs, rejects duplicates/invalid IDs, and guards u32 overflow', async () => {
  const pair = new MockPortPair()
  const posted = []
  pair.port2.onmessage = (ev) => {
    posted.push(ev.data)
  }
  pair.port2.start()

  const client = new AppServerBridgeClient()
  client.attachPort(pair.port1)

  const p1 = client.request(
    METHOD_VIEW_WATCH,
    { query: { kind: 'badge', workspaceId: 'ws-a' } },
    { id: 7 }
  )
  assert.equal(posted[0].id, 7)

  // Duplicate in-flight explicit ID rejects with CONFLICT.
  await assert.rejects(
    client.request(METHOD_VIEW_READ, { query: { kind: 'badge', workspaceId: 'ws-a' } }, { id: 7 }),
    (err) => err instanceof BridgeRpcClientError && err.code === JSONRPC_ERROR_CODES.CONFLICT
  )

  // Out-of-range / non-integer explicit IDs fail closed.
  for (const badId of [0, -1, 1.5, 0x1_0000_0000]) {
    await assert.rejects(
      client.request(METHOD_VIEW_READ, {}, { id: badId }),
      (err) =>
        err instanceof BridgeRpcClientError && err.code === JSONRPC_ERROR_CODES.INVALID_REQUEST
    )
  }

  // Auto-IDs allocate from the upper u32 half (>= 0x8000_0000) so concurrent
  // low SDK IDs (1, 2, 3, ...) never collide with auto-allocated RPCs.
  const pAuto = client.request(METHOD_VIEW_READ, { query: { kind: 'badge', workspaceId: 'ws-a' } })
  assert.equal(posted[1].id, 0x8000_0000)
  const pSdkLow = client.request(
    METHOD_VIEW_WATCH,
    { query: { kind: 'badge', workspaceId: 'ws-a' } },
    { id: 1 }
  )
  assert.equal(posted[2].id, 1)

  // Reaching 0xffff_ffff advances nextRpcId past u32 max; subsequent auto-ID fails closed without wrapping.
  const pMax = client.request(METHOD_VIEW_READ, {}, { id: 0xffff_ffff })
  assert.equal(posted[3].id, 0xffff_ffff)
  await assert.rejects(
    client.request(METHOD_VIEW_READ, {}),
    (err) => err instanceof BridgeRpcClientError && err.code === JSONRPC_ERROR_CODES.INVALID_REQUEST
  )

  pair.port2.postMessage({ type: 'rpc-response', id: 7, result: { ok: 7 } })
  pair.port2.postMessage({ type: 'rpc-response', id: 0x8000_0000, result: { ok: 'auto' } })
  pair.port2.postMessage({ type: 'rpc-response', id: 1, result: { ok: 1 } })
  pair.port2.postMessage({ type: 'rpc-response', id: 0xffff_ffff, result: { ok: 'max' } })
  assert.deepEqual(await p1, { ok: 7 })
  assert.deepEqual(await pAuto, { ok: 'auto' })
  assert.deepEqual(await pSdkLow, { ok: 1 })
  assert.deepEqual(await pMax, { ok: 'max' })
  client.close('test_done')
})

void test('AppServerBridgeClient control calls bypass full data credit backlog without starving Stop/Cancel/Ack', async () => {
  const pair = new MockPortPair()
  const posted = []
  pair.port2.onmessage = (ev) => {
    posted.push(ev.data)
  }
  pair.port2.start()

  const client = new AppServerBridgeClient()
  client.attachPort(pair.port1)

  // Fill entire outbound credit window and enqueue one more data request.
  const big = client.request('data/big', { payload: 'x'.repeat(APP_SERVER_PORT_WINDOW_BYTES) })
  const queued = client.request(
    METHOD_VIEW_READ,
    { query: { kind: 'badge', workspaceId: 'ws-a' } },
    { id: 10 }
  )
  assert.equal(client.availableSendCredit, 0)
  assert.equal(client.queuedOutboundCount, 1)

  // Control request and notification bypass the queued data backlog immediately.
  const stop = client.request(
    METHOD_TURN_STOP,
    { target: { workspaceId: 'ws-a', sessionId: 's1', machineId: 'm1' }, expectedTurnId: 't1' },
    { id: 11 }
  )
  client.notify(METHOD_VIEW_ACK, { watchId: 1, seenSeq: 2, revision: 3 })
  const customControl = client.request('custom/control', { ok: true }, { control: true, id: 12 })

  assert.equal(
    posted.some((m) => m.method === METHOD_TURN_STOP && m.control === true && m.id === 11),
    true
  )
  assert.equal(
    posted.some((m) => m.method === METHOD_VIEW_ACK && m.control === true),
    true
  )
  assert.equal(
    posted.some((m) => m.method === 'custom/control' && m.control === true && m.id === 12),
    true
  )
  assert.equal(
    posted.some((m) => m.id === 10),
    false
  )

  // cancelQueuedRequest atomically withdraws id 10 before it ever hits the wire.
  assert.equal(client.cancelQueuedRequest(10), true)
  assert.equal(client.cancelQueuedRequest(10), false)
  assert.equal(client.cancelQueuedRequest(1), false)
  await assert.rejects(
    queued,
    (err) => err instanceof BridgeRpcClientError && err.code === JSONRPC_ERROR_CODES.CANCELLED
  )

  // Views §5.2 rule 4: call/cancel and watch/close settle still-queued targets locally.
  const queuedRead = client.request(
    METHOD_VIEW_READ,
    { query: { kind: 'badge', workspaceId: 'ws-a' } },
    { id: 20 }
  )
  const cancelRes = await client.request(METHOD_CALL_CANCEL, { id: 20 }, { id: 21 })
  assert.deepEqual(cancelRes, {})
  await assert.rejects(
    queuedRead,
    (err) => err instanceof BridgeRpcClientError && err.code === JSONRPC_ERROR_CODES.CANCELLED
  )
  assert.equal(
    posted.some((m) => m.id === 20 || m.id === 21),
    false
  )

  const queuedWatch = client.request(
    METHOD_VIEW_WATCH,
    { query: { kind: 'badge', workspaceId: 'ws-a' } },
    { id: 30 }
  )
  const closeRes = await client.request(METHOD_WATCH_CLOSE, { watchId: 30 }, { id: 31 })
  assert.deepEqual(closeRes, {})
  await assert.rejects(
    queuedWatch,
    (err) => err instanceof BridgeRpcClientError && err.code === JSONRPC_ERROR_CODES.CANCELLED
  )
  assert.equal(
    posted.some((m) => m.id === 30 || m.id === 31),
    false
  )

  // Releasing data credit sends nothing withdrawn.
  pair.port2.postMessage({
    type: 'credit',
    connectionEpoch: 0,
    totalConsumedBytes: APP_SERVER_PORT_WINDOW_BYTES,
    bytes: APP_SERVER_PORT_WINDOW_BYTES
  })
  pair.port2.postMessage({ type: 'rpc-response', id: posted[0].id, result: { ok: true } })
  pair.port2.postMessage({ type: 'rpc-response', id: 11, result: { stopped: true } })
  pair.port2.postMessage({ type: 'rpc-response', id: 12, result: { ok: true } })
  await Promise.all([big, stop, customControl])
  assert.equal(
    posted.some((m) => m.id === 10 || m.id === 20 || m.id === 30),
    false
  )
  client.close('test_done')
})

void test('AppServerBridgeClient prioritizes scope/invalidated ahead of buffered data notifications and bypasses inbound credit', async () => {
  const pair = new MockPortPair()
  const client = new AppServerBridgeClient()
  client.attachPort(pair.port1)

  const postedToServer = []
  pair.port2.onmessage = (ev) => {
    postedToServer.push(ev.data)
  }
  pair.port2.start()

  // Emit data notifications followed by scope/invalidated before any listener attaches.
  pair.port2.postMessage({
    type: 'rpc-notification',
    method: METHOD_VIEW_CHANGED,
    params: { watchId: 1, seq: 1, state: 'dirty' }
  })
  pair.port2.postMessage({
    type: 'rpc-notification',
    method: METHOD_VIEW_CHANGED,
    params: { watchId: 1, seq: 2, state: 'dirty' }
  })
  pair.port2.postMessage({
    type: 'rpc-notification',
    method: METHOD_SCOPE_INVALIDATED,
    params: { scopeId: 42 },
    control: true
  })

  const drained = []
  client.onNotification((ev) => drained.push(ev))
  await new Promise((resolve) => queueMicrotask(resolve))

  assert.equal(drained.length, 3)
  assert.equal(drained[0].method, METHOD_SCOPE_INVALIDATED)
  assert.equal(drained[0].params.scopeId, 42)
  assert.equal(drained[1].method, METHOD_VIEW_CHANGED)
  assert.equal(drained[1].params.seq, 1)
  assert.equal(drained[2].method, METHOD_VIEW_CHANGED)
  assert.equal(drained[2].params.seq, 2)

  // Verify inbound control scope/invalidated does not consume data inbound credit.
  const creditsBefore = postedToServer.filter((m) => m.type === 'credit')
  pair.port2.postMessage({
    type: 'rpc-notification',
    method: METHOD_SCOPE_INVALIDATED,
    params: { scopeId: 99 },
    control: true
  })
  await new Promise((resolve) => queueMicrotask(resolve))
  const creditsAfter = postedToServer.filter((m) => m.type === 'credit')
  assert.equal(creditsAfter.length, creditsBefore.length)

  // Verify priority event survives buffer overflow when flooded with non-priority events.
  const emitter = new BufferedEmitter(3, (ev) => ev.method === METHOD_SCOPE_INVALIDATED)
  emitter.emit({ method: METHOD_SCOPE_INVALIDATED, params: { scopeId: 9 } })
  emitter.emit({ method: METHOD_VIEW_CHANGED, params: { seq: 1 } })
  emitter.emit({ method: METHOD_VIEW_CHANGED, params: { seq: 2 } })
  emitter.emit({ method: METHOD_VIEW_CHANGED, params: { seq: 3 } })
  const out = []
  emitter.on((ev) => out.push(ev))
  await new Promise((resolve) => queueMicrotask(resolve))
  assert.equal(out[0].method, METHOD_SCOPE_INVALIDATED)
  assert.equal(out[0].params.scopeId, 9)
  assert.deepEqual(
    out.slice(1).map((e) => e.params.seq),
    [2, 3]
  )

  client.close('test_done')
})

test('onDisconnected fires on port replacement, connectionEpoch change, and close without replaying to new subscribers', async () => {
  const client = new AppServerBridgeClient()
  const pair1 = new MockPortPair()
  pair1.port2.start()
  const pair2 = new MockPortPair()
  pair2.port2.start()

  const eventsBefore = []
  client.onDisconnected((ev) => eventsBefore.push(ev.reason))

  client.attachPort(pair1.port1)
  pair1.port2.postMessage({
    type: 'ready',
    connectionEpoch: 1,
    accountEpoch: 1,
    workspaceEpoch: 1
  })
  await new Promise((resolve) => queueMicrotask(resolve))
  assert.deepEqual(eventsBefore, [])

  // Port replacement notifies existing subscribers and resets activeConnectionEpoch.
  client.attachPort(pair2.port1)
  assert.deepEqual(eventsBefore, ['bridge_port_replaced'])

  // A subscriber registered after reconnect must NOT receive the stale disconnect event.
  const eventsAfter = []
  client.onDisconnected((ev) => eventsAfter.push(ev.reason))
  assert.deepEqual(eventsAfter, [])

  // First positive ready on the new port establishes epoch 2 without double-firing.
  pair2.port2.postMessage({
    type: 'ready',
    connectionEpoch: 2,
    accountEpoch: 1,
    workspaceEpoch: 1
  })
  await new Promise((resolve) => queueMicrotask(resolve))
  assert.deepEqual(eventsAfter, [])

  // Same-port reconnect to a new server epoch notifies active subscribers.
  pair2.port2.postMessage({
    type: 'ready',
    connectionEpoch: 3,
    accountEpoch: 1,
    workspaceEpoch: 1
  })
  await new Promise((resolve) => queueMicrotask(resolve))
  assert.deepEqual(eventsAfter, ['bridge_connection_epoch_changed'])

  client.close('shutdown')
  assert.deepEqual(eventsAfter, ['bridge_connection_epoch_changed', 'shutdown'])
})
