import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DIFF_MAX_LIMIT,
  DIFF_MAX_READ_BYTES,
  decodeRawBlocks,
  diffApi,
  isSafeRelPath,
  sourceKey
} from './diff-api.ts'

const HOST = '0123456789abcdef0123456789abcdef'

void test('diffApi sends bounded V3 wire payloads without null optional fields', async () => {
  const sent = []
  const api = diffApi(async (data) => {
    sent.push(data)
    return { status: 'ok' }
  })
  await api.context('s1')
  await api.list({
    sessionId: 's1',
    hostInstance: HOST,
    capabilityGeneration: 2,
    source: { kind: 'current', scope: 'uncommitted' }
  })
  await api.detail({
    sessionId: 's1',
    hostInstance: HOST,
    capabilityGeneration: 2,
    source: { kind: 'turn', turnId: 't1' },
    comparisonId: 'cmp-1',
    path: 'src/lib.rs'
  })
  await api.batch({
    sessionId: 's1',
    hostInstance: HOST,
    capabilityGeneration: 2,
    source: { kind: 'turn', turnId: 't1' },
    comparisonId: 'cmp-1',
    paths: ['src/lib.rs']
  })
  await api.read({
    sessionId: 's1',
    hostInstance: HOST,
    capabilityGeneration: 2,
    comparisonId: 'cmp-1',
    reads: [{ handle: 'h-1', offset: 0, length: 64 }]
  })

  assert.deepEqual(
    sent.map((p) => p.op),
    ['context', 'list', 'detail', 'batch', 'read']
  )
  assert.equal('cursor' in sent[1], false)
  assert.equal('ifRevision' in sent[1], false)
  assert.equal(sent[2].comparisonId, 'cmp-1')
  assert.equal(
    sourceKey({ kind: 'current', scope: 'branch' }) !==
      sourceKey({ kind: 'current', scope: 'uncommitted' }),
    true
  )
  assert.equal(sourceKey({ kind: 'turn', turnId: 't1' }), 'turn:t1')
})

void test('rejects unsafe paths, over-budget reads, non-raw blocks, and never auto-retries', async () => {
  assert.equal(isSafeRelPath('src/main.rs'), true)
  assert.equal(isSafeRelPath('../secret'), false)
  assert.equal(isSafeRelPath('/etc/passwd'), false)
  assert.equal(isSafeRelPath('C:\\win\\a.txt'), false)
  assert.equal(decodeRawBlocks([{ encoding: 'raw', data: btoa('hello') }]), 'hello')
  assert.throws(() => decodeRawBlocks([{ encoding: 'gzip', data: '' }]), /invalid_encoding/)

  let attempts = 0
  const failing = diffApi(async () => {
    attempts += 1
    throw new Error('turn_unavailable')
  })
  await assert.rejects(
    () =>
      failing.list({
        sessionId: 's1',
        hostInstance: HOST,
        capabilityGeneration: 1,
        source: { kind: 'turn', turnId: 't-old' }
      }),
    /turn_unavailable/
  )
  assert.equal(attempts, 1)
  assert.throws(
    () =>
      failing.list({
        sessionId: 's1',
        hostInstance: HOST,
        capabilityGeneration: 1,
        source: { kind: 'current' },
        limit: DIFF_MAX_LIMIT + 1
      }),
    /invalid_limit/
  )
  assert.throws(
    () =>
      failing.detail({
        sessionId: 's1',
        hostInstance: HOST,
        capabilityGeneration: 1,
        source: { kind: 'current' },
        comparisonId: 'c1',
        path: '../x'
      }),
    /invalid_path/
  )
  assert.throws(
    () =>
      failing.detail({
        sessionId: 's1',
        hostInstance: HOST,
        capabilityGeneration: 1,
        source: { kind: 'current' },
        comparisonId: 'c1',
        path: 'a.rs',
        cursor: 'k',
        inlineBudgetBytes: 16
      }),
    /invalid_request/
  )
  assert.throws(
    () =>
      failing.read({
        sessionId: 's1',
        hostInstance: HOST,
        capabilityGeneration: 1,
        comparisonId: 'c1',
        reads: [{ handle: 'h', offset: 0, length: DIFF_MAX_READ_BYTES + 1 }]
      }),
    /budget_too_small/
  )
})
