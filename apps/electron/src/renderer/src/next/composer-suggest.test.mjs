import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SUGGEST_MAX_QUERY_BYTES,
  SUGGEST_MAX_RESULTS,
  applyFileMentionSelection,
  fileMentionQueryKey,
  filterSafeSearchPaths,
  findFileMentionTrigger,
  hasFilesSearchCapability,
  isSafeRelativeFilePath,
  isSameFileMentionTrigger,
  shouldDisableSuggestForError
} from './composer-suggest.ts'

void test('findFileMentionTrigger requires boundary and ignores emails, slash, and namespaced syntax', () => {
  assert.deepEqual(findFileMentionTrigger('@', 1), { start: 0, end: 1, query: '' })
  assert.deepEqual(findFileMentionTrigger('see @src/app.ts', 15), {
    start: 4,
    end: 15,
    query: 'src/app.ts'
  })
  assert.deepEqual(findFileMentionTrigger('line1\n@foo', 10), {
    start: 6,
    end: 10,
    query: 'foo'
  })

  assert.equal(findFileMentionTrigger('user@example.com', 16), null)
  assert.equal(findFileMentionTrigger('/shortcut', 9), null)
  assert.equal(findFileMentionTrigger('@role:lead', 10), null)
  assert.equal(findFileMentionTrigger('@/etc/passwd', 12), null)
  assert.equal(findFileMentionTrigger('@~/secret', 9), null)
  assert.equal(findFileMentionTrigger('@foo bar', 8), null)
  assert.equal(findFileMentionTrigger(`@${'a'.repeat(SUGGEST_MAX_QUERY_BYTES + 1)}`, 200), null)
})

void test('isSafeRelativeFilePath and filterSafeSearchPaths block absolute/traversal paths and cap results', () => {
  assert.equal(isSafeRelativeFilePath('src/index.ts'), true)
  assert.equal(isSafeRelativeFilePath('README.md'), true)
  for (const bad of [
    '',
    '/etc/passwd',
    '~/secret',
    'C:\\Users\\a.txt',
    'C:/Users/a.txt',
    '../outside.ts',
    'a/../b.ts',
    'a/./b.ts',
    'a//b.ts',
    'a\\b.ts',
    'src/a.ts\n',
    ' src/a.ts'
  ]) {
    assert.equal(isSafeRelativeFilePath(bad), false, `expected unsafe: ${bad}`)
  }

  const entries = [
    { error: 'item_too_large', itemId: 'big' },
    { path: '/abs/secret.ts', score: 9 },
    { path: '../escape.ts', score: 8 },
    { path: 'src/a.ts', score: 7 },
    { path: 'src/a.ts', score: 6 },
    ...Array.from({ length: 20 }, (_, i) => ({ path: `src/f-${i}.ts`, score: 1 }))
  ]
  const filtered = filterSafeSearchPaths(entries)
  assert.equal(filtered.length, SUGGEST_MAX_RESULTS)
  assert.equal(filtered[0], 'src/a.ts')
  assert.equal(new Set(filtered).size, filtered.length)
})

void test('applyFileMentionSelection replaces active span cleanly without duplicating spaces', () => {
  const res1 = applyFileMentionSelection('check @sr', { start: 6, end: 9, query: 'sr' }, 'src/a.ts')
  assert.deepEqual(res1, { value: 'check @src/a.ts ', caret: 16 })

  const res2 = applyFileMentionSelection(
    'check @sr next',
    { start: 6, end: 9, query: 'sr' },
    'src/a.ts'
  )
  assert.deepEqual(res2, { value: 'check @src/a.ts next', caret: 15 })

  assert.equal(
    applyFileMentionSelection('check @sr', { start: 6, end: 9, query: 'sr' }, '/etc/passwd'),
    null
  )
  assert.equal(
    applyFileMentionSelection('check sr', { start: 6, end: 8, query: 'r' }, 'src/a.ts'),
    null
  )
})

void test('capability and terminal error guards fail closed', () => {
  assert.equal(hasFilesSearchCapability({ codeCollabV3LocalBrowse: 1 }), true)
  assert.equal(hasFilesSearchCapability({ codeCollabV3LocalBrowse: 0 }), false)
  assert.equal(hasFilesSearchCapability({}), false)
  assert.equal(shouldDisableSuggestForError('permission_denied'), true)
  assert.equal(shouldDisableSuggestForError('context_mismatch'), true)
  assert.equal(shouldDisableSuggestForError('stale'), true)
  assert.equal(shouldDisableSuggestForError('busy'), false)
})

void test('query key invalidates previous candidates synchronously when query or span changes', () => {
  const scopeA = 'lw_1\0sess_1'
  const scopeB = 'lw_1\0sess_2'
  const t1 = { start: 0, end: 2, query: 'a' }
  const t2 = { start: 0, end: 3, query: 'ab' }
  const t3 = { start: 5, end: 7, query: 'a' }

  const k1 = fileMentionQueryKey(scopeA, t1)
  assert.equal(fileMentionQueryKey('', t1), '')
  assert.equal(fileMentionQueryKey(scopeA, null), '')
  assert.notEqual(k1, fileMentionQueryKey(scopeA, t2))
  assert.notEqual(k1, fileMentionQueryKey(scopeA, t3))
  assert.notEqual(k1, fileMentionQueryKey(scopeB, t1))

  assert.equal(isSameFileMentionTrigger(t1, { start: 0, end: 2, query: 'a' }), true)
  assert.equal(isSameFileMentionTrigger(t1, t2), false)
  assert.equal(isSameFileMentionTrigger(t1, null), false)
})
