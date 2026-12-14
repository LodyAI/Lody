import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import test from 'node:test'
import { LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION } from '@lody/shared/local-loro-data-plane'
import { LoroDataPlaneRelay } from './loro-data-plane-relay.ts'
import { TerminalRelay } from './terminal-relay.ts'

void test('does not probe the local data plane while local agents are disabled', async () => {
  let connectionAttempts = 0
  const relay = new LoroDataPlaneRelay(
    () => ({ socketPath: '/unused/local-data-plane.sock', token: 'a'.repeat(64) }),
    () => {
      connectionAttempts += 1
      const socket = new net.Socket()
      queueMicrotask(() => socket.emit('error', new Error('test socket unavailable')))
      return socket
    }
  )
  const ping = {
    type: 'ping',
    protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION
  }

  relay.setEnabled(false)
  relay.send(ping)
  assert.equal(connectionAttempts, 0)

  relay.setEnabled(true)
  relay.send(ping)
  assert.equal(connectionAttempts, 1)

  relay.destroy()
  await Promise.resolve()
})

/** A daemon socket whose lifecycle events the test emits explicitly. */
function createControlledSocket() {
  const socket = new EventEmitter()
  socket.destroyed = false
  socket.writes = []
  socket.write = (line) => {
    socket.writes.push(JSON.parse(line))
    return true
  }
  socket.destroy = (error) => {
    if (socket.destroyed) return
    socket.destroyed = true
    process.nextTick(() => {
      if (error) socket.emit('error', error)
      socket.emit('close')
    })
  }
  return socket
}

