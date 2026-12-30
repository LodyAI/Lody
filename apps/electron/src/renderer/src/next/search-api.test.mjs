import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_BYTE_BUDGET,
  DEFAULT_MAX_WINDOWS,
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_QUERY_BYTES,
  buildSearchPayload,
  mergeUniqueHits,
  splitHighlight,
  validateSearchQuery
} from './search-api.ts'

void test('validateSearchQuery enforces trimmed non-empty, no NUL, and UTF-8 byte cap', () => {
  assert.equal(validateSearchQuery('   '), 'empty')
  assert.equal(validateSearchQuery('ok\0bad'), 'control')
  assert.equal(validateSearchQuery('needle'), null)
  assert.equal(validateSearchQuery('a'.repeat(MAX_SEARCH_QUERY_BYTES)), null)
  assert.equal(validateSearchQuery('a'.repeat(MAX_SEARCH_QUERY_BYTES + 1)), 'too_long')
  // 86 Chinese characters = 258 UTF-8 bytes > 256.
  assert.equal(validateSearchQuery('字'.repeat(86)), 'too_long')
  assert.equal(validateSearchQuery('字'.repeat(85)), null)
})

void test('buildSearchPayload trims query and omits empty cursor', () => {
  assert.deepEqual(buildSearchPayload({ sessionId: 's1', query: '  hello  ' }), {
    sessionId: 's1',
    query: 'hello',
    reverse: true,
    limit: DEFAULT_SEARCH_LIMIT,
    maxWindows: DEFAULT_MAX_WINDOWS,
    byteBudget: DEFAULT_BYTE_BUDGET
  })
  assert.deepEqual(
    buildSearchPayload({ sessionId: 's1', query: 'hello', reverse: false, cursor: 's1:abc' }),
    {
      sessionId: 's1',
      query: 'hello',
      reverse: false,
      limit: DEFAULT_SEARCH_LIMIT,
      maxWindows: DEFAULT_MAX_WINDOWS,
      byteBudget: DEFAULT_BYTE_BUDGET,
      cursor: 's1:abc'
    }
  )
})

void test('splitHighlight slices UTF-8 byte offsets accurately across ASCII, CJK, and emoji', () => {
  const snippet = '前🎉Needle后'
  const bytes = Buffer.from(snippet, 'utf8')
  const start = bytes.indexOf(Buffer.from('Needle', 'utf8'))
  const end = start + Buffer.byteLength('Needle', 'utf8')
  assert.deepEqual(splitHighlight({ snippet, matchStart: start, matchEnd: end }), {
    before: '前🎉',
    match: 'Needle',
    after: '后'
  })

  assert.deepEqual(splitHighlight({ snippet, matchStart: 5, matchEnd: 2 }), {
    before: snippet,
    match: '',
    after: ''
  })
  assert.deepEqual(splitHighlight({ snippet, matchStart: 0, matchEnd: bytes.byteLength + 10 }), {
    before: snippet,
    match: '',
    after: ''
  })
})

void test('mergeUniqueHits deduplicates overlapping pages without dropping legacy siblings', () => {
  const h1 = {
    messageId: 'cmp-1',
    role: 'user',
    turnId: 'cmp-1',
    anchorKey: 'k1',
    version: 1,
    snippet: 'query one',
    matchStart: 0,
    matchEnd: 5
  }
  const h2 = { ...h1, messageId: 'assistant:cmp-1', role: 'assistant', snippet: 'query two' }
  const h3 = { ...h1, messageId: 'u-2', anchorKey: 'k2', snippet: 'query three' }

  const merged = mergeUniqueHits([h1, h2], [h2, h3])
  assert.deepEqual(
    merged.map((h) => h.messageId),
    ['cmp-1', 'assistant:cmp-1', 'u-2']
  )
})
