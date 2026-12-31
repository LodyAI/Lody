import { useEffect, useRef, useState } from 'react'
import type { Client } from './client'
import { detectLocale } from './i18n'
import {
  MAX_REPO_COMMIT_MSG_BYTES,
  MAX_REPO_QUERY_BYTES,
  MAX_REPO_REF_BYTES,
  buildCommitPayload,
  canStageItem,
  canUnstageItem,
  isRepoAuthLossError,
  isRepoStaleError,
  isValidRepoBranchName,
  pushRepoCursor,
  repositoryApi,
  utf8Bytes,
  validateRepoOpaqueId,
  type RepoBranchesResult,
  type RepoCommitsResult,
  type RepoStatusResult,
  type RepoSummaryResult,
  type RepoWorktreesResult,
  type RepositoryCall
} from './repository-api'
import { ProjectPicker } from './ProjectPicker'
import {
  ToolPanel,
  toolError,
  useToolGeneration,
  type PanelProps,
  type ToolNotice
} from './WorkspaceTools'
import './repository.css'

type RepoTab = 'status' | 'branches' | 'commits' | 'worktrees'

const STATUS_LIMIT = 40
const BRANCH_LIMIT = 30
const COMMIT_LIMIT = 20
const WORKTREE_LIMIT = 20

const LABELS = {
  en: {
    status: 'Status',
    branches: 'Branches',
    commits: 'Commits',
    worktrees: 'Worktrees',
    loading: 'Loading…',
    nonGit: 'This project is not a Git repository.',
    needSession: 'Select a local-project conversation first.',
    clean: 'Working tree is clean.',
    noBranches: 'No branches yet.',
    noCommits: 'No commits yet.',
    noWorktrees: 'No worktrees reported.',
    detached: 'DETACHED',
    truncated: 'Truncated',
    staged: 'Staged',
    unstaged: 'Unstaged',
    mixed: 'Mixed',
    untracked: 'Untracked',
    conflict: 'Conflict',
    stage: 'Stage',
    unstage: 'Unstage',
    commitPlaceholder: 'Commit message…',
    commit: 'Commit',
    committing: 'Committing…',
    committed: (oid: string) => `Committed ${oid}.`,
    filterBranches: 'Filter branches',
    newBranch: 'New branch name',
    create: 'Create & switch',
    creating: 'Creating…',
    switch: 'Switch',
    switching: 'Switching…',
    current: 'Current',
    defaultBranch: 'Default',
    main: 'Main',
    active: 'Active',
    dirty: 'Dirty',
    bare: 'Bare',
    locked: 'Locked',
    prunable: 'Prunable',
    projectWorktrees: 'Project worktrees (read-only)',
    projectIdPlaceholder: 'Project ID',
    invalidProjectId: 'Enter a valid project ID (max 128 bytes).',
    filterRef: 'Ref (default HEAD)',
    apply: 'Apply',
    prev: 'Previous',
    next: 'Next',
    invalidBranch: 'Enter a valid branch name.',
    invalidCommit: 'Enter a commit message (max 4096 B).',
    ahead: (n: number) => `↑${n}`,
    behind: (n: number) => `↓${n}`
  },
  zh: {
    status: '状态',
    branches: '分支',
    commits: '提交',
    worktrees: '工作树',
    loading: '加载中…',
    nonGit: '当前项目不是 Git 仓库。',
    needSession: '请先选择关联本机项目的对话。',
    clean: '工作区干净。',
    noBranches: '暂无分支。',
    noCommits: '暂无提交。',
    noWorktrees: '暂无工作树。',
    detached: '游离头',
    truncated: '已截断',
    staged: '已暂存',
    unstaged: '未暂存',
    mixed: '混合',
    untracked: '未跟踪',
    conflict: '冲突',
    stage: '暂存',
    unstage: '取消暂存',
    commitPlaceholder: '提交说明…',
    commit: '提交',
    committing: '提交中…',
    committed: (oid: string) => `已提交 ${oid}。`,
    filterBranches: '筛选分支',
    newBranch: '新分支名',
    create: '新建并切换',
    creating: '创建中…',
    switch: '切换',
    switching: '切换中…',
    current: '当前',
    defaultBranch: '默认',
    main: '主树',
    active: '正常',
    dirty: '有改动',
    bare: '裸仓',
    locked: '已锁定',
    prunable: '可清理',
    projectWorktrees: '项目工作树（只读）',
    projectIdPlaceholder: '项目 ID',
    invalidProjectId: '请输入有效的项目 ID（最多 128 字节）。',
    filterRef: '引用（默认 HEAD）',
    apply: '查询',
    prev: '上一页',
    next: '下一页',
    invalidBranch: '请输入有效的分支名。',
    invalidCommit: '请输入提交说明（最多 4096 字节）。',
    ahead: (n: number) => `↑${n}`,
    behind: (n: number) => `↓${n}`
  }
}

