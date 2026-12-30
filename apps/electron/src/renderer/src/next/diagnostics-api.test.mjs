import assert from 'node:assert/strict'
import test from 'node:test'
import { fetchDiagnosticsSummary, parseDiagnosticsSummary } from './diagnostics-api.ts'

void test('diagnostics rejects unsafe event names, invalid times and inconsistent counts', () => {
  const event = { atMs: 1700000000000, category: 'rpc', code: 'slow_rpc' }
  const expected = {
    op: 'summary',
    activeWindows: 2,
    recentCount: 3,
    truncated: true,
    events: [event]
  }
  const value = { ...expected, connId: 'private', events: [{ ...event, summary: 'secret' }] }
  assert.deepEqual(parseDiagnosticsSummary(value, 1), expected)
  for (const invalid of [
    { activeWindows: -1 },
    { recentCount: 0 },
    { truncated: false },
    { events: [event, event] },
    { events: [{ ...event, atMs: Number.MAX_SAFE_INTEGER }] },
    { events: [{ ...event, code: 'client.execute.private' }] },
    { events: [{ ...event, category: 'secret' }] },
    { events: [{ ...event, category: 'transport' }] }
  ]) {
    assert.equal(parseDiagnosticsSummary({ ...expected, ...invalid }, 1), null)
  }
})

void test('fetchDiagnosticsSummary calls nextDiagnostics with exact bounded request', async () => {
  const calls = []
  const summary = await fetchDiagnosticsSummary(async (action, data) => {
    calls.push([action, data])
    return {
      op: 'summary',
      activeWindows: 1,
      recentCount: 1,
      truncated: false,
      events: [{ atMs: 1000, category: 'handshake', code: 'connection_ready' }]
    }
  }, Number.NaN)
  assert.deepEqual(calls, [['nextDiagnostics', { op: 'summary', limit: 15 }]])
  assert.equal(summary.activeWindows, 1)
  assert.equal(summary.events.length, 1)

  await assert.rejects(() => fetchDiagnosticsSummary(async () => ({ invalid: true }), 15))
})
