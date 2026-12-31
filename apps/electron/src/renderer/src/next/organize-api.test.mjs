import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_BATCH_ITEMS,
  MAX_SESSION_ID_BYTES,
  buildBatchOperation,
  failedBatchIds,
  mergeBatchIds,
  normalizeOrganizeCandidates,
  organizeApi,
  parseBatchIds,
  selectedBatchIdsSet,
  toggleBatchCandidateId,
  validSessionId
} from './organize-api.ts'

void test('parseBatchIds splits delimiters, deduplicates in order, and enforces bounds', () => {
  assert.deepEqual(parseBatchIds('s1, s2\ns1; s3  s2'), { ok: true, ids: ['s1', 's2', 's3'] })
  assert.deepEqual(parseBatchIds('  \n , '), { ok: false, reason: 'empty' })
  const tooMany = Array.from({ length: MAX_BATCH_ITEMS + 1 }, (_, i) => `s${i}`).join('\n')
  assert.deepEqual(parseBatchIds(tooMany), { ok: false, reason: 'tooMany' })
  assert.equal(validSessionId('s1'), true)
  assert.equal(validSessionId(' s1'), false)
  assert.equal(validSessionId('s\x001'), false)
  assert.equal(validSessionId('a'.repeat(MAX_SESSION_ID_BYTES + 1)), false)
  assert.deepEqual(parseBatchIds('ok\n' + '中'.repeat(43)), { ok: false, reason: 'invalidId' })
})

void test('mergeBatchIds deduplicates and caps additions at MAX_BATCH_ITEMS', () => {
  const existing = Array.from({ length: MAX_BATCH_ITEMS - 1 }, (_, i) => `s${i}`).join('\n')
  const merged = mergeBatchIds(existing, ['s0', 'new-1', 'new-2'])
  assert.equal(merged.added, 1)
  assert.equal(merged.capped, true)
  assert.equal(merged.value.split('\n').length, MAX_BATCH_ITEMS)
  assert.equal(merged.value.endsWith('new-1'), true)
})

void test('organizeApi validates single-session actions and refuses unconfirmed replies', async () => {
  const calls = []
  const api = organizeApi(async (payload) => {
    calls.push(payload)
    return payload.action === 'pin' ? false : true
  })
  assert.equal(await api.markRead('s1'), true)
  assert.equal(await api.markUnread('s1'), true)
  await assert.rejects(() => api.pin('s1', true), { message: 'unconfirmed' })
  await assert.rejects(() => api.markRead('bad id '), { message: 'invalidRequest' })
  assert.deepEqual(calls, [
    { action: 'markRead', sessionId: 's1' },
    { action: 'markUnread', sessionId: 's1' },
    { action: 'pin', sessionId: 's1', pinned: true }
  ])
})

void test('organizeApi validates batch responses and extracts only failed ids', async () => {
  const calls = []
  const api = organizeApi(async (payload) => {
    calls.push(payload)
    if (payload.sessionIds.includes('corrupt')) {
      return { total: 2, succeeded: 1, failed: 0, results: [{ sessionId: 's1', ok: true }] }
    }
    return {
      total: 2,
      succeeded: 1,
      failed: 1,
      results: [
        { sessionId: 's1', ok: true },
        { sessionId: 's2', ok: false, error: 'unauthorized' }
      ]
    }
  })
  const res = await api.batch(['s1', 's2', 's1'], buildBatchOperation('unpin'))
  assert.deepEqual(calls[0], {
    action: 'batch',
    sessionIds: ['s1', 's2'],
    operation: { kind: 'pin', pinned: false }
  })
  assert.deepEqual(failedBatchIds(res), ['s2'])
  await assert.rejects(() => api.batch(['s1', 'corrupt'], buildBatchOperation('archive')), {
    message: 'unconfirmed'
  })
  await assert.rejects(() => api.batch([], buildBatchOperation('markRead')), {
    message: 'invalidRequest'
  })
})

void test('organizeApi validates related response ownership and item structure', async () => {
  const sampleItem = {
    sessionId: 'child-1',
    relation: 'containedTab',
    title: 'Tab 1',
    status: 'idle',
    archived: false,
    isPinned: false,
    unread: true,
    updatedAt: 1000,
    createdAt: 500,
    projectId: null,
    projectName: null,
    childSessionPlacement: 'side-panel'
  }
  const okApi = organizeApi(async () => ({
    sessionId: 'root',
    parentTabOwner: null,
    logicalParent: null,
    openedBy: null,
    openedByRootSessionId: null,
    items: [sampleItem],
    truncated: false
  }))
  const related = await okApi.related('root')
  assert.equal(related.items.length, 1)
  assert.equal(related.items[0].childSessionPlacement, 'side-panel')

  const foreignApi = organizeApi(async () => ({
    sessionId: 'other',
    parentTabOwner: null,
    logicalParent: null,
    openedBy: null,
    openedByRootSessionId: null,
    items: [],
    truncated: false
  }))
  await assert.rejects(() => foreignApi.related('root'), { message: 'unconfirmed' })

  const badItemApi = organizeApi(async () => ({
    sessionId: 'root',
    parentTabOwner: null,
    logicalParent: null,
    openedBy: null,
    openedByRootSessionId: null,
    items: [{ sessionId: 'x', relation: 'unknown' }],
    truncated: false
  }))
  await assert.rejects(() => badItemApi.related('root'), { message: 'unconfirmed' })
})

void test('visible candidates normalize safely, freeze selection by ID, and cap at 20', () => {
  const normalized = normalizeOrganizeCandidates([
    { id: 's1', title: 'First' },
    { id: 's1', title: 'Duplicate ignored' },
    { id: ' bad ', title: 'Whitespace' },
    { id: 's\x00x', title: 'NUL' },
    { id: 's2', title: 'Second' }
  ])
  assert.deepEqual(normalized, [
    { id: 's1', title: 'First' },
    { id: 's2', title: 'Second' }
  ])
  assert.deepEqual(normalizeOrganizeCandidates(undefined), [])

  // Selecting by stable ID stays frozen when visible page titles/rows change.
  let raw = ''
  const a = toggleBatchCandidateId(raw, 's1')
  assert.deepEqual(a, { value: 's1', added: true, capped: false })
  raw = a.value
  const b = toggleBatchCandidateId(raw, 's2')
  raw = b.value
  assert.equal(selectedBatchIdsSet(raw).has('s1'), true)
  // After page refresh reorders/renames rows, unchecking removes only the matching ID.
  const u = toggleBatchCandidateId(raw, 's1')
  assert.deepEqual(u, { value: 's2', added: false, capped: false })
  raw = u.value
  assert.equal(selectedBatchIdsSet(raw).has('s1'), false)
  assert.equal(selectedBatchIdsSet(raw).has('s2'), true)
  assert.deepEqual(toggleBatchCandidateId(raw, ' bad '), {
    value: 's2',
    added: false,
    capped: false
  })

  // Adding beyond MAX_BATCH_ITEMS keeps existing selection intact and reports capped.
  let full = Array.from({ length: MAX_BATCH_ITEMS }, (_, i) => `k${i}`).join('\n')
  const over = toggleBatchCandidateId(full, 'extra-21')
  assert.deepEqual(over, { value: full, added: false, capped: true })
  const merged = mergeBatchIds(full, ['k0', 'extra-21', 'extra-22'])
  assert.equal(merged.added, 0)
  assert.equal(merged.capped, true)
  assert.equal(merged.value.split('\n').length, MAX_BATCH_ITEMS)
})
