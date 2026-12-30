import assert from 'node:assert/strict'
import test from 'node:test'
import { NextRuntimeLifecycle } from './next-runtime-lifecycle.ts'

function createFakeTimers() {
  let now = 0
  let nextId = 1
  const tasks = new Map()
  return {
    timers: {
      setTimeout(fn, ms) {
        const id = nextId++
        tasks.set(id, { fn, at: now + ms })
        return { id }
      },
      clearTimeout(handle) {
        tasks.delete(handle.id)
      }
    },
    advance(ms) {
      const target = now + ms
      while (true) {
        let earliestId = null
        let earliestAt = Infinity
        for (const [id, entry] of tasks) {
          if (entry.at <= target && entry.at < earliestAt) {
            earliestAt = entry.at
            earliestId = id
          }
        }
        if (earliestId === null) break
        now = earliestAt
        const entry = tasks.get(earliestId)
        tasks.delete(earliestId)
        entry.fn()
      }
      now = target
    },
    pendingCount() {
      return tasks.size
    }
  }
}

function createDeferredTransport() {
  const calls = []
  return {
    calls,
    transport: {
      request(method, params, options) {
        return new Promise((resolve, reject) => {
          calls.push({ method, params, options, resolve, reject })
        })
      }
    }
  }
}

test('rejects non-managed or stale instances without invoking transport', async () => {
  const clock = createFakeTimers()
  const mock = createDeferredTransport()
  const unmanaged = new NextRuntimeLifecycle({
    binding: { instanceId: 'inst-1', epoch: 1, managed: false },
    transport: mock.transport,
    timers: clock.timers
  })
  assert.deepEqual(await unmanaged.suspend(1000), {
    ok: false,
    confirmed: false,
    reason: 'not_managed',
    state: 'running'
  })
  assert.equal(mock.calls.length, 0)

  let currentEpoch = 1
  const bound = new NextRuntimeLifecycle({
    binding: { instanceId: 'inst-1', epoch: 1, managed: true },
    transport: mock.transport,
    timers: clock.timers,
    isBindingCurrent: (b) => b.epoch === currentEpoch
  })
  const p = bound.suspend(2000)
  currentEpoch = 2
  mock.calls[0].resolve({
    instanceId: 'inst-1',
    connectionEpoch: 1,
    seq: 1,
    suspended: true,
    documentLockReleased: true,
    encryptedLockReleased: true
  })
  assert.deepEqual(await p, {
    ok: false,
    confirmed: false,
    reason: 'stale_instance',
    state: 'unknown'
  })
  assert.deepEqual(await bound.networkChanged(false), {
    ok: false,
    confirmed: false,
    reason: 'stale_instance',
    state: 'unknown'
  })
  assert.equal(mock.calls.length, 1)
})

test('coalesces network jitter with strictly increasing version and skips redundant state', async () => {
  const clock = createFakeTimers()
  const mock = createDeferredTransport()
  const lc = new NextRuntimeLifecycle({
    binding: { instanceId: 'inst-net', epoch: 3, managed: true },
    transport: mock.transport,
    timers: clock.timers,
    networkDebounceMs: 100
  })

  const p1 = lc.networkChanged(false)
  const p2 = lc.networkChanged(true)
  const p3 = lc.networkChanged(false)
  assert.equal(mock.calls.length, 0)
  clock.advance(100)
  assert.equal(mock.calls.length, 1)
  assert.deepEqual(mock.calls[0].params, {
    instanceId: 'inst-net',
    connectionEpoch: 3,
    version: 1,
    online: false
  })

  // A new flip while version 1 is in flight queues one latest flush.
  const p4 = lc.networkChanged(true)
  mock.calls[0].resolve({
    instanceId: 'inst-net',
    connectionEpoch: 3,
    version: 1,
    accepted: true
  })
  const [r1, r2, r3] = await Promise.all([p1, p2, p3])
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  assert.equal(r3.ok, true)

  clock.advance(100)
  assert.equal(mock.calls.length, 2)
  assert.deepEqual(mock.calls[1].params, {
    instanceId: 'inst-net',
    connectionEpoch: 3,
    version: 2,
    online: true
  })
  mock.calls[1].resolve({
    instanceId: 'inst-net',
    connectionEpoch: 3,
    version: 2,
    accepted: true
  })
  assert.equal((await p4).ok, true)

  // Redundant same online state does not send another RPC.
  const p5 = lc.networkChanged(true)
  clock.advance(100)
  const r5 = await p5
  assert.deepEqual(r5, {
    ok: true,
    confirmed: true,
    value: {
      instanceId: 'inst-net',
      connectionEpoch: 3,
      version: 2,
      online: true,
      skipped: true
    }
  })
  assert.equal(mock.calls.length, 2)
})

