export const MAX_REPO_PATHS_PER_WRITE = 50
export const MAX_REPO_PATH_BYTES = 512
export const MAX_REPO_REF_BYTES = 256
export const MAX_REPO_QUERY_BYTES = 128
export const MAX_REPO_ID_BYTES = 128
export const MAX_REPO_COMMIT_MSG_BYTES = 4096
export const MAX_REPO_CURSOR_STACK = 32

const AUTH_LOSS_CODES = new Set(['unauthorized', 'closed', 'revoked'])

export function isRepoAuthLossError(error: unknown): boolean {
  const code =
    error instanceof Error ? error.message.trim() : typeof error === 'string' ? error.trim() : ''
  return AUTH_LOSS_CODES.has(code)
}

export function isRepoStaleError(error: unknown): boolean {
  const code =
    error instanceof Error ? error.message.trim() : typeof error === 'string' ? error.trim() : ''
  return code === 'stale'
}

export function pushRepoCursor(
  stack: readonly (string | undefined)[],
  cursor: string | undefined
): (string | undefined)[] {
  const next = [...stack, cursor]
  return next.length > MAX_REPO_CURSOR_STACK
    ? next.slice(next.length - MAX_REPO_CURSOR_STACK)
    : next
}

export interface RepoCapabilities {
  read: boolean
  checkoutBranch: boolean
  createBranch: boolean
  stage: boolean
  unstage: boolean
  commit: boolean
  worktreeWrite: boolean
  forcePush: boolean
  destructive: boolean
}

export interface RepoRemote {
  provider: string
  baseUrl: string
  repoPath: string
}

export interface RepoSummaryResult {
  projectId: string
  git: boolean
  branch: string | null
  defaultBranch: string | null
  head: string | null
  detached: boolean
  githubRepoFullName: string | null
  remoteRepo: RepoRemote | null
  unmatchedRemoteHost: string | null
  ahead: number
  behind: number
  dirty: boolean
  stagedCount: number
  unstagedCount: number
  untrackedCount: number
  conflictCount: number
  truncated: boolean
  capabilities: RepoCapabilities
}

export type RepoStatusKind = 'staged' | 'unstaged' | 'mixed' | 'untracked' | 'conflict'

export interface RepoStatusItem {
  path: string
  origPath?: string
  indexStatus: string
  worktreeStatus: string
  kind: RepoStatusKind
}

export interface RepoStatusResult {
  git: boolean
  branch?: string | null
  head?: string | null
  detached?: boolean
  ahead?: number
  behind?: number
  items: RepoStatusItem[]
  nextCursor: string | null
  truncated: boolean
  totalScanned?: number
  capabilities: RepoCapabilities
}

export interface RepoBranchesResult {
  git: boolean
  currentBranch: string | null
  defaultBranch: string | null
  pinnedBranches: string[]
  branches: string[]
  truncated: boolean
  nextCursor: string | null
  totalCount: number
  capabilities: RepoCapabilities
}

export interface RepoCommitItem {
  oid: string
  shortOid: string
  parents: string[]
  author: string
  timestampSec: number
  subject: string
}

export interface RepoCommitsResult {
  git: boolean
  head?: string | null
  items: RepoCommitItem[]
  nextCursor: string | null
  truncated: boolean
}

export type RepoWorktreeStatus = 'active' | 'detached' | 'locked' | 'prunable' | 'bare'

export interface RepoWorktreeCurrentStatus {
  branch: string | null
  head: string | null
  detached: boolean
  ahead: number
  behind: number
  dirty: boolean
  stagedCount: number
  unstagedCount: number
  untrackedCount: number
  conflictCount: number
  truncated: boolean
}

export interface RepoWorktreeItem {
  worktreeId: string
  label: string
  branch: string | null
  head: string | null
  status?: RepoWorktreeStatus
  detached: boolean
  bare?: boolean
  locked: boolean
  prunable: boolean
  isMain: boolean
  isCurrent: boolean
}

export interface RepoWorktreesResult {
  git: boolean
  items: RepoWorktreeItem[]
  nextCursor: string | null
  truncated: boolean
  totalScanned?: number
  currentWorktreeId?: string | null
  currentStatus?: RepoWorktreeCurrentStatus | null
  capabilities: RepoCapabilities
}

export interface RepoBranchActionResult {
  ok: boolean
  currentBranch: string | null
  head: string | null
  error?: string
}

export interface RepoStageResult {
  ok: true
  head: string | null
  stagedPaths: string[]
}

export interface RepoUnstageResult {
  ok: true
  head: string | null
  unstagedPaths: string[]
}

export interface RepoCommitResult {
  ok: true
  oid: string
  shortOid: string
  subject: string
}

export type RepoRequest =
  | { op: 'summary'; sessionId: string }
  | { op: 'status'; sessionId: string; cursor?: string; limit?: number }
  | { op: 'branches'; sessionId: string; query?: string; cursor?: string; limit?: number }
  | { op: 'commits'; sessionId: string; ref?: string; cursor?: string; limit?: number }
  | { op: 'worktrees'; sessionId: string; cursor?: string; limit?: number }
  | { op: 'projectWorktrees'; projectId: string; cursor?: string; limit?: number }
  | { op: 'checkoutBranch'; sessionId: string; branch: string; expectedHead?: string }
  | { op: 'createBranch'; sessionId: string; name: string; base?: string; expectedHead?: string }
  | { op: 'stage'; sessionId: string; paths: string[]; expectedHead?: string }
  | { op: 'unstage'; sessionId: string; paths: string[]; expectedHead?: string }
  | { op: 'commit'; sessionId: string; message: string; expectedHead: string | null }

