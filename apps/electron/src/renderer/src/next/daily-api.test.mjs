import assert from 'node:assert/strict'
import test from 'node:test'
import { canSave, createDailyStore, shiftDay } from './daily-api.ts'

const day = '2024-02-28'
const row = (text, fields = {}) => ({
  anchor: 'row',
  text,
  depth: 0,
  editable: true,
  truncated: false,
  todo: null,
  collapsed: false,
  hasChildren: false,
  ...fields
})
const page = (version, items = [], fields = {}) => ({
  version,
  items,
  next: null,
  writable: true,
  registered: !!items.length,
  operationId: 'ticket-' + version,
  appliedOperationIds: [],
  ...fields
})
function connection(doc, userId = 'owner') {
  const revoke = new AbortController()
  return {
    userId,
    revoked: revoke.signal,
    revoke: () => revoke.abort(),
    machineId: 'local',
    workspaceId: 'personal',
    async doc(request) {
      if (request.op === 'open') return { handle: request.date }
      if (request.op === 'close') return null
      return doc(request)
    }
  }
}
async function bind(store, client, date = day) {
  let snapshot
  const view = store(client, date, (state) => {
    snapshot = state
  })
  view.setVisible(false)
  await view.open()
  return { view, state: () => snapshot }
}

void test('replacing a changed row needs a new ticket, explicit review and the latest UTF-16 range', async () => {
  const original = 'A🦊'
  const other = 'Concurrent note 🦊'
  const local = 'My text'
  let current = page('v1', [row(original)])
  const writes = []
  const client = connection((request) => {
    if (request.op === 'read') return current
    writes.push(request)
    if (request.version === 'v1') {
      current = page('v2', [row(other)])
      return { state: 'conflict', operationId: request.operationId, anchor: 'row' }
    }
    current = page('v3', [row(local)], { appliedOperationIds: [request.operationId] })
    return { state: 'saved', operationId: request.operationId, anchor: 'row' }
  })
  const { view, state } = await bind(createDailyStore(), client)
  view.edit('row')
  view.text(local)
  await view.save()
  assert.equal(state().draft.phase, 'conflict')
  assert.equal(state().draft.change.text, local)
  assert.equal(state().page.items[0].text, other)
  assert.equal(canSave(state()), false)
  await view.save()
  assert.equal(state().draft.phase, 'conflict')
  view.rebase()
  await view.save()
  assert.equal(state().saved, true)
  assert.equal(state().draft, null)
  assert.deepEqual(
    writes.map(({ operationId, change }) => [operationId, change]),
    [
      [
        'ticket-v1',
        { kind: 'replace', anchor: 'row', start: 0, end: original.length, text: local }
      ],
      ['ticket-v2', { kind: 'replace', anchor: 'row', start: 0, end: other.length, text: local }]
    ]
  )
  view.close()
})

void test('a saved reply and identical text do not clear an unproven append, even across reconnect', async () => {
  const store = createDailyStore()
  const edits = []
  let result = page('empty')
  let requested = []
  const transport = (request) => {
    if (request.op === 'read') {
      requested = request.operationIds ?? []
      return result
    }
    edits.push(request)
    result = page('similar', [row('Same')], { appliedOperationIds: ['other-ticket'] })
    return { operationId: request.operationId, state: 'saved', anchor: 'row' }
  }
  const a = await bind(store, connection(transport))
  assert.equal(a.state().page.registered, false)
  a.view.text('Same')
  await a.view.save()
  assert.equal(a.state().draft.phase, 'checking')
  assert.equal(a.state().saved, false)
  a.view.close()
  const b = await bind(store, connection(transport))
  assert.deepEqual(requested, ['ticket-empty'])
  await b.view.save()
  b.view.cancel()
  assert.equal(b.state().draft.change.text, 'Same')
  result = page('both', [row('Same'), row('Same', { anchor: 'two' })], {
    appliedOperationIds: ['ticket-empty'],
    registered: false
  })
  await b.view.refresh()
  assert.equal(b.state().page.items.length, 2)
  assert.equal(b.state().draft, null)
  assert.equal(b.state().saved, true)
  assert.equal(b.state().page.registered, false)
  assert.equal(edits.length, 1)
  b.view.close()
})

