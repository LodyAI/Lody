import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_BADGE_COUNT,
  MAX_BADGE_REVISION,
  NEXT_BADGE_INVOKE_CHANNEL,
  WATCH_CLOSE_RETRY_DELAYS_MS,
  closeWatchWithRetry,
  observeWindowBadge,
  parseBadgePage
} from './notifications.ts'

function badgePage(unread, waiting, revision, overrides = {}) {
  return {
    items: [
      {
        id: 'badge',
        body: '',
        version: revision,
        detail: { kind: 'badge', unread, waiting }
      }
    ],
    revision,
    before: null,
    after: null,
    coverage: 'complete',
    ...overrides
  }
}

test('parseBadgePage enforces single badge row with empty body and bounded counts', () => {
  assert.deepEqual(parseBadgePage(badgePage(3, 1, 1)), { unread: 3, waiting: 1, revision: 1 })
  assert.deepEqual(parseBadgePage(badgePage(3, 1, MAX_BADGE_REVISION)), {
    unread: 3,
    waiting: 1,
    revision: MAX_BADGE_REVISION
  })
  assert.equal(parseBadgePage(badgePage(3, 1, 0)), null)
  assert.equal(parseBadgePage(badgePage(3, 1, -1)), null)
  assert.equal(parseBadgePage(badgePage(3, 1, MAX_BADGE_REVISION + 1)), null)
  assert.equal(parseBadgePage(badgePage(3, 1, 1.5)), null)
  assert.equal(parseBadgePage(badgePage(3, 1, '1')), null)
  assert.equal(parseBadgePage(badgePage(MAX_BADGE_COUNT + 1, 0, 1)), null)
  assert.equal(parseBadgePage(badgePage(0, MAX_BADGE_COUNT + 1, 1)), null)
  assert.equal(parseBadgePage(badgePage(3, 1, 7, { items: [] })), null)
  assert.equal(
    parseBadgePage(
      badgePage(3, 1, 7, {
        items: [
          { id: 'other', body: '', version: 1, detail: { kind: 'badge', unread: 1, waiting: 0 } }
        ]
      })
    ),
    null
  )
  assert.equal(
    parseBadgePage(
      badgePage(3, 1, 7, {
        items: [
          {
            id: 'badge',
            body: 'leak',
            version: 1,
            detail: { kind: 'badge', unread: 1, waiting: 0 }
          }
        ]
      })
    ),
    null
  )
  assert.equal(parseBadgePage(badgePage(-1, 0, 7)), null)
  assert.equal(
    parseBadgePage(
      badgePage(1, 0, 7, {
        items: [{ id: 'badge', body: '', version: 1, detail: { kind: 'unavailable' } }]
      })
    ),
    null
  )
})

test('observeWindowBadge accepts reopens and u32 wraparound, dedupes counts, and clears on error or release', async () => {
  const calls = []
  let onPageCb = null
  let onErrorCb = null
  let unsubscribed = false
  let seenQuery = null
  let seenRows = null

  const client = {
    watch(query, rows, onPage, onError) {
      seenQuery = query
      seenRows = rows
      onPageCb = onPage
      onErrorCb = onError
      return () => {
        unsubscribed = true
      }
    }
  }

  const dispose = observeWindowBadge(client, 'ws-local', {
    invoke: async (channel, payload) => {
      calls.push({ channel, payload })
      return { ok: true }
    }
  })

  assert.deepEqual(seenQuery, { kind: 'badge', workspaceId: 'ws-local' })
  assert.equal(seenRows, 1)
  assert.deepEqual(calls, [
    { channel: NEXT_BADGE_INVOKE_CHANNEL, payload: { unread: 0, waiting: 0 } }
  ])

  onPageCb(badgePage(2, 1, 5))
  assert.deepEqual(calls.at(-1), {
    channel: NEXT_BADGE_INVOKE_CHANNEL,
    payload: { unread: 2, waiting: 1 }
  })

  // Unchanged payload is deduplicated regardless of revision.
  onPageCb(badgePage(2, 1, 6))
  onPageCb(badgePage(2, 1, 1))
  assert.equal(calls.length, 2)

  // u32::MAX -> 1 wraparound is accepted without waiting for an error reset.
  onPageCb(badgePage(4, 0, MAX_BADGE_REVISION))
  assert.deepEqual(calls.at(-1), {
    channel: NEXT_BADGE_INVOKE_CHANNEL,
    payload: { unread: 4, waiting: 0 }
  })
  onPageCb(badgePage(1, 2, 1))
  assert.deepEqual(calls.at(-1), {
    channel: NEXT_BADGE_INVOKE_CHANNEL,
    payload: { unread: 1, waiting: 2 }
  })

  // In-place reopen that resets revision back to 1 is accepted.
  onPageCb(badgePage(1, 2, 10))
  assert.equal(calls.length, 4)
  onPageCb(badgePage(3, 0, 1))
  assert.deepEqual(calls.at(-1), {
    channel: NEXT_BADGE_INVOKE_CHANNEL,
    payload: { unread: 3, waiting: 0 }
  })

  // Error resets badge back to zero and allows a subsequent fresh snapshot.
  onErrorCb(new Error('disconnected'))
  assert.deepEqual(calls.at(-1), {
    channel: NEXT_BADGE_INVOKE_CHANNEL,
    payload: { unread: 0, waiting: 0 }
  })
  onPageCb(badgePage(1, 0, 1))
  assert.deepEqual(calls.at(-1), {
    channel: NEXT_BADGE_INVOKE_CHANNEL,
    payload: { unread: 1, waiting: 0 }
  })

  // Out-of-range revision and malformed page clear badge defensively.
  onPageCb(badgePage(5, 0, 0))
  assert.deepEqual(calls.at(-1), {
    channel: NEXT_BADGE_INVOKE_CHANNEL,
    payload: { unread: 0, waiting: 0 }
  })
  onPageCb(badgePage(4, 0, 3))
  assert.deepEqual(calls.at(-1), {
    channel: NEXT_BADGE_INVOKE_CHANNEL,
    payload: { unread: 4, waiting: 0 }
  })
  onPageCb(badgePage(4, 0, MAX_BADGE_REVISION + 1))
  assert.deepEqual(calls.at(-1), {
    channel: NEXT_BADGE_INVOKE_CHANNEL,
    payload: { unread: 0, waiting: 0 }
  })
  onPageCb(badgePage(4, 0, 4))
  onPageCb({ items: [], revision: 2 })
  assert.deepEqual(calls.at(-1), {
    channel: NEXT_BADGE_INVOKE_CHANNEL,
    payload: { unread: 0, waiting: 0 }
  })

  // Dispose unsubscribes, resets to zero, and rejects late replies from the old handle.
  onPageCb(badgePage(4, 0, 5))
  dispose()
  assert.equal(unsubscribed, true)
  assert.deepEqual(calls.at(-1), {
    channel: NEXT_BADGE_INVOKE_CHANNEL,
    payload: { unread: 0, waiting: 0 }
  })
  const countAfterDispose = calls.length
  onPageCb(badgePage(8, 2, 10))
  onErrorCb(new Error('late error'))
  assert.equal(calls.length, countAfterDispose)
})

