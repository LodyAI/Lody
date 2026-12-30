import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildCommitPayload,
  canStageItem,
  canUnstageItem,
  isValidRepoBranchName,
  repositoryApi
} from './repository-api.ts'

void test('isValidRepoBranchName rejects flags, traversal, reflog syntax, and control chars', () => {
  assert.equal(isValidRepoBranchName('feat/demo-1'), true)
  assert.equal(isValidRepoBranchName(''), false)
  assert.equal(isValidRepoBranchName('--force'), false)
  assert.equal(isValidRepoBranchName('a..b'), false)
  assert.equal(isValidRepoBranchName('main@{1}'), false)
  assert.equal(isValidRepoBranchName('has space'), false)
  assert.equal(isValidRepoBranchName('bad\x00name'), false)
})

void test('canStageItem and canUnstageItem partition git status entries honestly', () => {
  const mk = (kind) => ({ path: 'a.txt', indexStatus: '.', worktreeStatus: '.', kind })
  assert.equal(canStageItem(mk('unstaged')), true)
  assert.equal(canStageItem(mk('untracked')), true)
  assert.equal(canStageItem(mk('mixed')), true)
  assert.equal(canStageItem(mk('staged')), false)
  assert.equal(canStageItem(mk('conflict')), false)
  assert.equal(canUnstageItem(mk('staged')), true)
  assert.equal(canUnstageItem(mk('mixed')), true)
  assert.equal(canUnstageItem(mk('unstaged')), false)
})

void test('buildCommitPayload trims, enforces bounds, and preserves expectedHead', () => {
  assert.equal(buildCommitPayload('s1', '   ', null), null)
  assert.equal(buildCommitPayload('s1', 'a'.repeat(4097), null), null)
  assert.equal(buildCommitPayload('s1', 'bad\0msg', null), null)
  assert.deepEqual(buildCommitPayload('s1', '  feat: init  ', null), {
    op: 'commit',
    sessionId: 's1',
    message: 'feat: init',
    expectedHead: null
  })
})

void test('repositoryApi forwards typed requests without adding extra fields', async () => {
  const calls = []
  const api = repositoryApi(async (data) => {
    calls.push(data)
    return { ok: true }
  })
  await api.summary('s1')
  await api.status('s1', { limit: 20 })
  await api.checkoutBranch('s1', 'main', 'abc123')
  await api.stage('s1', ['a.txt'])
  assert.deepEqual(calls, [
    { op: 'summary', sessionId: 's1' },
    { op: 'status', sessionId: 's1', limit: 20 },
    { op: 'checkoutBranch', sessionId: 's1', branch: 'main', expectedHead: 'abc123' },
    { op: 'stage', sessionId: 's1', paths: ['a.txt'] }
  ])
})
