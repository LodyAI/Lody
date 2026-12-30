import { useEffect, useRef, useState } from 'react'
import type { Client } from './client'
import type { Copy } from './i18n'
import type {
  MachineStatusResult,
  ProjectDetailResult,
  ProjectPreflightRemoveResult,
  ProjectSummary,
  ProjectsApi
} from './projects-api'
import './projects.css'

const PAGE_LIMIT = 20
const BRANCH_LIMIT = 20
const MAX_BRANCH_QUERY = 128

interface ProjectsPanelProps {
  client: Client
  copy: Copy
  sessionId: string | null
  onClose: () => void
  onChange: () => void
}

function getLabels(isZh: boolean) {
  return isZh
    ? {
        title: '项目与本机',
        close: '关闭',
        refresh: '刷新',
        add: '添加项目',
        adding: '选择中…',
        back: '返回列表',
        loading: '加载中…',
        empty: '暂无已注册项目',
        prev: '上一页',
        next: '下一页',
        first: '首页',
        retry: '重试',
        machineFailed: '无法读取本机状态',
        listFailed: '无法加载项目列表',
        detailFailed: '无法读取项目详情',
        branchFailed: '无法加载分支',
        addFailed: '无法添加所选项目',
        preflightFailed: '无法检查关联工作树',
        removeFailed: '移除项目失败',
        connected: '在线',
        offline: '离线',
        turns: (n: number) => `${n} 个运行中`,
        projectId: 'ID',
        repo: '仓库',
        branch: '分支',
        defaultBranch: '默认分支',
        nonGit: '非 Git',
        submodules: '子模块',
        branches: '分支列表',
        showBranches: '加载分支',
        hideBranches: '收起分支',
        branchFilter: '筛选分支',
        noBranches: '无匹配分支',
        truncated: '已截断',
        remove: '移除项目',
        checking: '检查中…',
        removing: '移除中…',
        confirmRemove: '确认移除',
        cancel: '取消',
        clean: (n: number) => `干净 ${n}`,
        dirty: (n: number) => `未提交 ${n}`,
        failed: (n: number) => `异常 ${n}`,
        dirtyOnlyNote: '仅移除登记，不删除磁盘文件'
      }
    : {
        title: 'Projects & Machine',
        close: 'Close',
        refresh: 'Refresh',
        add: 'Add project',
        adding: 'Choosing…',
        back: 'Back',
        loading: 'Loading…',
        empty: 'No local projects registered',
        prev: 'Previous',
        next: 'Next',
        first: 'First',
        retry: 'Retry',
        machineFailed: 'Could not read machine status',
        listFailed: 'Could not load projects',
        detailFailed: 'Could not load project details',
        branchFailed: 'Could not load branches',
        addFailed: 'Could not add selected project',
        preflightFailed: 'Could not inspect linked worktrees',
        removeFailed: 'Could not remove project',
        connected: 'Online',
        offline: 'Offline',
        turns: (n: number) => `${n} active`,
        projectId: 'ID',
        repo: 'Repo',
        branch: 'Branch',
        defaultBranch: 'Default',
        nonGit: 'Non-git',
        submodules: 'Submodules',
        branches: 'Branches',
        showBranches: 'Load branches',
        hideBranches: 'Hide branches',
        branchFilter: 'Filter branches',
        noBranches: 'No matching branches',
        truncated: 'Truncated',
        remove: 'Remove project',
        checking: 'Checking…',
        removing: 'Removing…',
        confirmRemove: 'Confirm remove',
        cancel: 'Cancel',
        clean: (n: number) => `Clean ${n}`,
        dirty: (n: number) => `Dirty ${n}`,
        failed: (n: number) => `Failed ${n}`,
        dirtyOnlyNote: 'Unregisters only; files stay on disk'
      }
}

function errMessage(reason: unknown, fallback: string): string {
  if (reason instanceof Error && reason.message.trim()) {
    const code = reason.message.trim()
    if (['stale', 'unauthorized', 'busy', 'closed', 'unsupported'].includes(code)) {
      return `${fallback} (${code})`
    }
  }
  return fallback
}

function projectSubtitle(project: ProjectSummary, nonGitLabel: string): string {
  const git = project.gitSummary
  if (!git) return project.projectId
  if (!git.git) return nonGitLabel
  const parts: string[] = []
  if (git.githubRepoFullName) parts.push(git.githubRepoFullName)
  else if (git.remoteRepo?.repoPath) parts.push(git.remoteRepo.repoPath)
  if (git.currentBranch) parts.push(git.currentBranch)
  return parts.length > 0 ? parts.join(' · ') : project.projectId
}