void test('an interrupted edit is only queried for its original owner and day, never resent', async () => {
  const edit = Promise.withResolvers()
  const started = Promise.withResolvers()
  const store = createDailyStore()
  const client = connection((request) => {
    if (request.op === 'read') return page('old')
    started.resolve()
    return edit.promise
  })
  const a = await bind(store, client)
  a.view.text('Unconfirmed')
  const pending = a.view.save()
  await started.promise
  a.view.close()
  const reads = []
  const again = connection((request) => {
    reads.push([request.op, request.handle, request.operationIds])
    return page('new')
  })
  const leap = shiftDay(day, 1)
  assert.equal(leap, '2024-02-29')
  const b = await bind(store, again, leap)
  assert.equal(b.state().draft, null)
  b.view.close()
  const c = await bind(store, again)
  edit.resolve({ state: 'conflict', operationId: 'ticket-old', anchor: null })
  await pending
  assert.equal(c.state().draft.phase, 'checking')
  assert.deepEqual(reads, [
    ['read', leap, undefined],
    ['read', day, ['ticket-old']]
  ])
  again.revoke()
  assert.equal(c.state().problem, 'denied')
  assert.equal(c.state().page, null)
  assert.equal(c.state().draft, null)
  const d = await bind(
    store,
    connection(() => page('reopened'))
  )
  assert.equal(d.state().draft, null)
  d.view.close()
})

void test('live refresh preserves input and never overlaps waits on the same handle', async () => {
  const waiting = Promise.withResolvers()
  const conflict = Promise.withResolvers()
  let version = 'base'
  let pendingWait = false
  let overlap = false
  const client = connection((request) => {
    if (request.op === 'read') return page(version, [row(version)])
    if (pendingWait) overlap = true
    pendingWait = true
    return waiting.promise.finally(() => {
      pendingWait = false
    })
  })
  const view = createDailyStore()(client, day, (state) => {
    if (state.draft?.phase === 'conflict') {
      view.setVisible(false)
      conflict.resolve(state)
    }
  })
  await view.open()
  view.edit('row')
  view.text('In progress')
  await view.refresh()
  version = 'another'
  waiting.resolve({ changed: true })
  const state = await conflict.promise
  assert.equal(overlap, false)
  assert.equal(state.draft.change.text, 'In progress')
  assert.equal(state.page.items[0].text, 'another')
  view.close()
})

void test('opaque next cursors are version-bound and a vanished anchor never retargets another row', async () => {
  const first = page(
    'v1',
    [row('rich', { editable: false }), row('long', { anchor: 'long', truncated: true })],
    { next: 'opaque' }
  )
  let current = first
  const writes = []
  const client = connection((request) => {
    if (request.op === 'edit') writes.push(request)
    if (request.after) {
      assert.deepEqual(request, {
        op: 'read',
        handle: day,
        limit: 20,
        after: 'opaque',
        version: 'v1'
      })
      return page('v1', [row('last', { anchor: 'last' })])
    }
    if (request.anchor === 'last') throw Error('stale')
    return current
  })
  const { view, state } = await bind(createDailyStore(), client)
  view.edit('row')
  await view.todo('long', 'done')
  assert.equal(state().draft, null)
  await view.next()
  assert.equal(state().page.items[0].text, 'last')
  view.edit('last')
  view.text('Local edit')
  current = page('v2', [row('Someone else', { anchor: 'other' })])
  await view.refresh()
  view.rebase()
  await view.save()
  assert.equal(state().problem, 'moved')
  assert.equal(state().draft.phase, 'conflict')
  assert.equal(state().draft.change.anchor, 'last')
  assert.equal(state().draft.change.text, 'Local edit')
  assert.equal(state().page.items[0].text, 'Someone else')
  view.cancel()
  for (const fields of [{ writable: false }, { operationId: null }]) {
    current = page('v3', [row('Readonly')], fields)
    await view.refresh()
    view.edit('row')
    view.text('Cannot change')
    await view.todo('row', 'todo')
    assert.equal(state().draft, null)
  }
  assert.deepEqual(writes, [])
  view.close()
})

void test('invalid UTF-8 drafts keep the ticket, but a lost edit response only allows verification', async () => {
  const writes = []
  let query
  const client = connection((request) => {
    if (request.op === 'read') {
      query = request.operationIds
      return page('v1')
    }
    writes.push(request)
    throw Error('reply lost')
  })
  const { view, state } = await bind(createDailyStore(), client)
  for (const text of ['字'.repeat(1366), 'broken\ud800']) {
    view.text(text)
    await view.save()
    assert.equal(state().problem, 'length')
    assert.equal(state().draft.change.text, text)
  }
  view.text('Valid')
  await view.save()
  assert.equal(state().saved, false)
  assert.equal(state().draft.phase, 'checking')
  assert.deepEqual(query, ['ticket-v1'])
  await view.save()
  assert.deepEqual(
    writes.map((write) => write.change),
    [{ kind: 'append', text: 'Valid' }]
  )
  view.close()
})