function getRepoApi(client: Client) {
  const fn = (client as Client & { repository?: RepositoryCall }).repository
  return typeof fn === 'function' ? repositoryApi(fn) : null
}

function formatDate(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return ''
  return new Date(sec * 1000).toISOString().slice(0, 10)
}

export function RepositoryPanel({ client, sessionId, onClose, onChange }: PanelProps) {
  const t = LABELS[detectLocale()]
  const generation = useToolGeneration()
  const tabGenRef = useRef(0)
  const api = getRepoApi(client)

  const [tab, setTab] = useState<RepoTab>('status')
  const [summary, setSummary] = useState<RepoSummaryResult | null>(null)
  const [statusPage, setStatusPage] = useState<RepoStatusResult | null>(null)
  const [statusStack, setStatusStack] = useState<(string | undefined)[]>([])
  const [statusCursor, setStatusCursor] = useState<string | undefined>(undefined)

  const [branchPage, setBranchPage] = useState<RepoBranchesResult | null>(null)
  const [branchQuery, setBranchQuery] = useState('')
  const [branchStack, setBranchStack] = useState<(string | undefined)[]>([])
  const [branchCursor, setBranchCursor] = useState<string | undefined>(undefined)
  const [newBranchName, setNewBranchName] = useState('')

  const [commitPage, setCommitPage] = useState<RepoCommitsResult | null>(null)
  const [commitRef, setCommitRef] = useState('')
  const [commitStack, setCommitStack] = useState<(string | undefined)[]>([])
  const [commitCursor, setCommitCursor] = useState<string | undefined>(undefined)

  const [worktreePage, setWorktreePage] = useState<RepoWorktreesResult | null>(null)
  const [worktreeStack, setWorktreeStack] = useState<(string | undefined)[]>([])
  const [worktreeCursor, setWorktreeCursor] = useState<string | undefined>(undefined)

  const [projectQueryId, setProjectQueryId] = useState<string | null>(null)
  const [projectWtPage, setProjectWtPage] = useState<RepoWorktreesResult | null>(null)
  const [projectWtStack, setProjectWtStack] = useState<(string | undefined)[]>([])
  const [projectWtCursor, setProjectWtCursor] = useState<string | undefined>(undefined)
  const projectWtGenRef = useRef(0)

  const [commitMessage, setCommitMessage] = useState('')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<ToolNotice>(null)

  const clearAllRepoState = () => {
    tabGenRef.current += 1
    projectWtGenRef.current += 1
    setSummary(null)
    setStatusPage(null)
    setStatusStack([])
    setStatusCursor(undefined)
    setBranchPage(null)
    setBranchQuery('')
    setBranchStack([])
    setBranchCursor(undefined)
    setNewBranchName('')
    setCommitPage(null)
    setCommitRef('')
    setCommitStack([])
    setCommitCursor(undefined)
    setWorktreePage(null)
    setWorktreeStack([])
    setWorktreeCursor(undefined)
    setProjectQueryId(null)
    setProjectWtPage(null)
    setProjectWtStack([])
    setProjectWtCursor(undefined)
    setCommitMessage('')
    setLoading(false)
    setBusy(null)
  }

  const handlePanelError = (error: unknown) => {
    if (isRepoAuthLossError(error)) {
      clearAllRepoState()
    }
    setNotice(toolError(error))
  }

  const loadSummary = async (sid: string, gen: number): Promise<RepoSummaryResult | null> => {
    if (!api) return null
    const res = await api.summary(sid)
    if (generation.current !== gen) return null
    setSummary(res)
    if (!res.git) {
      tabGenRef.current += 1
      setStatusPage(null)
      setStatusStack([])
      setStatusCursor(undefined)
      setBranchPage(null)
      setBranchStack([])
      setBranchCursor(undefined)
      setCommitPage(null)
      setCommitStack([])
      setCommitCursor(undefined)
      setWorktreePage(null)
      setWorktreeStack([])
      setWorktreeCursor(undefined)
    }
    return res
  }

  const loadTab = async (
    sid: string,
    targetTab: RepoTab,
    cursor: string | undefined,
    stack: (string | undefined)[],
    gen: number
  ) => {
    if (!api) return
    const tGen = ++tabGenRef.current
    setLoading(true)
    try {
      if (targetTab === 'status') {
        const res = await api.status(sid, {
          limit: STATUS_LIMIT,
          ...(cursor !== undefined ? { cursor } : {})
        })
        if (generation.current !== gen || tabGenRef.current !== tGen) return
        setStatusPage(res)
        setStatusCursor(cursor)
        setStatusStack(stack)
      } else if (targetTab === 'branches') {
        const q = branchQuery.trim()
        const res = await api.branches(sid, {
          limit: BRANCH_LIMIT,
          ...(q ? { query: q } : {}),
          ...(cursor !== undefined ? { cursor } : {})
        })
        if (generation.current !== gen || tabGenRef.current !== tGen) return
        setBranchPage(res)
        setBranchCursor(cursor)
        setBranchStack(stack)
      } else if (targetTab === 'commits') {
        const r = commitRef.trim()
        const res = await api.commits(sid, {
          limit: COMMIT_LIMIT,
          ...(r ? { ref: r } : {}),
          ...(cursor !== undefined ? { cursor } : {})
        })
        if (generation.current !== gen || tabGenRef.current !== tGen) return
        setCommitPage(res)
        setCommitCursor(cursor)
        setCommitStack(stack)
      } else {
        const res = await api.worktrees(sid, {
          limit: WORKTREE_LIMIT,
          ...(cursor !== undefined ? { cursor } : {})
        })
        if (generation.current !== gen || tabGenRef.current !== tGen) return
        setWorktreePage(res)
        setWorktreeCursor(cursor)
        setWorktreeStack(stack)
      }
    } catch (error) {
      if (generation.current !== gen || tabGenRef.current !== tGen) return
      handlePanelError(error)
    } finally {
      if (generation.current === gen && tabGenRef.current === tGen) setLoading(false)
    }
  }

  const refreshAll = async (targetTab = tab) => {
    if (!api || !sessionId) {
      setNotice(api ? null : toolError(new Error('unsupported')))
      return
    }
    const gen = generation.current
    setNotice(null)
    try {
      const s = await loadSummary(sessionId, gen)
      if (!s || !s.git) return
      const cur =
        targetTab === 'status'
          ? statusCursor
          : targetTab === 'branches'
            ? branchCursor
            : targetTab === 'commits'
              ? commitCursor
              : worktreeCursor
      const stack =
        targetTab === 'status'
          ? statusStack
          : targetTab === 'branches'
            ? branchStack
            : targetTab === 'commits'
              ? commitStack
              : worktreeStack
      await loadTab(sessionId, targetTab, cur, stack, gen)
    } catch (error) {
      if (generation.current === gen) handlePanelError(error)
    }
  }

  useEffect(() => {
    clearAllRepoState()
    setTab('status')
    setNotice(null)
    if (!api) {
      setNotice(toolError(new Error('unsupported')))
      return
    }
    if (!sessionId) return
    const gen = generation.current
    void loadSummary(sessionId, gen)
      .then((s) => {
        if (s?.git) return loadTab(sessionId, 'status', undefined, [], gen)
        return undefined
      })
      .catch((error: unknown) => {
        if (generation.current === gen) handlePanelError(error)
      })
  }, [client, sessionId])

  const selectTab = (next: RepoTab) => {
    setTab(next)
    setNotice(null)
    if (!api || !sessionId || !summary?.git) return
    const gen = generation.current
    const alreadyLoaded =
      (next === 'status' && statusPage !== null) ||
      (next === 'branches' && branchPage !== null) ||
      (next === 'commits' && commitPage !== null) ||
      (next === 'worktrees' && worktreePage !== null)
    if (!alreadyLoaded) void loadTab(sessionId, next, undefined, [], gen)
  }

  const runWrite = async (key: string, work: (gen: number) => Promise<void>) => {
    if (!api || !sessionId || busy !== null) return
    const gen = generation.current
    setBusy(key)
    setNotice(null)
    try {
      await work(gen)
    } catch (error) {
      if (generation.current === gen) {
        // Keep view and draft intact on CAS `stale` conflicts so user can refresh/retry;
        // wipe all repo state immediately only on lost authority (`unauthorized`/`closed`/`revoked`).
        if (isRepoAuthLossError(error)) {
          clearAllRepoState()
        }
        setNotice(toolError(error))
      }
    } finally {
      if (generation.current === gen) setBusy(null)
    }
  }

  const handleStage = (path: string, unstage: boolean) =>
    runWrite(`${unstage ? 'unstage' : 'stage'}:${path}`, async (gen) => {
      if (!api || !sessionId) return
      const expected = summary?.head ?? undefined
      if (unstage) await api.unstage(sessionId, [path], expected)
      else await api.stage(sessionId, [path], expected)
      if (generation.current !== gen) return
      onChange()
      await loadSummary(sessionId, gen)
      await loadTab(sessionId, 'status', statusCursor, statusStack, gen)
    })

  const handleCommit = () => {
    if (!api || !sessionId || !summary) return
    const payload = buildCommitPayload(sessionId, commitMessage, summary.head)
    if (!payload) {
      setNotice({ tone: 'error', text: t.invalidCommit })
      return
    }
    void runWrite('commit', async (gen) => {
      const res = await api.commit(payload)
      if (generation.current !== gen) return
      setCommitMessage('')
      setNotice({ tone: 'ok', text: t.committed(res.shortOid) })
      onChange()
      await loadSummary(sessionId, gen)
      await loadTab(sessionId, 'status', undefined, [], gen)
      if (commitPage !== null) await loadTab(sessionId, 'commits', undefined, [], gen)
    })
  }

  const handleCheckout = (branch: string) =>
    runWrite(`checkout:${branch}`, async (gen) => {
      if (!api || !sessionId) return
      const res = await api.checkoutBranch(sessionId, branch, summary?.head ?? undefined)
      if (generation.current !== gen) return
      if (!res.ok) {
        setNotice({ tone: 'error', text: res.error || t.invalidBranch })
        return
      }
      onChange()
      await loadSummary(sessionId, gen)
      await loadTab(sessionId, 'branches', branchCursor, branchStack, gen)
    })

  const handleCreateBranch = () => {
    if (!api || !sessionId) return
    const name = newBranchName.trim()
    if (!isValidRepoBranchName(name)) {
      setNotice({ tone: 'error', text: t.invalidBranch })
      return
    }
    void runWrite('createBranch', async (gen) => {
      const res = await api.createBranch(sessionId, name, undefined, summary?.head ?? undefined)
      if (generation.current !== gen) return
      if (!res.ok) {
        setNotice({ tone: 'error', text: res.error || t.invalidBranch })
        return
      }
      setNewBranchName('')
      onChange()
      await loadSummary(sessionId, gen)
      await loadTab(sessionId, 'branches', undefined, [], gen)
    })
  }

  const loadProjectWorktrees = async (
    pid: string,
    cursor: string | undefined,
    stack: (string | undefined)[],
    gen: number
  ) => {
    if (!api) return
    const pGen = ++projectWtGenRef.current
    setLoading(true)
    setNotice(null)
    try {
      const res = await api.projectWorktrees(pid, {
        limit: WORKTREE_LIMIT,
        ...(cursor !== undefined ? { cursor } : {})
      })
      if (generation.current !== gen || projectWtGenRef.current !== pGen) return
      setProjectQueryId(pid)
      setProjectWtPage(res)
      setProjectWtCursor(cursor)
      setProjectWtStack(stack)
    } catch (error) {
      if (generation.current !== gen || projectWtGenRef.current !== pGen) return
      if (isRepoAuthLossError(error)) {
        clearAllRepoState()
      } else if (!isRepoStaleError(error)) {
        setProjectQueryId(null)
        setProjectWtPage(null)
        setProjectWtCursor(undefined)
        setProjectWtStack([])
      }
      setNotice(toolError(error))
    } finally {
      if (generation.current === gen && projectWtGenRef.current === pGen) setLoading(false)
    }
  }

  const renderWorktreeList = (
    page: RepoWorktreesResult | null,
    stack: (string | undefined)[],
    cursor: string | undefined,
    onPage: (nextCursor: string | undefined, nextStack: (string | undefined)[]) => void,
    testIdPrefix: string,
    rowTestId = `${testIdPrefix}-row`
  ) => {
    const cs = page?.currentStatus
    const currentTone = cs
      ? cs.conflictCount > 0
        ? 'danger'
        : cs.dirty || cs.detached
          ? 'warn'
          : 'ok'
      : 'ok'
    return (
      <>
        {cs ? (
          <div className="nx-repo-status-line" data-testid={`${testIdPrefix}-current`}>
            <span className="nx-repo-row-sub nx-repo-mono">
              {cs.detached ? t.detached : (cs.branch ?? '—')}
              {cs.head ? ` · ${cs.head.slice(0, 7)}` : ''}
            </span>
            {cs.ahead > 0 && <span className="nx-repo-badge">{t.ahead(cs.ahead)}</span>}
            {cs.behind > 0 && <span className="nx-repo-badge">{t.behind(cs.behind)}</span>}
            <span className="nx-repo-badge" data-tone={currentTone}>
              {cs.conflictCount > 0 ? t.conflict : cs.dirty ? t.dirty : t.active}
            </span>
            {page?.truncated || cs.truncated ? (
              <span className="nx-repo-badge" data-tone="warn">
                {t.truncated}
              </span>
            ) : null}
          </div>
        ) : null}
        {loading && !page ? (
          <div className="nx-repo-empty">{t.loading}</div>
        ) : !page || page.items.length === 0 ? (
          <div className="nx-repo-empty" data-testid={`${testIdPrefix}-empty`}>
            {t.noWorktrees}
          </div>
        ) : (
          <div className="nx-repo-list" data-testid={`${testIdPrefix}-list`}>
            {page.items.map((wt) => (
              <div
                key={wt.worktreeId}
                className="nx-repo-row"
                data-testid={rowTestId}
                data-status={wt.status ?? undefined}
              >
                <div className="nx-repo-row-main">
                  <span className="nx-repo-row-title">{wt.label}</span>
                  <span className="nx-repo-row-sub nx-repo-mono">
                    {wt.bare ? t.bare : wt.detached ? t.detached : (wt.branch ?? '—')}
                    {wt.head ? ` · ${wt.head.slice(0, 7)}` : ''}
                  </span>
                </div>
                <div className="nx-repo-row-actions">
                  {wt.isMain && <span className="nx-repo-badge">{t.main}</span>}
                  {wt.isCurrent && (
                    <span className="nx-repo-badge" data-tone="ok">
                      {t.current}
                    </span>
                  )}
                  {wt.bare && (
                    <span className="nx-repo-badge" data-tone="warn">
                      {t.bare}
                    </span>
                  )}
                  {wt.locked && (
                    <span className="nx-repo-badge" data-tone="warn">
                      {t.locked}
                    </span>
                  )}
                  {wt.prunable && (
                    <span className="nx-repo-badge" data-tone="danger">
                      {t.prunable}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
        {page && (stack.length > 0 || page.nextCursor) && (
          <div className="nx-repo-pager">
            {stack.length > 0 && (
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                disabled={loading}
                onClick={() => onPage(stack[stack.length - 1], stack.slice(0, -1))}
              >
                {t.prev}
              </button>
            )}
            {page.nextCursor && (
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                disabled={loading}
                onClick={() => onPage(page.nextCursor ?? undefined, pushRepoCursor(stack, cursor))}
              >
                {t.next}
              </button>
            )}
          </div>
        )}
      </>
    )
  }

  const isGit = summary?.git === true

  return (
    <ToolPanel
      tool="repository"
      onClose={onClose}
      notice={notice}
      refresh={
        api && busy === null
          ? sessionId
            ? () => void refreshAll()
            : projectQueryId
              ? () =>
                  void loadProjectWorktrees(
                    projectQueryId,
                    projectWtCursor,
                    projectWtStack,
                    generation.current
                  )
              : null
          : null
      }
    >
      {!sessionId ? (
        <div className="nx-repo-project-lookup" data-testid="next-repo-project-worktrees">
          <div className="nx-repo-empty">{t.needSession}</div>
          {api ? (
            <>
              <ProjectPicker
                client={client}
                value={projectQueryId}
                disabled={loading}
                testIdPrefix="next-repo-project"
                onSelect={(picked) => {
                  projectWtGenRef.current += 1
                  setProjectWtPage(null)
                  setProjectWtCursor(undefined)
                  setProjectWtStack([])
                  setNotice(null)
                  if (!picked) {
                    setProjectQueryId(null)
                    return
                  }
                  try {
                    const pid = validateRepoOpaqueId(picked)
                    void loadProjectWorktrees(pid, undefined, [], generation.current)
                  } catch {
                    setProjectQueryId(null)
                    setNotice({ tone: 'error', text: t.invalidProjectId })
                  }
                }}
              />
              {projectQueryId
                ? renderWorktreeList(
                    projectWtPage,
                    projectWtStack,
                    projectWtCursor,
                    (nextCursor, nextStack) =>
                      void loadProjectWorktrees(
                        projectQueryId,
                        nextCursor,
                        nextStack,
                        generation.current
                      ),
                    'next-repo-project-worktrees'
                  )
                : null}
            </>
          ) : null}
        </div>
      ) : !summary ? (
        loading || api ? (
          <div className="nx-repo-empty">{t.loading}</div>
        ) : null
      ) : !isGit ? (
        <div className="nx-repo-empty" data-testid="next-repo-non-git">
          {t.nonGit}
        </div>
      ) : (
        <>
          <div className="nx-repo-summary" data-testid="next-repo-summary">
            <span className="nx-repo-branch">
              {summary.detached ? t.detached : (summary.branch ?? '—')}
            </span>
            {summary.head && <span className="nx-repo-mono">{summary.head.slice(0, 7)}</span>}
            {summary.githubRepoFullName && <span>{summary.githubRepoFullName}</span>}
            {summary.ahead > 0 && <span className="nx-repo-badge">{t.ahead(summary.ahead)}</span>}
            {summary.behind > 0 && (
              <span className="nx-repo-badge">{t.behind(summary.behind)}</span>
            )}
            {summary.stagedCount > 0 && (
              <span className="nx-repo-badge" data-tone="ok">
                {t.staged} {summary.stagedCount}
              </span>
            )}
            {summary.unstagedCount > 0 && (
              <span className="nx-repo-badge" data-tone="warn">
                {t.unstaged} {summary.unstagedCount}
              </span>
            )}
            {summary.conflictCount > 0 && (
              <span className="nx-repo-badge" data-tone="danger">
                {t.conflict} {summary.conflictCount}
              </span>
            )}
            {summary.truncated && (
              <span className="nx-repo-badge" data-tone="warn">
                {t.truncated}
              </span>
            )}
          </div>

          <div className="nx-repo-tabs" role="tablist">
            {(['status', 'branches', 'commits', 'worktrees'] as const).map((key) => (
              <button
                key={key}
                type="button"
                role="tab"
                data-testid={`next-repo-tab-${key}`}
                aria-selected={tab === key}
                className="nx-repo-tab nx-focusable"
                onClick={() => selectTab(key)}
              >
                {t[key]}
              </button>
            ))}
          </div>

          {tab === 'status' && (
            <>
              {loading && !statusPage ? (
                <div className="nx-repo-empty">{t.loading}</div>
              ) : !statusPage || statusPage.items.length === 0 ? (
                <div className="nx-repo-empty" data-testid="next-repo-status-empty">
                  {t.clean}
                </div>
              ) : (
                <div className="nx-repo-list" data-testid="next-repo-status-list">
                  {statusPage.items.map((item) => (
                    <div
                      key={`${item.kind}:${item.path}`}
                      className="nx-repo-row"
                      data-testid="next-repo-status-row"
                    >
                      <div className="nx-repo-row-main">
                        <span className="nx-repo-row-title nx-repo-mono">{item.path}</span>
                        {item.origPath && (
                          <span className="nx-repo-row-sub nx-repo-mono">← {item.origPath}</span>
                        )}
                      </div>
                      <div className="nx-repo-row-actions">
                        <span className="nx-repo-badge">{t[item.kind]}</span>
                        {summary.capabilities.stage && canStageItem(item) && (
                          <button
                            type="button"
                            className="nx-btn-ghost nx-focusable"
                            disabled={busy !== null}
                            onClick={() => void handleStage(item.path, false)}
                          >
                            {t.stage}
                          </button>
                        )}
                        {summary.capabilities.unstage && canUnstageItem(item) && (
                          <button
                            type="button"
                            className="nx-btn-ghost nx-focusable"
                            disabled={busy !== null}
                            onClick={() => void handleStage(item.path, true)}
                          >
                            {t.unstage}
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {statusPage && (statusStack.length > 0 || statusPage.nextCursor) && (
                <div className="nx-repo-pager">
                  {statusStack.length > 0 && (
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      disabled={loading}
                      onClick={() =>
                        void loadTab(
                          sessionId,
                          'status',
                          statusStack[statusStack.length - 1],
                          statusStack.slice(0, -1),
                          generation.current
                        )
                      }
                    >
                      {t.prev}
                    </button>
                  )}
                  {statusPage.nextCursor && (
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      disabled={loading}
                      onClick={() =>
                        void loadTab(
                          sessionId,
                          'status',
                          statusPage.nextCursor ?? undefined,
                          pushRepoCursor(statusStack, statusCursor),
                          generation.current
                        )
                      }
                    >
                      {t.next}
                    </button>
                  )}
                </div>
              )}
              {summary.capabilities.commit && (
                <div className="nx-repo-commit">
                  <textarea
                    className="nx-new-input nx-focusable"
                    data-testid="next-repo-commit-msg"
                    maxLength={MAX_REPO_COMMIT_MSG_BYTES}
                    placeholder={t.commitPlaceholder}
                    aria-label={t.commitPlaceholder}
                    value={commitMessage}
                    disabled={busy !== null}
                    onChange={(event) => setCommitMessage(event.target.value)}
                  />
                  <div className="nx-repo-pager">
                    <button
                      type="button"
                      className="nx-send nx-focusable"
                      data-testid="next-repo-commit-submit"
                      disabled={
                        busy !== null ||
                        summary.stagedCount === 0 ||
                        !commitMessage.trim() ||
                        utf8Bytes(commitMessage.trim()) > MAX_REPO_COMMIT_MSG_BYTES
                      }
                      onClick={handleCommit}
                    >
                      {busy === 'commit' ? t.committing : t.commit}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          {tab === 'branches' && (
            <>
              <form
                className="nx-repo-toolbar"
                onSubmit={(e) => {
                  e.preventDefault()
                  void loadTab(sessionId, 'branches', undefined, [], generation.current)
                }}
              >
                <input
                  type="text"
                  className="nx-new-input nx-focusable"
                  maxLength={MAX_REPO_QUERY_BYTES}
                  placeholder={t.filterBranches}
                  aria-label={t.filterBranches}
                  value={branchQuery}
                  onChange={(e) => setBranchQuery(e.target.value)}
                />
                <button type="submit" className="nx-btn-ghost nx-focusable" disabled={loading}>
                  {t.apply}
                </button>
              </form>
              {summary.capabilities.createBranch && (
                <form
                  className="nx-repo-toolbar"
                  onSubmit={(e) => {
                    e.preventDefault()
                    handleCreateBranch()
                  }}
                >
                  <input
                    type="text"
                    className="nx-new-input nx-focusable"
                    data-testid="next-repo-new-branch"
                    maxLength={MAX_REPO_REF_BYTES}
                    placeholder={t.newBranch}
                    aria-label={t.newBranch}
                    value={newBranchName}
                    disabled={busy !== null}
                    onChange={(e) => setNewBranchName(e.target.value)}
                  />
                  <button
                    type="submit"
                    className="nx-btn-ghost nx-focusable"
                    disabled={busy !== null || !newBranchName.trim()}
                  >
                    {busy === 'createBranch' ? t.creating : t.create}
                  </button>
                </form>
              )}
              {loading && !branchPage ? (
                <div className="nx-repo-empty">{t.loading}</div>
              ) : !branchPage || branchPage.branches.length === 0 ? (
                <div className="nx-repo-empty" data-testid="next-repo-branches-empty">
                  {t.noBranches}
                </div>
              ) : (
                <div className="nx-repo-list" data-testid="next-repo-branches-list">
                  {branchPage.branches.map((branch) => {
                    const isCurrent = branch === branchPage.currentBranch
                    return (
                      <div key={branch} className="nx-repo-row" data-testid="next-repo-branch-row">
                        <span className="nx-repo-row-title nx-repo-mono">{branch}</span>
                        <div className="nx-repo-row-actions">
                          {isCurrent && (
                            <span className="nx-repo-badge" data-tone="ok">
                              {t.current}
                            </span>
                          )}
                          {branch === branchPage.defaultBranch && (
                            <span className="nx-repo-badge">{t.defaultBranch}</span>
                          )}
                          {summary.capabilities.checkoutBranch && !isCurrent && (
                            <button
                              type="button"
                              className="nx-btn-ghost nx-focusable"
                              disabled={busy !== null}
                              onClick={() => void handleCheckout(branch)}
                            >
                              {busy === `checkout:${branch}` ? t.switching : t.switch}
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
              {branchPage && (branchStack.length > 0 || branchPage.nextCursor) && (
                <div className="nx-repo-pager">
                  {branchStack.length > 0 && (
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      disabled={loading}
                      onClick={() =>
                        void loadTab(
                          sessionId,
                          'branches',
                          branchStack[branchStack.length - 1],
                          branchStack.slice(0, -1),
                          generation.current
                        )
                      }
                    >
                      {t.prev}
                    </button>
                  )}
                  {branchPage.nextCursor && (
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      disabled={loading}
                      onClick={() =>
                        void loadTab(
                          sessionId,
                          'branches',
                          branchPage.nextCursor ?? undefined,
                          pushRepoCursor(branchStack, branchCursor),
                          generation.current
                        )
                      }
                    >
                      {t.next}
                    </button>
                  )}
                </div>
              )}
            </>
          )}

          {tab === 'commits' && (
            <>
              <form
                className="nx-repo-toolbar"
                onSubmit={(e) => {
                  e.preventDefault()
                  void loadTab(sessionId, 'commits', undefined, [], generation.current)
                }}
              >
                <input
                  type="text"
                  className="nx-new-input nx-focusable"
                  maxLength={MAX_REPO_REF_BYTES}
                  placeholder={t.filterRef}
                  aria-label={t.filterRef}
                  value={commitRef}
                  onChange={(e) => setCommitRef(e.target.value)}
                />
                <button type="submit" className="nx-btn-ghost nx-focusable" disabled={loading}>
                  {t.apply}
                </button>
              </form>
              {loading && !commitPage ? (
                <div className="nx-repo-empty">{t.loading}</div>
              ) : !commitPage || commitPage.items.length === 0 ? (
                <div className="nx-repo-empty" data-testid="next-repo-commits-empty">
                  {t.noCommits}
                </div>
              ) : (
                <div className="nx-repo-list" data-testid="next-repo-commits-list">
                  {commitPage.items.map((c) => (
                    <div key={c.oid} className="nx-repo-row" data-testid="next-repo-commit-row">
                      <div className="nx-repo-row-main">
                        <span className="nx-repo-row-title">{c.subject}</span>
                        <span className="nx-repo-row-sub">
                          <span className="nx-repo-mono">{c.shortOid}</span> · {c.author} ·{' '}
                          {formatDate(c.timestampSec)}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {commitPage && (commitStack.length > 0 || commitPage.nextCursor) && (
                <div className="nx-repo-pager">
                  {commitStack.length > 0 && (
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      disabled={loading}
                      onClick={() =>
                        void loadTab(
                          sessionId,
                          'commits',
                          commitStack[commitStack.length - 1],
                          commitStack.slice(0, -1),
                          generation.current
                        )
                      }
                    >
                      {t.prev}
                    </button>
                  )}
                  {commitPage.nextCursor && (
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      disabled={loading}
                      onClick={() =>
                        void loadTab(
                          sessionId,
                          'commits',
                          commitPage.nextCursor ?? undefined,
                          pushRepoCursor(commitStack, commitCursor),
                          generation.current
                        )
                      }
                    >
                      {t.next}
                    </button>
                  )}
                </div>
              )}
            </>
          )}

          {tab === 'worktrees' &&
            renderWorktreeList(
              worktreePage,
              worktreeStack,
              worktreeCursor,
              (nextCursor, nextStack) =>
                void loadTab(sessionId, 'worktrees', nextCursor, nextStack, generation.current),
              'next-repo-worktrees',
              'next-repo-worktree-row'
            )}
        </>
      )}
    </ToolPanel>
  )
}
