import assert from 'node:assert/strict'
import test from 'node:test'
import { NEXT_SESSION_TARGET_CHANNEL, subscribeSessionTarget } from './session-target.ts'

function withWindow(ipc, fn) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: ipc === undefined ? {} : { ipc }
  })
  try {
    return fn()
  } finally {
    if (previous) {
      Object.defineProperty(globalThis, 'window', previous)
    } else {
      delete globalThis.window
    }
  }
}

test('subscribeSessionTarget accepts matching or null workspaceId with valid sessionId', () => {
  const ws = 'lw_local_1'
  let listener = null
  let unsubscribed = 0
  let channel = null
  const seen = []

  withWindow(
    {
      on(ch, cb) {
        channel = ch
        listener = cb
        return () => {
          unsubscribed += 1
        }
      }
    },
    () => {
      const stop = subscribeSessionTarget(ws, (id) => seen.push(id))
      assert.equal(channel, NEXT_SESSION_TARGET_CHANNEL)
      assert.equal(typeof listener, 'function')

      listener({ workspaceId: null, sessionId: 'sess_1-A' })
      listener({ workspaceId: ws, sessionId: 'a'.repeat(128) })
      const nullProto = Object.create(null)
      nullProto.workspaceId = ws
      nullProto.sessionId = 'sess_2'
      listener(nullProto)

      assert.deepEqual(seen, ['sess_1-A', 'a'.repeat(128), 'sess_2'])

      stop()
      // Idempotent unsubscribe and late delivery after detach must be ignored.
      stop()
      assert.equal(unsubscribed, 1)
      listener({ workspaceId: ws, sessionId: 'late_after_stop' })
      listener({ workspaceId: null, sessionId: 'late_null_ws' })
      assert.deepEqual(seen, ['sess_1-A', 'a'.repeat(128), 'sess_2'])
    }
  )
})

test('subscribeSessionTarget rejects mismatched workspace, bad IDs, unknown fields, and bad shapes', () => {
  const ws = 'lw_local_1'
  let listener = null
  const seen = []

  withWindow(
    {
      on(_ch, cb) {
        listener = cb
        return () => {}
      }
    },
    () => {
      const stop = subscribeSessionTarget(ws, (id) => seen.push(id))

      const invalid = [
        null,
        undefined,
        'sess_1',
        [{ workspaceId: ws, sessionId: 'sess_1' }],
        Object.assign(new Date(), { workspaceId: ws, sessionId: 'sess_1' }),
        { workspaceId: ws },
        { sessionId: 'sess_1' },
        { workspaceId: ws, sessionId: 'sess_1', extra: true },
        { workspaceId: ws, sessionId: 'sess_1', [Symbol('s')]: 1 },
        { workspaceId: 'lw_other', sessionId: 'sess_1' },
        { workspaceId: 'cloud_1', sessionId: 'sess_1' },
        { workspaceId: '', sessionId: 'sess_1' },
        { workspaceId: undefined, sessionId: 'sess_1' },
        { workspaceId: ws, sessionId: '' },
        { workspaceId: ws, sessionId: 'a'.repeat(129) },
        { workspaceId: ws, sessionId: 'bad/id' },
        { workspaceId: ws, sessionId: 'bad id' },
        { workspaceId: ws, sessionId: '中文' },
        { workspaceId: ws, sessionId: 123 }
      ]
      for (const payload of invalid) {
        listener(payload)
      }
      assert.deepEqual(seen, [])
      stop()
    }
  )
})

test('subscribeSessionTarget refuses non-lw_ workspace IDs and fails closed on missing or blocked IPC', () => {
  let calls = 0
  withWindow(
    {
      on() {
        calls += 1
        return () => {}
      }
    },
    () => {
      for (const badWs of ['', 'cloud_1', 'local', 'lw_', 'lw_bad/id', `lw_${'a'.repeat(126)}`]) {
        const stop = subscribeSessionTarget(badWs, () => {
          throw new Error('must not fire')
        })
        stop()
      }
      assert.equal(calls, 0)
    }
  )

  withWindow(undefined, () => {
    const stop = subscribeSessionTarget('lw_local_1', () => {})
    stop()
  })

  withWindow(
    {
      on() {
        throw new Error('Blocked IPC on: app.nextSessionTarget')
      }
    },
    () => {
      const stop = subscribeSessionTarget('lw_local_1', () => {})
      stop()
    }
  )
})

test('subscribeSessionTarget handles re-entrant unsubscribe during delivery and synchronous initial delivery', () => {
  let stopped = 0
  let listener = null
  const seen = []
  let stop = null

  withWindow(
    {
      on(_ch, cb) {
        listener = cb
        cb({ workspaceId: 'lw_local_1', sessionId: 'sync_0' })
        return () => {
          stopped += 1
        }
      }
    },
    () => {
      stop = subscribeSessionTarget('lw_local_1', (id) => {
        seen.push(id)
        if (id === 'async_1') stop?.()
      })
      listener({ workspaceId: 'lw_local_1', sessionId: 'async_1' })
      listener({ workspaceId: 'lw_local_1', sessionId: 'async_2' })
      stop?.()
    }
  )

  assert.deepEqual(seen, ['sync_0', 'async_1'])
  assert.equal(stopped, 1)
})
