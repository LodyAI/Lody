import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BridgePortClosedError } from './app-server-bridge-client.ts'
import { createAppServerTerminalAndFilesBridge } from './app-server-terminal-files.ts'

function setup() {
  let ready
  let push
  let open = true
  const sent = []
  const bridge = createAppServerTerminalAndFilesBridge({
    client: {
      request: async (method, params) => ({ method, params }),
      notify(method, params) {
        if (!open) throw new BridgePortClosedError()
        sent.push([method, params])
      },
      onReady: (listener) => ((ready = listener), () => {}),
      onNotification: (listener) => ((push = listener), () => {})
    },
    whenConnected: async () => {}
  })
  return {
    bridge,
    sent,
    setOpen: (next) => (open = next),
    reconnect() {
      open = true
      sent.length = 0
      ready()
    },
    event: (params) => push({ method: 'terminal/event', params })
  }
}

void test('a terminal keeps working after its window gets a new connection', () => {
  const { bridge, sent, reconnect, event } = setup()
  const events = []
  bridge.handleOn('terminal.event', (item) => events.push(item))
  bridge.handleSend('terminal.attach', { terminalId: 't1', cols: 80, rows: 24 })
  bridge.handleSend('terminal.attach', { terminalId: 't2', cols: 80, rows: 24 })
  bridge.handleSend('terminal.attach', { terminalId: 't3', cols: 80, rows: 24 })
  bridge.handleSend('terminal.resize', { terminalId: 't1', cols: 100, rows: 30 })
  bridge.handleSend('terminal.close', { terminalId: 't2' })
  event({ type: 'exit', terminalId: 't3', exitCode: 0 })
  events.length = 0

  reconnect()
  assert.deepEqual(sent, [['terminal/attach', { terminalId: 't1', cols: 100, rows: 30 }]])
  assert.deepEqual(events, [{ type: 'data', terminalId: 't1', data: '\u001bc', replay: true }])
})

void test("the local agent's data channel opened before the connection is up starts with it", () => {
  const { bridge, sent, setOpen, reconnect } = setup()
  setOpen(false)
  assert.equal(bridge.handleSend('loro.subscribe', null), true)
  assert.deepEqual(sent, [])
  reconnect()
  assert.deepEqual(sent, [['loro/subscribe', {}]])
})
