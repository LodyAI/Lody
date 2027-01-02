import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import {
  APP_SERVER_PORT_WINDOW_BYTES,
  METHOD_AGENT_DELETE,
  METHOD_AGENT_RENAME,
  METHOD_AGENT_SELECT_SESSION_MODEL,
  METHOD_ATTACHMENT_CANCEL,
  METHOD_ATTACHMENT_STAGE,
  METHOD_AUTOMATION_CANCEL,
  METHOD_AUTOMATION_CONFIGURE,
  METHOD_CALL_CANCEL,
  METHOD_CATALOG_CREATE,
  METHOD_CATALOG_DELETE,
  METHOD_CATALOG_UPDATE,
  METHOD_CLIENT_EXECUTE,
  METHOD_DESKTOP_WORKSPACE_EVENT,
  METHOD_DRAFT_CLEAR,
  METHOD_DRAFT_SAVE,
  METHOD_INPUT_ABANDON,
  METHOD_INPUT_RETRY,
  METHOD_INPUT_SUBMIT,
  METHOD_INTERACTION_HOLD,
  METHOD_INTERACTION_RESPOND,
  METHOD_PROJECT_ADD,
  METHOD_PROJECT_ARCHIVE,
  METHOD_PROJECT_ENABLE,
  METHOD_PROJECT_REMOVE,
  METHOD_PROJECT_STOP,
  METHOD_PROVIDER_AUTHENTICATE,
  METHOD_PROVIDER_INSTALL,
  METHOD_PROVIDER_PROBE,
  METHOD_QUEUE_EDIT,
  METHOD_QUEUE_MOVE,
  METHOD_QUEUE_PROMOTE,
  METHOD_QUEUE_WITHDRAW,
  METHOD_SCHEDULE_RUN,
  METHOD_SCHEDULE_SAVE,
  METHOD_SCOPE_INVALIDATED,
  METHOD_SESSION_BATCH,
  METHOD_SESSION_CREATE,
  METHOD_SESSION_CREATE_TAB,
  METHOD_SESSION_DELETE,
  METHOD_SESSION_NEW_CHILD,
  METHOD_SESSION_RENAME,
  METHOD_SESSION_SET_ARCHIVED,
  METHOD_SESSION_SET_PINNED,
  METHOD_SETTINGS_CHANGE,
  METHOD_TURN_STOP,
  METHOD_VIEW_ACK,
  METHOD_VIEW_CHANGED,
  METHOD_VIEW_READ,
  METHOD_VIEW_WATCH,
  METHOD_WATCH_CLOSE,
  METHOD_WORKSPACE_ATTACH,
  METHOD_WORKSPACE_DETACH
} from '@lody/shared/app-server-wire'
import { AppServerBridgeClient } from './app-server-bridge-client.ts'
import {
  ATTACHMENT_STAGE_CHUNK_BYTES,
  CanonicalClientError,
  createCanonicalWorkspaceClient
} from './app-server-canonical-client.ts'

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
          this.aEmitter.emit('message', { data: this.aQueue.shift() })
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
          this.bEmitter.emit('message', { data: this.bQueue.shift() })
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

function createHarnessWasm(options = {}) {
  const { includeExtensions = true } = options
  const created = []

  const module = {
    created,
    createClient(scopeId, capabilities) {
      let nextId = 1
      let freed = false
      let revoked = false
      let disconnected = false
      const pending = new Map()
      const watches = new Map()
      const stats = {
        scopeId,
        capabilities,
        freed: false,
        disconnected: false,
        closedWatchIds: [],
        failedIds: [],
        retentionChecks: [],
        notices: []
      }

      const assertOpen = () => {
        if (revoked || freed) throw 'closed'
      }

      const allocateId = () => {
        const id = nextId
        nextId += 1
        return id
      }

      const client = {
        stats,
        watch(json) {
          assertOpen()
          const params = JSON.parse(json)
          const id = allocateId()
          watches.set(id, { seq: 0, revision: 0 })
          pending.set(id, { kind: 'watch', watchId: id })
          return JSON.stringify({ id, method: METHOD_VIEW_WATCH, params })
        },
        read(json) {
          assertOpen()
          const params = JSON.parse(json)
          // Match real lody-next-wasm::NextClient::read which deserializes PageRequest only.
          if (!params || typeof params !== 'object' || !params.window) {
            throw 'invalidRequest'
          }
          const id = allocateId()
          pending.set(id, { kind: 'read' })
          return JSON.stringify({ id, method: METHOD_VIEW_READ, params })
        },
        submit(json) {
          assertOpen()
          if (!capabilities.inputSubmit) throw 'unsupported'
          const params = JSON.parse(json)
          const id = allocateId()
          pending.set(id, { kind: 'receipt' })
          return JSON.stringify({ id, method: METHOD_INPUT_SUBMIT, params })
        },
        lookup(json) {
          assertOpen()
          if (!capabilities.inputReceipt) throw 'unsupported'
          const key = JSON.parse(json)
          const id = allocateId()
          pending.set(id, { kind: 'receipt' })
          return JSON.stringify({
            id,
            method: METHOD_VIEW_READ,
            params: { query: { kind: 'inputReceipt', ...key } }
          })
        },
        stop(json) {
          assertOpen()
          if (!capabilities.turnStop) throw 'unsupported'
          const params = JSON.parse(json)
          const id = allocateId()
          pending.set(id, { kind: 'stop' })
          return JSON.stringify({ id, method: METHOD_TURN_STOP, params })
        },
        finish(id, json) {
          assertOpen()
          const entry = pending.get(id)
          if (!entry) throw 'stale'
          pending.delete(id)
          const reply = JSON.parse(json)
          if (reply.id !== id) throw 'stale'
          if (reply.scopeId !== undefined && reply.scopeId !== scopeId) throw 'unauthorized'
          if (entry.kind === 'receipt' || entry.kind === 'stop') {
            return JSON.stringify(reply.result)
          }
          throw 'stale'
        },
        receive(json) {
          assertOpen()
          const reply = JSON.parse(json)
          const entry = pending.get(reply.id)
          if (!entry) throw 'stale'
          pending.delete(reply.id)
          if (reply.result?.scopeId !== scopeId) throw 'unauthorized'
          const page = reply.result.page
          if (entry.kind === 'watch') {
            const watch = watches.get(entry.watchId)
            if (watch) watch.revision = page.revision
          }
          return JSON.stringify(page)
        },
        notice(json) {
          assertOpen()
          const notice = JSON.parse(json)
          stats.notices.push(notice)
          if (notice.method === METHOD_SCOPE_INVALIDATED) {
            const matched = notice.params?.scopeId === scopeId
            if (matched) {
              revoked = true
              watches.clear()
              pending.clear()
            }
            return JSON.stringify({ invalidated: matched })
          }
          if (notice.method !== METHOD_VIEW_CHANGED) throw 'invalidRequest'
          const { watchId, seq, state } = notice.params
          const watch = watches.get(watchId)
          if (!watch) throw 'stale'
          if (state === 'closed') {
            watches.delete(watchId)
            return JSON.stringify({
              watchId,
              closed: { reason: notice.params.reason ?? 'server_closed' }
            })
          }
          if (seq <= watch.seq) return JSON.stringify({})
          if (seq !== watch.seq + 1) throw 'gap'
          watch.seq = seq
          if (state === 'dirty') {
            const refreshId = allocateId()
            pending.set(refreshId, { kind: 'refresh', watchId })
            return JSON.stringify({
              watchId,
              refresh: {
                id: refreshId,
                method: METHOD_VIEW_READ,
                params: { watchId, seenSeq: seq, ifRevision: watch.revision }
              }
            })
          }
          if (state === 'patch') {
            watch.revision = notice.params.revision
            return JSON.stringify({
              watchId,
              append: notice.params.append,
              ack: {
                method: METHOD_VIEW_ACK,
                params: { watchId, seenSeq: seq, revision: notice.params.revision }
              }
            })
          }
          if (state === 'replaceRow') {
            watch.revision = notice.params.revision
            return JSON.stringify({
              watchId,
              replaceRow: {
                revision: notice.params.revision,
                row: notice.params.row
              },
              ack: {
                method: METHOD_VIEW_ACK,
                params: { watchId, seenSeq: seq, revision: notice.params.revision }
              }
            })
          }
          if (state === 'replace') {
            watch.revision = notice.params.page.revision
            return JSON.stringify({
              watchId,
              page: notice.params.page,
              ack: {
                method: METHOD_VIEW_ACK,
                params: { watchId, seenSeq: seq, revision: notice.params.page.revision }
              }
            })
          }
          throw 'invalidRequest'
        },
        close(watchId) {
          stats.closedWatchIds.push(watchId)
          watches.delete(watchId)
          for (const [id, entry] of pending) {
            if ((entry.kind === 'watch' || entry.kind === 'refresh') && entry.watchId === watchId) {
              pending.delete(id)
            }
          }
        },
        fail(id) {
          stats.failedIds.push(id)
          const entry = pending.get(id)
          pending.delete(id)
          if (entry && (entry.kind === 'watch' || entry.kind === 'refresh')) {
            watches.delete(entry.watchId)
          }
        },
        free() {
          freed = true
          stats.freed = true
          watches.clear()
          pending.clear()
        }
      }

      if (includeExtensions) {
        client.read_range = (json) => {
          assertOpen()
          const params = JSON.parse(json)
          // Match real lody-next-wasm::NextClient::read_range which requires RangeRead { query, range }.
          if (
            !params ||
            typeof params !== 'object' ||
            !params.query ||
            typeof params.query !== 'object' ||
            !params.range ||
            typeof params.range !== 'object' ||
            typeof params.query.workspaceId !== 'string' ||
            typeof params.query.sessionId !== 'string' ||
            typeof params.query.id !== 'string' ||
            typeof params.query.version !== 'number' ||
            !params.query.field ||
            !params.range.start ||
            typeof params.range.bytes !== 'number'
          ) {
            throw 'invalidRequest'
          }
          const id = allocateId()
          pending.set(id, { kind: 'range' })
          return JSON.stringify({
            id,
            method: METHOD_VIEW_READ,
            params
          })
        }
        client.receive_range = (json) => {
          assertOpen()
          const reply = JSON.parse(json)
          const entry = pending.get(reply.id)
          if (!entry || entry.kind !== 'range') throw 'stale'
          pending.delete(reply.id)
          if (reply.result?.scopeId !== scopeId) throw 'unauthorized'
          return JSON.stringify(reply.result)
        }
        client.receive_refresh = (id, json) => {
          assertOpen()
          const entry = pending.get(id)
          if (!entry || entry.kind !== 'refresh') throw 'stale'
          pending.delete(id)
          const reply = JSON.parse(json)
          if (reply.id !== id) throw 'stale'
          if (reply.result === 'unchanged' || reply.result?.kind === 'unchanged') {
            return JSON.stringify({ kind: 'unchanged' })
          }
          if (reply.result?.scopeId !== scopeId) throw 'unauthorized'
          const watch = watches.get(entry.watchId)
          if (watch) watch.revision = reply.result.page.revision
          return JSON.stringify({ kind: 'snapshot', page: reply.result.page })
        }
        client.watch_close = (watchId) => {
          assertOpen()
          client.close(watchId)
          const id = allocateId()
          return JSON.stringify({ id, method: METHOD_WATCH_CLOSE, params: { watchId } })
        }
        client.call_cancel = (targetId) => {
          assertOpen()
          const id = allocateId()
          return JSON.stringify({ id, method: METHOD_CALL_CANCEL, params: { id: targetId } })
        }
        client.disconnect = () => {
          disconnected = true
          stats.disconnected = true
          watches.clear()
          pending.clear()
        }
        client.check_retention = (retentionMs) => {
          stats.retentionChecks.push(retentionMs)
        }
      }

      created.push(stats)
      return client
    }
  }

  return module
}

function makeWirePage(revision, items, overrides = {}) {
  return {
    revision,
    items,
    before: overrides.before ?? null,
    after: overrides.after ?? null,
    consistency: overrides.consistency ?? 'snapshot',
    coverage: overrides.coverage ?? 'complete',
    sync: overrides.sync ?? 'local'
  }
}

function setupBridge() {
  const pair = new MockPortPair()
  const sent = []
  let onServerMessage = null

  pair.port2.onmessage = (ev) => {
    const msg = ev.data
    if (msg.type === 'credit') return
    sent.push(msg)
    onServerMessage?.(msg)
  }
  pair.port2.start()

  const bridge = new AppServerBridgeClient()
  bridge.attachPort(pair.port1)

  const reply = (id, result) => {
    pair.port2.postMessage({ type: 'rpc-response', id, result })
  }
  const replyError = (id, code, message, data) => {
    pair.port2.postMessage({
      type: 'rpc-response',
      id,
      error: { code, message, ...(data !== undefined ? { data } : {}) }
    })
  }
  const notify = (method, params, control = false) => {
    pair.port2.postMessage({
      type: 'rpc-notification',
      method,
      params,
      ...(control ? { control: true } : {})
    })
  }
  const assertNoLegacyWireTraffic = () => {
    for (const msg of sent) {
      assert.notEqual(msg.method, METHOD_CLIENT_EXECUTE, 'client/execute must never be sent')
      assert.notEqual(
        msg.method,
        METHOD_DESKTOP_WORKSPACE_EVENT,
        'desktop-workspace/event must never be sent'
      )
      assert.notEqual(msg.params?.command?.action, 'nextReady', 'nextReady must never be sent')
    }
  }

  return {
    pair,
    bridge,
    sent,
    reply,
    replyError,
    notify,
    setHandler: (fn) => {
      onServerMessage = fn
    },
    assertNoLegacyWireTraffic,
    close: () => bridge.close('test_done')
  }
}

const VALID_ATTACH = {
  scopeId: 11,
  workspaceId: 'lw_alpha',
  machineId: 'm_1',
  userId: 'u_1',
  capabilities: {
    history: true,
    inputSubmit: true,
    inputReceipt: true,
    turnStop: true,
    pageReplace: true
  }
}

const tick = () => new Promise((resolve) => queueMicrotask(resolve))

