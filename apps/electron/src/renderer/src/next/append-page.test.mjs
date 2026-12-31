import assert from 'node:assert/strict'
import test from 'node:test'
import { applyPageAppend, hasStableWatchProgress, utf8ByteLength } from './append-page.ts'

const encoder = new TextEncoder()

function basePage() {
  return {
    revision: 10,
    before: 'cursor-older',
    after: null,
    coverage: 'complete',
    items: [
      { id: 'm1', version: 1, body: '你好', detail: { kind: 'message', role: 'assistant' } },
      { id: 'm2', version: 2, body: '🚀', detail: { kind: 'message', role: 'assistant' } }
    ]
  }
}

void test('utf8ByteLength matches TextEncoder across ASCII, CJK, emoji, and lone surrogates', () => {
  for (const sample of ['', 'abc', 'café', '你好', '🚀', 'a\uD800b', 'a\uDC00b', '你好🚀!']) {
    assert.equal(utf8ByteLength(sample), encoder.encode(sample).byteLength)
  }
})

void test('applyPageAppend applies multibyte UTF-8 deltas and reuses untouched rows', () => {
  const initial = basePage()
  const step1 = applyPageAppend(initial, {
    base: 10,
    revision: 12,
    info: { before: 'cursor-older', after: null, coverage: 'partial' },
    rows: [
      { id: 'm1', version: 11, offset: 6, text: '世界' },
      { id: 'm2', version: 12, offset: 4, text: '!' }
    ]
  })
  assert.equal(step1.revision, 12)
  assert.equal(step1.coverage, 'partial')
  assert.equal(step1.items[0].body, '你好世界')
  assert.equal(step1.items[0].version, 11)
  assert.deepEqual(step1.items[0].detail, { kind: 'message', role: 'assistant' })
  assert.equal(step1.items[1].body, '🚀!')
  assert.equal(step1.items[1].version, 12)
  assert.equal(initial.items[0].body, '你好')

  const step2 = applyPageAppend(step1, {
    base: 12,
    // Revision tokens are opaque. The base, not numeric order, links changes.
    revision: 9,
    info: { before: 'cursor-older', after: null, coverage: 'complete' },
    rows: [{ id: 'm1', version: 13, offset: 12, text: '。' }]
  })
  assert.equal(step2.revision, 9)
  assert.equal(step2.items[0].body, '你好世界。')
  assert.equal(step2.items[1], step1.items[1])
})

void test('applyPageAppend rejects mismatched base, revision, offset, version, and row IDs', () => {
  const initial = basePage()
  const info = { before: 'cursor-older', after: null, coverage: 'complete' }
  for (const bad of [
    { base: 9, revision: 11, info, rows: [{ id: 'm1', version: 11, offset: 6, text: 'x' }] },
    { base: 11, revision: 12, info, rows: [{ id: 'm1', version: 12, offset: 6, text: 'x' }] },
    { base: 10, revision: 10, info, rows: [{ id: 'm1', version: 11, offset: 6, text: 'x' }] },
    // UTF-16 code unit length (2) instead of UTF-8 byte offset (6 / 4).
    { base: 10, revision: 11, info, rows: [{ id: 'm1', version: 11, offset: 2, text: 'x' }] },
    { base: 10, revision: 11, info, rows: [{ id: 'm2', version: 11, offset: 2, text: 'x' }] },
    // Unchanged row version.
    { base: 10, revision: 11, info, rows: [{ id: 'm1', version: 1, offset: 6, text: 'x' }] },
    // Unknown / empty / duplicate row IDs and empty rows.
    { base: 10, revision: 11, info, rows: [{ id: 'missing', version: 11, offset: 0, text: 'x' }] },
    { base: 10, revision: 11, info, rows: [{ id: '', version: 11, offset: 0, text: 'x' }] },
    {
      base: 10,
      revision: 11,
      info,
      rows: [
        { id: 'm1', version: 11, offset: 6, text: 'a' },
        { id: 'm1', version: 12, offset: 7, text: 'b' }
      ]
    },
    { base: 10, revision: 11, info, rows: [] }
  ]) {
    assert.throws(() => applyPageAppend(initial, bad), /^Error: gap$/)
  }

  assert.throws(
    () =>
      applyPageAppend(undefined, {
        base: 10,
        revision: 11,
        info,
        rows: [{ id: 'm1', version: 11, offset: 6, text: 'x' }]
      }),
    /^Error: gap$/
  )
})

void test('hasStableWatchProgress resets retries only on confirmed revision advance', () => {
  // Initial open (no prior revision) must never reset retry budget.
  assert.equal(hasStableWatchProgress(undefined, 10, true), false)
  assert.equal(hasStableWatchProgress(undefined, 10, false), false)
  // Unconfirmed frames (missing or failed view/ack / refresh) must never reset.
  assert.equal(hasStableWatchProgress(10, 11, false), false)
  assert.equal(hasStableWatchProgress(10, undefined, true), false)
  // Same-revision refresh/replace is not incremental progress.
  assert.equal(hasStableWatchProgress(10, 10, true), false)
  // Confirmed opaque revision advance resets retry budget.
  assert.equal(hasStableWatchProgress(10, 11, true), true)
  assert.equal(hasStableWatchProgress(12, 9, true), true)
})
