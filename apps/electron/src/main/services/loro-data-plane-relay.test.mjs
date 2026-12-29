import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import test from 'node:test'
import { LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION } from '@lody/shared/local-loro-data-plane'
import { LoroDataPlaneRelay } from './loro-data-plane-relay.ts'
import { TerminalRelay } from './terminal-relay.ts'
import { createBoundedJsonLineSplitter } from './local-socket-channels.ts'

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

function createEmitterSender({ onSend, mainFrame } = {}) {
  const emitter = new EventEmitter()
  const statuses = []
  const events = []
  let destroyed = false
  let sendCalls = 0
  const sender = {
    statuses,
    events,
    get sendCalls() {
      return sendCalls
    },
    setDestroyed(value) {
      destroyed = value
    },
    isDestroyed: () => destroyed,
    ...(mainFrame !== undefined ? { mainFrame } : {}),
    send: (channel, value) => {
      sendCalls += 1
      onSend?.(channel, value, sender)
      if (channel === 'loro.status') statuses.push(value)
      else events.push({ channel, value })
    },
    once: (name, fn) => emitter.once(name, fn),
    on: (name, fn) => emitter.on(name, fn),
    off: (name, fn) => emitter.off(name, fn),
    listenerCount: (name) => emitter.listenerCount(name),
    emit: (name, ...args) => emitter.emit(name, ...args)
  }
  return sender
}

void test('contains renderer disposal during loro.status disconnect broadcast, keeps healthy windows, and redials', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sockets = []
  const relay = new LoroDataPlaneRelay(
    () => ({ socketPath: '/unused/local-data-plane.sock', token: 'a'.repeat(64) }),
    () => {
      const socket = createControlledSocket()
      sockets.push(socket)
      return socket
    }
  )

  const disposing = createEmitterSender({
    onSend: (channel, value) => {
      if (channel === 'loro.status' && value === false && disposing.sendCalls > 1) {
        throw new Error('Object has been destroyed')
      }
    }
  })
  const frameDisposing = createEmitterSender({
    onSend: (channel, value) => {
      if (channel === 'loro.status' && value === false && frameDisposing.sendCalls > 1) {
        throw new Error('Render frame was disposed before WebFrameMain could be accessed')
      }
    }
  })
  const healthy = createEmitterSender()

  relay.attachSender(disposing)
  relay.attachSender(frameDisposing)
  relay.attachSender(healthy)
  sockets[0].emit('connect')
  sockets[0].emit('data', Buffer.from('{"type":"authenticated"}\n'))
  assert.equal(relay.isConnected(), true)

  const errors = []
  t.mock.method(console, 'error', (...args) => errors.push(args))
  sockets[0].emit('close')

  assert.equal(relay.isConnected(), false)
  assert.deepEqual(healthy.statuses, [false, true, false])
  assert.equal(disposing.listenerCount('destroyed'), 0)
  assert.equal(disposing.listenerCount('did-navigate'), 0)
  assert.equal(disposing.listenerCount('render-process-gone'), 0)
  assert.equal(frameDisposing.listenerCount('destroyed'), 0)
  assert.deepEqual(errors, [])

  const disposingCallsAfterClose = disposing.sendCalls
  const frameCallsAfterClose = frameDisposing.sendCalls

  t.mock.timers.tick(1_000)
  assert.equal(sockets.length, 2)
  sockets[1].emit('connect')
  sockets[1].emit('data', Buffer.from('{"type":"authenticated"}\n'))
  assert.equal(relay.isConnected(), true)
  assert.deepEqual(healthy.statuses, [false, true, false, true])
  assert.equal(disposing.sendCalls, disposingCallsAfterClose)
  assert.equal(frameDisposing.sendCalls, frameCallsAfterClose)

  relay.send({ type: 'ping', protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION }, healthy)
  await settle()
  assert.equal(sockets[1].writes.at(-1)?.type, 'ping')
  sockets[1].emit(
    'data',
    Buffer.from(
      `${JSON.stringify({ type: 'pong', protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION })}\n`
    )
  )
  assert.equal(relay.isConnected(), true)
  relay.destroy()
})

