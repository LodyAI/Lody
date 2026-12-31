import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_QUOTES,
  MAX_QUOTE_ID_BYTES,
  MAX_QUOTE_TOTAL_BYTES,
  addQuote,
  omitRecordKey,
  removeQuote,
  restoreSessionContent,
  sanitizeQuotesForWire,
  setSessionContent,
  validateQuotes
} from './quotes.ts'

void test('validateQuotes enforces count, id, uniqueness, non-empty text, and UTF-8 byte ceiling', () => {
  assert.equal(validateQuotes([]), null)
  assert.equal(validateQuotes([{ id: '  ', text: 'hi' }]), 'empty_id')
  assert.equal(
    validateQuotes([{ id: 'a'.repeat(MAX_QUOTE_ID_BYTES + 1), text: 'hi' }]),
    'id_too_long'
  )
  assert.equal(
    validateQuotes([
      { id: 'm1', text: 'a' },
      { id: 'm1', text: 'b' }
    ]),
    'duplicate_id'
  )
  assert.equal(validateQuotes([{ id: 'm1', text: '   ' }]), 'empty_text')
  assert.equal(
    validateQuotes(Array.from({ length: MAX_QUOTES + 1 }, (_, i) => ({ id: `m${i}`, text: 'x' }))),
    'too_many'
  )
  // CJK characters are 3 UTF-8 bytes each.
  const tooHeavy = '字'.repeat(Math.floor(MAX_QUOTE_TOTAL_BYTES / 3) + 1)
  assert.equal(validateQuotes([{ id: 'm1', text: tooHeavy }]), 'total_too_large')
})

void test('addQuote, removeQuote, and sanitizeQuotesForWire omit empty arrays on the wire', () => {
  const first = addQuote([], { id: ' m1 ', text: ' hello ' })
  assert.equal(first.ok, true)
  assert.deepEqual(first.quotes, [{ id: 'm1', text: 'hello' }])

  const dup = addQuote(first.quotes, { id: 'm1', text: 'again' })
  assert.deepEqual(dup, { ok: false, error: 'duplicate_id' })

  assert.deepEqual(removeQuote(first.quotes, 'm1'), [])
  assert.equal(sanitizeQuotesForWire([]), undefined)
  assert.equal(sanitizeQuotesForWire(undefined), undefined)
  assert.deepEqual(sanitizeQuotesForWire(first.quotes), [{ id: 'm1', text: 'hello' }])
})

void test('two-session send, remove, and late failure restore preserve new content without empty keys or bleed', () => {
  let drafts = { s1: 'old draft', s2: 's2 draft' }
  let quotesRef = {
    s1: [{ id: 'm1', text: 'old quote' }],
    s2: [{ id: 'm2', text: 's2 quote' }]
  }
  const updateQuotes = (fn) => {
    const next = fn(quotesRef)
    if (next !== quotesRef) quotesRef = next
  }

  // Send s1: clears s1 draft and quotes synchronously without affecting s2.
  const s1SentDraft = drafts.s1
  const s1SentQuotes = sanitizeQuotesForWire(quotesRef.s1)
  drafts = omitRecordKey(drafts, 's1')
  updateQuotes((prev) => omitRecordKey(prev, 's1'))
  assert.equal('s1' in drafts, false)
  assert.equal('s1' in quotesRef, false)
  assert.deepEqual(quotesRef, { s2: [{ id: 'm2', text: 's2 quote' }] })

  // Same-frame quote + draft replacement on s1, and remove last quote on s2.
  const s2SentDraft = drafts.s2
  const s2SentQuotes = sanitizeQuotesForWire(quotesRef.s2)
  drafts = omitRecordKey(drafts, 's2')
  updateQuotes((prev) => setSessionContent(prev, 's2', removeQuote(prev.s2 ?? [], 'm2')))
  assert.equal('s2' in quotesRef, false)

  const newQuote = addQuote(quotesRef.s1 ?? [], { id: 'm-new', text: 'fresh quote' })
  assert.equal(newQuote.ok, true)
  drafts = setSessionContent(drafts, 's1', 'new draft')
  updateQuotes((prev) => setSessionContent(prev, 's1', newQuote.quotes))

  // Late failure for s1 keeps newer draft/quote; late failure for s2 restores s2 only.
  drafts = restoreSessionContent(drafts, 's1', s1SentDraft)
  updateQuotes((prev) => restoreSessionContent(prev, 's1', s1SentQuotes))
  drafts = restoreSessionContent(drafts, 's2', s2SentDraft)
  updateQuotes((prev) => restoreSessionContent(prev, 's2', s2SentQuotes))

  assert.deepEqual(drafts, { s1: 'new draft', s2: 's2 draft' })
  assert.deepEqual(quotesRef, {
    s1: [{ id: 'm-new', text: 'fresh quote' }],
    s2: [{ id: 'm2', text: 's2 quote' }]
  })

  // Clearing drafts and quotes deletes keys rather than leaving '' / [].
  drafts = setSessionContent(drafts, 's1', '')
  updateQuotes((prev) => setSessionContent(prev, 's1', []))
  assert.equal('s1' in drafts, false)
  assert.equal('s1' in quotesRef, false)
})