export function ProjectsPanel({ client, copy, sessionId, onClose, onChange }: ProjectsPanelProps) {
  const isZh = copy.send === '发送'
  const text = getLabels(isZh)
  const { projects: api, chooseProject: chooser } = client
  const scopeGenRef = useRef(0)
  const listReqRef = useRef(0)
  const machineReqRef = useRef(0)
  const detailReqRef = useRef(0)
  const actionReqRef = useRef(0)

  const [machine, setMachine] = useState<MachineStatusResult | null>(null)
  const [machineError, setMachineError] = useState<string | null>(null)

  const [items, setItems] = useState<ProjectSummary[]>([])
  const [cursorStack, setCursorStack] = useState<(string | undefined)[]>([])
  const [currentAfter, setCurrentAfter] = useState<string | undefined>(undefined)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [listLoading, setListLoading] = useState(false)
  const [listError, setListError] = useState<string | null>(null)
  const [failedAfter, setFailedAfter] = useState<string | undefined>(undefined)

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<ProjectDetailResult | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)

  const [branchesOpen, setBranchesOpen] = useState(false)
  const [branchQuery, setBranchQuery] = useState('')
  const [branchCursor, setBranchCursor] = useState<string | undefined>(undefined)
  const [branchFailedCursor, setBranchFailedCursor] = useState<string | undefined>(undefined)
  const [branchLoading, setBranchLoading] = useState(false)
  const [branchError, setBranchError] = useState<string | null>(null)

  const [choosing, setChoosing] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)

  const [preflight, setPreflight] = useState<ProjectPreflightRemoveResult | null>(null)
  const [preflightLoading, setPreflightLoading] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)

  const loadMachine = async (activeApi: ProjectsApi, scopeGen: number) => {
    const reqId = ++machineReqRef.current
    try {
      const res = await activeApi.machine()
      if (scopeGenRef.current !== scopeGen || machineReqRef.current !== reqId) return
      setMachine(res)
      setMachineError(null)
    } catch (reason) {
      if (scopeGenRef.current !== scopeGen || machineReqRef.current !== reqId) return
      setMachineError(errMessage(reason, text.machineFailed))
    }
  }

  const loadList = async (
    activeApi: ProjectsApi,
    scopeGen: number,
    after: string | undefined,
    stack: (string | undefined)[]
  ) => {
    const reqId = ++listReqRef.current
    setListLoading(true)
    setListError(null)
    setFailedAfter(undefined)
    try {
      const listParams: { after?: string; limit?: number } = { limit: PAGE_LIMIT }
      if (after !== undefined) listParams.after = after
      const res = await activeApi.list(listParams)
      if (scopeGenRef.current !== scopeGen || listReqRef.current !== reqId) return
      setItems(res.items)
      setNextCursor(res.next)
      setCurrentAfter(after)
      setCursorStack(stack)
      setListLoading(false)
    } catch (reason) {
      if (scopeGenRef.current !== scopeGen || listReqRef.current !== reqId) return
      setFailedAfter(after)
      setListLoading(false)
      setListError(errMessage(reason, text.listFailed))
    }
  }

  const loadDetail = async (
    activeApi: ProjectsApi,
    scopeGen: number,
    projectId: string,
    opts?: { includeBranches?: boolean; query?: string; cursor?: string }
  ) => {
    const reqId = ++detailReqRef.current
    const includeBranches = opts?.includeBranches ?? false
    if (includeBranches) setBranchLoading(true)
    else setDetailLoading(true)
    setDetailError(null)
    setBranchError(null)
    if (includeBranches) setBranchFailedCursor(undefined)
    try {
      const detailParams: Parameters<ProjectsApi['detail']>[0] = {
        projectId,
        includeBranches
      }
      if (includeBranches) {
        if (opts?.query !== undefined) detailParams.branchQuery = opts.query
        if (opts?.cursor !== undefined) detailParams.branchCursor = opts.cursor
        detailParams.branchLimit = BRANCH_LIMIT
      }
      const res = await activeApi.detail(detailParams)
      if (
        scopeGenRef.current !== scopeGen ||
        detailReqRef.current !== reqId ||
        res.project.projectId !== projectId
      ) {
        return
      }
      setDetail(res)
      setDetailLoading(false)
      setBranchLoading(false)
      if (includeBranches) {
        setBranchCursor(opts?.cursor)
        setBranchFailedCursor(undefined)
      }
    } catch (reason) {
      if (scopeGenRef.current !== scopeGen || detailReqRef.current !== reqId) return
      setDetailLoading(false)
      setBranchLoading(false)
      if (includeBranches) {
        setBranchFailedCursor(opts?.cursor)
        setBranchError(errMessage(reason, text.branchFailed))
      } else {
        setDetailError(errMessage(reason, text.detailFailed))
      }
    }
  }

  // Reset all scoped state whenever client changes.
  useEffect(() => {
    const scopeGen = ++scopeGenRef.current
    listReqRef.current += 1
    machineReqRef.current += 1
    detailReqRef.current += 1
    actionReqRef.current += 1

    setMachine(null)
    setMachineError(null)
    setItems([])
    setCursorStack([])
    setCurrentAfter(undefined)
    setNextCursor(null)
    setListError(null)
    setFailedAfter(undefined)
    setSelectedId(null)
    setDetail(null)
    setDetailError(null)
    setBranchesOpen(false)
    setBranchQuery('')
    setBranchCursor(undefined)
    setBranchFailedCursor(undefined)
    setBranchError(null)
    setChoosing(false)
    setAddError(null)
    setPreflight(null)
    setPreflightLoading(false)
    setRemoving(false)
    setActionError(null)

    if (api) {
      void loadMachine(api, scopeGen)
      void loadList(api, scopeGen, undefined, [])
    }
    return () => {
      scopeGenRef.current += 1
    }
  }, [client])

  // Clear pending destructive confirmations and cancel in-flight action callbacks on session switch.
  useEffect(() => {
    actionReqRef.current += 1
    setPreflight(null)
    setPreflightLoading(false)
    setRemoving(false)
    setActionError(null)
    setAddError(null)
    setChoosing(false)
  }, [sessionId])

  const openProject = (projectId: string) => {
    actionReqRef.current += 1
    setSelectedId(projectId)
    setDetail(null)
    setDetailError(null)
    setBranchesOpen(false)
    setBranchQuery('')
    setBranchCursor(undefined)
    setBranchFailedCursor(undefined)
    setBranchError(null)
    setPreflight(null)
    setPreflightLoading(false)
    setRemoving(false)
    setActionError(null)
    void loadDetail(api, scopeGenRef.current, projectId)
  }

  const closeDetail = () => {
    detailReqRef.current += 1
    actionReqRef.current += 1
    setSelectedId(null)
    setDetail(null)
    setDetailError(null)
    setBranchesOpen(false)
    setBranchError(null)
    setPreflight(null)
    setPreflightLoading(false)
    setRemoving(false)
    setActionError(null)
  }

  const handleRefresh = () => {
    const scopeGen = scopeGenRef.current
    void loadMachine(api, scopeGen)
    if (selectedId) {
      const refreshOpts: { includeBranches: boolean; query?: string; cursor?: string } = {
        includeBranches: branchesOpen
      }
      const trimmed = branchQuery.trim()
      if (branchesOpen && trimmed) refreshOpts.query = trimmed
      if (branchesOpen && branchCursor !== undefined) refreshOpts.cursor = branchCursor
      void loadDetail(api, scopeGen, selectedId, refreshOpts)
    } else {
      void loadList(api, scopeGen, currentAfter, cursorStack)
    }
  }

  const handleAddProject = async () => {
    if (choosing) return
    const scopeGen = scopeGenRef.current
    const actionId = ++actionReqRef.current
    setChoosing(true)
    setAddError(null)
    try {
      const createdId = await chooser()
      if (scopeGenRef.current !== scopeGen || actionReqRef.current !== actionId) return
      setChoosing(false)
      if (!createdId) return
      onChange()
      void loadList(api, scopeGen, undefined, [])
      openProject(createdId)
    } catch (reason) {
      if (scopeGenRef.current !== scopeGen || actionReqRef.current !== actionId) return
      setChoosing(false)
      setAddError(errMessage(reason, text.addFailed))
    }
  }

  const handlePreflightRemove = async () => {
    if (!selectedId || preflightLoading || removing) return
    const scopeGen = scopeGenRef.current
    const actionId = ++actionReqRef.current
    const targetId = selectedId
    setPreflightLoading(true)
    setActionError(null)
    setPreflight(null)
    try {
      const res = await api.preflightRemove(targetId)
      if (
        scopeGenRef.current !== scopeGen ||
        actionReqRef.current !== actionId ||
        res.projectId !== targetId
      ) {
        return
      }
      setPreflight(res)
      setPreflightLoading(false)
    } catch (reason) {
      if (scopeGenRef.current !== scopeGen || actionReqRef.current !== actionId) return
      setPreflightLoading(false)
      setActionError(errMessage(reason, text.preflightFailed))
    }
  }

  const handleConfirmRemove = async () => {
    if (!selectedId || !preflight || preflight.projectId !== selectedId || removing) return
    const scopeGen = scopeGenRef.current
    const actionId = ++actionReqRef.current
    const targetId = selectedId
    const confirmToken = preflight.confirmToken
    setRemoving(true)
    setActionError(null)
    try {
      const res = await api.remove(targetId, confirmToken)
      if (
        scopeGenRef.current !== scopeGen ||
        actionReqRef.current !== actionId ||
        res.projectId !== targetId
      ) {
        return
      }
      setRemoving(false)
      closeDetail()
      onChange()
      void loadList(api, scopeGen, undefined, [])
    } catch (reason) {
      if (scopeGenRef.current !== scopeGen || actionReqRef.current !== actionId) return
      setRemoving(false)
      setPreflight(null)
      setActionError(errMessage(reason, text.removeFailed))
    }
  }

  const handleToggleBranches = () => {
    if (!selectedId) return
    if (branchesOpen) {
      setBranchesOpen(false)
      setBranchError(null)
      return
    }
    setBranchesOpen(true)
    setBranchCursor(undefined)
    setBranchFailedCursor(undefined)
    const opts: { includeBranches: boolean; query?: string } = { includeBranches: true }
    const trimmed = branchQuery.trim()
    if (trimmed) opts.query = trimmed
    void loadDetail(api, scopeGenRef.current, selectedId, opts)
  }

  const handleApplyBranchFilter = (cursor?: string) => {
    if (!selectedId) return
    const trimmed = branchQuery.trim().slice(0, MAX_BRANCH_QUERY)
    const opts: { includeBranches: boolean; query?: string; cursor?: string } = {
      includeBranches: true
    }
    if (trimmed) opts.query = trimmed
    if (cursor !== undefined) opts.cursor = cursor
    void loadDetail(api, scopeGenRef.current, selectedId, opts)
  }

  const machineDot = machineError ? 'err' : machine?.connected ? 'ok' : machine ? 'off' : 'err'

  const handleKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (preflight) {
        setPreflight(null)
        setActionError(null)
      } else if (selectedId) {
        closeDetail()
      } else {
        onClose()
      }
    }
  }

  const preflightWarnings = preflight ? [...preflight.dirty, ...preflight.failed] : []

  return (
    <section
      className="nxp-panel nx-no-drag"
      aria-label={text.title}
      data-testid="next-projects-panel"
      onKeyDown={handleKeyDown}
    >
      <div className="nxp-head">
        <h2 className="nxp-title">{text.title}</h2>
        <div className="nxp-head-actions">
          <button
            type="button"
            className="nxp-btn nxp-btn-icon"
            title={text.refresh}
            aria-label={text.refresh}
            disabled={listLoading || detailLoading || removing}
            onClick={handleRefresh}
          >
            ↻
          </button>
          <button
            type="button"
            data-testid="next-projects-add"
            className="nxp-btn nxp-btn-accent"
            disabled={choosing || removing}
            onClick={() => void handleAddProject()}
          >
            {choosing ? text.adding : text.add}
          </button>
          <button
            type="button"
            className="nxp-btn nxp-btn-icon"
            title={text.close}
            aria-label={text.close}
            onClick={onClose}
          >
            ×
          </button>
        </div>
      </div>

      <div className="nxp-machine">
        <span className="nxp-dot" data-state={machineDot} />
        <span className="nxp-machine-id nxp-mono">{machine?.machineId ?? client.machineId}</span>
        <span className="nxp-machine-meta">
          {machineError
            ? text.offline
            : machine
              ? machine.activeAgentTurns > 0
                ? text.turns(machine.activeAgentTurns)
                : machine.connected
                  ? text.connected
                  : text.offline
              : text.loading}
        </span>
      </div>

      {addError ? (
        <div className="nxp-banner">
          <span className="nxp-banner-text">{addError}</span>
          <button type="button" className="nxp-btn" onClick={() => setAddError(null)}>
            ×
          </button>
        </div>
      ) : null}

      <div className="nxp-body">
        {selectedId ? (
          <div className="nxp-detail">
            <div className="nxp-detail-head">
              <button type="button" className="nxp-btn" disabled={removing} onClick={closeDetail}>
                ← {text.back}
              </button>
              <span className="nxp-detail-name">{detail?.project.name ?? selectedId}</span>
            </div>

            {detailLoading ? <div className="nxp-empty">{text.loading}</div> : null}

            {detailError ? (
              <div className="nxp-banner">
                <span className="nxp-banner-text">{detailError}</span>
                <button
                  type="button"
                  className="nxp-btn"
                  onClick={() => void loadDetail(api, scopeGenRef.current, selectedId)}
                >
                  {text.retry}
                </button>
              </div>
            ) : null}

            {detail ? (
              <>
                <div className="nxp-kv">
                  <div className="nxp-kv-row">
                    <span className="nxp-kv-key">{text.projectId}</span>
                    <span className="nxp-kv-val nxp-mono">{detail.project.projectId}</span>
                  </div>
                  {detail.gitSummary.githubRepoFullName ||
                  detail.gitSummary.remoteRepo?.repoPath ? (
                    <div className="nxp-kv-row">
                      <span className="nxp-kv-key">{text.repo}</span>
                      <span className="nxp-kv-val nxp-mono">
                        {detail.gitSummary.githubRepoFullName ??
                          detail.gitSummary.remoteRepo?.repoPath}
                      </span>
                    </div>
                  ) : null}
                  <div className="nxp-kv-row">
                    <span className="nxp-kv-key">{text.branch}</span>
                    <span className="nxp-kv-val nxp-mono">
                      {detail.gitSummary.git
                        ? (detail.gitSummary.currentBranch ?? '—')
                        : text.nonGit}
                    </span>
                  </div>
                  {detail.gitSummary.defaultBranch ? (
                    <div className="nxp-kv-row">
                      <span className="nxp-kv-key">{text.defaultBranch}</span>
                      <span className="nxp-kv-val nxp-mono">{detail.gitSummary.defaultBranch}</span>
                    </div>
                  ) : null}
                  {detail.memberProbe.submodules.length > 0 ? (
                    <div className="nxp-kv-row">
                      <span className="nxp-kv-key">{text.submodules}</span>
                      <span className="nxp-kv-val">
                        {detail.memberProbe.submodules.length}
                        {detail.memberProbe.submodulesTruncated ? '+' : ''}
                      </span>
                    </div>
                  ) : null}
                </div>

                {detail.gitSummary.git ? (
                  <div className="nxp-section">
                    <div className="nxp-section-head">
                      <span>{text.branches}</span>
                      <button
                        type="button"
                        className="nxp-btn"
                        disabled={branchLoading}
                        onClick={handleToggleBranches}
                      >
                        {branchesOpen ? text.hideBranches : text.showBranches}
                      </button>
                    </div>

                    {branchesOpen ? (
                      <>
                        <form
                          onSubmit={(event) => {
                            event.preventDefault()
                            handleApplyBranchFilter()
                          }}
                        >
                          <input
                            type="text"
                            className="nxp-input"
                            value={branchQuery}
                            maxLength={MAX_BRANCH_QUERY}
                            placeholder={text.branchFilter}
                            aria-label={text.branchFilter}
                            disabled={branchLoading}
                            onChange={(event) => setBranchQuery(event.target.value)}
                          />
                        </form>

                        {branchError ? (
                          <div className="nxp-banner">
                            <span className="nxp-banner-text">{branchError}</span>
                            <button
                              type="button"
                              className="nxp-btn"
                              onClick={() => handleApplyBranchFilter(branchFailedCursor)}
                            >
                              {text.retry}
                            </button>
                          </div>
                        ) : null}

                        {branchLoading ? (
                          <div className="nxp-empty">{text.loading}</div>
                        ) : detail.branches ? (
                          detail.branches.branches.length === 0 ? (
                            <div className="nxp-empty">{text.noBranches}</div>
                          ) : (
                            <>
                              <div className="nxp-branch-list">
                                {detail.branches.branches.map((branch) => (
                                  <div
                                    key={branch}
                                    className="nxp-branch-item"
                                    data-current={branch === detail.branches?.currentBranch}
                                  >
                                    {branch}
                                  </div>
                                ))}
                              </div>
                              {branchCursor !== undefined || detail.branches.nextCursor ? (
                                <div className="nxp-pager">
                                  {branchCursor !== undefined ? (
                                    <button
                                      type="button"
                                      className="nxp-btn"
                                      onClick={() => handleApplyBranchFilter()}
                                    >
                                      {text.first}
                                    </button>
                                  ) : null}
                                  {detail.branches.nextCursor ? (
                                    <button
                                      type="button"
                                      className="nxp-btn"
                                      onClick={() =>
                                        handleApplyBranchFilter(
                                          detail.branches?.nextCursor ?? undefined
                                        )
                                      }
                                    >
                                      {text.next}
                                    </button>
                                  ) : null}
                                </div>
                              ) : null}
                            </>
                          )
                        ) : null}
                      </>
                    ) : null}
                  </div>
                ) : null}

                {actionError ? (
                  <div className="nxp-banner">
                    <span className="nxp-banner-text">{actionError}</span>
                    <button type="button" className="nxp-btn" onClick={() => setActionError(null)}>
                      ×
                    </button>
                  </div>
                ) : null}

                {detail.capabilities.remove ? (
                  <div className="nxp-section">
                    {preflight ? (
                      <div className="nxp-preflight">
                        <div className="nxp-preflight-counts">
                          <span>{text.clean(preflight.cleanCount)}</span>
                          <span>{text.dirty(preflight.dirtyCount)}</span>
                          <span>{text.failed(preflight.failedCount)}</span>
                          {preflight.truncated ? <span>{text.truncated}</span> : null}
                        </div>
                        {preflightWarnings.length > 0 ? (
                          <div className="nxp-preflight-items">
                            {preflightWarnings.slice(0, 6).map((item) => (
                              <div key={item.sessionId} className="nxp-preflight-item">
                                {item.title}
                              </div>
                            ))}
                          </div>
                        ) : null}
                        <div className="nxp-row-sub">{text.dirtyOnlyNote}</div>
                        <div className="nxp-actions">
                          <button
                            type="button"
                            className="nxp-btn"
                            disabled={removing}
                            onClick={() => setPreflight(null)}
                          >
                            {text.cancel}
                          </button>
                          <button
                            type="button"
                            data-testid="next-projects-confirm-remove"
                            className="nxp-btn nxp-btn-danger"
                            disabled={removing}
                            onClick={() => void handleConfirmRemove()}
                          >
                            {removing ? text.removing : text.confirmRemove}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="nxp-actions">
                        <button
                          type="button"
                          data-testid="next-projects-remove"
                          className="nxp-btn nxp-btn-danger"
                          disabled={preflightLoading || removing}
                          onClick={() => void handlePreflightRemove()}
                        >
                          {preflightLoading ? text.checking : text.remove}
                        </button>
                      </div>
                    )}
                  </div>
                ) : null}
              </>
            ) : null}
          </div>
        ) : (
          <>
            {listError ? (
              <div className="nxp-banner">
                <span className="nxp-banner-text">{listError}</span>
                <button
                  type="button"
                  className="nxp-btn"
                  onClick={() => void loadList(api, scopeGenRef.current, failedAfter, cursorStack)}
                >
                  {text.retry}
                </button>
              </div>
            ) : null}

            {listLoading && items.length === 0 ? (
              <div className="nxp-empty">{text.loading}</div>
            ) : items.length === 0 && !listError ? (
              <div className="nxp-empty">{text.empty}</div>
            ) : (
              <div className="nxp-list">
                {items.map((project) => (
                  <button
                    key={project.projectId}
                    type="button"
                    className="nxp-row"
                    aria-current={selectedId === project.projectId || undefined}
                    onClick={() => openProject(project.projectId)}
                  >
                    <span className="nxp-row-name">{project.name}</span>
                    <span className="nxp-row-sub">{projectSubtitle(project, text.nonGit)}</span>
                  </button>
                ))}
              </div>
            )}

            {cursorStack.length > 0 || nextCursor !== null ? (
              <div className="nxp-pager">
                {cursorStack.length > 0 ? (
                  <button
                    type="button"
                    className="nxp-btn"
                    disabled={listLoading}
                    onClick={() => {
                      const prevStack = cursorStack.slice(0, -1)
                      const prevAfter = cursorStack[cursorStack.length - 1]
                      void loadList(api, scopeGenRef.current, prevAfter, prevStack)
                    }}
                  >
                    {text.prev}
                  </button>
                ) : null}
                {nextCursor !== null ? (
                  <button
                    type="button"
                    className="nxp-btn"
                    disabled={listLoading}
                    onClick={() => {
                      void loadList(api, scopeGenRef.current, nextCursor, [
                        ...cursorStack,
                        currentAfter
                      ])
                    }}
                  >
                    {text.next}
                  </button>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  )
}
