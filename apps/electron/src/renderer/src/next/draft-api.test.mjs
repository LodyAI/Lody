import assert from 'node:assert/strict'
import test from 'node:test'

import { createDraftController, draftApi } from './draft-api.ts'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createHarness() {
  const requests = []
  const waiters = []
  const storedWaiters = []
  const setValues = []
  const stored = []
  const errors = []

  const controller = createDraftController({
    setValue: (sid, body) => setValues.push([sid, body]),
    onStored: (sid, body) => {
      const item = [sid, body]
      stored.push(item)
      const waiter = storedWaiters.shift()
      waiter?.resolve(item)
    },
    onError: (err) => errors.push(err)
  })

  function nextStored() {
    if (stored.length > 0) return Promise.resolve(stored[stored.length - 1])
    const gate = deferred()
    storedWaiters.push(gate)
    return gate.promise
  }

  function nextRequest(match, from = 0) {
    const existing = requests.slice(from).find(match)
    if (existing) return Promise.resolve(existing)
    const gate = deferred()
    waiters.push({ match, from, gate })
    return gate.promise
  }

  function makeClient(route) {
    return {
      drafts: draftApi((action, data) => {
        const req = { action, data, index: requests.length }
        requests.push(req)
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const w = waiters[i]
          if (req.index >= w.from && w.match(req)) {
            waiters.splice(i, 1)
            w.gate.resolve(req)
          }
        }
        return route(data, req)
      })
    }
  }

  const byOp = (op, sessionId) => (r) => r.data.op === op && r.data.sessionId === sessionId
  const saveCount = (sid) =>
    requests.filter((r) => r.data.op === 'save' && (!sid || r.data.sessionId === sid)).length

  return {
    requests,
    setValues,
    stored,
    errors,
    controller,
    makeClient,
    nextRequest,
    nextStored,
    byOp,
    saveCount
  }
}

void test('draftApi maps load and save to nextDrafts IPC payloads', async () => {
  const seen = []
  const api = draftApi(async (action, data) => {
    seen.push({ action, data })
    return { status: 'ok', revision: 'r1', body: 'hi' }
  })
  await api.load('s-1')
  await api.save('s-1', 'r1', 'hello')
  assert.deepEqual(seen, [
    { action: 'nextDrafts', data: { op: 'load', sessionId: 's-1' } },
    {
      action: 'nextDrafts',
      data: { op: 'save', sessionId: 's-1', expectedRevision: 'r1', body: 'hello' }
    }
  ])
})

void test('switching saves draft and notifies onStored only after confirmation', async () => {
  const h = createHarness()
  const loadA = deferred()
  const saveA = deferred()
  const client = h.makeClient((data) => {
    if (data.op === 'load' && data.sessionId === 'a') return loadA.promise
    if (data.op === 'save' && data.sessionId === 'a') return saveA.promise
    return Promise.resolve({ status: 'ok', revision: '', body: '' })
  })

  h.controller.sync({ client, sessionId: 'a', value: '', pending: false })
  await h.nextRequest(h.byOp('load', 'a'))
  loadA.resolve({ status: 'ok', revision: '', body: '' })
  await loadA.promise

  h.controller.sync({ client, sessionId: 'a', value: 'draft A', pending: false })
  h.controller.sync({ client, sessionId: 'b', value: '', pending: false })

  const saveReq = await h.nextRequest(h.byOp('save', 'a'))
  assert.deepEqual(saveReq.data, {
    op: 'save',
    sessionId: 'a',
    expectedRevision: '',
    body: 'draft A'
  })
  assert.deepEqual(h.stored, [])

  const storedPromise = h.nextStored()
  saveA.resolve({ status: 'saved', revision: 'r1' })
  assert.deepEqual(await storedPromise, ['a', 'draft A'])
})