void test('workspace/attach validates response strictly, deduplicates concurrent calls, and uses zero legacy methods', async () => {
  const srv = setupBridge()
  const wasm = createHarnessWasm()
  let attachCalls = 0
  srv.setHandler((msg) => {
    if (msg.method === METHOD_WORKSPACE_ATTACH) {
      attachCalls += 1
      queueMicrotask(() => srv.reply(msg.id, VALID_ATTACH))
    }
  })

  const client = createCanonicalWorkspaceClient({
    bridge: srv.bridge,
    wasm,
    workspaceId: 'lw_alpha'
  })

  // Concurrent attach() shares one RPC and instantiates one Wasm handle.
  const [a1, a2] = await Promise.all([client.attach(), client.attach()])
  assert.equal(attachCalls, 1)
  assert.deepEqual(a1, a2)
  assert.equal(wasm.created.length, 1)
  assert.equal(wasm.created[0].scopeId, 11)
  assert.equal(client.isAttached(), true)

  // Detach is idempotent and sends control: true.
  srv.setHandler((msg) => {
    if (msg.method === METHOD_WORKSPACE_DETACH) {
      srv.reply(msg.id, {})
    }
  })
  await Promise.all([client.detach(), client.detach()])
  const detachMsgs = srv.sent.filter((m) => m.method === METHOD_WORKSPACE_DETACH)
  assert.equal(detachMsgs.length, 1)
  assert.equal(detachMsgs[0].control, true)
  assert.deepEqual(detachMsgs[0].params, { scopeId: 11 })
  assert.equal(wasm.created[0].freed, true)
  assert.equal(client.isDetached(), true)
  await assert.rejects(
    () => client.attach(),
    (err) => err instanceof CanonicalClientError && err.code === 'closed'
  )

  srv.assertNoLegacyWireTraffic()
  srv.close()

  // Invalid attach payloads fail closed without instantiating Wasm client.
  const invalidPayloads = [
    { ...VALID_ATTACH, scopeId: 0 },
    { ...VALID_ATTACH, workspaceId: 'lw_other' },
    { ...VALID_ATTACH, machineId: '' },
    { ...VALID_ATTACH, userId: '' },
    { ...VALID_ATTACH, capabilities: null }
  ]
  for (const bad of invalidPayloads) {
    const badSrv = setupBridge()
    const badWasm = createHarnessWasm()
    badSrv.setHandler((msg) => badSrv.reply(msg.id, bad))
    const badClient = createCanonicalWorkspaceClient({
      bridge: badSrv.bridge,
      wasm: badWasm,
      workspaceId: 'lw_alpha'
    })
    await assert.rejects(
      () => badClient.attach(),
      (err) => err instanceof CanonicalClientError
    )
    assert.equal(badWasm.created.length, 0)
    badSrv.close()
  }
})

void test('watch lifecycle buffers early notices, applies UTF-8 append/replaceRow/replacePage/refresh/closed, and controls ack/close', async () => {
  const srv = setupBridge()
  const wasm = createHarnessWasm()
  let watchId = 0
  let refreshCount = 0

  srv.setHandler((msg) => {
    if (msg.method === METHOD_WORKSPACE_ATTACH) {
      srv.reply(msg.id, VALID_ATTACH)
      return
    }
    if (msg.method === METHOD_VIEW_WATCH) {
      watchId = msg.id
      // Emit early append notification BEFORE replying with the initial snapshot!
      srv.notify(METHOD_VIEW_CHANGED, {
        watchId,
        seq: 1,
        state: 'patch',
        revision: 2,
        append: {
          base: 1,
          revision: 2,
          info: {
            before: null,
            after: null,
            consistency: 'snapshot',
            coverage: 'complete',
            sync: 'local'
          },
          rows: [{ id: 't1', version: 2, offset: 3, text: '的' }]
        }
      })
      srv.reply(msg.id, {
        scopeId: 11,
        push: { frames: 2, bytes: 32768, replace: true },
        page: makeWirePage(1, [
          {
            id: 't1',
            version: 1,
            body: '好',
            detail: { kind: 'message', role: 'assistant', truncated: false }
          }
        ])
      })
      return
    }
    if (msg.method === METHOD_VIEW_READ && msg.params?.watchId === watchId) {
      refreshCount += 1
      if (refreshCount === 1) {
        srv.reply(msg.id, { kind: 'unchanged' })
      } else {
        srv.reply(msg.id, {
          scopeId: 11,
          page: makeWirePage(5, [
            {
              id: 't1',
              version: 4,
              body: '新的',
              detail: { kind: 'message', role: 'assistant', truncated: false }
            }
          ])
        })
      }
      return
    }
    if (msg.method === METHOD_WATCH_CLOSE) {
      srv.reply(msg.id, {})
      return
    }
    if (msg.method === 'navigation/moveSession' || msg.method === 'navigation/moveSection') {
      srv.replyError(msg.id, -32601, 'Method not found')
    }
  })

  const client = createCanonicalWorkspaceClient({
    bridge: srv.bridge,
    wasm,
    workspaceId: 'lw_alpha'
  })
  await client.attach()

  const events = []
  const handle = await client.watch(
    { kind: 'history', workspaceId: 'lw_alpha', sessionId: 's1', projection: 'messages' },
    { at: 'tail', rows: 20, bytes: 32768 },
    (ev) => events.push(ev)
  )

  // Initial snapshot came first, then buffered UTF-8 append applied at byte offset 3!
  assert.equal(events[0].kind, 'snapshot')
  assert.equal(events[0].page.items[0].body, '好')
  assert.equal(events[1].kind, 'append')
  assert.equal(events[1].page.items[0].body, '好的')
  assert.equal(events[1].page.revision, 2)

  // view/ack was sent immediately with control: true.
  const acks = srv.sent.filter((m) => m.method === METHOD_VIEW_ACK)
  assert.equal(acks.length, 1)
  assert.equal(acks[0].control, true)
  assert.deepEqual(acks[0].params, { watchId, seenSeq: 1, revision: 2 })

  // replaceRow advances revision and acks.
  srv.notify(METHOD_VIEW_CHANGED, {
    watchId,
    seq: 2,
    state: 'replaceRow',
    revision: 3,
    row: {
      id: 't1',
      version: 3,
      body: '好的!',
      detail: { kind: 'message', role: 'assistant', truncated: false }
    }
  })
  assert.equal(events[2].kind, 'replaceRow')
  assert.equal(events[2].row.body, '好的!')
  assert.equal(srv.sent.filter((m) => m.method === METHOD_VIEW_ACK).length, 2)

  // replacePage replaces page and acks.
  srv.notify(METHOD_VIEW_CHANGED, {
    watchId,
    seq: 3,
    state: 'replace',
    page: makeWirePage(4, [
      {
        id: 't1',
        version: 3,
        body: '好的!',
        detail: { kind: 'message', role: 'assistant', truncated: false }
      }
    ])
  })
  assert.equal(events[3].kind, 'replacePage')
  assert.equal(events[3].page.revision, 4)
  assert.equal(srv.sent.filter((m) => m.method === METHOD_VIEW_ACK).length, 3)

  // dirty -> refresh Unchanged emits NO replacePage.
  srv.notify(METHOD_VIEW_CHANGED, { watchId, seq: 4, state: 'dirty' })
  await tick()
  await tick()
  assert.equal(refreshCount, 1)
  assert.equal(events.length, 4)

  // dirty -> refresh Snapshot emits replacePage with revision 5.
  srv.notify(METHOD_VIEW_CHANGED, { watchId, seq: 5, state: 'dirty' })
  await tick()
  await tick()
  assert.equal(refreshCount, 2)
  assert.equal(events[4].kind, 'replacePage')
  assert.equal(events[4].page.revision, 5)

  // watch/close is idempotent and sent with control: true.
  await Promise.all([handle.close(), handle.close()])
  const closeMsgs = srv.sent.filter((m) => m.method === METHOD_WATCH_CLOSE)
  assert.equal(closeMsgs.length, 1)
  assert.equal(closeMsgs[0].control, true)
  assert.deepEqual(closeMsgs[0].params, { watchId })

  // Server-initiated closed emits { kind: 'closed' } and NEVER sends view/ack.
  const acksBeforeClosed = srv.sent.filter((m) => m.method === METHOD_VIEW_ACK).length
  const events2 = []
  let watchId2 = 0
  srv.setHandler((msg) => {
    if (msg.method === METHOD_VIEW_WATCH) {
      watchId2 = msg.id
      srv.reply(msg.id, {
        scopeId: 11,
        push: null,
        page: makeWirePage(1, [])
      })
    }
  })
  await client.watch(
    { kind: 'history', workspaceId: 'lw_alpha', sessionId: 's2', projection: 'messages' },
    { at: 'tail', rows: 10, bytes: 16384 },
    (ev) => events2.push(ev)
  )
  srv.notify(METHOD_VIEW_CHANGED, {
    watchId: watchId2,
    seq: 1,
    state: 'closed',
    reason: 'compacted'
  })
  assert.equal(events2[1].kind, 'closed')
  assert.equal(events2[1].reason, 'compacted')
  assert.equal(srv.sent.filter((m) => m.method === METHOD_VIEW_ACK).length, acksBeforeClosed)

  srv.assertNoLegacyWireTraffic()
  srv.close()
})

void test('AbortSignal sends call/cancel with control: true for in-flight view/read and withdraws queued reads locally', async () => {
  const srv = setupBridge()
  const wasm = createHarnessWasm()
  let pendingReadMsg = null

  srv.setHandler((msg) => {
    if (msg.method === METHOD_WORKSPACE_ATTACH) {
      srv.reply(msg.id, VALID_ATTACH)
      return
    }
    if (msg.method === METHOD_VIEW_READ) {
      pendingReadMsg = msg
      return
    }
    if (msg.method === METHOD_CALL_CANCEL) {
      srv.reply(msg.id, {})
    }
  })

  const client = createCanonicalWorkspaceClient({
    bridge: srv.bridge,
    wasm,
    workspaceId: 'lw_alpha'
  })
  await client.attach()

  try {
    // Pre-aborted signal sends nothing.
    const preAbort = new AbortController()
    preAbort.abort()
    await assert.rejects(
      () =>
        client.readPage(
          { kind: 'history', workspaceId: 'lw_alpha', sessionId: 's1', projection: 'messages' },
          { at: 'tail', rows: 10, bytes: 16384 },
          { signal: preAbort.signal }
        ),
      (err) => err.name === 'AbortError'
    )
    assert.equal(pendingReadMsg, null)

    // Mid-flight abort sends top-level call/cancel (control: true) while original read settles.
    const ac = new AbortController()
    const readPromise = client.readPage(
      { kind: 'history', workspaceId: 'lw_alpha', sessionId: 's1', projection: 'messages' },
      { at: 'tail', rows: 10, bytes: 16384 },
      { signal: ac.signal }
    )
    assert.ok(pendingReadMsg)
    const targetReadId = pendingReadMsg.id
    ac.abort()

    const cancelMsgs = srv.sent.filter((m) => m.method === METHOD_CALL_CANCEL)
    assert.equal(cancelMsgs.length, 1)
    assert.equal(cancelMsgs[0].control, true)
    assert.deepEqual(cancelMsgs[0].params, { id: targetReadId })

    // Per Views §2.1, cancel response does not settle read; original read error settles it as AbortError.
    srv.replyError(targetReadId, -32009, 'cancelled')
    await assert.rejects(
      () => readPromise,
      (err) => err.name === 'AbortError'
    )

    // Drain outbound credit consumed by the first read, then fill the window so the next read queues locally.
    const spentCredit = APP_SERVER_PORT_WINDOW_BYTES - srv.bridge.availableSendCredit
    if (spentCredit > 0) {
      srv.pair.port2.postMessage({
        type: 'credit',
        connectionEpoch: 0,
        totalConsumedBytes: spentCredit,
        bytes: spentCredit
      })
    }
    const filler = srv.bridge.request(
      'data/fill',
      { pad: 'x'.repeat(APP_SERVER_PORT_WINDOW_BYTES) },
      { id: 100 }
    )
    const queuedAc = new AbortController()
    const queuedRead = client.readPage(
      { kind: 'history', workspaceId: 'lw_alpha', sessionId: 's1', projection: 'messages' },
      { at: 'tail', rows: 10, bytes: 16384 },
      { signal: queuedAc.signal }
    )
    assert.equal(srv.bridge.availableSendCredit, 0)
    assert.equal(srv.bridge.queuedOutboundCount, 1)
    queuedAc.abort()
    await assert.rejects(
      () => queuedRead,
      (err) => err.name === 'AbortError'
    )
    assert.equal(srv.sent.filter((m) => m.method === METHOD_CALL_CANCEL).length, 1)

    srv.pair.port2.postMessage({
      type: 'credit',
      connectionEpoch: 0,
      totalConsumedBytes: spentCredit + APP_SERVER_PORT_WINDOW_BYTES,
      bytes: APP_SERVER_PORT_WINDOW_BYTES
    })
    srv.reply(100, {})
    await filler

    srv.assertNoLegacyWireTraffic()
  } finally {
    srv.close()
  }
})

void test('input/submit, InputReceipt, turn/stop preserve exact u32 IDs and return typed outcomes', async () => {
  const srv = setupBridge()
  const wasm = createHarnessWasm()
  const seenIds = []

  srv.setHandler((msg) => {
    seenIds.push({ method: msg.method, id: msg.id, control: msg.control })
    if (msg.method === METHOD_WORKSPACE_ATTACH) {
      srv.reply(msg.id, VALID_ATTACH)
      return
    }
    if (msg.method === METHOD_INPUT_SUBMIT) {
      srv.reply(msg.id, {
        id: msg.id,
        scopeId: 11,
        key: { target: msg.params.target, inputId: msg.params.inputId },
        result: 'accepted'
      })
      return
    }
    if (msg.method === METHOD_VIEW_READ && msg.params?.query?.kind === 'inputReceipt') {
      srv.reply(msg.id, {
        id: msg.id,
        scopeId: 11,
        key: { target: msg.params.query.target, inputId: msg.params.query.inputId },
        result: 'savedInOrder'
      })
      return
    }
    if (msg.method === METHOD_TURN_STOP) {
      srv.reply(msg.id, {
        id: msg.id,
        scopeId: 11,
        key: msg.params,
        result: 'applied'
      })
    }
  })

  const client = createCanonicalWorkspaceClient({
    bridge: srv.bridge,
    wasm,
    workspaceId: 'lw_alpha'
  })
  await client.attach()

  const inputTransport = client.createInputTransport('s1')
  const target = { workspaceId: 'lw_alpha', sessionId: 's1', machineId: 'm_1' }
  const submitReceipt = await inputTransport.submit({
    target,
    inputId: 'in_1',
    text: 'hello',
    mode: 'send'
  })
  assert.equal(submitReceipt, 'accepted')

  const lookupReceipt = await inputTransport.lookupReceipt('s1', 'in_1')
  assert.equal(lookupReceipt, 'savedInOrder')

  const stopOutcome = await client.stopTurn({ target, expectedTurnId: 'turn_1' })
  assert.equal(stopOutcome, 'applied')

  const stopMsg = seenIds.find((m) => m.method === METHOD_TURN_STOP)
  assert.equal(stopMsg.control, true)

  const rpcIds = seenIds.filter((m) => m.method !== METHOD_WORKSPACE_ATTACH).map((m) => m.id)
  assert.deepEqual(rpcIds, [1, 2, 3])

  srv.assertNoLegacyWireTraffic()
  srv.close()
})

