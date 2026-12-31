import { once } from 'node:events'
import { createServer } from 'node:net'
import { join } from 'node:path'
import {
  APP_PROTOCOL_VERSION,
  WIRE_FLAG_FIN,
  WireFrameStreamDecoder,
  WireFrameReassembler,
  encodeWireFrame,
  encodeWireText,
  decodeWireText
} from '@lody/shared/app-server-wire'

export async function listenForDesktopHost(dir) {
  const endpoint = join(dir, 'host.sock')
  let ready = Promise.withResolvers()
  let activeHostSocket = null
  let activeSend = null
  const replies = new Map()
  const sockets = new Set()
  let id = 0
  let running = true
  let agentEnabled = true
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => {
      sockets.delete(socket)
      if (activeHostSocket === socket) {
        activeHostSocket = null
        activeSend = null
        ready = Promise.withResolvers()
        for (const [reqId, pending] of replies) {
          pending.reject(new Error('desktop_host peer disconnected'))
          replies.delete(reqId)
        }
      }
    })
    const decoder = new WireFrameStreamDecoder()
    const assembler = new WireFrameReassembler()
    let role
    let seq = 0
    const send = (message) => {
      if (socket.destroyed || !socket.writable) return false
      return socket.write(
        encodeWireFrame({
          kind: 'rpc_json',
          flags: WIRE_FLAG_FIN,
          seqId: ++seq,
          ackId: 0,
          streamId: 1,
          payload: encodeWireText(JSON.stringify({ jsonrpc: '2.0', ...message }))
        })
      )
    }
    socket.on('data', (chunk) => {
      for (const frame of decoder.pushChunk(chunk)) {
        if (frame.kind === 'close') return socket.end()
        const packet = assembler.push(frame)
        if (packet?.kind !== 'rpc_json') continue
        const msg = JSON.parse(decodeWireText(packet.payload))
        const reply = (result) => send({ id: msg.id, result })
        if (msg.method === 'initialize') {
          role = msg.params.role
          reply({
            protocolVersion: APP_PROTOCOL_VERSION,
            serverName: 'test-peer',
            serverVersion: '0.1.0',
            role,
            connectionEpoch: 1,
            assignedConnectionId: role,
            capabilities: ['wire_v1']
          })
        } else if (msg.method === 'initialized' && role === 'desktop_host') {
          activeHostSocket = socket
          activeSend = send
          ready.resolve(send)
        } else if (msg.method === 'ui/mint-token') reply({ uiToken: 'test-ui', role: 'ui_client' })
        else if (msg.method === 'daemon/status' || msg.method === 'daemon/start') {
          if (msg.method === 'daemon/start') running = true
          reply({
            running,
            state: running ? 'running' : 'stopped',
            connectionEpoch: 1,
            version: '0.1.0'
          })
        } else if (msg.method === 'daemon/stop') {
          // Sign-out waits for both the agent and the workspace client to stop.
          running = false
          agentEnabled = false
          reply({ stopped: true })
        } else if (
          msg.method === 'agentSubsystem/enable' ||
          msg.method === 'agentSubsystem/disable'
        ) {
          agentEnabled = msg.method === 'agentSubsystem/enable'
          reply({ enabled: agentEnabled })
        } else if (msg.method === 'agentSubsystem/status') {
          reply({ enabled: agentEnabled })
        } else if (!msg.method && role === 'desktop_host') {
          replies.get(msg.id)?.resolve(msg)
          replies.delete(msg.id)
        }
      }
    })
  })
  server.listen(endpoint)
  await once(server, 'listening')
  return {
    endpoint,
    async request(method, params) {
      const send = activeSend ?? (await ready.promise)
      const pending = Promise.withResolvers()
      const requestId = 'host-' + ++id
      replies.set(requestId, pending)
      send({ id: requestId, method, params })
      return pending.promise
    },
    async close() {
      for (const pending of replies.values()) {
        pending.reject(new Error('desktop_host peer closed'))
      }
      replies.clear()
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}