export type RepositoryCall = <T>(data: unknown) => Promise<T>

const encoder = new TextEncoder()

export function utf8Bytes(raw: string): number {
  return encoder.encode(raw).length
}

export function validateRepoOpaqueId(raw: string): string {
  if (typeof raw !== 'string') throw new Error('invalidRequest')
  const trimmed = raw.trim()
  if (!trimmed || utf8Bytes(trimmed) > MAX_REPO_ID_BYTES) {
    throw new Error('invalidRequest')
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) throw new Error('invalidRequest')
  }
  return trimmed
}

export function isValidRepoBranchName(raw: string): boolean {
  const trimmed = raw.trim()
  if (
    !trimmed ||
    utf8Bytes(trimmed) > MAX_REPO_REF_BYTES ||
    trimmed.startsWith('-') ||
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    /\s/.test(trimmed)
  ) {
    return false
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

export function canStageItem(item: RepoStatusItem): boolean {
  return item.kind === 'unstaged' || item.kind === 'mixed' || item.kind === 'untracked'
}

export function canUnstageItem(item: RepoStatusItem): boolean {
  return item.kind === 'staged' || item.kind === 'mixed'
}

export function buildCommitPayload(
  sessionId: string,
  message: string,
  expectedHead: string | null
): Extract<RepoRequest, { op: 'commit' }> | null {
  const trimmed = message.trim()
  if (!trimmed || utf8Bytes(trimmed) > MAX_REPO_COMMIT_MSG_BYTES || trimmed.includes('\0')) {
    return null
  }
  return { op: 'commit', sessionId, message: trimmed, expectedHead }
}

export function repositoryApi(call: RepositoryCall) {
  return {
    summary: (sessionId: string) => call<RepoSummaryResult>({ op: 'summary', sessionId }),
    status: (sessionId: string, params?: { cursor?: string; limit?: number }) => {
      const req: Extract<RepoRequest, { op: 'status' }> = { op: 'status', sessionId }
      if (params?.cursor !== undefined) req.cursor = params.cursor
      if (params?.limit !== undefined) req.limit = params.limit
      return call<RepoStatusResult>(req)
    },
    branches: (sessionId: string, params?: { query?: string; cursor?: string; limit?: number }) => {
      const req: Extract<RepoRequest, { op: 'branches' }> = { op: 'branches', sessionId }
      if (params?.query !== undefined) req.query = params.query
      if (params?.cursor !== undefined) req.cursor = params.cursor
      if (params?.limit !== undefined) req.limit = params.limit
      return call<RepoBranchesResult>(req)
    },
    commits: (sessionId: string, params?: { ref?: string; cursor?: string; limit?: number }) => {
      const req: Extract<RepoRequest, { op: 'commits' }> = { op: 'commits', sessionId }
      if (params?.ref !== undefined) req.ref = params.ref
      if (params?.cursor !== undefined) req.cursor = params.cursor
      if (params?.limit !== undefined) req.limit = params.limit
      return call<RepoCommitsResult>(req)
    },
    worktrees: (sessionId: string, params?: { cursor?: string; limit?: number }) => {
      const req: Extract<RepoRequest, { op: 'worktrees' }> = { op: 'worktrees', sessionId }
      if (params?.cursor !== undefined) req.cursor = params.cursor
      if (params?.limit !== undefined) req.limit = params.limit
      return call<RepoWorktreesResult>(req)
    },
    projectWorktrees: (projectId: string, params?: { cursor?: string; limit?: number }) => {
      const req: Extract<RepoRequest, { op: 'projectWorktrees' }> = {
        op: 'projectWorktrees',
        projectId: validateRepoOpaqueId(projectId)
      }
      if (params?.cursor !== undefined) req.cursor = params.cursor
      if (params?.limit !== undefined) req.limit = params.limit
      return call<RepoWorktreesResult>(req)
    },
    checkoutBranch: (sessionId: string, branch: string, expectedHead?: string) => {
      const req: Extract<RepoRequest, { op: 'checkoutBranch' }> = {
        op: 'checkoutBranch',
        sessionId,
        branch
      }
      if (expectedHead !== undefined) req.expectedHead = expectedHead
      return call<RepoBranchActionResult>(req)
    },
    createBranch: (sessionId: string, name: string, base?: string, expectedHead?: string) => {
      const req: Extract<RepoRequest, { op: 'createBranch' }> = {
        op: 'createBranch',
        sessionId,
        name
      }
      if (base !== undefined) req.base = base
      if (expectedHead !== undefined) req.expectedHead = expectedHead
      return call<RepoBranchActionResult>(req)
    },
    stage: (sessionId: string, paths: string[], expectedHead?: string) => {
      const req: Extract<RepoRequest, { op: 'stage' }> = { op: 'stage', sessionId, paths }
      if (expectedHead !== undefined) req.expectedHead = expectedHead
      return call<RepoStageResult>(req)
    },
    unstage: (sessionId: string, paths: string[], expectedHead?: string) => {
      const req: Extract<RepoRequest, { op: 'unstage' }> = { op: 'unstage', sessionId, paths }
      if (expectedHead !== undefined) req.expectedHead = expectedHead
      return call<RepoUnstageResult>(req)
    },
    commit: (req: Extract<RepoRequest, { op: 'commit' }>) => call<RepoCommitResult>(req)
  }
}
