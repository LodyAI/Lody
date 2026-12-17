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
  const ready = Promise.withResolvers()
  const replies = new Map()
  const sockets = new Set()
  let id = 0
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    const decoder = new WireFrameStreamDecoder()
    const assembler = new WireFrameReassembler()
    let role
    let seq = 0
    const send = (message) =>
      socket.write(
        encodeWireFrame({
          kind: 'rpc_json',
          flags: WIRE_FLAG_FIN,
          seqId: ++seq,
          ackId: 0,
          streamId: 1,
          payload: encodeWireText(JSON.stringify({ jsonrpc: '2.0', ...message }))
        })
      )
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
        } else if (msg.method === 'initialized' && role === 'desktop_host') ready.resolve(send)
        else if (msg.method === 'ui/mint-token') reply({ uiToken: 'test-ui', role: 'ui_client' })
        else if (msg.method === 'daemon/status' || msg.method === 'daemon/start')
          reply({ running: true, state: 'running', connectionEpoch: 1, version: '0.1.0' })
        else if (msg.method === 'agentSubsystem/enable') reply({ enabled: true })
        else if (!msg.method && role === 'desktop_host') {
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
      const send = await ready.promise
      const pending = Promise.withResolvers()
      const requestId = 'host-' + ++id
      replies.set(requestId, pending)
      send({ id: requestId, method, params })
      return pending.promise
    },
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}