void test('load never overwrites local edits or triggers blind save on failure', async () => {
  const h = createHarness()
  const loadA = deferred()
  const client = h.makeClient((data) => {
    if (data.op === 'load' && data.sessionId === 'a') return loadA.promise
    if (data.op === 'save' && data.sessionId === 'a') {
      return Promise.resolve({ status: 'saved', revision: 'r3' })
    }
    return Promise.resolve({ status: 'ok', revision: '', body: '' })
  })

  h.controller.sync({ client, sessionId: 'a', value: '', pending: false })
  await h.nextRequest(h.byOp('load', 'a'))
  h.controller.sync({ client, sessionId: 'a', value: 'typed locally', pending: false })
  loadA.resolve({ status: 'ok', revision: 'r2', body: 'remote old' })
  await loadA.promise
  assert.deepEqual(h.setValues, [])

  h.controller.sync({ client, sessionId: 'b', value: '', pending: false })
  const saveReq = await h.nextRequest(h.byOp('save', 'a'))
  assert.deepEqual(saveReq.data, {
    op: 'save',
    sessionId: 'a',
    expectedRevision: 'r2',
    body: 'typed locally'
  })

  // Failed load must not trigger a blind save with empty expectedRevision.
  const h2 = createHarness()
  const failLoad = deferred()
  const c2 = h2.makeClient((data) => {
    if (data.op === 'load' && data.sessionId === 'x') return failLoad.promise
    return Promise.resolve({ status: 'ok', revision: '', body: '' })
  })
  h2.controller.sync({ client: c2, sessionId: 'x', value: '', pending: false })
  await h2.nextRequest(h2.byOp('load', 'x'))
  h2.controller.sync({ client: c2, sessionId: 'x', value: 'keep me', pending: false })
  h2.controller.sync({ client: c2, sessionId: 'y', value: '', pending: false })
  await h2.nextRequest(h2.byOp('load', 'y'))
  failLoad.reject(new Error('offline'))
  await failLoad.promise.catch(() => {})
  assert.equal(h2.saveCount('x'), 0)
  assert.deepEqual(h2.stored, [])
})

void test('late save reply on same session does not drop or clobber newer input', async () => {
  const h = createHarness()
  const loadA = deferred()
  const firstSave = deferred()
  const secondSave = deferred()
  let saves = 0
  const client = h.makeClient((data) => {
    if (data.op === 'load' && data.sessionId === 'a') return loadA.promise
    if (data.op === 'save' && data.sessionId === 'a') {
      saves += 1
      return saves === 1 ? firstSave.promise : secondSave.promise
    }
    return Promise.resolve({ status: 'ok', revision: '', body: '' })
  })

  h.controller.sync({ client, sessionId: 'a', value: '', pending: false })
  await h.nextRequest(h.byOp('load', 'a'))
  loadA.resolve({ status: 'ok', revision: '', body: '' })
  await loadA.promise

  h.controller.sync({ client, sessionId: 'a', value: 'v1', pending: false })
  h.controller.sync({ client, sessionId: 'b', value: '', pending: false })
  const req1 = await h.nextRequest(h.byOp('save', 'a'))
  assert.equal(req1.data.body, 'v1')

  // Return to same session and type v2 before v1 finishes.
  h.controller.sync({ client, sessionId: 'a', value: 'v2', pending: false })
  h.controller.sync({ client, sessionId: 'b', value: '', pending: false })
  assert.equal(h.saveCount('a'), 1)

  firstSave.resolve({ status: 'saved', revision: 'r1' })
  const req2 = await h.nextRequest(h.byOp('save', 'a'), req1.index + 1)
  assert.deepEqual(h.stored, [])
  assert.deepEqual(req2.data, {
    op: 'save',
    sessionId: 'a',
    expectedRevision: 'r1',
    body: 'v2'
  })

  const storedPromise = h.nextStored()
  secondSave.resolve({ status: 'saved', revision: 'r2' })
  assert.deepEqual(await storedPromise, ['a', 'v2'])
})