void test('scope/invalidated ignores unrelated scopeId and immediately poisons matching scope', async () => {
  const srv = setupBridge()
  const wasm = createHarnessWasm()
  let pendingReadId = 0

  srv.setHandler((msg) => {
    if (msg.method === METHOD_WORKSPACE_ATTACH) {
      srv.reply(msg.id, VALID_ATTACH)
      return
    }
    if (msg.method === METHOD_VIEW_WATCH) {
      srv.reply(msg.id, { scopeId: 11, push: null, page: makeWirePage(1, []) })
      return
    }
    if (msg.method === METHOD_VIEW_READ) {
      pendingReadId = msg.id
    }
  })

  const client = createCanonicalWorkspaceClient({
    bridge: srv.bridge,
    wasm,
    workspaceId: 'lw_alpha'
  })
  await client.attach()

  const watchEvents = []
  await client.watch(
    { kind: 'history', workspaceId: 'lw_alpha', sessionId: 's1', projection: 'messages' },
    { at: 'tail', rows: 10, bytes: 16384 },
    (ev) => watchEvents.push(ev)
  )

  // Unrelated scope invalidation is ignored.
  srv.notify(METHOD_SCOPE_INVALIDATED, { scopeId: 999 }, true)
  assert.equal(client.isRevoked(), false)
  assert.equal(watchEvents.length, 1)

  const pendingRead = client.readPage(
    { kind: 'history', workspaceId: 'lw_alpha', sessionId: 's1', projection: 'messages' },
    { at: 'tail', rows: 10, bytes: 16384 }
  )
  assert.ok(pendingReadId > 0)

  // Matching scope invalidation clears watch, rejects pending read, frees Wasm, and poisons client.
  srv.notify(METHOD_SCOPE_INVALIDATED, { scopeId: 11 }, true)
  assert.equal(client.isRevoked(), true)
  assert.equal(wasm.created[0].freed, true)
  assert.equal(watchEvents[1].kind, 'invalidated')
  assert.equal(watchEvents[1].scopeId, 11)

  await assert.rejects(
    () => pendingRead,
    (err) => err instanceof CanonicalClientError && err.code === 'unauthorized'
  )
  await assert.rejects(
    () =>
      client.readPage(
        { kind: 'history', workspaceId: 'lw_alpha', sessionId: 's1', projection: 'messages' },
        { at: 'tail', rows: 10, bytes: 16384 }
      ),
    (err) => err instanceof CanonicalClientError && err.code === 'unauthorized'
  )

  srv.assertNoLegacyWireTraffic()
  srv.close()
})

void test('createHistoryTransport satisfies CanonicalHistoryTransport end-to-end and supports fallback without extensions', async () => {
  const srv = setupBridge()
  const wasm = createHarnessWasm({ includeExtensions: true })
  let watchId = 0

  srv.setHandler((msg) => {
    if (msg.method === METHOD_WORKSPACE_ATTACH) {
      srv.reply(msg.id, VALID_ATTACH)
      return
    }
    if (msg.method === METHOD_VIEW_WATCH) {
      watchId = msg.id
      srv.reply(msg.id, {
        scopeId: 11,
        push: { frames: 2, bytes: 32768 },
        page: makeWirePage(1, [
          {
            id: 'turn_1',
            version: 1,
            body: 'hi',
            detail: {
              kind: 'turn',
              role: 'user',
              itemCount: 1,
              planCount: 0,
              toolCallCount: 0,
              thoughtCount: 0,
              fileDiffCount: 0,
              fileDiffAdd: 0,
              fileDiffDel: 0
            }
          }
        ])
      })
      return
    }
    if (msg.method === METHOD_VIEW_READ) {
      const q = msg.params?.query
      if (msg.params?.range && q?.field) {
        srv.reply(msg.id, {
          scopeId: 11,
          id: q.id,
          version: q.version,
          start:
            typeof msg.params.range.start?.offset === 'number' ? msg.params.range.start.offset : 0,
          data: JSON.stringify([{ type: 'text', text: 'hi' }]),
          next: null
        })
        return
      }
      if (q?.kind === 'turnOrder') {
        srv.reply(msg.id, { scopeId: 11, ordering: 'before' })
        return
      }
      if (q?.kind === 'sessionFacts') {
        srv.reply(msg.id, {
          scopeId: 11,
          facts: {
            sessionId: 's1',
            turnCount: 1,
            pendingPermissionIds: [],
            scheduledTaskRefs: [],
            editedFileCount: 0,
            sync: 'local',
            coverage: 'complete'
          }
        })
        return
      }
      if (q?.kind === 'history') {
        srv.reply(msg.id, {
          scopeId: 11,
          page: makeWirePage(1, [
            {
              id: 'turn_1',
              version: 1,
              body: 'hi',
              detail: {
                kind: 'turn',
                role: 'user',
                itemCount: 1,
                planCount: 0,
                toolCallCount: 0,
                thoughtCount: 0,
                fileDiffCount: 0,
                fileDiffAdd: 0,
                fileDiffDel: 0
              }
            }
          ])
        })
      }
      return
    }
    if (msg.method === METHOD_WATCH_CLOSE) {
      srv.reply(msg.id, {})
      return
    }
    if (msg.method === 'session/upsertTurn') {
      srv.reply(msg.id, {
        sessionId: msg.params?.sessionId ?? 's1',
        turnId: msg.params?.turn?.id ?? 'bot_collab_request:req_1',
        matched: true,
        created: true
      })
      return
    }
    if (msg.method === 'navigation/moveSession' || msg.method === 'navigation/moveSection') {
      srv.replyError(msg.id, -32601, 'Method not found')
    }
  })

  const client = createCanonicalWorkspaceClient({
    bridge: srv.bridge,
    wasm,
    workspaceId: 'lw_alpha'
  })
  await client.attach()

  const transport = client.createHistoryTransport('s1')
  const historyEvents = []
  const watchHandle = await transport.watchHistory(
    { workspaceId: 'lw_alpha', sessionId: 's1', projection: 'turns', rows: 20, bytes: 32768 },
    (ev) => historyEvents.push(ev)
  )
  assert.equal(historyEvents[0].kind, 'snapshot')
  assert.equal(historyEvents[0].page.info.before, null)
  assert.equal(historyEvents[0].page.info.sync, 'local')
  assert.equal(historyEvents[0].page.items[0].id, 'turn_1')

  srv.notify(METHOD_VIEW_CHANGED, {
    watchId,
    seq: 1,
    state: 'patch',
    revision: 2,
    append: {
      base: 1,
      revision: 2,
      info: {
        before: null,
        after: null,
        consistency: 'snapshot',
        coverage: 'complete',
        sync: 'local'
      },
      rows: [{ id: 'turn_1', version: 2, offset: 2, text: '!' }]
    }
  })
  assert.equal(historyEvents[1].kind, 'append')
  assert.equal(historyEvents[1].revision, 2)
  assert.equal(historyEvents[1].items[0].body, 'hi!')
  await watchHandle.close()

  const page = await transport.readHistoryPage({
    workspaceId: 'lw_alpha',
    sessionId: 's1',
    projection: 'turns',
    at: 'tail',
    rows: 20,
    bytes: 32768
  })
  assert.equal(page.items.length, 1)
  assert.equal(page.items[0].id, 'turn_1')
  assert.equal(page.info.coverage, 'complete')
  assert.equal(
    await transport.readTurnOrder({
      workspaceId: 'lw_alpha',
      sessionId: 's1',
      left: 't1',
      right: 't2'
    }),
    'before'
  )
  const facts = await transport.readSessionFacts({ workspaceId: 'lw_alpha', sessionId: 's1' })
  assert.equal(facts?.turnCount, 1)
  const range = await transport.readRange({
    workspaceId: 'lw_alpha',
    sessionId: 's1',
    id: 'turn_1',
    version: 1,
    field: { kind: 'blocks' },
    start: { offset: 0 },
    bytes: 4096
  })
  assert.equal(range.id, 'turn_1')
  const upserted = await transport.upsertTurn?.({
    workspaceId: 'lw_alpha',
    sessionId: 's1',
    turn: {
      id: 'bot_collab_request:req_1',
      role: 'assistant',
      timestamp: '2027-01-01T00:00:00.000Z',
      fileDiff: [],
      items: [{ type: 'system_notice', name: 'bot_collab_request', meta: { requestId: 'req_1' } }]
    }
  })
  assert.deepEqual(upserted, {
    sessionId: 's1',
    turnId: 'bot_collab_request:req_1',
    matched: true,
    created: true
  })
  srv.assertNoLegacyWireTraffic()
  srv.close()

  // Without optional extensions (current lody-next-wasm::NextClient surface),
  // readRange fails closed with 'unsupported' while watch/close still works.
  const baseSrv = setupBridge()
  const baseWasm = createHarnessWasm({ includeExtensions: false })
  baseSrv.setHandler((msg) => {
    if (msg.method === METHOD_WORKSPACE_ATTACH) baseSrv.reply(msg.id, VALID_ATTACH)
    else if (msg.method === METHOD_VIEW_WATCH) {
      baseSrv.reply(msg.id, { scopeId: 11, push: null, page: makeWirePage(1, []) })
    } else if (msg.method === METHOD_WATCH_CLOSE) {
      baseSrv.reply(msg.id, {})
    }
  })
  const baseClient = createCanonicalWorkspaceClient({
    bridge: baseSrv.bridge,
    wasm: baseWasm,
    workspaceId: 'lw_alpha'
  })
  await baseClient.attach()
  await assert.rejects(
    () =>
      baseClient.readRange({
        workspaceId: 'lw_alpha',
        sessionId: 's1',
        id: 't1',
        version: 1,
        field: { kind: 'body' },
        start: { offset: 0 },
        bytes: 1024
      }),
    (err) => err instanceof CanonicalClientError && err.code === 'unsupported'
  )
  const baseWatch = await baseClient.watch(
    { kind: 'history', workspaceId: 'lw_alpha', sessionId: 's1', projection: 'messages' },
    { at: 'tail', rows: 5, bytes: 8192 },
    () => {}
  )
  await baseWatch.close()
  assert.equal(
    baseSrv.sent.filter((m) => m.method === METHOD_WATCH_CLOSE && m.control === true).length,
    1
  )
  baseSrv.assertNoLegacyWireTraffic()
  baseSrv.close()
})

void test('stageAttachments sends begin then 32 KiB base64 chunks and cancelAttachmentStaging uses control: true', async () => {
  const srv = setupBridge()
  const wasm = createHarnessWasm()
  const stageCalls = []
  const cancelCalls = []

  srv.setHandler((msg) => {
    if (msg.method === METHOD_WORKSPACE_ATTACH) {
      srv.reply(msg.id, VALID_ATTACH)
      return
    }
    if (msg.method === METHOD_ATTACHMENT_STAGE) {
      stageCalls.push(msg.params)
      srv.reply(msg.id, { ready: true })
      return
    }
    if (msg.method === METHOD_ATTACHMENT_CANCEL) {
      cancelCalls.push({ params: msg.params, control: msg.control })
      srv.reply(msg.id, true)
      return
    }
    if (msg.method === METHOD_TURN_STOP) {
      srv.reply(msg.id, 'applied')
    }
  })

  const client = createCanonicalWorkspaceClient({
    bridge: srv.bridge,
    wasm,
    workspaceId: 'lw_alpha'
  })
  await client.attach()

  const payloadBytes = new Uint8Array(ATTACHMENT_STAGE_CHUNK_BYTES * 2 + 123)
  for (let i = 0; i < payloadBytes.byteLength; i += 1) {
    payloadBytes[i] = i & 0xff
  }

  const inputTransport = client.createInputTransport('s1')
  await inputTransport.stageAttachments({
    sessionId: 's1',
    inputId: 'inp-stage-1',
    text: 'steer with file',
    mode: 'steer',
    expectedTurnId: 'turn-running',
    quotes: [{ id: 'q1', text: 'quoted' }],
    attachments: [
      {
        kind: 'file',
        fileName: 'data.bin',
        mimeType: 'application/octet-stream',
        sizeBytes: payloadBytes.byteLength,
        bytes: payloadBytes
      }
    ]
  })

  assert.equal(stageCalls.length, 4)
  assert.deepEqual(stageCalls[0], {
    workspaceId: 'lw_alpha',
    sessionId: 's1',
    inputId: 'inp-stage-1',
    op: 'begin',
    text: 'steer with file',
    mode: 'steer',
    expectedTurnId: 'turn-running',
    quotes: [{ id: 'q1', text: 'quoted' }],
    attachments: [
      {
        kind: 'file',
        fileName: 'data.bin',
        mimeType: 'application/octet-stream',
        sizeBytes: payloadBytes.byteLength
      }
    ]
  })

  const reassembled = Buffer.concat(
    stageCalls.slice(1).map((call, idx) => {
      assert.equal(call.op, 'chunk')
      assert.equal(call.index, 0)
      assert.equal(call.offset, idx * ATTACHMENT_STAGE_CHUNK_BYTES)
      assert.equal(call.workspaceId, 'lw_alpha')
      return Buffer.from(call.base64, 'base64')
    })
  )
  assert.deepEqual(new Uint8Array(reassembled), payloadBytes)

  const canceled = await inputTransport.cancelAttachmentStaging('s1', 'inp-stage-1')
  assert.equal(canceled, true)
  assert.deepEqual(cancelCalls, [
    {
      params: { workspaceId: 'lw_alpha', sessionId: 's1', inputId: 'inp-stage-1' },
      control: true
    }
  ])

  const stopped = await inputTransport.stopTurn('s1', 'turn-running')
  assert.equal(stopped, 'applied')

  // Pre-aborted signal rejects without sending attachment/stage.
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(
    () =>
      inputTransport.stageAttachments(
        {
          sessionId: 's1',
          inputId: 'inp-aborted',
          text: 'nope',
          mode: 'send',
          attachments: [
            {
              kind: 'image',
              fileName: 'a.png',
              mimeType: 'image/png',
              sizeBytes: 3,
              bytes: new Uint8Array([1, 2, 3])
            }
          ]
        },
        ac.signal
      ),
    (err) => err.name === 'AbortError'
  )
  assert.equal(stageCalls.length, 4)

  srv.assertNoLegacyWireTraffic()
  srv.close()
})