test('suspend requires both lock release flags and never reports timeout as success', async () => {
  const clock = createFakeTimers()
  const mock = createDeferredTransport()
  const lc = new NextRuntimeLifecycle({
    binding: { instanceId: 'inst-s', epoch: 1, managed: true },
    transport: mock.transport,
    timers: clock.timers
  })

  // Missing encryptedLockReleased stays unconfirmed.
  const p1 = lc.suspend(500)
  mock.calls[0].resolve({
    instanceId: 'inst-s',
    connectionEpoch: 1,
    seq: 1,
    suspended: true,
    documentLockReleased: true,
    encryptedLockReleased: false
  })
  assert.deepEqual(await p1, {
    ok: false,
    confirmed: false,
    reason: 'unconfirmed',
    state: 'unknown'
  })

  // An unconfirmed pause must be reconciled before the next sleep.
  assert.equal((await lc.suspend(300)).reason, 'busy')
  const undo = lc.resume()
  assert.equal(lc.resume(), undo)
  mock.calls[1].resolve({ ...mock.calls[1].params, alreadyRunning: true })
  assert.equal((await undo).value.alreadyRunning, true)
  assert.equal(lc.state, 'running')

  const timedOut = lc.suspend(300)
  clock.advance(300)
  assert.equal(mock.calls[2].options.signal.aborted, true)
  assert.deepEqual(await timedOut, {
    ok: false,
    confirmed: false,
    reason: 'timeout',
    state: 'unknown'
  })

  const incomplete = lc.resume()
  mock.calls[3].resolve({
    ...mock.calls[3].params,
    resumed: true,
    identityVerified: true,
    permissionsVerified: true
  })
  assert.equal((await incomplete).reason, 'unconfirmed')
  assert.equal(lc.state, 'unknown')
  const retry = lc.resume()
  mock.calls[4].resolve({
    ...mock.calls[4].params,
    resumed: true,
    identityVerified: true,
    permissionsVerified: true,
    observationsVerified: true
  })
  assert.equal((await retry).ok, true)

  const queued = lc.suspend(1000, 200)
  const cancelled = await lc.resume()
  assert.equal((await queued).reason, 'cancelled')
  assert.equal(cancelled.value.cancelledPendingSuspend, true)
  assert.equal(mock.calls.length, 5)

  const paused = lc.suspend(1000)
  mock.calls[5].resolve({
    ...mock.calls[5].params,
    suspended: true,
    documentLockReleased: true,
    encryptedLockReleased: true
  })
  assert.equal((await paused).ok, true)
  assert.equal(lc.state, 'suspended')
})

test('resume aborts in-flight suspend and still sends runtime/resume once', async () => {
  const clock = createFakeTimers()
  const mock = createDeferredTransport()
  const lc = new NextRuntimeLifecycle({
    binding: { instanceId: 'inst-r', epoch: 1, managed: true },
    transport: mock.transport,
    timers: clock.timers
  })

  const s = lc.suspend(2000)
  const r = lc.resume()
  assert.equal(mock.calls[0].options.signal.aborted, true)
  assert.equal(mock.calls[1].method, 'runtime/resume')
  mock.calls[1].resolve({
    instanceId: 'inst-r',
    connectionEpoch: 1,
    seq: 2,
    resumed: true,
    identityVerified: true,
    permissionsVerified: true,
    observationsVerified: true
  })
  assert.equal((await s).reason, 'cancelled')
  assert.equal((await r).ok, true)
  assert.equal(lc.state, 'running')
})

test('trimMemory validates pendingWritesPreserved and coalesces bursts', async () => {
  const clock = createFakeTimers()
  const mock = createDeferredTransport()
  const lc = new NextRuntimeLifecycle({
    binding: { instanceId: 'inst-t', epoch: 1, managed: true },
    transport: mock.transport,
    timers: clock.timers
  })

  const t1 = lc.trimMemory({ targetBytes: 1024, maxRooms: 4 })
  const t2 = lc.trimMemory({ targetBytes: 512, maxRooms: 2 })
  const t3 = lc.trimMemory({ targetBytes: 256, maxRooms: 1 })
  assert.equal(mock.calls.length, 1)
  assert.equal((await t2).reason, 'cancelled')

  mock.calls[0].resolve({
    instanceId: 'inst-t',
    connectionEpoch: 1,
    seq: 1,
    trimmedRooms: 2,
    trimmedBytes: 512,
    pendingWritesPreserved: false
  })
  assert.equal((await t1).reason, 'unconfirmed')
  assert.equal(mock.calls.length, 2)
  assert.deepEqual(mock.calls[1].params, {
    instanceId: 'inst-t',
    connectionEpoch: 1,
    seq: 2,
    targetBytes: 256,
    maxRooms: 1
  })
  mock.calls[1].resolve({
    instanceId: 'inst-t',
    connectionEpoch: 1,
    seq: 2,
    trimmedRooms: 1,
    trimmedBytes: 256,
    pendingWritesPreserved: true
  })
  assert.deepEqual(await t3, {
    ok: true,
    confirmed: true,
    value: {
      instanceId: 'inst-t',
      connectionEpoch: 1,
      seq: 2,
      trimmedRooms: 1,
      trimmedBytes: 256,
      pendingWritesPreserved: true
    }
  })
})

