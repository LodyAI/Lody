import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_REPO_CURSOR_STACK,
  buildCommitPayload,
  canStageItem,
  canUnstageItem,
  isRepoAuthLossError,
  isRepoStaleError,
  isValidRepoBranchName,
  pushRepoCursor,
  repositoryApi,
  validateRepoOpaqueId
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
    if (data.op === 'projectWorktrees') {
      return {
        git: true,
        items: [
          {
            worktreeId: '0123456789abcdef',
            label: 'my-repo',
            branch: 'main',
            head: '1'.repeat(40),
            status: 'active',
            detached: false,
            bare: false,
            locked: false,
            prunable: false,
            isMain: true,
            isCurrent: true
          }
        ],
        nextCursor: null,
        truncated: false,
        totalScanned: 1,
        currentWorktreeId: '0123456789abcdef',
        currentStatus: {
          branch: 'main',
          head: '1'.repeat(40),
          detached: false,
          ahead: 2,
          behind: 1,
          dirty: true,
          stagedCount: 1,
          unstagedCount: 0,
          untrackedCount: 1,
          conflictCount: 0,
          truncated: false
        },
        capabilities: {
          read: true,
          checkoutBranch: true,
          createBranch: true,
          stage: true,
          unstage: true,
          commit: true,
          worktreeWrite: false,
          forcePush: false,
          destructive: false
        }
      }
    }
    return { ok: true }
  })
  await api.summary('s1')
  await api.status('s1', { limit: 20 })
  const wtRes = await api.projectWorktrees('  proj-1  ', { cursor: '20', limit: 10 })
  assert.equal(wtRes.currentStatus?.dirty, true)
  assert.equal(wtRes.currentStatus?.ahead, 2)
  assert.equal(wtRes.currentStatus?.behind, 1)
  assert.equal(wtRes.items[0]?.status, 'active')
  assert.equal(wtRes.items[0]?.bare, false)
  await api.checkoutBranch('s1', 'main', 'abc123')
  await api.stage('s1', ['a.txt'])
  assert.deepEqual(calls, [
    { op: 'summary', sessionId: 's1' },
    { op: 'status', sessionId: 's1', limit: 20 },
    { op: 'projectWorktrees', projectId: 'proj-1', cursor: '20', limit: 10 },
    { op: 'checkoutBranch', sessionId: 's1', branch: 'main', expectedHead: 'abc123' },
    { op: 'stage', sessionId: 's1', paths: ['a.txt'] }
  ])
})

void test('validateRepoOpaqueId rejects empty, oversized, and control-character project IDs', () => {
  assert.equal(validateRepoOpaqueId(' proj-42 '), 'proj-42')
  assert.throws(() => validateRepoOpaqueId(''), /invalidRequest/)
  assert.throws(() => validateRepoOpaqueId('   '), /invalidRequest/)
  assert.throws(() => validateRepoOpaqueId('p'.repeat(129)), /invalidRequest/)
  assert.throws(() => validateRepoOpaqueId('bad\nid'), /invalidRequest/)
  const api = repositoryApi(async () => {
    throw new Error('must not call')
  })
  assert.throws(() => api.projectWorktrees('bad\x00id'), /invalidRequest/)
})

void test('pushRepoCursor caps cursor history and error classifiers separate auth loss from CAS stale', () => {
  let stack = []
  for (let i = 0; i < MAX_REPO_CURSOR_STACK + 10; i += 1) {
    stack = pushRepoCursor(stack, i === 0 ? undefined : `c${i}`)
  }
  assert.equal(stack.length, MAX_REPO_CURSOR_STACK)
  assert.equal(stack[0], 'c10')
  assert.equal(stack[stack.length - 1], `c${MAX_REPO_CURSOR_STACK + 9}`)

  assert.equal(isRepoAuthLossError(new Error('unauthorized')), true)
  assert.equal(isRepoAuthLossError(new Error('closed')), true)
  assert.equal(isRepoAuthLossError(new Error('revoked')), true)
  assert.equal(isRepoAuthLossError(new Error('stale')), false)
  assert.equal(isRepoAuthLossError(new Error('busy')), false)

  assert.equal(isRepoStaleError(new Error('stale')), true)
  assert.equal(isRepoStaleError(new Error('unauthorized')), false)
})
