import assert from 'node:assert/strict'
import test from 'node:test'
import {
  terminalInput,
  clampTerminalSize,
  filterPollBatch,
  TERMINAL_INPUT_MAX_BYTES,
  terminalApi
} from './terminal-api.ts'

void test('clampTerminalSize enforces contract bounds and defaults', () => {
  assert.deepEqual(clampTerminalSize(0, -5), { cols: 1, rows: 1 })
  assert.deepEqual(clampTerminalSize(999, 500), { cols: 500, rows: 200 })
  assert.deepEqual(clampTerminalSize(Number.NaN, 24.9), { cols: 80, rows: 24 })
})

void test('large pastes keep scalar order and stop at the first unconfirmed input', async () => {
  const chunks = []
  const input = terminalInput(async (text) => {
    chunks.push(text)
  }, assert.fail)
  const paste = 'a'.repeat(Math.floor(TERMINAL_INPUT_MAX_BYTES / 3) - 1) + '🦊字'.repeat(2000)
  await input.push(paste)
  assert.equal(chunks.join(''), paste)
  for (const chunk of chunks) {
    assert.ok(new TextEncoder().encode(chunk).length <= TERMINAL_INPUT_MAX_BYTES)
    assert.ok(chunk.isWellFormed())
  }

  const written = []
  const failures = []
  const broken = terminalInput(
    async (text) => {
      if (written.length) throw new Error('unconfirmed')
      written.push(text)
    },
    (error) => failures.push(error.message)
  )
  const first = broken.push(paste)
  const next = broken.push('\r')
  await Promise.all([first, next])
  assert.deepEqual(written, [chunks[0]])
  assert.deepEqual(failures, ['unconfirmed'])
})

void test('detaching discards queued keystrokes without replaying them on a new terminal', async () => {
  const written = []
  const input = terminalInput(async (text) => {
    written.push(text)
  }, assert.fail)
  const queued = input.push('secret-input\r')
  input.stop()
  await queued
  assert.deepEqual(written, [])
})

void test('a new attachment waits for old output and detach even after a failed poll', async () => {
  const poll = Promise.withResolvers()
  const started = Promise.withResolvers()
  let bound = 'old'
  const api = terminalApi(async (_action, data) => {
    if (data.op === 'poll') {
      started.resolve()
      return poll.promise
    }
    if (data.op === 'detach') {
      assert.equal(bound, 'old')
      bound = null
      return { ok: true }
    }
    assert.equal(bound, null)
    bound = data.terminalId
    return { terminalId: bound }
  })
  const oldPoll = api.poll()
  await started.promise
  const detached = api.detach('session', 'old')
  const next = api.attach('session', 'new')
  poll.reject(new Error('closed'))
  await assert.rejects(oldPoll, /closed/)
  await detached
  assert.equal((await next).terminalId, 'new')
  assert.equal(bound, 'new')
})

void test('filterPollBatch isolates bound terminal and flags truncation/exit', () => {
  const result = filterPollBatch(
    {
      events: [
        { type: 'data', terminalId: 'other', data: 'leak' },
        { type: 'data', terminalId: 't1', data: 'hi', replay: true },
        { type: 'title', terminalId: 't1', title: 'bash' },
        { type: 'exit', terminalId: 't1', exitCode: 0 }
      ],
      truncated: true,
      dropped: 3
    },
    't1'
  )
  assert.deepEqual(result.data, [{ data: 'hi', replay: true }])
  assert.equal(result.title, 'bash')
  assert.deepEqual(result.exit, { exitCode: 0 })
  assert.equal(result.needsReattach, true)
})

void test('terminalApi routes typed requests only to nextTerminal', async () => {
  const calls = []
  const api = terminalApi(async (action, data) => {
    calls.push([action, data])
    return { ok: true }
  })
  await api.list('s1')
  await api.resize('s1', 't1', 900, 0)
  await api.poll(99_999)
  assert.deepEqual(calls, [
    ['nextTerminal', { op: 'list', sessionId: 's1' }],
    ['nextTerminal', { op: 'resize', sessionId: 's1', terminalId: 't1', cols: 500, rows: 1 }],
    ['nextTerminal', { op: 'poll', timeoutMs: 5000 }]
  ])
})
