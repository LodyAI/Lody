import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

const deferred = () => {
  let resolve, reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
const page = (sid, rev) => ({
  revision: rev,
  items: [{ id: `${sid}-m${rev}`, version: rev, body: sid, detail: null }],
  before: null,
  after: null,
  consistency: 'snapshot',
  coverage: 'complete',
  sync: 'synced'
})
const query = (sessionId) => ({
  kind: 'history',
  workspaceId: 'lw_test',
  sessionId,
  projection: 'messages'
})
const nextTick = () => new Promise((r) => queueMicrotask(r))

const h = (globalThis.__lodyClientTest = { bridges: [], sdks: [], next: () => ({}) })
const js = (code) => 'data:text/javascript,' + encodeURIComponent(code)
const stubs = {
  './generated/lody_next_wasm_bg.wasm?url&inline': js(
    'export default "data:application/wasm;base64,AA=="'
  ),
  './generated/lody_next_wasm.js': js(`
    export default async function init() {}
    export class NextTransport {
      constructor() { this.g = 0; this.p = 'disconnected'; this.r = null }
      state() { return JSON.stringify({ generation: this.g, phase: this.p, reason: this.r }) }
      is_current(g) { return g === this.g }
      reconnect() { this.p = 'connecting'; this.r = null; return ++this.g }
      connected(g) { return g === this.g && this.p !== 'connected' ? ((this.p = 'connected'), true) : false }
      disconnect(g, r) { return g === this.g && this.p !== 'disconnected' ? ((this.p = 'disconnected'), (this.r = r), true) : false }
      free() {}
    }
    export class NextClient {
      constructor(scopeId, inputSubmit, inputReceipt, turnStop) {
        this.scopeId = scopeId
        this.caps = { inputSubmit, inputReceipt, turnStop }
        this.id = 1
        this.live = new Set()
        this.closed = []
        this.finished = []
        this.refreshed = []
        this.notices = []
        this.freed = false
        globalThis.__lodyClientTest.sdks.push(this)
      }
      watch(json) {
        const id = this.id++
        this.live.add(id)
        return JSON.stringify({ id, method: 'view/watch', params: JSON.parse(json) })
      }
      read(json) {
        const id = this.id++
        return JSON.stringify({ id, method: 'view/read', params: JSON.parse(json) })
      }
      submit(json) {
        const id = this.id++
        return JSON.stringify({ id, method: 'input/submit', params: JSON.parse(json) })
      }
      stop(json) {
        const id = this.id++
        return JSON.stringify({ id, method: 'turn/stop', params: JSON.parse(json) })
      }
      lookup(json) {
        const id = this.id++
        return JSON.stringify({ id, method: 'view/read', params: { input: JSON.parse(json) } })
      }
      receive(json) {
        const r = JSON.parse(json)
        if (this.freed) throw new Error('stale')
        return JSON.stringify(r.result.page)
      }
      receive_refresh(json) {
        const r = JSON.parse(json)
        this.refreshed.push(r)
        if (this.freed) throw new Error('stale')
        if (r.result?.state === 'unchanged') return 'null'
        return JSON.stringify(r.result.page)
      }
      finish(id, json) {
        const r = JSON.parse(json)
        this.finished.push({ id, reply: r })
        if (this.freed || r.id !== id) throw new Error('stale')
        return JSON.stringify(r.result)
      }
      notice(json) {
        const n = JSON.parse(json)
        this.notices.push(n)
        if (this.freed) throw new Error('stale')
        if (n.method === 'scope/invalidated') {
          return JSON.stringify({ invalidated: n.params?.scopeId === this.scopeId })
        }
        const wid = n.params?.watchId
        if (!this.live.has(wid)) throw new Error('stale')
        if (n.params?.state === 'closed') {
          this.live.delete(wid)
          return JSON.stringify({ watchId: wid, closed: true })
        }
        if (n.params?.state === 'dirty') {
          const rid = this.id++
          return JSON.stringify({
            watchId: wid,
            refresh: { id: rid, method: 'view/read', params: { watchId: wid, revision: 1 } }
          })
        }
        return JSON.stringify({
          watchId: wid,
          page: n.params.page,
          ...(n.params.ack ? { ack: n.params.ack } : {})
        })
      }
      close(id) { if (!this.freed && this.live.delete(id)) this.closed.push(id) }
      fail(id) { if (!this.freed) this.live.delete(id) }
      free() { this.freed = true; this.live.clear() }
    }`),
  '../app-server-bridge-client': js(`
    export class BridgePortClosedError extends Error {}
    export class BridgeRpcClientError extends Error {
      constructor(error) {
        super(error.message)
        this.name = 'BridgeRpcClientError'
        this.code = error.code
        this.data = error.data
      }
    }
    globalThis.__lodyClientTest.BridgeRpcClientError = BridgeRpcClientError
    export class AppServerBridgeClient {
      constructor() {
        const h = globalThis.__lodyClientTest
        this.b = h.next()
        this.requests = []
        this.notifies = []
        this.closes = []
        this.notifyListener = null
        h.bridges.push(this)
      }
      onFenceUpdated() {} onError() {} enablePortReissue() {} async connect() {} close() {}
      onReady(cb) { queueMicrotask(cb); return () => {} }
      onNotification(cb) { this.notifyListener = cb }
      emit(method, params) { this.notifyListener?.({ method, params }) }
      notify(method, params, options) { this.notifies.push({ method, params, options }) }
      async request(method, params, options) {
        this.requests.push({ method, params, options })
        if (method === 'workspace/attach') {
          if (this.b.onAttach) return this.b.onAttach(params)
          return {
            scopeId: this.b.scopeId,
            workspaceId: 'lw_test',
            machineId: 'm1',
            userId: 'u1',
            capabilities: {
              pageReplace: true,
              inputSubmit: true,
              inputReceipt: true,
              turnStop: true
            }
          }
        }
        if (method === 'watch/close') {
          this.closes.push(params.watchId)
          this.b.onClose?.(params.watchId)
          return { closed: true }
        }
        return this.b.onCall({ id: options?.id, method, params, options })
      }
    }`)
}
registerHooks({
  resolve: (spec, ctx, next) =>
    ctx.parentURL?.endsWith('/src/renderer/src/next/client.ts') && spec in stubs
      ? { url: stubs[spec], shortCircuit: true }
      : next(spec, ctx)
})
globalThis.window = {
  ipc: { acquireBridgePort: async () => ({}), subscribeBridgePortReissue: () => () => {} }
}
const { connect } = await import('./client.ts')
const reset = (next) => ((h.bridges = []), (h.sdks = []), (h.next = next))

test('early view/changed notices buffer before initial snapshot and drain in FIFO order without nextReady', async () => {
  const open = deferred(),
    secondSeen = deferred(),
    thirdSeen = deferred()
  reset(() => ({
    scopeId: 1,
    onCall: (req) => {
      assert.equal(req.method, 'view/watch')
      return open.promise
    }
  }))
  const client = await connect(() => assert.fail('unexpected disconnect'))
  const [bridge, sdk] = [h.bridges[0], h.sdks[0]]
  const pages = []
  const errors = []
  const stop = client.watch(
    query('s-buf'),
    20,
    (p) => {
      pages.push(p)
      if (p.revision === 2) secondSeen.resolve()
      if (p.revision === 3) thirdSeen.resolve()
    },
    (e) => errors.push(e)
  )
  // Deliver two updates before initial view/watch response resolves.
  bridge.emit('view/changed', {
    watchId: 1,
    seq: 1,
    page: page('s-buf', 2),
    ack: { method: 'view/ack', params: { watchId: 1, seenSeq: 1, revision: 2 } }
  })
  bridge.emit('view/changed', {
    watchId: 1,
    seq: 2,
    page: page('s-buf', 3),
    ack: { method: 'view/ack', params: { watchId: 1, seenSeq: 2, revision: 3 } }
  })
  assert.equal(sdk.notices.length, 0)
  open.resolve({ page: page('s-buf', 1) })
  await Promise.all([secondSeen.promise, thirdSeen.promise])
  assert.deepEqual(
    pages.map((p) => p.revision),
    [1, 2, 3]
  )
  assert.deepEqual(bridge.notifies, [
    {
      method: 'view/ack',
      params: { watchId: 1, seenSeq: 1, revision: 2 },
      options: { control: true }
    },
    {
      method: 'view/ack',
      params: { watchId: 1, seenSeq: 2, revision: 3 },
      options: { control: true }
    }
  ])
  assert.equal(
    bridge.requests.some((r) => r.method === 'client/execute'),
    false
  )
  assert.equal(errors.length, 0)
  stop()
  assert.deepEqual(bridge.closes, [1])
  assert.equal(bridge.requests.at(-1).options.control, true)
  client.dispose()
})

test('cancel during receive or inside view.page discards buffered notices and closes once', async () => {
  const call1 = deferred(),
    closed1 = deferred()
  reset(() => ({
    scopeId: 1,
    onCall: () => call1.promise,
    onClose: () => closed1.resolve()
  }))
  const c1 = await connect(() => {})
  const pages1 = []
  const stop1 = c1.watch(
    query('s1'),
    20,
    (p) => pages1.push(p),
    () => assert.fail('no error')
  )
  h.bridges[0].emit('view/changed', { watchId: 1, seq: 1, page: page('s1', 2) })
  stop1()
  assert.deepEqual(h.bridges[0].closes, [])
  call1.resolve({ page: page('s1', 1) })
  await closed1.promise
  assert.equal(pages1.length, 0)
  assert.deepEqual(h.sdks[0].notices, [])
  assert.deepEqual(h.sdks[0].closed, [1])
  assert.deepEqual(h.bridges[0].closes, [1])
  c1.dispose()

  const call2 = deferred(),
    closed2 = deferred()
  reset(() => ({
    scopeId: 2,
    onCall: () => call2.promise,
    onClose: () => closed2.resolve()
  }))
  const c2 = await connect(() => {})
  let stop2 = () => {}
  stop2 = c2.watch(
    query('s2'),
    20,
    () => stop2(),
    () => assert.fail('no error')
  )
  h.bridges[0].emit('view/changed', { watchId: 1, seq: 1, page: page('s2', 2) })
  call2.resolve({ page: page('s2', 1) })
  await closed2.promise
  assert.deepEqual(h.sdks[0].notices, [])
  assert.deepEqual(h.sdks[0].closed, [1])
  assert.deepEqual(h.bridges[0].closes, [1])
  c2.dispose()
})

test('canonical command wrapping, refresh unchanged/replace, close notice, scope invalidation, and error mapping', async () => {
  const revoked = deferred()
  let refreshState = 'unchanged'
  reset(() => ({
    scopeId: 9,
    onCall: (req) => {
      if (req.method === 'view/watch') return Promise.resolve({ page: page('s-cmd', 1) })
      if (req.method === 'input/submit')
        return Promise.resolve({ scopeId: 9, key: { inputId: 'i1' }, result: 'accepted' })
      if (req.method === 'turn/stop') {
        assert.equal(req.options.control, true)
        return Promise.resolve({ scopeId: 9, key: { expectedTurnId: 't1' }, result: 'applied' })
      }
      if (req.method === 'view/read' && req.params.watchId === 3) {
        return refreshState === 'unchanged'
          ? Promise.resolve({ state: 'unchanged', scopeId: 9, revision: 1 })
          : Promise.resolve({ page: page('s-cmd', 2) })
      }
      throw new Error(`unexpected ${req.method}`)
    }
  }))
  const client = await connect((reason) => revoked.resolve(reason))
  const [bridge, sdk] = [h.bridges[0], h.sdks[0]]

  assert.equal(await client.send('s-cmd', 'i1', 'hi'), 'accepted')
  await client.stop('s-cmd', 't1')
  assert.deepEqual(
    sdk.finished.map((f) => ({ id: f.reply.id, scopeId: f.reply.scopeId, result: f.reply.result })),
    [
      { id: 1, scopeId: 9, result: 'accepted' },
      { id: 2, scopeId: 9, result: 'applied' }
    ]
  )

  const pages = []
  const errors = []
  const openDone = deferred()
  const refreshDone = deferred()
  const closedDone = deferred()
  client.watch(
    query('s-cmd'),
    20,
    (p) => {
      pages.push(p)
      if (p.revision === 1) openDone.resolve()
      if (p.revision === 2) refreshDone.resolve()
    },
    (e) => {
      errors.push(e.message)
      closedDone.resolve()
    }
  )
  await openDone.promise
  // Unchanged refresh emits no new page.
  bridge.emit('view/changed', { watchId: 3, seq: 1, state: 'dirty' })
  await nextTick()
  await nextTick()
  assert.deepEqual(
    pages.map((p) => p.revision),
    [1]
  )
  // Replaced refresh emits new page.
  refreshState = 'replace'
  bridge.emit('view/changed', { watchId: 3, seq: 2, state: 'dirty' })
  await refreshDone.promise
  assert.deepEqual(
    pages.map((p) => p.revision),
    [1, 2]
  )
  // Server-closed view emits closed error without sending redundant watch/close.
  bridge.emit('view/changed', { watchId: 3, seq: 3, state: 'closed' })
  await closedDone.promise
  assert.deepEqual(errors, ['closed'])
  assert.deepEqual(bridge.closes, [])

  // scope/invalidated disconnects with 'revoked'.
  bridge.emit('scope/invalidated', { scopeId: 9 })
  assert.equal(await revoked.promise, 'revoked')
  client.dispose()
})

test('workspace/attach retries only busy JSON-RPC errors and maps unauthorized to revoked', async () => {
  let attachCalls = 0
  let disconnects = []
  const RpcErr = h.BridgeRpcClientError
  reset(() => ({
    scopeId: 1,
    onAttach: () => {
      attachCalls += 1
      if (attachCalls === 1) {
        return Promise.reject(new RpcErr({ code: -32001, message: 'busy' }))
      }
      return Promise.reject(
        new RpcErr({
          code: -32006,
          message: 'auth failed',
          data: { code: 'unauthorized' }
        })
      )
    }
  }))
  await assert.rejects(
    connect((reason) => disconnects.push(reason)),
    { message: 'unauthorized' }
  )
  assert.equal(attachCalls, 2)
  assert.deepEqual(disconnects, ['revoked'])
})

test('stale handle cannot leak into another session or close reused watchId=1 after reconnect', async () => {
  const oldCall = deferred(),
    oldPage = deferred(),
    otherPage = deferred(),
    newPage = deferred(),
    newUpdate = deferred()
  let n = 0
  reset(() =>
    n++ === 0
      ? {
          scopeId: 1,
          onCall: (r) =>
            r.id === 1 ? oldCall.promise : Promise.resolve({ page: page('other', 1) })
        }
      : {
          scopeId: 2,
          onCall: () => Promise.resolve({ page: page('new', 1) })
        }
  )
  const c1 = await connect(() => {})
  const [b1, s1] = [h.bridges[0], h.sdks[0]]
  const oldPages = [],
    otherPages = [],
    newPages = []
  const stopOld = c1.watch(
    query('old'),
    20,
    (p) => (oldPages.push(p), oldPage.resolve()),
    () => assert.fail('old err')
  )
  const stopOther = c1.watch(
    query('other'),
    20,
    (p) => (otherPages.push(p), otherPage.resolve()),
    () => assert.fail('other err')
  )
  oldCall.resolve({ page: page('old', 1) })
  await Promise.all([oldPage.promise, otherPage.promise])
  stopOld()
  assert.deepEqual(s1.closed, [1])
  assert.deepEqual(b1.closes, [1])
  b1.emit('view/changed', { watchId: 1, seq: 1, page: page('old', 2) })
  assert.equal(oldPages.length, 1)
  assert.equal(otherPages.length, 1)
  assert.equal(s1.live.has(2), true)
  stopOther()
  c1.dispose()

  const c2 = await connect(() => {})
  const [b2, s2] = [h.bridges[1], h.sdks[1]]
  const stopNew = c2.watch(
    query('new'),
    20,
    (p) => (newPages.push(p), p.revision === 1 ? newPage.resolve() : newUpdate.resolve()),
    () => assert.fail('new err')
  )
  await newPage.promise
  b1.emit('view/changed', { watchId: 1, seq: 2, page: page('old', 3) })
  b2.emit('view/changed', { watchId: 1, seq: 1, page: page('new', 2) })
  await newUpdate.promise
  assert.equal(oldPages.length, 1)
  assert.deepEqual(
    newPages.map((p) => p.revision),
    [1, 2]
  )
  assert.deepEqual(s2.closed, [])
  assert.deepEqual(b2.closes, [])
  stopNew()
  assert.deepEqual(s2.closed, [1])
  assert.deepEqual(b2.closes, [1])
  c2.dispose()
})