void test('a row displaced by another window can be reviewed by anchor before saving', async () => {
  let displaced = false
  const client = connection((request) => {
    if (!displaced) return page('v1', [row('Before')])
    if (request.anchor === 'row') return page('v2', [row('Other change')])
    return page('v2', [row('Inserted', { anchor: 'inserted' })], { next: 'next' })
  })
  const { view, state } = await bind(createDailyStore(), client)
  view.edit('row')
  view.text('Local')
  displaced = true
  await view.refresh()
  view.rebase()
  assert.equal(state().draft.phase, 'conflict')
  await view.locate()
  assert.equal(state().page.items[0].text, 'Other change')
  assert.equal(state().draft.change.text, 'Local')
  assert.equal(canSave(state()), false)
  view.rebase()
  assert.equal(canSave(state()), true)
  assert.equal(state().draft.change.end, 'Other change'.length)
  view.close()
})

void test('a different owner cannot recover or query an unknown to-do operation', async () => {
  const store = createDailyStore()
  const client = connection((request) => {
    if (request.op === 'read') return page('v1', [row('Task', { todo: 'todo' })])
    return { operationId: request.operationId, state: 'unknown', anchor: 'row' }
  })
  const a = await bind(store, client)
  await a.view.todo('row', 'done')
  assert.equal(a.state().draft.phase, 'checking')
  assert.equal(a.state().draft.change.state, 'done')
  a.view.close()
  const queries = []
  const other = connection((request) => {
    queries.push(request)
    return page('v1')
  }, 'another')
  const b = await bind(store, other)
  assert.deepEqual(queries, [{ op: 'read', handle: day, limit: 20 }])
  assert.equal(b.state().draft, null)
  b.view.close()
  const c = await bind(store, client)
  assert.equal(c.state().draft, null)
  c.view.close()
})

void test('a handle arriving after its day is closed is released before opening another day', async () => {
  const ready = Promise.withResolvers()
  const started = Promise.withResolvers()
  const events = []
  const store = createDailyStore()
  const client = connection(() => null)
  client.doc = async (request) => {
    events.push([request.op, request.handle ?? request.date])
    if (request.op === 'open') {
      if (request.date !== day) return { handle: 'new' }
      started.resolve()
      return ready.promise
    }
    if (request.op === 'read') return page('v1', [row('New day')])
    return null
  }
  const oldUpdates = []
  const old = store(client, day, (state) => oldUpdates.push(state))
  const opening = old.open()
  await started.promise
  old.close()
  const leap = shiftDay(day, 1)
  const next = bind(store, client, leap)
  ready.resolve({ handle: 'old' })
  await opening
  const { view, state } = await next
  assert.deepEqual(oldUpdates, [])
  assert.deepEqual(events, [
    ['open', day],
    ['close', 'old'],
    ['open', leap],
    ['read', 'new']
  ])
  assert.equal(state().page.items[0].text, 'New day')
  view.close()
})

function fakeScheduler() {
  let nextId = 1
  const pending = new Map()
  const delays = []
  let cleared = 0
  return {
    scheduler: {
      setTimeout(callback, ms) {
        const id = nextId++
        delays.push(ms)
        pending.set(id, callback)
        return id
      },
      clearTimeout(id) {
        if (pending.delete(id)) cleared += 1
      }
    },
    delays,
    pendingCount: () => pending.size,
    clearedCount: () => cleared,
    runNext() {
      const first = pending.entries().next()
      if (first.done) return false
      const [id, callback] = first.value
      pending.delete(id)
      callback()
      return true
    }
  }
}

async function flush() {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve()
  }
}

