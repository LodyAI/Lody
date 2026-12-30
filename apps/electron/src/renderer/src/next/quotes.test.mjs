import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_QUOTES,
  MAX_QUOTE_ID_BYTES,
  MAX_QUOTE_TOTAL_BYTES,
  addQuote,
  removeQuote,
  sanitizeQuotesForWire,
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