void test('isolates disposal during loro.event unicast and broadcast, detaching peers without leaking unicast frames', async () => {
  const sockets = []
  const relay = new LoroDataPlaneRelay(
    () => ({ socketPath: '/unused/local-data-plane.sock', token: 'a'.repeat(64) }),
    () => {
      const socket = createControlledSocket()
      sockets.push(socket)
      return socket
    }
  )

  const unicastDisposing = createEmitterSender({
    onSend: (channel) => {
      if (channel === 'loro.event') {
        throw new Error('Object has been destroyed')
      }
    }
  })
  const mainFrameDead = createEmitterSender({
    mainFrame: { isDestroyed: () => true },
    onSend: (channel) => {
      if (channel === 'loro.event') {
        throw new Error('opaque ipc failure')
      }
    }
  })
  const healthy = createEmitterSender()

  relay.attachSender(unicastDisposing)
  relay.attachSender(mainFrameDead)
  relay.attachSender(healthy)
  sockets[0].emit('connect')
  sockets[0].emit('data', Buffer.from('{"type":"authenticated"}\n'))
  await settle()

  relay.send(
    {
      type: 'subscribe',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId: 'ws-1',
      peerId: 'peer-dead'
    },
    unicastDisposing
  )
  relay.send(
    {
      type: 'subscribe',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId: 'ws-1',
      peerId: 'peer-frame'
    },
    mainFrameDead
  )
  await settle()

  const peerFrame = {
    type: 'room-status',
    protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
    workspaceId: 'ws-1',
    peerId: 'peer-dead',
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
    healthy.events.map((entry) => entry.value.type),
    ['presence']
  )
  const detachedPeers = sockets[0].writes
    .filter((frame) => frame.type === 'detach')
    .map((frame) => frame.peerId)
  assert.deepEqual(detachedPeers, ['peer-dead', 'peer-frame'])
  assert.equal(unicastDisposing.listenerCount('destroyed'), 0)
  assert.equal(mainFrameDead.listenerCount('destroyed'), 0)
  relay.destroy()
})

void test('handles attachSender disposal, render-process-gone peer cleanup, reload re-attach, and non-disposal send errors', async (t) => {
  const sockets = []
  const relay = new LoroDataPlaneRelay(
    () => ({ socketPath: '/unused/local-data-plane.sock', token: 'a'.repeat(64) }),
    () => {
      const socket = createControlledSocket()
      sockets.push(socket)
      return socket
    }
  )

  const deadOnAttach = createEmitterSender({
    onSend: () => {
      throw new Error('Object has been destroyed')
    }
  })
  relay.send(
    {
      type: 'subscribe',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId: 'ws-1',
      peerId: 'peer-never'
    },
    deadOnAttach
  )
  assert.equal(sockets.length, 0)
  assert.equal(deadOnAttach.listenerCount('destroyed'), 0)

  let failUnexpected = false
  const flaky = createEmitterSender({
    onSend: (channel) => {
      if (failUnexpected && channel === 'loro.event') {
        throw new Error('An object could not be cloned')
      }
    }
  })
  const healthy = createEmitterSender()

  relay.attachSender(flaky)
  relay.attachSender(healthy)
  sockets[0].emit('connect')
  sockets[0].emit('data', Buffer.from('{"type":"authenticated"}\n'))
  await settle()

  relay.send(
    {
      type: 'subscribe',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId: 'ws-1',
      peerId: 'peer-live'
    },
    healthy
  )
  await settle()
  healthy.emit('render-process-gone')
  assert.equal(sockets[0].writes.at(-1)?.type, 'detach')
  assert.equal(sockets[0].writes.at(-1)?.peerId, 'peer-live')

  const errors = []
  t.mock.method(console, 'error', (...args) => errors.push(args))
  failUnexpected = true
  sockets[0].emit(
    'data',
    Buffer.from(
      `${JSON.stringify({
        type: 'presence',
        protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
        workspaceId: 'ws-1',
        dataBase64: 'AA=='
      })}\n`
    )
  )
  assert.equal(errors.length, 1)
  assert.match(String(errors[0][0]), /loro\.event/)
  assert.equal(healthy.events.length, 1)
  assert.equal(flaky.listenerCount('destroyed'), 1)

  failUnexpected = false
  flaky.setDestroyed(true)
  sockets[0].emit(
    'data',
    Buffer.from(
      `${JSON.stringify({
        type: 'presence',
        protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
        workspaceId: 'ws-1',
        dataBase64: 'AA=='
      })}\n`
    )
  )
  assert.equal(flaky.listenerCount('destroyed'), 0)
  flaky.setDestroyed(false)
  relay.attachSender(flaky)
  assert.equal(flaky.listenerCount('destroyed'), 1)
  assert.equal(flaky.listenerCount('did-navigate'), 1)
  assert.equal(flaky.listenerCount('render-process-gone'), 1)

  relay.send(
    {
      type: 'subscribe',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId: 'ws-1',
      peerId: 'peer-flaky-before-destroy'
    },
    flaky
  )
  await settle()
  flaky.setDestroyed(true)
  relay.send(
    {
      type: 'subscribe',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId: 'ws-1',
      peerId: 'peer-flaky-after-destroy'
    },
    flaky
  )
  await settle()
  assert.equal(flaky.listenerCount('destroyed'), 0)
  assert.equal(sockets[0].writes.at(-1)?.type, 'detach')
  assert.equal(sockets[0].writes.at(-1)?.peerId, 'peer-flaky-before-destroy')
  assert.equal(
    sockets[0].writes.some(
      (frame) => frame.type === 'subscribe' && frame.peerId === 'peer-flaky-after-destroy'
    ),
    false
  )

  relay.destroy()
  assert.equal(healthy.listenerCount('destroyed'), 0)
  assert.equal(flaky.listenerCount('destroyed'), 0)
})