void test('submit, lookupReceipt, and stopTurn accept ScopedResult without id (matching real lody-app-server)', async () => {
  const srv = setupBridge()
  const wasm = createHarnessWasm()
  const target = { workspaceId: 'lw_alpha', sessionId: 's1', machineId: 'm1' }
  const inputKey = { target, inputId: '00000000-0000-4000-8000-000000000001' }
  const stopKey = { target, expectedTurnId: 'turn-1' }

  srv.setHandler((msg) => {
    if (msg.method === METHOD_WORKSPACE_ATTACH) {
      srv.reply(msg.id, VALID_ATTACH)
      return
    }
    if (msg.method === METHOD_INPUT_SUBMIT) {
      // Real lody-app-server returns ScopedResult { scopeId, key, result } with NO `id` field.
      srv.reply(msg.id, { scopeId: 11, key: inputKey, result: 'accepted' })
      return
    }
    if (msg.method === METHOD_VIEW_READ && msg.params?.query?.kind === 'inputReceipt') {
      srv.reply(msg.id, { scopeId: 11, key: inputKey, result: 'savedInOrder' })
      return
    }
    if (msg.method === METHOD_TURN_STOP) {
      srv.reply(msg.id, { scopeId: 11, key: stopKey, result: 'applied' })
    }
  })

  const client = createCanonicalWorkspaceClient({
    bridge: srv.bridge,
    wasm,
    workspaceId: 'lw_alpha'
  })
  await client.attach()

  assert.equal(
    await client.submit({
      target,
      inputId: inputKey.inputId,
      text: 'hello',
      mode: 'send'
    }),
    'accepted'
  )
  assert.equal(await client.lookupReceipt(inputKey), 'savedInOrder')
  assert.equal(await client.stopTurn(stopKey), 'applied')
  srv.assertNoLegacyWireTraffic()
  srv.close()
})

void test('createNavigationTransport encodes Query::Navigation wire envelopes, unwraps RowDetail, paginates with head/after, locates with tail/1, maps -32004 to stale, and propagates watch/close + scope/invalidated', async () => {
  const srv = setupBridge()
  const wasm = createHarnessWasm()
  let groupsWatchId = 0
  let rootsWatchId = 0
  const watchRequests = []
  const readRequests = []

  srv.setHandler((msg) => {
    if (msg.method === METHOD_WORKSPACE_ATTACH) {
      srv.reply(msg.id, VALID_ATTACH)
      return
    }
    if (msg.method === METHOD_VIEW_WATCH) {
      watchRequests.push(msg.params)
      const part = msg.params.query.part
      if (part.kind === 'groups') {
        groupsWatchId = msg.id
        srv.reply(msg.id, {
          scopeId: 11,
          push: { frames: 2, bytes: 65536, replace: true },
          page: makeWirePage(
            7,
            [
              {
                id: 'focus',
                version: 1,
                body: '',
                detail: {
                  kind: 'navGroup',
                  group: {
                    key: 'focus',
                    kind: 'focus',
                    label: 'Focus',
                    count: 3,
                    countKind: 'exact',
                    hasUnread: true
                  }
                }
              },
              {
                id: 'hidden',
                version: 1,
                body: '',
                detail: { kind: 'unavailable' }
              }
            ],
            { after: 'focus' }
          )
        })
        return
      }
      if (part.kind === 'roots') {
        if (part.group === 'stale-group') {
          srv.replyError(msg.id, -32004, 'layout changed')
          return
        }
        rootsWatchId = msg.id
        srv.reply(msg.id, {
          scopeId: 11,
          push: { frames: 2, bytes: 65536, replace: true },
          page: makeWirePage(
            7,
            [
              {
                id: 's1',
                version: 1,
                body: '',
                detail: {
                  kind: 'navSession',
                  session: {
                    id: 's1',
                    kind: 'chat',
                    title: 'First',
                    groupKey: 'focus',
                    latestMessageAt: 1000,
                    hasChildren: true
                  }
                }
              },
              {
                id: 'missing-row',
                version: 1,
                body: '',
                detail: { kind: 'unavailable' }
              }
            ],
            { after: 's1' }
          )
        })
        return
      }
      if (part.kind === 'children') {
        srv.reply(msg.id, {
          scopeId: 11,
          push: { frames: 2, bytes: 65536, replace: true },
          page: makeWirePage(7, [
            {
              id: 'c1',
              version: 1,
              body: '',
              detail: {
                kind: 'navSession',
                session: {
                  id: 'c1',
                  kind: 'chat',
                  title: 'Child 1',
                  groupKey: 'focus',
                  latestMessageAt: 1001,
                  hasChildren: false
                }
              }
            }
          ])
        })
        return
      }
    }
    if (msg.method === METHOD_VIEW_READ) {
      readRequests.push(msg.params)
      const part = msg.params.query.part
      if (part.kind === 'locate') {
        if (part.sessionId === 'missing') {
          srv.reply(msg.id, {
            scopeId: 11,
            page: makeWirePage(7, [])
          })
          return
        }
        srv.reply(msg.id, {
          scopeId: 11,
          page: makeWirePage(7, [
            {
              id: part.sessionId,
              version: 1,
              body: '',
              detail: {
                kind: 'navLocate',
                locate: {
                  sessionId: part.sessionId,
                  groupKey: 'focus',
                  parentId: 's1',
                  layoutRevision: 7
                }
              }
            }
          ])
        })
        return
      }
      if (part.kind === 'groups') {
        srv.reply(msg.id, {
          scopeId: 11,
          page: makeWirePage(7, [
            {
              id: 'settled',
              version: 1,
              body: '',
              detail: {
                kind: 'navGroup',
                group: {
                  key: 'settled',
                  kind: 'settled',
                  label: 'Settled',
                  count: 1,
                  countKind: 'exact'
                }
              }
            }
          ])
        })
        return
      }
      if (part.kind === 'roots') {
        srv.reply(msg.id, {
          scopeId: 11,
          page: makeWirePage(7, [
            {
              id: 's2',
              version: 1,
              body: '',
              detail: {
                kind: 'navSession',
                session: {
                  id: 's2',
                  kind: 'local',
                  title: 'Second',
                  groupKey: 'focus',
                  latestMessageAt: 2000,
                  hasChildren: false
                }
              }
            }
          ])
        })
        return
      }
      if (part.kind === 'children') {
        srv.reply(msg.id, {
          scopeId: 11,
          page: makeWirePage(7, [
            {
              id: 'c2',
              version: 1,
              body: '',
              detail: {
                kind: 'navSession',
                session: {
                  id: 'c2',
                  kind: 'chat',
                  title: 'Child 2',
                  groupKey: 'focus',
                  latestMessageAt: 2001,
                  hasChildren: false
                }
              }
            }
          ])
        })
        return
      }
    }
    if (msg.method === METHOD_WATCH_CLOSE) {
      srv.reply(msg.id, {})
      return
    }
    if (msg.method === 'navigation/moveSession' || msg.method === 'navigation/moveSection') {
      srv.replyError(msg.id, -32601, 'Method not found')
    }
  })

  const client = createCanonicalWorkspaceClient({
    bridge: srv.bridge,
    wasm,
    workspaceId: 'lw_alpha'
  })
  await client.attach()
  const nav = client.createNavigationTransport()

  // Unrestricted owners omitted; explicit empty machines array preserved.
  const activeList = {
    kind: 'active',
    scope: 'mine',
    machines: [],
    groupBy: 'status',
    zone: 'UTC'
  }
  const groupEvents = []
  const groupsHandle = await nav.watchGroups({ list: activeList, limit: 999 }, (ev) =>
    groupEvents.push(ev)
  )
  assert.deepEqual(watchRequests[0].query, {
    kind: 'navigation',
    workspaceId: 'lw_alpha',
    list: {
      kind: 'active',
      scope: 'mine',
      machines: [],
      groupBy: 'status',
      zone: 'UTC'
    },
    part: { kind: 'groups' }
  })
  assert.equal('owners' in watchRequests[0].query.list, false)
  assert.equal('projects' in watchRequests[0].query.list, false)
  assert.deepEqual(watchRequests[0].window, { at: 'head', rows: 128, bytes: 65536 })
  assert.equal(groupEvents[0].kind, 'snapshot')
  assert.equal(groupEvents[0].page.layoutRevision, 7)
  assert.equal(groupEvents[0].page.hasAfter, true)
  assert.equal(groupEvents[0].page.after, 'focus')
  assert.deepEqual(
    groupEvents[0].page.items.map((g) => g.key),
    ['focus']
  )

  const rootEvents = []
  const rootsHandle = await nav.watchRoots(
    { list: activeList, part: { kind: 'roots', group: 'focus', layout: 7 }, limit: 50 },
    (ev) => rootEvents.push(ev)
  )
  assert.deepEqual(watchRequests[1].query.part, { kind: 'roots', group: 'focus', layout: 7 })
  assert.deepEqual(watchRequests[1].window, { at: 'head', rows: 50, bytes: 65536 })
  assert.deepEqual(
    rootEvents[0].page.items.map((r) => r.id),
    ['s1']
  )

  // replaceRow with navSession emits upsert; unavailable emits remove.
  srv.notify(METHOD_VIEW_CHANGED, {
    watchId: rootsWatchId,
    seq: 1,
    state: 'replaceRow',
    revision: 7,
    row: {
      id: 's1',
      version: 2,
      body: '',
      detail: {
        kind: 'navSession',
        session: {
          id: 's1',
          kind: 'chat',
          title: 'First Updated',
          groupKey: 'focus',
          latestMessageAt: 1500,
          hasChildren: true
        }
      }
    }
  })
  assert.deepEqual(rootEvents[1], {
    kind: 'upsert',
    layoutRevision: 7,
    items: [
      {
        id: 's1',
        kind: 'chat',
        title: 'First Updated',
        groupKey: 'focus',
        latestMessageAt: 1500,
        hasChildren: true
      }
    ]
  })
  srv.notify(METHOD_VIEW_CHANGED, {
    watchId: rootsWatchId,
    seq: 2,
    state: 'replaceRow',
    revision: 7,
    row: { id: 's1', version: 3, body: '', detail: { kind: 'unavailable' } }
  })
  assert.deepEqual(rootEvents[2], { kind: 'remove', layoutRevision: 7, ids: ['s1'] })

  // Children watch and after-cursor reads.
  const childEvents = []
  await nav.watchChildren(
    { list: activeList, part: { kind: 'children', parent: 's1', layout: 7 }, limit: 25 },
    (ev) => childEvents.push(ev)
  )
  assert.deepEqual(
    childEvents[0].page.items.map((c) => c.id),
    ['c1']
  )

  const moreGroups = await nav.readMoreGroups({
    list: activeList,
    layout: 7,
    after: 'focus',
    limit: 20
  })
  assert.deepEqual(readRequests[0].query.part, { kind: 'groups' })
  assert.deepEqual(readRequests[0].window, { at: { after: 'focus' }, rows: 20, bytes: 65536 })
  assert.deepEqual(
    moreGroups.items.map((g) => g.key),
    ['settled']
  )

  const moreRoots = await nav.readMoreRoots({
    list: activeList,
    part: { kind: 'roots', group: 'focus', layout: 7 },
    after: 's1',
    limit: 20
  })
  assert.deepEqual(readRequests[1].window, { at: { after: 's1' }, rows: 20, bytes: 65536 })
  assert.deepEqual(
    moreRoots.items.map((r) => r.id),
    ['s2']
  )

  const moreChildren = await nav.readMoreChildren({
    list: activeList,
    part: { kind: 'children', parent: 's1', layout: 7 },
    after: 'c1',
    limit: 20
  })
  assert.deepEqual(readRequests[2].window, { at: { after: 'c1' }, rows: 20, bytes: 65536 })
  assert.deepEqual(
    moreChildren.items.map((c) => c.id),
    ['c2']
  )

  // Locate MUST use window { at: 'tail', rows: 1, bytes: 65536 }.
  const hit = await nav.locate({
    list: activeList,
    part: { kind: 'locate', sessionId: 'c1', layout: 7 }
  })
  assert.deepEqual(readRequests[3].window, { at: 'tail', rows: 1, bytes: 65536 })
  assert.deepEqual(hit, {
    sessionId: 'c1',
    groupKey: 'focus',
    parentId: 's1',
    layoutRevision: 7
  })
  const miss = await nav.locate({
    list: activeList,
    part: { kind: 'locate', sessionId: 'missing' }
  })
  assert.equal(miss, null)

  // JSON-RPC -32004 (CONFLICT) maps cleanly to CanonicalClientError('stale').
  await assert.rejects(
    () =>
      nav.watchRoots(
        { list: activeList, part: { kind: 'roots', group: 'stale-group', layout: 6 }, limit: 10 },
        () => {}
      ),
    (err) => err instanceof CanonicalClientError && err.code === 'stale'
  )

  // Unimplemented protocol writes fail explicitly as unsupported.
  await assert.rejects(
    () => nav.moveSession('s1', { area: 'focus' }, null),
    (err) => err instanceof CanonicalClientError && err.code === 'unsupported'
  )
  await assert.rejects(
    () => nav.moveSection('sec-1', null),
    (err) => err instanceof CanonicalClientError && err.code === 'unsupported'
  )

  // Closing a watch sends control watch/close.
  await rootsHandle.close()
  const closeMsgs = srv.sent.filter((m) => m.method === METHOD_WATCH_CLOSE)
  assert.equal(closeMsgs.length, 1)
  assert.equal(closeMsgs[0].control, true)
  assert.deepEqual(closeMsgs[0].params, { watchId: rootsWatchId })

  // scope/invalidated notifies surviving navigation watches.
  srv.notify(METHOD_SCOPE_INVALIDATED, { scopeId: 11 }, true)
  assert.equal(groupEvents[groupEvents.length - 1].kind, 'invalidated')
  assert.equal(groupEvents[groupEvents.length - 1].scopeId, 11)
  assert.ok(groupsWatchId > 0)

  await groupsHandle.close()
  srv.assertNoLegacyWireTraffic()
  srv.close()
})