test('observeWindowBadge fails closed when app.setWindowBadge is blocked by preload', async () => {
  let rejectCount = 0
  const dispose = observeWindowBadge(
    {
      watch(_query, _rows, onPage) {
        onPage(badgePage(3, 0, 1))
        return () => {}
      }
    },
    'ws-local',
    {
      invoke: async () => {
        rejectCount += 1
        throw new Error('Blocked IPC invoke: app.setWindowBadge')
      }
    }
  )
  await Promise.resolve()
  dispose()
  assert.ok(rejectCount >= 1)
})

test('closeWatchWithRetry compensates busy/unconfirmed up to 2 retries and honors abort', async () => {
  const run = async (errors, opts = {}) => {
    const delays = []
    const fatals = []
    const exhausted = []
    const ac = new AbortController()
    let sends = 0
    await closeWatchWithRetry(
      () => {
        const next = errors[sends++]
        if (opts.abortInFlight) ac.abort()
        return next ? Promise.reject(next) : Promise.resolve(null)
      },
      ac.signal,
      opts.isPortClosed ?? (() => false),
      (e) => fatals.push(e),
      (code, attempts) => exhausted.push({ code, attempts }),
      (ms, signal) => {
        delays.push(ms)
        if (opts.abortOnSleep) ac.abort()
        return signal.aborted ? Promise.reject(new Error('aborted')) : Promise.resolve()
      }
    )
    return { sends, delays, fatals, exhausted }
  }
  const portErr = new Error('busy')
  const authErr = new Error('unauthorized')
  assert.deepEqual(await run([new Error('busy'), new Error('unconfirmed')]), {
    sends: 3,
    delays: [...WATCH_CLOSE_RETRY_DELAYS_MS],
    fatals: [],
    exhausted: []
  })
  assert.deepEqual(await run([new Error('busy'), new Error('busy'), new Error('unconfirmed')]), {
    sends: 3,
    delays: [...WATCH_CLOSE_RETRY_DELAYS_MS],
    fatals: [],
    exhausted: [{ code: 'unconfirmed', attempts: 3 }]
  })
  assert.deepEqual(await run([new Error('busy')], { abortOnSleep: true }), {
    sends: 1,
    delays: [100],
    fatals: [],
    exhausted: []
  })
  assert.deepEqual(await run([new Error('unconfirmed')], { abortInFlight: true }), {
    sends: 1,
    delays: [],
    fatals: [],
    exhausted: []
  })
  for (const code of ['closed', 'stale']) {
    assert.deepEqual(await run([new Error(code)]), {
      sends: 1,
      delays: [],
      fatals: [],
      exhausted: []
    })
  }
  assert.deepEqual(await run([portErr], { isPortClosed: () => true }), {
    sends: 1,
    delays: [],
    fatals: [portErr],
    exhausted: []
  })
  assert.deepEqual(await run([authErr]), {
    sends: 1,
    delays: [],
    fatals: [authErr],
    exhausted: []
  })
})