test('dispose aborts in-flight calls, clears timers, and ignores late replies', async () => {
  const clock = createFakeTimers()
  const mock = createDeferredTransport()
  const lc = new NextRuntimeLifecycle({
    binding: { instanceId: 'inst-d', epoch: 1, managed: true },
    transport: mock.transport,
    timers: clock.timers
  })

  const net = lc.networkChanged(false)
  const trim = lc.trimMemory({ targetBytes: 1024 })
  lc.dispose()
  assert.equal(clock.pendingCount(), 0)
  assert.equal(mock.calls[0].options.signal.aborted, true)
  assert.equal((await net).reason, 'disposed')
  assert.equal((await trim).reason, 'disposed')
  assert.equal((await lc.resume()).reason, 'disposed')
  mock.calls[0].resolve({
    instanceId: 'inst-d',
    connectionEpoch: 1,
    seq: 1,
    trimmedRooms: 1,
    trimmedBytes: 10,
    pendingWritesPreserved: true
  })
  assert.equal(lc.state, 'disposed')
})

test('rejects responses with mismatched or missing connectionEpoch as unconfirmed', async () => {
  const clock = createFakeTimers()
  const mock = createDeferredTransport()
  const lc = new NextRuntimeLifecycle({
    binding: { instanceId: 'inst-e', epoch: 4, managed: true },
    transport: mock.transport,
    timers: clock.timers,
    networkDebounceMs: 50
  })

  const net = lc.networkChanged(false)
  clock.advance(50)
  mock.calls[0].resolve({ instanceId: 'inst-e', connectionEpoch: 3, version: 1, accepted: true })
  assert.deepEqual(await net, {
    ok: false,
    confirmed: false,
    reason: 'unconfirmed',
    state: 'running'
  })

  const susp = lc.suspend(500)
  mock.calls[1].resolve({
    instanceId: 'inst-e',
    seq: 1,
    suspended: true,
    documentLockReleased: true,
    encryptedLockReleased: true
  })
  assert.deepEqual(await susp, {
    ok: false,
    confirmed: false,
    reason: 'unconfirmed',
    state: 'unknown'
  })
})

test('rejects epoch 0, maps JSON-RPC error codes without message matching, and supports forced resume', async () => {
  const clock = createFakeTimers()
  const mock = createDeferredTransport()

  assert.throws(
    () =>
      new NextRuntimeLifecycle({
        binding: { instanceId: 'inst-zero', epoch: 0, managed: true },
        transport: mock.transport,
        timers: clock.timers
      })
  )

  const lc = new NextRuntimeLifecycle({
    binding: { instanceId: 'inst-code', epoch: 2, managed: true },
    transport: mock.transport,
    timers: clock.timers
  })

  const s1 = lc.suspend(1000)
  mock.calls[0].reject(Object.assign(new Error('totally unrelated text'), { code: -32004 }))
  assert.deepEqual(await s1, {
    ok: false,
    confirmed: false,
    reason: 'busy',
    state: 'unknown',
    rpcCode: -32004
  })

  const t1 = lc.trimMemory({ maxRooms: 1 })
  mock.calls[1].reject(Object.assign(new Error('opaque'), { code: -32005 }))
  assert.deepEqual(await t1, {
    ok: false,
    confirmed: false,
    reason: 'unconfirmed',
    state: 'unknown',
    rpcCode: -32005
  })

  const t2 = lc.trimMemory({ maxRooms: 1 })
  mock.calls[2].reject(Object.assign(new Error('opaque'), { code: -32003 }))
  assert.deepEqual(await t2, {
    ok: false,
    confirmed: false,
    reason: 'timeout',
    state: 'unknown',
    rpcCode: -32003
  })

  // Freshly constructed controller in 'running' still sends runtime/resume when forced.
  const fresh = new NextRuntimeLifecycle({
    binding: { instanceId: 'inst-code', epoch: 3, managed: true },
    transport: mock.transport,
    timers: clock.timers
  })
  const forced = fresh.resume({ force: true })
  assert.equal(mock.calls[3].method, 'runtime/resume')
  assert.deepEqual(mock.calls[3].params, {
    instanceId: 'inst-code',
    connectionEpoch: 3,
    seq: 1
  })
  mock.calls[3].resolve({
    instanceId: 'inst-code',
    connectionEpoch: 3,
    seq: 1,
    resumed: true,
    identityVerified: true,
    permissionsVerified: true,
    observationsVerified: true
  })
  assert.equal((await forced).ok, true)
  assert.equal(fresh.state, 'running')
})