void test('pending empty state never auto-saves and cleared draft never resurrects', async () => {
  const h = createHarness()
  const loadA = deferred()
  const clearA = deferred()
  const client = h.makeClient((data) => {
    if (data.op === 'load' && data.sessionId === 'a') return loadA.promise
    if (data.op === 'save' && data.sessionId === 'a') return clearA.promise
    return Promise.resolve({ status: 'ok', revision: '', body: '' })
  })

  h.controller.sync({ client, sessionId: 'a', value: 'sending me', pending: false })
  await h.nextRequest(h.byOp('load', 'a'))
  loadA.resolve({ status: 'ok', revision: 'r1', body: 'sending me' })
  await loadA.promise

  h.controller.sync({ client, sessionId: 'a', value: '', pending: true })
  h.controller.sync({ client, sessionId: 'b', value: '', pending: false })
  await h.nextRequest(h.byOp('load', 'b'))
  assert.equal(h.saveCount('a'), 0)

  // Newly typed draft in the same session must not be cleared.
  h.controller.sync({ client, sessionId: 'a', value: 'new draft', pending: false })
  h.controller.clearSent('a', 'sending me')
  assert.equal(h.saveCount('a'), 0)

  // Clearing after user empties composer sends empty body and notifies onStored.
  h.controller.sync({ client, sessionId: 'a', value: '', pending: false })
  h.controller.clearSent('a', 'sending me')
  const clearReq = await h.nextRequest(h.byOp('save', 'a'))
  assert.deepEqual(clearReq.data, {
    op: 'save',
    sessionId: 'a',
    expectedRevision: 'r1',
    body: ''
  })
  const storedPromise = h.nextStored()
  clearA.resolve({ status: 'cleared', revision: 'r2' })
  assert.deepEqual(await storedPromise, ['a', 'sending me'])
  assert.deepEqual(h.setValues, [])

  // Late load overlapping clearSent must not resurrect the old body.
  const h2 = createHarness()
  const lateLoad = deferred()
  const c2 = h2.makeClient((data) => {
    if (data.op === 'load' && data.sessionId === 'a') return lateLoad.promise
    return Promise.resolve({ status: 'cleared', revision: 'r3' })
  })
  h2.controller.sync({ client: c2, sessionId: 'a', value: '', pending: false })
  await h2.nextRequest(h2.byOp('load', 'a'))
  h2.controller.clearSent('a', 'old')
  lateLoad.resolve({ status: 'ok', revision: 'r2', body: 'old' })
  const afterClear = await h2.nextRequest(h2.byOp('save', 'a'))
  assert.deepEqual(afterClear.data, {
    op: 'save',
    sessionId: 'a',
    expectedRevision: 'r2',
    body: ''
  })
  assert.deepEqual(h2.setValues, [])
})

void test('disconnect keeps local draft and empty reconnect load does not overwrite it', async () => {
  const h = createHarness()
  const load1 = deferred()
  const load2 = deferred()
  const c1 = h.makeClient(() => load1.promise)
  const c2 = h.makeClient(() => load2.promise)

  h.controller.sync({ client: c1, sessionId: 'a', value: 'keep local', pending: false })
  await h.nextRequest(h.byOp('load', 'a'))
  load1.resolve({ status: 'ok', revision: 'r1', body: 'server copy' })
  await load1.promise
  assert.deepEqual(h.setValues, [])

  h.controller.sync({ client: null, sessionId: 'a', value: 'keep local', pending: false })
  assert.deepEqual(h.setValues, [])
  assert.deepEqual(h.stored, [])

  h.controller.sync({ client: c2, sessionId: 'a', value: 'keep local', pending: false })
  const req2 = await h.nextRequest(h.byOp('load', 'a'), 1)
  assert.equal(req2.data.sessionId, 'a')
  load2.resolve({ status: 'ok', revision: '', body: '' })
  await load2.promise
  assert.deepEqual(h.setValues, [])
})
