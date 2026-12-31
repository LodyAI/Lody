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
      constructor(scopeId) {
        this.scopeId = scopeId; this.id = 1; this.live = new Set(); this.closed = []; this.freed = false
        globalThis.__lodyClientTest.sdks.push(this)
      }
      watch(json) { const id = this.id++; this.live.add(id); return JSON.stringify({ id, query: JSON.parse(json).query }) }
      receive(json) {
        const r = JSON.parse(json)
        if (this.freed || !this.live.has(r.id)) throw new Error('stale')
        return JSON.stringify(r.result.page)
      }
      notice(json) {
        const n = JSON.parse(json)
        if (this.freed || !this.live.has(n.params.watchId)) throw new Error('stale')
        return JSON.stringify({ page: n.params.page })
      }
      close(id) { if (!this.freed && this.live.delete(id)) this.closed.push(id) }
      fail(id) { if (!this.freed) this.live.delete(id) }
      free() { this.freed = true; this.live.clear() }
    }`),
  '../app-server-bridge-client': js(`
    export class BridgePortClosedError extends Error {}
    export class AppServerBridgeClient {
      constructor() {
        const h = globalThis.__lodyClientTest
        this.b = h.next(); this.readies = []; this.closes = []; this.notify = null
        h.bridges.push(this)
      }
      onFenceUpdated() {} onError() {} enablePortReissue() {} async connect() {} close() {}
      onReady(cb) { queueMicrotask(cb); return () => {} }
      onNotification(cb) { this.notify = cb }
      emit(payload) { this.notify?.({ method: 'desktop-workspace/event', params: { channel: 'next', payload } }) }
      async request(_m, params) {
        const { action, payload } = params.command
        if (action === 'nextAttach') return { reply: { data: { value: { scopeId: this.b.scopeId, workspaceId: 'lw_test', machineId: 'm1', userId: 'u1', pageReplace: true } } } }
        if (action === 'nextCall') return { reply: { data: { value: await this.b.onCall(payload.data) } } }
        if (action === 'nextReady') { this.readies.push(payload.watchId); await this.b.onReady(payload.watchId) }
        else if (action === 'nextClose') { this.closes.push(payload.watchId); this.b.onClose?.(payload.watchId) }
        return { reply: { data: { value: true } } }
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

test('cancel while nextReady is pending closes immediately without double-close', async () => {
  for (const rejectReady of [false, true]) {
    const call = deferred(),
      ready = deferred(),
      readySent = deferred(),
      pageSeen = deferred()
    reset(() => ({
      scopeId: 1,
      onCall: () => call.promise,
      onReady: () => (readySent.resolve(), ready.promise)
    }))
    const client = await connect(() => assert.fail('unexpected disconnect'))
    const [bridge, sdk] = [h.bridges[0], h.sdks[0]]
    const errors = [],
      pages = []
    const stop = client.watch(
      query('s-slow'),
      20,
      (p) => (pages.push(p), pageSeen.resolve()),
      (e) => errors.push(e)
    )
    call.resolve({ id: 1, result: { page: page('s-slow', 1) } })
    await Promise.all([pageSeen.promise, readySent.promise])
    assert.deepEqual(bridge.closes, [])
    // Old client.ts leaves both empty until `ready` settles; stage217 closes synchronously.
    stop()
    assert.deepEqual(sdk.closed, [1])
    assert.deepEqual(bridge.closes, [1])
    rejectReady ? ready.reject(new Error('closed')) : ready.resolve()
    await ready.promise.catch(() => {})
    await nextTick()
    assert.deepEqual(sdk.closed, [1])
    assert.deepEqual(bridge.closes, [1])
    assert.equal(errors.length, 0)
    assert.equal(pages.length, 1)
    client.dispose()
  }
})

test('cancel during receive or inside view.page skips nextReady and closes once', async () => {
  const call1 = deferred(),
    closed1 = deferred()
  reset(() => ({
    scopeId: 1,
    onCall: () => call1.promise,
    onReady: () => assert.fail('no ready'),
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
  stop1()
  assert.deepEqual(h.bridges[0].closes, [])
  call1.resolve({ id: 1, result: { page: page('s1', 1) } })
  await closed1.promise
  assert.equal(pages1.length, 0)
  assert.deepEqual(h.bridges[0].readies, [])
  assert.deepEqual(h.sdks[0].closed, [1])
  assert.deepEqual(h.bridges[0].closes, [1])
  c1.dispose()

  const call2 = deferred(),
    closed2 = deferred()
  reset(() => ({
    scopeId: 2,
    onCall: () => call2.promise,
    onReady: () => assert.fail('no ready'),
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
  call2.resolve({ id: 1, result: { page: page('s2', 1) } })
  await closed2.promise
  assert.deepEqual(h.bridges[0].readies, [])
  assert.deepEqual(h.sdks[0].closed, [1])
  assert.deepEqual(h.bridges[0].closes, [1])
  c2.dispose()
})

test('stale handle cannot leak into another session or close reused watchId=1 after reconnect', async () => {
  const oldCall = deferred(),
    oldReady = deferred(),
    oldReadySent = deferred(),
    oldPage = deferred()
  const otherPage = deferred(),
    newPage = deferred(),
    newUpdate = deferred()
  let n = 0
  reset(() =>
    n++ === 0
      ? {
          scopeId: 1,
          onCall: (r) =>
            r.id === 1
              ? oldCall.promise
              : Promise.resolve({ id: r.id, result: { page: page('other', 1) } }),
          onReady: (id) =>
            id === 1 ? (oldReadySent.resolve(), oldReady.promise) : Promise.resolve()
        }
      : {
          scopeId: 2,
          onCall: (r) => Promise.resolve({ id: r.id, result: { page: page('new', 1) } }),
          onReady: () => Promise.resolve()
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
  oldCall.resolve({ id: 1, result: { page: page('old', 1) } })
  await Promise.all([oldPage.promise, oldReadySent.promise, otherPage.promise])
  stopOld()
  assert.deepEqual(s1.closed, [1])
  assert.deepEqual(b1.closes, [1])
  b1.emit({
    scopeId: 1,
    workspaceId: 'lw_test',
    watchId: 1,
    notice: { params: { watchId: 1, page: page('old', 2) } }
  })
  oldReady.resolve()
  await oldReady.promise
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
  b1.emit({
    scopeId: 1,
    workspaceId: 'lw_test',
    watchId: 1,
    notice: { params: { watchId: 1, page: page('old', 3) } }
  })
  b2.emit({
    scopeId: 2,
    workspaceId: 'lw_test',
    watchId: 1,
    notice: { params: { watchId: 1, page: page('new', 2) } }
  })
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