void test('TerminalRelay isolates disposed senders and logs non-disposal errors without blocking healthy windows', async (t) => {
  const sockets = []
  const relay = new TerminalRelay('/unused/terminal.sock', () => {
    const socket = createControlledSocket()
    sockets.push(socket)
    return socket
  })

  const disposing = createEmitterSender({
    onSend: () => {
      throw new Error('Object has been destroyed')
    }
  })
  const failing = createEmitterSender({
    onSend: () => {
      throw new Error('An object could not be cloned')
    }
  })
  const healthy = createEmitterSender()

  relay.send({ type: 'attach', terminalId: 'term-1' }, disposing)
  relay.send({ type: 'attach', terminalId: 'term-1' }, failing)
  relay.send({ type: 'attach', terminalId: 'term-1' }, healthy)
  sockets[0].emit('connect')
  await settle()

  const errors = []
  t.mock.method(console, 'error', (...args) => errors.push(args))
  const frame = `${JSON.stringify({ type: 'data', terminalId: 'term-1', data: 'ok' })}\n`
  sockets[0].emit('data', Buffer.from(frame))

  assert.deepEqual(
    healthy.events.map((entry) => entry.value.type),
    ['data']
  )
  assert.equal(disposing.listenerCount('destroyed'), 0)
  assert.equal(errors.length, 1)
  assert.match(String(errors[0][0]), /terminal\.event/)

  const disposingCalls = disposing.sendCalls
  sockets[0].emit('data', Buffer.from(frame))
  assert.deepEqual(
    healthy.events.map((entry) => entry.value.type),
    ['data', 'data']
  )
  assert.equal(disposing.sendCalls, disposingCalls)
  relay.destroy()
  assert.equal(healthy.listenerCount('destroyed'), 0)
})

void test('createBoundedJsonLineSplitter enforces exact UTF-8 byte limits and decodes split multi-byte characters', () => {
  const lines = []
  let overflows = 0
  const split = createBoundedJsonLineSplitter({
    maxBufferBytes: 10,
    onLine: (line) => lines.push(line),
    onOverflow: () => {
      overflows += 1
    }
  })

  // 6 UTF-16 chars ('é' x 6) = 12 UTF-8 bytes > 10 byte limit -> dropped via onOverflow.
  split(Buffer.from('éééééé\n', 'utf8'))
  assert.deepEqual(lines, [])
  assert.equal(overflows, 1)

  // Multi-byte UTF-8 character split across two chunks decodes cleanly within the byte limit.
  const ok = Buffer.from('{"a":"é"}\n', 'utf8')
  const splitAt = ok.indexOf(0xc3) + 1
  split(ok.subarray(0, splitAt))
  split(ok.subarray(splitAt))
  assert.deepEqual(lines, ['{"a":"é"}'])
  assert.equal(overflows, 1)
})