test('Phase 3C canonical commands wire exact shapes, control lane on abandon, error mapping, and scope/invalidated fail-closed', async () => {
  const srv = setupBridge()
  const wasm = createHarnessWasm()
  const client = createCanonicalWorkspaceClient({
    bridge: srv.bridge,
    wasm,
    workspaceId: 'lw_p3c'
  })

  const received = []
  let holdMethod = null
  let holdId = null
  const hexVersion = 'a'.repeat(64)
  const target = { workspaceId: 'lw_p3c', sessionId: 's-1', machineId: 'm-1' }

  srv.setHandler((msg) => {
    received.push(msg)
    if (msg.method === METHOD_WORKSPACE_ATTACH) {
      srv.reply(msg.id, {
        scopeId: 21,
        workspaceId: 'lw_p3c',
        machineId: 'm-1',
        userId: 'u-1',
        capabilities: {
          history: true,
          inputSubmit: true,
          inputReceipt: true,
          turnStop: true
        }
      })
      return
    }
    if (holdMethod && msg.method === holdMethod) {
      holdId = msg.id
      return
    }
    switch (msg.method) {
      case METHOD_INPUT_SUBMIT:
        srv.reply(msg.id, {
          scopeId: 21,
          key: { target: msg.params.target, inputId: msg.params.inputId },
          result: 'accepted'
        })
        return
      case METHOD_INPUT_RETRY:
        if (msg.params.inputId === 'in-stale') {
          srv.replyError(msg.id, -32004, 'stale')
          return
        }
        srv.reply(msg.id, {
          key: { target, inputId: msg.params.inputId },
          receipt: 'accepted',
          retried: true
        })
        return
      case METHOD_INPUT_ABANDON:
        srv.reply(msg.id, {
          key: { target, inputId: msg.params.inputId },
          abandoned: true,
          receipt: 'abandoned'
        })
        return
      case METHOD_QUEUE_MOVE:
        srv.reply(msg.id, {
          moved: true,
          queueItemId: msg.params.queueItemId,
          inputId: msg.params.inputId
        })
        return
      case METHOD_QUEUE_EDIT:
        srv.reply(msg.id, {
          queueItemId: msg.params.queueItemId,
          inputId: msg.params.inputId,
          editing: msg.params.action === 'start' || msg.params.action === 'renew',
          paused: false,
          editToken: 'tok-1',
          version: hexVersion,
          editingStartedAt: 12345,
          operationId: msg.params.operationId
        })
        return
      case METHOD_QUEUE_PROMOTE:
        srv.reply(msg.id, {
          promoted: true,
          queueItemId: msg.params.queueItemId,
          inputId: msg.params.inputId,
          ...(msg.params.interruptExpectedTurnId
            ? { interruptedTurnId: msg.params.interruptExpectedTurnId }
            : {}),
          queuePaused: false
        })
        return
      case METHOD_QUEUE_WITHDRAW:
        srv.reply(msg.id, {
          queueItemId: msg.params.queueItemId,
          inputId: msg.params.inputId,
          outcome: 'withdrawn'
        })
        return
      case METHOD_INTERACTION_RESPOND:
        if (msg.params.bindingToken === 'expired-token') {
          srv.replyError(msg.id, -32002, 'forbidden')
          return
        }
        srv.reply(msg.id, {
          requestId: msg.params.requestId,
          outcome: 'accepted'
        })
        return
      case METHOD_INTERACTION_HOLD:
        srv.reply(msg.id, {
          requestId: msg.params.requestId,
          outcome:
            msg.params.bindingToken === 'old-exec-token'
              ? 'unsupported'
              : msg.params.bindingToken === 'stale-token'
                ? 'stale'
                : 'held'
        })
        return
      case METHOD_DRAFT_SAVE:
        srv.reply(msg.id, {
          draftId: msg.params.draftId,
          version: 3,
          updatedAtMs: 999
        })
        return
      case METHOD_DRAFT_CLEAR:
        srv.reply(msg.id, {
          draftId: msg.params.draftId,
          cleared: true
        })
        return
    }
  })

  await client.attach()
  const input = client.createInputTransport('s-1')

  // submit forwards optional runConfig & createSession
  const submitReceipt = await input.submit({
    target,
    inputId: 'in-create',
    text: 'first turn',
    mode: 'send',
    runConfig: {
      modelId: 'm-fast',
      modeId: 'plan',
      configOptionValues: { effort: 'high', stream: true }
    },
    createSession: {
      source: { kind: 'project', projectId: 'proj-1' },
      title: 'New chat',
      baseBranch: 'main'
    }
  })
  assert.equal(submitReceipt, 'accepted')
  const submitMsg = received.find((m) => m.method === METHOD_INPUT_SUBMIT)
  assert.deepEqual(submitMsg.params.runConfig, {
    modelId: 'm-fast',
    modeId: 'plan',
    configOptionValues: { effort: 'high', stream: true }
  })
  assert.deepEqual(submitMsg.params.createSession, {
    source: { kind: 'project', projectId: 'proj-1' },
    title: 'New chat',
    baseBranch: 'main'
  })

  // 1. input/retry
  const retried = await input.retryInput({
    sessionId: 's-1',
    inputId: 'in-1',
    requestId: 'req-r1'
  })
  assert.deepEqual(retried, {
    key: { target, inputId: 'in-1' },
    receipt: 'accepted',
    retried: true
  })
  const retryMsg = received.find((m) => m.method === METHOD_INPUT_RETRY)
  assert.deepEqual(retryMsg.params, { target, inputId: 'in-1', requestId: 'req-r1' })

  // JSON-RPC -32004 CONFLICT maps to 'stale'
  await assert.rejects(
    () => input.retryInput({ sessionId: 's-1', inputId: 'in-stale' }),
    (err) => err instanceof CanonicalClientError && err.code === 'stale'
  )

  // 2. input/abandon requires acknowledgeRemoteMayRun: true and uses control: true
  await assert.rejects(
    () =>
      input.abandonInput({
        sessionId: 's-1',
        inputId: 'in-2',
        acknowledgeRemoteMayRun: false
      }),
    (err) => err instanceof CanonicalClientError && err.code === 'invalidRequest'
  )
  const abandoned = await input.abandonInput({
    sessionId: 's-1',
    inputId: 'in-2',
    acknowledgeRemoteMayRun: true
  })
  assert.deepEqual(abandoned, {
    key: { target, inputId: 'in-2' },
    abandoned: true,
    receipt: 'abandoned'
  })
  const abandonMsg = received.find((m) => m.method === METHOD_INPUT_ABANDON)
  assert.equal(abandonMsg.control, true)
  assert.deepEqual(abandonMsg.params, {
    target,
    inputId: 'in-2',
    acknowledgeRemoteMayRun: true
  })

  // 3. queue/move (rejects self-move, sends beforeQueueItemId when provided)
  await assert.rejects(
    () =>
      input.moveQueuedItem({
        sessionId: 's-1',
        queueItemId: 'cid-1',
        inputId: 'in-q1',
        beforeQueueItemId: 'cid-1'
      }),
    (err) => err instanceof CanonicalClientError && err.code === 'invalidRequest'
  )
  const moved = await input.moveQueuedItem({
    sessionId: 's-1',
    queueItemId: 'cid-2',
    inputId: 'in-q2',
    beforeQueueItemId: 'cid-1'
  })
  assert.deepEqual(moved, { moved: true, queueItemId: 'cid-2', inputId: 'in-q2' })
  assert.deepEqual(received.find((m) => m.method === METHOD_QUEUE_MOVE).params, {
    target,
    queueItemId: 'cid-2',
    inputId: 'in-q2',
    beforeQueueItemId: 'cid-1'
  })

  // 4. queue/edit start -> renew -> save -> cancel (flattened action tag)
  const editStart = await input.editQueuedItem({
    sessionId: 's-1',
    queueItemId: 'cid-1',
    inputId: 'in-q1',
    action: 'start'
  })
  assert.equal(editStart.editing, true)
  assert.equal(editStart.editToken, 'tok-1')
  assert.equal(editStart.version, hexVersion)

  await input.editQueuedItem({
    sessionId: 's-1',
    queueItemId: 'cid-1',
    inputId: 'in-q1',
    action: 'renew',
    editToken: 'tok-1'
  })

  const editSave = await input.editQueuedItem({
    sessionId: 's-1',
    queueItemId: 'cid-1',
    inputId: 'in-q1',
    action: 'save',
    editToken: 'tok-1',
    expectedVersion: hexVersion,
    operationId: 'op-save-1',
    text: 'edited prompt',
    quotes: [{ id: 'msg-1', text: 'quoted' }],
    inputBlocks: [{ type: 'text', text: 'edited prompt' }],
    runConfig: { modelId: 'm-2', agentRoleId: 'role-1', agentRoleRevision: 4 }
  })
  assert.equal(editSave.editing, false)
  assert.equal(editSave.operationId, 'op-save-1')

  await input.editQueuedItem({
    sessionId: 's-1',
    queueItemId: 'cid-1',
    inputId: 'in-q1',
    action: 'cancel',
    editToken: 'tok-1'
  })
  const editMsgs = received.filter((m) => m.method === METHOD_QUEUE_EDIT)
  assert.deepEqual(
    editMsgs.map((m) => m.params.action),
    ['start', 'renew', 'save', 'cancel']
  )
  assert.deepEqual(editMsgs[2].params, {
    target,
    queueItemId: 'cid-1',
    inputId: 'in-q1',
    action: 'save',
    editToken: 'tok-1',
    expectedVersion: hexVersion,
    operationId: 'op-save-1',
    text: 'edited prompt',
    quotes: [{ id: 'msg-1', text: 'quoted' }],
    inputBlocks: [{ type: 'text', text: 'edited prompt' }],
    runConfig: { modelId: 'm-2', agentRoleId: 'role-1', agentRoleRevision: 4 }
  })

  // 5. queue/promote (with interruptExpectedTurnId)
  const promoted = await input.promoteQueuedItem({
    sessionId: 's-1',
    queueItemId: 'cid-1',
    inputId: 'in-q1',
    interruptExpectedTurnId: 'turn-live'
  })
  assert.deepEqual(promoted, {
    promoted: true,
    queueItemId: 'cid-1',
    inputId: 'in-q1',
    interruptedTurnId: 'turn-live',
    queuePaused: false
  })
  assert.deepEqual(received.find((m) => m.method === METHOD_QUEUE_PROMOTE).params, {
    target,
    queueItemId: 'cid-1',
    inputId: 'in-q1',
    interruptExpectedTurnId: 'turn-live'
  })

  // 6. queue/withdraw
  const withdrawn = await input.withdrawQueuedItem({
    sessionId: 's-1',
    queueItemId: 'cid-1',
    inputId: 'in-q1'
  })
  assert.deepEqual(withdrawn, {
    queueItemId: 'cid-1',
    inputId: 'in-q1',
    outcome: 'withdrawn'
  })

  // 7. interaction/respond (requires bindingToken, maps -32002 to unauthorized)
  await assert.rejects(
    () =>
      input.respondInteraction({
        sessionId: 's-1',
        requestId: 'ir-1',
        bindingToken: '',
        answer: { kind: 'select', optionIds: ['allow_once'] }
      }),
    (err) => err instanceof CanonicalClientError && err.code === 'invalidRequest'
  )
  await assert.rejects(
    () =>
      input.respondInteraction({
        sessionId: 's-1',
        requestId: 'ir-1',
        bindingToken: 'expired-token',
        answer: { kind: 'decline' }
      }),
    (err) => err instanceof CanonicalClientError && err.code === 'unauthorized'
  )
  const responded = await input.respondInteraction({
    sessionId: 's-1',
    requestId: 'ir-1',
    bindingToken: 'opaque-token-1',
    answer: { kind: 'select', optionIds: ['allow_once'] },
    notes: 'approved'
  })
  assert.deepEqual(responded, { requestId: 'ir-1', outcome: 'accepted' })
  assert.deepEqual(received.filter((m) => m.method === METHOD_INTERACTION_RESPOND)[1].params, {
    target,
    requestId: 'ir-1',
    bindingToken: 'opaque-token-1',
    answer: { kind: 'select', optionIds: ['allow_once'] },
    notes: 'approved'
  })

  // 7b. interaction/hold (requires bindingToken, forwards opaque token only, supports held/stale/unsupported)
  await assert.rejects(
    () =>
      input.holdInteraction({
        sessionId: 's-1',
        requestId: 'ir-1',
        bindingToken: ''
      }),
    (err) => err instanceof CanonicalClientError && err.code === 'invalidRequest'
  )
  assert.deepEqual(
    await input.holdInteraction({
      sessionId: 's-1',
      requestId: 'ir-1',
      bindingToken: 'opaque-token-1'
    }),
    { requestId: 'ir-1', outcome: 'held' }
  )
  assert.deepEqual(
    await input.holdInteraction({
      sessionId: 's-1',
      requestId: 'ir-1',
      bindingToken: 'old-exec-token'
    }),
    { requestId: 'ir-1', outcome: 'unsupported' }
  )
  assert.deepEqual(received.filter((m) => m.method === METHOD_INTERACTION_HOLD)[0].params, {
    target,
    requestId: 'ir-1',
    bindingToken: 'opaque-token-1'
  })

  // 8. draft/save & 9. draft/clear
  const savedDraft = await input.saveDraft({
    sessionId: 's-1',
    draftId: 'd-1',
    expectedVersion: 2,
    text: 'my draft',
    quotes: [{ id: 'm-1', text: 'q' }],
    runConfig: { modeId: 'code' }
  })
  assert.deepEqual(savedDraft, { draftId: 'd-1', version: 3, updatedAtMs: 999 })

  const clearedDraft = await input.clearDraft({
    sessionId: 's-1',
    draftId: 'd-1',
    expectedVersion: 3
  })
  assert.deepEqual(clearedDraft, { draftId: 'd-1', cleared: true })

  // Cross-workspace target fails closed locally.
  await assert.rejects(
    () =>
      client.withdrawQueuedItem({
        target: { workspaceId: 'lw_other', sessionId: 's-1', machineId: 'm-1' },
        queueItemId: 'cid-1',
        inputId: 'in-q1'
      }),
    (err) => err instanceof CanonicalClientError && err.code === 'unauthorized'
  )

  // scope/invalidated immediately rejects in-flight command and poisons subsequent calls.
  holdMethod = METHOD_DRAFT_SAVE
  const inFlightSave = input.saveDraft({
    sessionId: 's-1',
    draftId: 'd-2',
    text: 'will be invalidated'
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.ok(holdId !== null)
  srv.notify(METHOD_SCOPE_INVALIDATED, { scopeId: 21 }, true)
  await assert.rejects(
    () => inFlightSave,
    (err) => err instanceof CanonicalClientError && err.code === 'unauthorized'
  )
  await assert.rejects(
    () => input.clearDraft({ sessionId: 's-1', draftId: 'd-2' }),
    (err) => err instanceof CanonicalClientError && err.code === 'unauthorized'
  )

  srv.assertNoLegacyWireTraffic()
  srv.close()
})

test('Phase 3E navigation/move* and createWorkspaceDataTransport speak canonical queries with exact wire shapes and fail closed', async () => {
  const srv = setupBridge()
  const wasm = createHarnessWasm()
  const received = []
  let failNextMethodWith = null

  srv.setHandler((msg) => {
    received.push({ method: msg.method, params: msg.params })
    if (msg.method === METHOD_WORKSPACE_ATTACH) {
      srv.reply(msg.id, {
        scopeId: 33,
        workspaceId: 'lw_p3e',
        machineId: 'm-1',
        userId: 'u-1',
        capabilities: {
          history: true,
          pageReplace: true,
          viewDelta: 1,
          turnStop: true,
          inputSubmit: true,
          inputReceipt: true
        }
      })
      return
    }
    if (failNextMethodWith && msg.method === failNextMethodWith.method) {
      const err = failNextMethodWith.error
      failNextMethodWith = null
      srv.replyError(msg.id, err.code, err.message, err.data)
      return
    }
    if (msg.method === 'navigation/moveSession') {
      srv.reply(msg.id, { sessionId: msg.params.sessionId, layoutRevision: 7, orderKey: '0F' })
      return
    }
    if (msg.method === 'navigation/moveSection') {
      srv.reply(msg.id, { sectionId: msg.params.sectionId, layoutRevision: 8, orderKey: '1A' })
      return
    }
    if (msg.method === METHOD_WATCH_CLOSE) {
      srv.reply(msg.id, { closed: true })
      return
    }
    if (msg.method === METHOD_VIEW_READ) {
      const q = msg.params.query
      if (q.kind === 'runtimeState') {
        srv.reply(msg.id, {
          scopeId: 33,
          page: makeWirePage(
            1,
            [
              {
                id: 'runtime-state',
                version: 1,
                body: '',
                detail: {
                  kind: 'runtimeState',
                  state: {
                    agent: 'running',
                    access: 'owner',
                    meta: 'ready',
                    permissions: 'readWrite',
                    cloud: 'notApplicable'
                  }
                }
              }
            ],
            { consistency: 'live' }
          )
        })
        return
      }
      if (q.kind === 'session') {
        srv.reply(msg.id, {
          scopeId: 33,
          page: makeWirePage(
            2,
            [
              {
                id: q.sessionId,
                version: 1,
                body: 'Loaded session title',
                detail: {
                  kind: 'session',
                  machineId: 'm-1',
                  projectId: 'proj-1',
                  projectName: 'Demo',
                  updatedAt: 200,
                  createdAt: 100,
                  status: 'idle',
                  archived: false,
                  isPinned: true,
                  unread: false,
                  readOnly: false
                }
              }
            ],
            { consistency: 'live' }
          )
        })
        return
      }
    }
    if (msg.method === METHOD_VIEW_WATCH) {
      const q = msg.params.query
      if (q.kind === 'workspaceCatalog') {
        srv.reply(msg.id, {
          scopeId: 33,
          page: makeWirePage(
            3,
            [
              {
                id: 'ps-1',
                version: 1,
                body: 'Favorites',
                detail: {
                  kind: 'workspaceCatalog',
                  entry: {
                    kind: 'pinSection',
                    id: 'ps-1',
                    label: 'Favorites',
                    orderKey: '0A',
                    collapsedByDefault: false,
                    revision: 1
                  }
                }
              }
            ],
            { consistency: 'live' }
          )
        })
        return
      }
      if (q.kind === 'machineFlock') {
        srv.reply(msg.id, {
          scopeId: 33,
          page: makeWirePage(
            3,
            [
              {
                id: 'agentConfig:cfg-1',
                version: 1,
                body: 'Claude',
                detail: {
                  kind: 'machineFlock',
                  entry: {
                    kind: 'agentConfig',
                    id: 'cfg-1',
                    machineId: q.machineId,
                    name: 'Claude',
                    agentType: 'claude',
                    cliType: 'claude',
                    enabled: true,
                    hasAuth: true,
                    updatedAtMs: 123,
                    revision: 1
                  }
                }
              },
              {
                id: 'localProject:proj-1',
                version: 1,
                body: 'Repo',
                detail: {
                  kind: 'machineFlock',
                  entry: {
                    kind: 'localProject',
                    id: 'proj-1',
                    machineId: q.machineId,
                    name: 'Lody',
                    repoFullName: 'LodyAI/lody',
                    repoProvider: 'github',
                    enabled: true,
                    archived: false,
                    hasGit: true,
                    updatedAtMs: 124,
                    revision: 1
                  }
                }
              },
              {
                id: 'dotlodyPath:dotlodyPath',
                version: 1,
                body: '.lody',
                detail: {
                  kind: 'machineFlock',
                  entry: {
                    kind: 'dotlodyPath',
                    id: 'dotlodyPath',
                    machineId: q.machineId,
                    label: 'dotlody',
                    relativePath: '.lody',
                    pathKind: 'dataDir',
                    exists: true,
                    revision: 1
                  }
                }
              },
              {
                id: 'capability:cap-1',
                version: 1,
                body: 'pty',
                detail: {
                  kind: 'machineFlock',
                  entry: {
                    kind: 'capability',
                    id: 'cap-1',
                    machineId: q.machineId,
                    name: 'pty',
                    enabled: true,
                    version: '1.0.0',
                    status: 'ready',
                    revision: 1
                  }
                }
              },
              {
                id: 'acpCapability:cfg-1',
                version: 2,
                body: 'claude',
                detail: {
                  kind: 'machineFlock',
                  entry: {
                    kind: 'acpCapability',
                    id: 'cfg-1',
                    machineId: q.machineId,
                    cliType: 'builtin',
                    agentType: 'claude',
                    cacheVersion: 14,
                    provenance: 'runtime',
                    sourceVersion: 'builtin-claude-acp:1.0.0',
                    acknowledgedSteer: true,
                    sessionFork: true,
                    sessionTitle: true,
                    systemPrompt: true,
                    sessionForkWorktree: false,
                    goalActions: ['pause', 'resume'],
                    modes: [{ id: 'default', name: 'Default', description: 'Standard mode' }],
                    models: [{ modelId: 'claude-sonnet-4', name: 'Sonnet 4' }],
                    configOptions: [
                      {
                        id: 'reasoning_effort',
                        name: 'Thinking',
                        category: 'thought_level',
                        currentValue: 'high',
                        options: [
                          { value: 'low', name: 'Low' },
                          { value: 'high', name: 'High', description: 'Thorough' }
                        ]
                      }
                    ],
                    availableCommands: [{ name: 'help', description: 'Show help' }],
                    fetchedAt: 999,
                    revision: 2
                  }
                }
              },
              {
                id: 'providerSetup:setup-1',
                version: 1,
                body: 'codex',
                detail: {
                  kind: 'machineFlock',
                  entry: {
                    kind: 'providerSetup',
                    id: 'setup-1',
                    machineId: q.machineId,
                    provider: 'codex',
                    status: 'awaiting-auth',
                    updatedAtMs: 555,
                    revision: 1
                  }
                }
              },
              {
                id: 'rateLimit:codex::codex',
                version: 1,
                body: 'codex',
                detail: {
                  kind: 'machineFlock',
                  entry: {
                    kind: 'rateLimit',
                    id: 'codex::codex',
                    machineId: q.machineId,
                    cliType: 'codex',
                    limitId: 'codex',
                    status: 'limited',
                    resetAtMs: 1700000000000,
                    updatedAtMs: 600,
                    revision: 1
                  }
                }
              },
              {
                id: 'rateLimit:provider::cfg-1::claude::claude',
                version: 1,
                body: 'claude',
                detail: {
                  kind: 'machineFlock',
                  entry: {
                    kind: 'rateLimit',
                    id: 'provider::cfg-1::claude::claude',
                    machineId: q.machineId,
                    agentConfigId: 'cfg-1',
                    cliType: 'claude',
                    limitId: 'claude',
                    status: 'ok',
                    updatedAtMs: 601,
                    revision: 2
                  }
                }
              },
              // Malformed rows must be rejected strictly.
              {
                id: 'acpCapability:bad-steer',
                version: 1,
                body: 'bad',
                detail: {
                  kind: 'machineFlock',
                  entry: {
                    kind: 'acpCapability',
                    id: 'bad-steer',
                    machineId: q.machineId,
                    cliType: 'builtin',
                    agentType: 'claude',
                    acknowledgedSteer: 'yes',
                    fetchedAt: 1,
                    revision: 1
                  }
                }
              },
              {
                id: 'acpCapability:bad-choice',
                version: 1,
                body: 'bad',
                detail: {
                  kind: 'machineFlock',
                  entry: {
                    kind: 'acpCapability',
                    id: 'bad-choice',
                    machineId: q.machineId,
                    cliType: 'builtin',
                    agentType: 'claude',
                    configOptions: [
                      { id: 'effort', name: 'Effort', options: [{ value: '', name: 'Empty' }] }
                    ],
                    fetchedAt: 1,
                    revision: 1
                  }
                }
              },
              {
                id: 'providerSetup:bad-setup',
                version: 1,
                body: 'bad',
                detail: {
                  kind: 'machineFlock',
                  entry: {
                    kind: 'providerSetup',
                    id: 'bad-setup',
                    machineId: q.machineId,
                    provider: 'codex',
                    updatedAtMs: 1,
                    revision: 1
                  }
                }
              },
              {
                id: 'rateLimit:bad-limit',
                version: 1,
                body: 'bad',
                detail: {
                  kind: 'machineFlock',
                  entry: {
                    kind: 'rateLimit',
                    id: 'bad-limit',
                    machineId: q.machineId,
                    limitId: 'codex',
                    status: 'ok',
                    updatedAtMs: 1.5,
                    revision: 1
                  }
                }
              }
            ],
            { consistency: 'live' }
          )
        })
        return
      }
      if (q.kind === 'schedules') {
        srv.reply(msg.id, {
          scopeId: 33,
          page: makeWirePage(
            3,
            [
              {
                id: 'sched-1',
                version: 1,
                body: 'Morning report',
                detail: {
                  kind: 'schedule',
                  schedule: {
                    scheduleId: 'sched-1',
                    title: 'Morning report',
                    machineId: 'm-1',
                    ownerId: 'u-1',
                    enabled: true,
                    status: 'scheduled',
                    triggerKind: 'cron',
                    contentRevision: 1,
                    activationId: 'act-1',
                    definitionFingerprint: 'a'.repeat(64),
                    updatedAtMs: 500
                  }
                }
              }
            ],
            { consistency: 'live' }
          )
        })
        return
      }
      if (q.kind === 'bots') {
        srv.reply(msg.id, {
          scopeId: 33,
          page: makeWirePage(
            3,
            [
              {
                id: 'bot-1',
                version: 1,
                body: 'Helper',
                detail: {
                  kind: 'bot',
                  bot: {
                    id: 'bot-1',
                    botKind: 'primary',
                    visibility: 'private',
                    ownerUserId: 'u-1',
                    name: 'Helper',
                    machineId: 'm-1',
                    isOwner: true,
                    canDirectChat: true,
                    canManage: true,
                    sessionStatus: 'idle',
                    hasAvatar: false,
                    hasMemory: false,
                    hasRunConfig: true,
                    mcpServerCount: 0,
                    skillCount: 0,
                    createdAtMs: 1,
                    updatedAtMs: 2,
                    revision: 1
                  }
                }
              }
            ],
            { consistency: 'live' }
          )
        })
        return
      }
      if (q.kind === 'interactions') {
        srv.reply(msg.id, {
          scopeId: 33,
          page: makeWirePage(
            3,
            [
              {
                id: 'req-1',
                version: 1,
                body: 'Approve',
                detail: {
                  kind: 'interaction',
                  interaction: {
                    requestId: 'req-1',
                    bindingToken: 'bt_secret_opaque_1',
                    title: 'Approve command',
                    kind: 'execute',
                    options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
                    requestedAtMs: 1000,
                    deadlineMs: null,
                    contextComplete: true
                  }
                }
              }
            ],
            { consistency: 'live' }
          )
        })
        return
      }
    }
  })

  const client = createCanonicalWorkspaceClient({
    bridge: srv.bridge,
    wasm,
    workspaceId: 'lw_p3e'
  })
  await client.attach()

  const nav = client.createNavigationTransport()
  await nav.moveSession('s-1', { area: 'pinned', sectionId: 'sec-1' }, 's-0')
  await nav.moveSession('s-2', { area: 'focus' }, null)
  await nav.moveSection('sec-1', 'sec-0')

  const moveSessionCalls = received.filter((r) => r.method === 'navigation/moveSession')
  assert.deepEqual(moveSessionCalls[0].params, {
    workspaceId: 'lw_p3e',
    sessionId: 's-1',
    targetGroup: 'pinned:sec-1',
    beforeSessionId: 's-0'
  })
  assert.deepEqual(moveSessionCalls[1].params, {
    workspaceId: 'lw_p3e',
    sessionId: 's-2',
    targetGroup: 'focus'
  })
  assert.deepEqual(received.filter((r) => r.method === 'navigation/moveSection')[0].params, {
    workspaceId: 'lw_p3e',
    sectionId: 'sec-1',
    beforeSectionId: 'sec-0'
  })

  // Self-target move fails closed locally.
  await assert.rejects(
    () => nav.moveSession('s-1', { area: 'focus' }, 's-1'),
    (err) => err instanceof CanonicalClientError && err.code === 'invalidRequest'
  )
  await assert.rejects(
    () => nav.moveSection('sec-1', 'sec-1'),
    (err) => err instanceof CanonicalClientError && err.code === 'invalidRequest'
  )

  // Error normalization maps METHOD_NOT_FOUND and UNAVAILABLE codes accurately.
  failNextMethodWith = {
    method: 'navigation/moveSection',
    error: { code: -32601, message: 'Method not found' }
  }
  await assert.rejects(
    () => nav.moveSection('sec-1', null),
    (err) => err instanceof CanonicalClientError && err.code === 'unsupported'
  )
  failNextMethodWith = {
    method: 'navigation/moveSection',
    error: { code: -32005, message: 'Unavailable', data: { code: 'unsupported' } }
  }
  await assert.rejects(
    () => nav.moveSection('sec-1', null),
    (err) => err instanceof CanonicalClientError && err.code === 'unsupported'
  )
  failNextMethodWith = {
    method: 'navigation/moveSection',
    error: { code: -32005, message: 'Unavailable', data: { code: 'catchingUp' } }
  }
  await assert.rejects(
    () => nav.moveSection('sec-1', null),
    (err) => err instanceof CanonicalClientError && err.code === 'catchingUp'
  )

  const data = client.createWorkspaceDataTransport()
  const rt = await data.readRuntimeState()
  assert.equal(rt?.agent, 'running')
  assert.equal(rt?.access, 'owner')
  const rtRead = received.find(
    (r) => r.method === METHOD_VIEW_READ && r.params.query.kind === 'runtimeState'
  )
  assert.deepEqual(rtRead.params.window, { at: 'tail', rows: 1, bytes: 65536 })

  const sessMeta = await data.readSessionMeta('s-99')
  assert.equal(sessMeta?.id, 's-99')
  assert.equal(sessMeta?.title, 'Loaded session title')
  assert.equal(sessMeta?.isPinned, true)

  const catalogEvents = []
  const wCat = await data.watchWorkspaceCatalog((ev) => catalogEvents.push(ev))
  assert.equal(catalogEvents[0].kind, 'snapshot')
  assert.equal(catalogEvents[0].items[0].kind, 'pinSection')

  const flockEvents = []
  const wFlock = await data.watchMachineFlock('m-1', ['agentConfig'], (ev) => flockEvents.push(ev))
  assert.equal(flockEvents[0].items.length, 8)
  assert.deepEqual(
    flockEvents[0].items.map((item) => item.kind),
    [
      'agentConfig',
      'localProject',
      'dotlodyPath',
      'capability',
      'acpCapability',
      'providerSetup',
      'rateLimit',
      'rateLimit'
    ]
  )
  const acpItem = flockEvents[0].items.find((item) => item.kind === 'acpCapability')
  assert.equal(acpItem.acknowledgedSteer, true)
  assert.equal(acpItem.cacheVersion, 14)
  assert.equal(acpItem.provenance, 'runtime')
  assert.equal(acpItem.sourceVersion, 'builtin-claude-acp:1.0.0')
  assert.equal(acpItem.sessionFork, true)
  assert.equal(acpItem.sessionTitle, true)
  assert.equal(acpItem.systemPrompt, true)
  assert.equal(acpItem.sessionForkWorktree, false)
  assert.deepEqual(acpItem.goalActions, ['pause', 'resume'])
  assert.deepEqual(acpItem.modes, [
    { id: 'default', name: 'Default', description: 'Standard mode' }
  ])
  assert.deepEqual(acpItem.models, [{ modelId: 'claude-sonnet-4', name: 'Sonnet 4' }])
  assert.deepEqual(acpItem.configOptions, [
    {
      id: 'reasoning_effort',
      name: 'Thinking',
      category: 'thought_level',
      currentValue: 'high',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High', description: 'Thorough' }
      ]
    }
  ])
  assert.deepEqual(acpItem.availableCommands, [{ name: 'help', description: 'Show help' }])
  assert.equal(acpItem.fetchedAt, 999)

  const setupItem = flockEvents[0].items.find((item) => item.kind === 'providerSetup')
  assert.deepEqual(setupItem, {
    kind: 'providerSetup',
    id: 'setup-1',
    machineId: 'm-1',
    provider: 'codex',
    status: 'awaiting-auth',
    updatedAtMs: 555,
    revision: 1
  })
  const rateLimits = flockEvents[0].items.filter((item) => item.kind === 'rateLimit')
  assert.equal(rateLimits[0].agentConfigId, undefined)
  assert.equal(rateLimits[0].resetAtMs, 1700000000000)
  assert.equal(rateLimits[1].agentConfigId, 'cfg-1')
  assert.equal(rateLimits[1].id, 'provider::cfg-1::claude::claude')

  const flockWatchCall = received.find(
    (r) => r.method === METHOD_VIEW_WATCH && r.params.query.kind === 'machineFlock'
  )
  assert.deepEqual(flockWatchCall.params.query.families, ['agentConfig'])

  const flockAllEvents = []
  const wFlockAll = await data.watchMachineFlock('m-1', undefined, (ev) => flockAllEvents.push(ev))
  const flockAllCalls = received.filter(
    (r) => r.method === METHOD_VIEW_WATCH && r.params.query.kind === 'machineFlock'
  )
  assert.equal(flockAllCalls[1].params.query.families, undefined)
  assert.equal(flockAllEvents[0].items.length, 8)

  const schedEvents = []
  const wSched = await data.watchSchedules((ev) => schedEvents.push(ev))
  assert.equal(schedEvents[0].items[0].scheduleId, 'sched-1')

  const botEvents = []
  const wBot = await data.watchBots((ev) => botEvents.push(ev))
  assert.equal(botEvents[0].items[0].id, 'bot-1')

  const intEvents = []
  const wInt = await data.watchInteractions('s-1', (ev) => intEvents.push(ev))
  assert.equal(intEvents[0].items[0].bindingToken, 'bt_secret_opaque_1')

  // Invalidation closes active data watches and poisons subsequent calls.
  srv.notify(METHOD_SCOPE_INVALIDATED, { scopeId: 33 }, true)
  assert.equal(catalogEvents.at(-1).kind, 'invalidated')
  assert.equal(intEvents.at(-1).kind, 'invalidated')
  await assert.rejects(
    () => data.readRuntimeState(),
    (err) => err instanceof CanonicalClientError && err.code === 'unauthorized'
  )
  await wCat.close()
  await wFlock.close()
  await wFlockAll.close()
  await wSched.close()
  await wBot.close()
  await wInt.close()

  srv.assertNoLegacyWireTraffic()
  srv.close()
})

test('Phase 3F createWorkspaceCommandTransport speaks all 27 domain commands with exact wire shapes, control lane, error mapping, and scope/invalidated fail-closed', async () => {
  const srv = setupBridge()
  const wasm = createHarnessWasm()
  const received = []
  let failNext = null
  let malformedNextMethod = null
  let holdNextMethod = null
  let resolveHoldSeen = null
  const holdSeen = new Promise((resolve) => {
    resolveHoldSeen = resolve
  })
  const hex64 = 'a'.repeat(64)

  const cannedReplies = new Map([
    [METHOD_SESSION_CREATE, { sessionId: 's-new', created: true }],
    [METHOD_SESSION_RENAME, { sessionId: 's-1', title: 'Renamed', revision: 2 }],
    [METHOD_SESSION_SET_ARCHIVED, { sessionId: 's-1', archived: true, revision: 3 }],
    [
      METHOD_SESSION_SET_PINNED,
      { sessionId: 's-1', pinned: true, pinSectionId: 'sec-1', revision: 4 }
    ],
    [METHOD_SESSION_DELETE, { sessionId: 's-1', deleted: true }],
    [METHOD_SESSION_BATCH, { op: 'archive', outcomes: [{ sessionId: 's-1', applied: true }] }],
    [METHOD_SESSION_CREATE_TAB, { parentSessionId: 's-1', tabSessionId: 's-tab', created: true }],
    [
      METHOD_SESSION_NEW_CHILD,
      { parentSessionId: 's-1', childSessionId: 's-child', created: true }
    ],
    [METHOD_SETTINGS_CHANGE, { scope: 'workspace', targetId: 't-1', version: 'v2', applied: true }],
    [
      METHOD_SCHEDULE_SAVE,
      { scheduleId: 'sched-1', contentRevision: 5, activationId: 'act-1', saved: true }
    ],
    [METHOD_SCHEDULE_RUN, { scheduleId: 'sched-1', runId: 'run-1', accepted: true }],
    [METHOD_AUTOMATION_CONFIGURE, { sessionId: 's-1', optionKey: 'autoApprove', revision: 6 }],
    [METHOD_AUTOMATION_CANCEL, { waitId: 'wait-1', canceled: true }],
    [METHOD_PROVIDER_INSTALL, { jobId: 'job-1', stage: 'queued' }],
    [METHOD_PROVIDER_PROBE, { agentConfigId: 'cfg-1', stage: 'ok', version: '1.2.3' }],
    [METHOD_PROVIDER_AUTHENTICATE, { attemptId: 'auth-1', stage: 'pending' }],
    [METHOD_CATALOG_CREATE, { kind: 'mcp', id: 'mcp-1', version: hex64 }],
    [METHOD_CATALOG_UPDATE, { kind: 'role', id: 'role-1', version: hex64 }],
    [METHOD_CATALOG_DELETE, { kind: 'pinSection', id: 'sec-1', deleted: true }],
    [METHOD_PROJECT_ADD, { projectId: 'proj-1', added: true }],
    [METHOD_PROJECT_REMOVE, { projectId: 'proj-1', removed: true }],
    [METHOD_PROJECT_ARCHIVE, { projectId: 'proj-1', archived: true }],
    [METHOD_PROJECT_ENABLE, { projectId: 'proj-1', enabled: true }],
    [METHOD_PROJECT_STOP, { projectId: 'proj-1', stopped: true }],
    [METHOD_AGENT_RENAME, { agentConfigId: 'cfg-1', name: 'Renamed Agent', revision: 7 }],
    [METHOD_AGENT_DELETE, { agentConfigId: 'cfg-1', deleted: true }],
    [
      METHOD_AGENT_SELECT_SESSION_MODEL,
      { sessionId: 's-1', agentConfigId: 'cfg-1', modelId: 'claude-4', modeId: 'code' }
    ]
  ])

  srv.setHandler((msg) => {
    received.push({ method: msg.method, params: msg.params, control: msg.control === true })
    if (msg.method === METHOD_WORKSPACE_ATTACH) {
      srv.reply(msg.id, {
        scopeId: 44,
        workspaceId: 'lw_p3f',
        machineId: 'm-1',
        userId: 'u-1',
        capabilities: {
          history: true,
          pageReplace: true,
          viewDelta: 1,
          turnStop: true,
          inputSubmit: true,
          inputReceipt: true
        }
      })
      return
    }
    if (holdNextMethod === msg.method) {
      holdNextMethod = null
      resolveHoldSeen()
      return
    }
    if (failNext && failNext.method === msg.method) {
      const err = failNext
      failNext = null
      srv.replyError(msg.id, err.code, err.message, err.data)
      return
    }
    if (malformedNextMethod === msg.method) {
      malformedNextMethod = null
      srv.reply(msg.id, { unexpected: true })
      return
    }
    if (cannedReplies.has(msg.method)) {
      srv.reply(msg.id, cannedReplies.get(msg.method))
    }
  })

  const client = createCanonicalWorkspaceClient({
    bridge: srv.bridge,
    wasm,
    workspaceId: 'lw_p3f'
  })
  await client.attach()
  const cmd = client.createWorkspaceCommandTransport()

  assert.deepEqual(
    await cmd.createSession({
      machineId: 'm-1',
      sessionId: 's-new',
      title: 'Hello',
      projectId: 'proj-1',
      agentConfigId: 'cfg-1',
      baseBranch: 'main'
    }),
    { sessionId: 's-new', created: true }
  )
  assert.deepEqual(
    await cmd.renameSession({ sessionId: 's-1', title: 'Renamed', expectedRevision: 1 }),
    { sessionId: 's-1', title: 'Renamed', revision: 2 }
  )
  assert.deepEqual(
    await cmd.setSessionArchived({ sessionId: 's-1', archived: true, expectedRevision: 2 }),
    { sessionId: 's-1', archived: true, revision: 3 }
  )
  assert.deepEqual(
    await cmd.setSessionPinned({
      sessionId: 's-1',
      pinned: true,
      pinSectionId: 'sec-1',
      expectedRevision: 3
    }),
    { sessionId: 's-1', pinned: true, pinSectionId: 'sec-1', revision: 4 }
  )
  assert.deepEqual(await cmd.deleteSession({ sessionId: 's-1', expectedRevision: 4 }), {
    sessionId: 's-1',
    deleted: true
  })
  assert.deepEqual(
    await cmd.batchSessions({ op: 'archive', sessionIds: ['s-1'], requestId: 'req-1' }),
    { op: 'archive', outcomes: [{ sessionId: 's-1', applied: true }] }
  )
  assert.deepEqual(
    await cmd.createSessionTab({
      parentSessionId: 's-1',
      tabSessionId: 's-tab',
      title: 'Tab',
      agentConfigId: 'cfg-1'
    }),
    { parentSessionId: 's-1', tabSessionId: 's-tab', created: true }
  )
  assert.deepEqual(
    await cmd.createChildSession({
      parentSessionId: 's-1',
      childSessionId: 's-child',
      title: 'Child',
      agentConfigId: 'cfg-1'
    }),
    { parentSessionId: 's-1', childSessionId: 's-child', created: true }
  )
  assert.deepEqual(
    await cmd.changeSettings({
      scope: 'workspace',
      targetId: 't-1',
      expectedVersion: 'v1',
      changes: { theme: 'dark' }
    }),
    { scope: 'workspace', targetId: 't-1', version: 'v2', applied: true }
  )
  assert.deepEqual(
    await cmd.saveSchedule({
      scheduleId: 'sched-1',
      requestId: 'req-s1',
      expectedContentRevision: 4,
      expectedActivationId: 'act-0',
      draft: { enabled: true }
    }),
    { scheduleId: 'sched-1', contentRevision: 5, activationId: 'act-1', saved: true }
  )
  assert.deepEqual(
    await cmd.runSchedule({
      scheduleId: 'sched-1',
      requestId: 'req-r1',
      expectedContentRevision: 5
    }),
    { scheduleId: 'sched-1', runId: 'run-1', accepted: true }
  )
  assert.deepEqual(
    await cmd.configureAutomation({
      sessionId: 's-1',
      optionKey: 'autoApprove',
      value: true,
      expectedRevision: 5
    }),
    { sessionId: 's-1', optionKey: 'autoApprove', revision: 6 }
  )
  assert.deepEqual(await cmd.cancelAutomation({ waitId: 'wait-1', sessionId: 's-1' }), {
    waitId: 'wait-1',
    canceled: true
  })
  assert.deepEqual(
    await cmd.installProvider({
      machineId: 'm-1',
      providerKind: 'claude',
      targetVersion: '2.0.0',
      requestId: 'req-p1'
    }),
    { jobId: 'job-1', stage: 'queued' }
  )
  assert.deepEqual(
    await cmd.probeProvider({ machineId: 'm-1', agentConfigId: 'cfg-1', requestId: 'req-pr1' }),
    { agentConfigId: 'cfg-1', stage: 'ok', version: '1.2.3' }
  )
  assert.deepEqual(
    await cmd.authenticateProvider({
      machineId: 'm-1',
      agentConfigId: 'cfg-1',
      flow: 'oauth',
      requestId: 'req-a1'
    }),
    { attemptId: 'auth-1', stage: 'pending' }
  )
  assert.deepEqual(
    await cmd.createCatalogEntity({ kind: 'mcp', id: 'mcp-1', fields: { name: 'Docs' } }),
    { kind: 'mcp', id: 'mcp-1', version: hex64 }
  )
  assert.deepEqual(
    await cmd.updateCatalogEntity({
      kind: 'role',
      id: 'role-1',
      expectedVersion: hex64,
      fields: { name: 'Reviewer' }
    }),
    { kind: 'role', id: 'role-1', version: hex64 }
  )
  assert.deepEqual(
    await cmd.deleteCatalogEntity({ kind: 'pinSection', id: 'sec-1', expectedVersion: hex64 }),
    { kind: 'pinSection', id: 'sec-1', deleted: true }
  )
  assert.deepEqual(
    await cmd.addProject({
      machineId: 'm-1',
      projectId: 'proj-1',
      displayName: 'App',
      selectionToken: 'tok-1'
    }),
    { projectId: 'proj-1', added: true }
  )
  assert.deepEqual(await cmd.removeProject({ machineId: 'm-1', projectId: 'proj-1' }), {
    projectId: 'proj-1',
    removed: true
  })
  assert.deepEqual(
    await cmd.archiveProject({ machineId: 'm-1', projectId: 'proj-1', archived: true }),
    { projectId: 'proj-1', archived: true }
  )
  assert.deepEqual(
    await cmd.enableProject({ machineId: 'm-1', projectId: 'proj-1', enabled: true }),
    { projectId: 'proj-1', enabled: true }
  )
  assert.deepEqual(await cmd.stopProject({ machineId: 'm-1', projectId: 'proj-1' }), {
    projectId: 'proj-1',
    stopped: true
  })
  assert.deepEqual(
    await cmd.renameAgent({
      machineId: 'm-1',
      agentConfigId: 'cfg-1',
      name: 'Renamed Agent',
      expectedRevision: 6
    }),
    { agentConfigId: 'cfg-1', name: 'Renamed Agent', revision: 7 }
  )
  assert.deepEqual(
    await cmd.deleteAgent({ machineId: 'm-1', agentConfigId: 'cfg-1', expectedRevision: 7 }),
    { agentConfigId: 'cfg-1', deleted: true }
  )
  assert.deepEqual(
    await cmd.selectSessionModel({
      sessionId: 's-1',
      runConfig: { agentConfigId: 'cfg-1', modelId: 'claude-4', modeId: 'code' }
    }),
    { sessionId: 's-1', agentConfigId: 'cfg-1', modelId: 'claude-4', modeId: 'code' }
  )

  const commandCalls = received.filter((r) => r.method !== METHOD_WORKSPACE_ATTACH)
  assert.equal(commandCalls.length, 27)
  for (const call of commandCalls) {
    assert.equal(call.params.workspaceId, 'lw_p3f', `${call.method} must include workspaceId`)
    if (call.method === METHOD_AUTOMATION_CANCEL) {
      assert.equal(call.control, true, 'automation/cancel must use control lane')
    } else {
      assert.equal(call.control, false, `${call.method} must not use control lane`)
    }
  }

  // Exact camelCase wire shape checks.
  assert.deepEqual(received.find((r) => r.method === METHOD_SESSION_CREATE).params, {
    workspaceId: 'lw_p3f',
    machineId: 'm-1',
    sessionId: 's-new',
    title: 'Hello',
    projectId: 'proj-1',
    agentConfigId: 'cfg-1',
    baseBranch: 'main'
  })
  assert.deepEqual(received.find((r) => r.method === METHOD_AUTOMATION_CANCEL).params, {
    workspaceId: 'lw_p3f',
    waitId: 'wait-1',
    sessionId: 's-1'
  })
  assert.deepEqual(received.find((r) => r.method === METHOD_SESSION_BATCH).params, {
    workspaceId: 'lw_p3f',
    op: 'archive',
    sessionIds: ['s-1'],
    requestId: 'req-1'
  })

  // Client-side validation rejects invalid batch / self-parent calls before wire traffic.
  await assert.rejects(
    () => cmd.batchSessions({ op: 'archive', sessionIds: [] }),
    (err) => err instanceof CanonicalClientError && err.code === 'invalidRequest'
  )
  await assert.rejects(
    () => cmd.batchSessions({ op: 'archive', sessionIds: ['s-1', 's-1'] }),
    (err) => err instanceof CanonicalClientError && err.code === 'invalidRequest'
  )
  await assert.rejects(
    () => cmd.createSessionTab({ parentSessionId: 's-1', tabSessionId: 's-1' }),
    (err) => err instanceof CanonicalClientError && err.code === 'invalidRequest'
  )
  await assert.rejects(
    () => cmd.createChildSession({ parentSessionId: 's-1', childSessionId: 's-1' }),
    (err) => err instanceof CanonicalClientError && err.code === 'invalidRequest'
  )

  // Strict response validation rejects malformed results.
  malformedNextMethod = METHOD_SESSION_SET_ARCHIVED
  await assert.rejects(
    () => cmd.setSessionArchived({ sessionId: 's-1', archived: true }),
    (err) => err instanceof CanonicalClientError && err.code === 'invalidRequest'
  )

  // JSON-RPC error mapping via toCanonicalError.
  failNext = { method: METHOD_SESSION_RENAME, code: -32601, message: 'Method not found' }
  await assert.rejects(
    () => cmd.renameSession({ sessionId: 's-1', title: 'X' }),
    (err) => err instanceof CanonicalClientError && err.code === 'unsupported'
  )
  failNext = {
    method: METHOD_SESSION_RENAME,
    code: -32005,
    message: 'Unavailable',
    data: { code: 'unsupported' }
  }
  await assert.rejects(
    () => cmd.renameSession({ sessionId: 's-1', title: 'X' }),
    (err) => err instanceof CanonicalClientError && err.code === 'unsupported'
  )
  failNext = { method: METHOD_SESSION_SET_ARCHIVED, code: -32006, message: 'Unauthorized' }
  await assert.rejects(
    () => cmd.setSessionArchived({ sessionId: 's-1', archived: true }),
    (err) => err instanceof CanonicalClientError && err.code === 'unauthorized'
  )
  failNext = {
    method: METHOD_SESSION_SET_ARCHIVED,
    code: -32004,
    message: 'Conflict',
    data: { code: 'stale' }
  }
  await assert.rejects(
    () => cmd.setSessionArchived({ sessionId: 's-1', archived: true }),
    (err) => err instanceof CanonicalClientError && err.code === 'stale'
  )
  failNext = { method: METHOD_SESSION_RENAME, code: -32001, message: 'Busy' }
  await assert.rejects(
    () => cmd.renameSession({ sessionId: 's-1', title: 'X' }),
    (err) => err instanceof CanonicalClientError && err.code === 'busy'
  )
  failNext = { method: METHOD_SESSION_RENAME, code: -32003, message: 'Timed out' }
  await assert.rejects(
    () => cmd.renameSession({ sessionId: 's-1', title: 'X' }),
    (err) => err instanceof CanonicalClientError && err.code === 'unconfirmed'
  )

  // scope/invalidated fails closed for both in-flight and subsequent commands.
  holdNextMethod = METHOD_SESSION_DELETE
  const inFlightDelete = cmd.deleteSession({ sessionId: 's-1' })
  await holdSeen
  srv.notify(METHOD_SCOPE_INVALIDATED, { scopeId: 44 }, true)
  await assert.rejects(
    () => inFlightDelete,
    (err) => err instanceof CanonicalClientError && err.code === 'unauthorized'
  )
  await assert.rejects(
    () => cmd.setSessionPinned({ sessionId: 's-1', pinned: false }),
    (err) => err instanceof CanonicalClientError && err.code === 'unauthorized'
  )

  srv.assertNoLegacyWireTraffic()
  srv.close()
})

test('createWorkspaceDataTransport probes unsupported view kinds once per client and never caches non-unsupported errors', async () => {
  const srv = setupBridge()
  const wasm = createHarnessWasm()
  let flockCalls = 0
  let catalogCalls = 0
  let catalogShouldFailUnauthorized = true
  srv.setHandler((msg) => {
    if (msg.method === METHOD_WORKSPACE_ATTACH) {
      srv.reply(msg.id, {
        scopeId: 55,
        workspaceId: 'ws_cloud_cache',
        machineId: 'm-1',
        userId: 'u-1',
        capabilities: {
          history: true,
          inputSubmit: true,
          inputReceipt: true,
          turnStop: true,
          pageReplace: true
        }
      })
      return
    }
    if (msg.method === METHOD_WATCH_CLOSE) {
      srv.reply(msg.id, { closed: true })
      return
    }
    if (msg.method === METHOD_VIEW_WATCH) {
      const kind = msg.params?.query?.kind
      if (kind === 'machineFlock') {
        flockCalls += 1
        srv.replyError(msg.id, -32005, 'unsupported', { code: 'unsupported' })
        return
      }
      if (kind === 'interactions') {
        // Unsupported belongs to one session's history backend, not to the view.
        if (msg.params.query.sessionId === 'loro-1') {
          srv.replyError(msg.id, -32005, 'unsupported', { code: 'unsupported' })
        } else {
          srv.reply(msg.id, {
            scopeId: 55,
            page: makeWirePage(1, [], { consistency: 'live' })
          })
        }
        return
      }
      if (kind === 'workspaceCatalog') {
        catalogCalls += 1
        if (catalogShouldFailUnauthorized) {
          catalogShouldFailUnauthorized = false
          srv.replyError(msg.id, -32006, 'unauthorized', { code: 'unauthorized' })
          return
        }
        srv.reply(msg.id, {
          scopeId: 55,
          page: makeWirePage(1, [], { consistency: 'live' })
        })
        return
      }
    }
    srv.reply(msg.id, {})
  })

  const client = createCanonicalWorkspaceClient({
    bridge: srv.bridge,
    wasm,
    workspaceId: 'ws_cloud_cache'
  })
  await client.attach()
  const data = client.createWorkspaceDataTransport()

  const results = await Promise.allSettled([
    data.watchMachineFlock('m-1', ['agentConfig'], () => {}),
    data.watchMachineFlock('m-1', undefined, () => {}),
    data.watchMachineFlock('m-2', ['agentConfig'], () => {})
  ])
  for (const res of results) {
    assert.equal(res.status, 'rejected')
    assert.ok(res.reason instanceof CanonicalClientError)
    assert.equal(res.reason.code, 'unsupported')
  }
  assert.equal(flockCalls, 1)

  await assert.rejects(
    () => client.createWorkspaceDataTransport().watchMachineFlock('m-1', undefined, () => {}),
    (err) => err instanceof CanonicalClientError && err.code === 'unsupported'
  )
  assert.equal(flockCalls, 1)

  await assert.rejects(
    () => data.watchWorkspaceCatalog(() => {}),
    (err) => err instanceof CanonicalClientError && err.code === 'unauthorized'
  )
  assert.equal(catalogCalls, 1)
  const wCat = await data.watchWorkspaceCatalog(() => {})
  assert.equal(catalogCalls, 2)
  await wCat.close()

  await assert.rejects(
    () => data.watchInteractions('loro-1', () => {}),
    (err) => err instanceof CanonicalClientError && err.code === 'unsupported'
  )
  const interactions = await data.watchInteractions('roost-1', () => {})
  await interactions.close()

  srv.close()
})

void test('runWatchRefresh preserves active watch on superseded stale error and emits invalidated on unauthorized', async () => {
  const srv = setupBridge()
  const wasm = createHarnessWasm()
  let watchId = 0
  const refreshMsgs = []
  srv.setHandler((msg) => {
    if (msg.method === METHOD_WORKSPACE_ATTACH) {
      srv.reply(msg.id, {
        scopeId: 77,
        workspaceId: 'ws_refresh_race',
        machineId: 'm-1',
        userId: 'u-1',
        capabilities: {
          history: true,
          inputSubmit: true,
          inputReceipt: true,
          turnStop: true,
          pageReplace: true
        }
      })
      return
    }
    if (msg.method === METHOD_VIEW_WATCH) {
      watchId = msg.id
      srv.reply(msg.id, {
        scopeId: 77,
        push: { frames: 2, bytes: 4096, replace: true },
        page: makeWirePage(1, [{ id: 'm1', text: 'first' }])
      })
      return
    }
    if (msg.method === METHOD_VIEW_READ && msg.params?.watchId === watchId) {
      refreshMsgs.push(msg)
      return
    }
    srv.reply(msg.id, {})
  })

  const events = []
  const client = createCanonicalWorkspaceClient({
    bridge: srv.bridge,
    wasm,
    workspaceId: 'ws_refresh_race'
  })
  await client.attach()
  await client.watch(
    { kind: 'history', workspaceId: 'ws_refresh_race', sessionId: 's1', projection: 'turns' },
    { at: 'tail', rows: 24, bytes: 4096 },
    (ev) => events.push(ev)
  )

  // Fire refresh #1, then supersede it with refresh #2 before #1 rejects stale.
  srv.notify(METHOD_VIEW_CHANGED, { watchId, seq: 1, state: 'dirty' })
  await new Promise((r) => setImmediate(r))
  srv.notify(METHOD_VIEW_CHANGED, { watchId, seq: 2, state: 'dirty' })
  await new Promise((r) => setImmediate(r))
  assert.equal(refreshMsgs.length, 2)

  srv.replyError(refreshMsgs[0].id, -32004, 'stale', { code: 'stale' })
  await new Promise((r) => setImmediate(r))
  assert.equal(
    events.some((e) => e.kind === 'closed' || e.kind === 'invalidated'),
    false,
    'superseded refresh stale error must not close active watch'
  )

  // Refresh #2 still completes cleanly and replaces page.
  srv.reply(refreshMsgs[1].id, {
    scopeId: 77,
    page: makeWirePage(2, [
      { id: 'm1', text: 'first' },
      { id: 'm2', text: 'second' }
    ])
  })
  await new Promise((r) => setImmediate(r))
  assert.equal(
    events.some((e) => e.kind === 'replacePage'),
    true
  )

  // Unauthorized on active refresh must emit `invalidated`, not retryable `closed`.
  srv.notify(METHOD_VIEW_CHANGED, { watchId, seq: 3, state: 'dirty' })
  await new Promise((r) => setImmediate(r))
  assert.equal(refreshMsgs.length, 3)
  srv.replyError(refreshMsgs[2].id, -32006, 'unauthorized', { code: 'unauthorized' })
  await new Promise((r) => setImmediate(r))
  const terminal = events.at(-1)
  assert.equal(terminal?.kind, 'invalidated')
  assert.equal(terminal?.scopeId, 77)

  srv.close()
})