function createRelayHarness() {
  const sockets = []
  const statuses = []
  const sender = {
    isDestroyed: () => false,
    send: (channel, value) => {
      if (channel === 'loro.status') statuses.push(value)
    },
    once() {},
    on() {}
  }
  const relay = new LoroDataPlaneRelay(
    () => ({ socketPath: '/unused/local-data-plane.sock', token: 'a'.repeat(64) }),
    () => {
      const socket = createControlledSocket()
      sockets.push(socket)
      return socket
    }
  )
  return { relay, sockets, statuses, sender }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

void test('a replaced socket closing late does not disconnect its successor', async () => {
  const { relay, sockets, statuses, sender } = createRelayHarness()
  relay.attachSender(sender)
  sockets[0].emit('connect')
  sockets[0].emit('data', Buffer.from('{\"type\":\"authenticated\"}\n'))

  relay.setEnabled(false)
  relay.setEnabled(true)
  assert.equal(sockets.length, 2)
  sockets[1].emit('connect')
  sockets[1].emit('data', Buffer.from('{\"type\":\"authenticated\"}\n'))
  // The disabled socket's close arrives after its successor connected.
  await settle()

  assert.equal(relay.isConnected(), true)
  assert.equal(statuses.at(-1), true)
  relay.destroy()
})

void test('re-enabling before the first socket connects dials a fresh socket at once', async () => {
  const { relay, sockets, sender } = createRelayHarness()
  relay.attachSender(sender)
  relay.setEnabled(false)
  relay.setEnabled(true)

  assert.equal(sockets.length, 2)
  sockets[1].emit('connect')
  sockets[1].emit('data', Buffer.from('{\"type\":\"authenticated\"}\n'))
  await settle()
  assert.equal(relay.isConnected(), true)
  relay.destroy()
})

void test('replacing a dead socket before its close still reports the disconnect', async () => {
  const { relay, sockets, statuses, sender } = createRelayHarness()
  relay.attachSender(sender)
  sockets[0].emit('connect')
  sockets[0].emit('data', Buffer.from('{\"type\":\"authenticated\"}\n'))
  // The idle watchdog destroys the socket; a renderer send redials before close.
  sockets[0].destroy()
  relay.send({ type: 'ping', protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION }, sender)
  assert.equal(sockets.length, 2)
  sockets[1].emit('connect')
  sockets[1].emit('data', Buffer.from('{\"type\":\"authenticated\"}\n'))
  await settle()

  // Renderers rejoin on the false → true transition.
  assert.deepEqual(statuses, [false, true, false, true])
  assert.equal(relay.isConnected(), true)
  relay.destroy()
})

void test('holds renderer frames until the daemon acknowledges authentication', async () => {
  const { relay, sockets, sender } = createRelayHarness()
  relay.send({ type: 'ping', protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION }, sender)
  sockets[0].emit('connect')
  assert.equal(relay.isConnected(), false)
  assert.deepEqual(sockets[0].writes, [{ type: 'authenticate', token: 'a'.repeat(64) }])
  sockets[0].emit('data', Buffer.from('{"type":"authenticated"}\n'))
  await settle()
  assert.equal(relay.isConnected(), true)
  assert.equal(sockets[0].writes[1].type, 'ping')
  relay.destroy()
})

void test('rejects an unexpected handshake without forwarding renderer traffic', async () => {
  const { relay, sockets, sender } = createRelayHarness()
  relay.send({ type: 'ping', protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION }, sender)
  sockets[0].emit('connect')
  sockets[0].emit('data', Buffer.from('{"type":"pong"}\n'))
  await settle()
  assert.equal(relay.isConnected(), false)
  assert.equal(sockets[0].destroyed, true)
  assert.equal(sockets[0].writes.length, 1)
  relay.destroy()
})

void test('a send admitted by an old handshake cannot write to an unauthenticated successor', async () => {
  const { relay, sockets, sender } = createRelayHarness()
  relay.send({ type: 'ping', protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION }, sender)
  sockets[0].emit('connect')
  sockets[0].emit('data', Buffer.from('{"type":"authenticated"}\n'))
  // Replace before the old send's Promise continuation runs.
  relay.setEnabled(false)
  relay.setEnabled(true)
  sockets[1].emit('connect')
  await settle()
  assert.deepEqual(sockets[1].writes, [{ type: 'authenticate', token: 'a'.repeat(64) }])
  assert.equal(relay.isConnected(), false)
  relay.destroy()
})

void test('redial discovers rotated addresses and secrets after an unavailable run file', async () => {
  const endpoints = []
  const sockets = []
  let endpoint
  const relay = new LoroDataPlaneRelay(
    () => {
      if (!endpoint) throw new Error('run file unavailable')
      return endpoint
    },
    (path) => {
      endpoints.push(path)
      const socket = createControlledSocket()
      sockets.push(socket)
      return socket
    }
  )
  const ping = { type: 'ping', protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION }
  relay.send(ping)
  await settle()
  endpoint = { socketPath: '/first.sock', token: 'a'.repeat(64) }
  relay.send(ping)
  sockets[0].emit('connect')
  sockets[0].emit('data', Buffer.from('{"type":"authenticated"}\n'))
  await settle()
  relay.setEnabled(false)
  endpoint = { socketPath: '/second.sock', token: 'b'.repeat(64) }
  relay.setEnabled(true)
  relay.send(ping)
  sockets[1].emit('connect')
  assert.deepEqual(endpoints, ['/first.sock', '/second.sock'])
  assert.deepEqual(sockets[1].writes, [{ type: 'authenticate', token: 'b'.repeat(64) }])
  relay.destroy()
  await settle()
})

void test('a socket dropped for a protocol error does not fail requests on its successor', async () => {
  const sockets = []
  const relay = new TerminalRelay('/unused/terminal.sock', () => {
    const socket = createControlledSocket()
    sockets.push(socket)
    return socket
  })

  const first = relay.list('session-1')
  sockets[0].emit('connect')
  await settle()
  sockets[0].emit('data', Buffer.from('not json\n'))
  await assert.rejects(first, /invalid_terminal_server_event/)

  // The next request redials before the dropped socket's close arrives.
  const second = relay.list('session-1')
  assert.equal(sockets.length, 2)
  sockets[1].emit('connect')
  await settle()
  const { requestId } = sockets[1].writes[0]
  sockets[1].emit(
    'data',
    Buffer.from(
      `${JSON.stringify({ type: 'terminals', requestId, sessionId: 'session-1', terminals: [] })}\n`
    )
  )

  assert.deepEqual(await second, [])
  relay.destroy()
})

void test('TerminalRelay resolves socket path lazily on each connect so long-path daemon.json discovery recovers after boot', async () => {
  const dialedPaths = []
  const sockets = []
  let resolvedPath = null
  const relay = new TerminalRelay(
    () => {
      if (!resolvedPath) throw new Error('local_ipc_socket_path_too_long:/too/long/path')
      return resolvedPath
    },
    (socketPath) => {
      dialedPaths.push(socketPath)
      const socket = createControlledSocket()
      sockets.push(socket)
      return socket
    }
  )

  await assert.rejects(relay.list('session-1'), /daemon_unavailable:local_ipc_socket_path_too_long/)
  assert.deepEqual(dialedPaths, [])

  resolvedPath = '/private/run/ld-123456/t.sock'
  const listPromise = relay.list('session-1')
  assert.deepEqual(dialedPaths, ['/private/run/ld-123456/t.sock'])
  sockets[0].emit('connect')
  await settle()
  const { requestId } = sockets[0].writes[0]
  sockets[0].emit(
    'data',
    Buffer.from(
      `${JSON.stringify({ type: 'terminals', requestId, sessionId: 'session-1', terminals: [] })}\n`
    )
  )
  assert.deepEqual(await listPromise, [])
  relay.destroy()
})

void test('wake() cancels backoff delay and dials immediately', async () => {
  const { relay, sockets, sender } = createRelayHarness()
  relay.attachSender(sender)
  assert.equal(sockets.length, 1)
  sockets[0].emit('error', new Error('cli still booting'))
  sockets[0].emit('close')
  await settle()
  assert.equal(sockets.length, 1)

  relay.wake()
  assert.equal(sockets.length, 2)
  sockets[1].emit('connect')
  sockets[1].emit('data', Buffer.from('{"type":"authenticated"}\n'))
  assert.equal(relay.isConnected(), true)
  relay.destroy()
})

void test('unicasts peer-addressed server frames to the owning sender and broadcasts unaddressed frames', async () => {
  const sockets = []
  const makeSender = () => {
    const messages = []
    return {
      messages,
      isDestroyed: () => false,
      send: (channel, value) => {
        if (channel === 'loro.event') messages.push(value)
      },
      once() {},
      on() {}
    }
  }
  const senderA = makeSender()
  const senderB = makeSender()
  const relay = new LoroDataPlaneRelay(
    () => ({ socketPath: '/unused/local-data-plane.sock', token: 'a'.repeat(64) }),
    () => {
      const socket = createControlledSocket()
      sockets.push(socket)
      return socket
    }
  )
  relay.attachSender(senderA)
  relay.attachSender(senderB)
  sockets[0].emit('connect')
  sockets[0].emit('data', Buffer.from('{"type":"authenticated"}\n'))
  await settle()

  relay.send(
    {
      type: 'subscribe',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId: 'ws-1',
      peerId: 'peer-a'
    },
    senderA
  )
  relay.send(
    {
      type: 'subscribe',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId: 'ws-1',
      peerId: 'peer-b'
    },
    senderB
  )

  const peerFrame = {
    type: 'room-status',
    protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
    workspaceId: 'ws-1',
    peerId: 'peer-a',
    room: { scope: 'meta' },
    status: 'joined'
  }
  const broadcastFrame = {
    type: 'presence',
    protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
    workspaceId: 'ws-1',
    dataBase64: 'AA=='
  }
  sockets[0].emit(
    'data',
    Buffer.from(`${JSON.stringify(peerFrame)}\n${JSON.stringify(broadcastFrame)}\n`)
  )
  await settle()

  assert.deepEqual(
    senderA.messages.map((m) => m.type),
    ['room-status', 'presence']
  )
  assert.deepEqual(
    senderB.messages.map((m) => m.type),
    ['presence']
  )
  relay.destroy()
})