void test('wait retries only explicit busy errors with bounded backoff and cancels on hide, close, or deny', async () => {
  const clock = fakeScheduler()
  let version = 'v1'
  let waitBehavior = () => Promise.reject(Error('busy'))
  let waitCalls = 0
  const client = connection((request) => {
    if (request.op === 'read') return page(version, [row(version)])
    waitCalls += 1
    return waitBehavior()
  })
  let latest
  const view = createDailyStore({ scheduler: clock.scheduler })(client, day, (state) => {
    latest = state
  })
  await view.open()
  await flush()
  assert.equal(waitCalls, 1)
  assert.equal(latest.problem, null)
  assert.deepEqual(clock.delays, [250])

  // Recovery on next wait resets the bounded retry budget.
  let recovered = false
  const holdWait = Promise.withResolvers()
  waitBehavior = () => {
    if (!recovered) {
      recovered = true
      return Promise.resolve({ changed: true })
    }
    return holdWait.promise
  }
  version = 'v2'
  assert.equal(clock.runNext(), true)
  await flush()
  assert.equal(latest.page.version, 'v2')
  assert.equal(latest.problem, null)

  // Four consecutive busy errors schedule 250, 1000, 2000 then stop at watch error.
  clock.delays.length = 0
  waitBehavior = () => Promise.reject(Error('busy'))
  holdWait.resolve({ changed: false })
  await flush()
  for (let i = 0; i < 3; i += 1) {
    assert.equal(latest.problem, null)
    assert.equal(clock.runNext(), true)
    await flush()
  }
  assert.deepEqual(clock.delays, [250, 1000, 2000])
  assert.equal(latest.problem, 'watch')
  assert.equal(clock.pendingCount(), 0)

  // Non-busy wait failure fails directly to manual recovery without scheduling retry.
  clock.delays.length = 0
  waitBehavior = () => Promise.reject(Error('unconfirmed'))
  await view.refresh()
  await flush()
  assert.equal(latest.problem, 'watch')
  assert.deepEqual(clock.delays, [])

  // Hiding cancels a pending busy retry immediately.
  waitBehavior = () => Promise.reject(Error('busy'))
  await view.refresh()
  await flush()
  assert.equal(clock.pendingCount(), 1)
  const clearedBeforeHide = clock.clearedCount()
  view.setVisible(false)
  assert.equal(clock.pendingCount(), 0)
  assert.equal(clock.clearedCount(), clearedBeforeHide + 1)

  // Closing cancels a pending busy retry immediately.
  view.setVisible(true)
  await flush()
  assert.equal(clock.pendingCount(), 1)
  const clearedBeforeClose = clock.clearedCount()
  view.close()
  assert.equal(clock.pendingCount(), 0)
  assert.equal(clock.clearedCount(), clearedBeforeClose + 1)

  // Revocation cancels a pending busy retry immediately.
  const clock2 = fakeScheduler()
  const revokable = connection((request) => {
    if (request.op === 'read') return page('v1')
    return Promise.reject(Error('busy'))
  })
  let revokedState
  const v2 = createDailyStore({ scheduler: clock2.scheduler })(revokable, day, (state) => {
    revokedState = state
  })
  await v2.open()
  await flush()
  assert.equal(clock2.pendingCount(), 1)
  revokable.revoke()
  assert.equal(clock2.pendingCount(), 0)
  assert.equal(revokedState.problem, 'denied')
})

void test('append started during an in-flight read rebinds to settled version without false conflict', async () => {
  const inflight = Promise.withResolvers()
  let readCount = 0
  let current = page('v1', [row('Existing')])
  const writes = []
  const client = connection((request) => {
    if (request.op === 'read') {
      readCount += 1
      if (readCount === 2) return inflight.promise
      return current
    }
    writes.push(request)
    current = page('v4', [...current.items, row(request.change.text, { anchor: 'added' })], {
      appliedOperationIds: [request.operationId]
    })
    return { state: 'saved', operationId: request.operationId, anchor: 'added' }
  })
  const { view, state } = await bind(createDailyStore(), client)

  // Start refresh (v2 in flight), then begin typing an append against the old v1 page.
  const refreshing = view.refresh()
  assert.equal(state().busy, 'read')
  view.text('New note')
  assert.equal(state().draft.version, 'v1')

  // When v2 arrives, the append rebinds cleanly without conflict or overwriting v2 rows.
  current = page('v2', [row('Existing'), row('Other window', { anchor: 'other' })])
  inflight.resolve(current)
  await refreshing
  assert.equal(state().draft.phase, 'draft')
  assert.equal(state().draft.version, 'v2')
  assert.equal(state().page.items[1].text, 'Other window')
  assert.equal(canSave(state()), true)

  // Once settled, a subsequent external change still triggers explicit conflict review.
  current = page('v3', [
    row('Existing'),
    row('Other window', { anchor: 'other' }),
    row('Later change', { anchor: 'later' })
  ])
  await view.refresh()
  assert.equal(state().draft.phase, 'conflict')
  assert.equal(canSave(state()), false)
  view.rebase()
  await view.save()
  assert.equal(state().saved, true)
  assert.deepEqual(
    writes.map(({ operationId, change }) => [operationId, change]),
    [['ticket-v3', { kind: 'append', text: 'New note' }]]
  )
  view.close()
})
