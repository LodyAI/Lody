import { useEffect, useId, useMemo, useState } from 'react'
import {
  branchApi,
  validateTabTitle,
  type BranchClient,
  type ForkResponse,
  type ForkTargetContext,
  type RelationRef,
  type SessionRelations
} from './branch-api'
import { detectLocale } from './i18n'
import {
  ToolPanel,
  toolError,
  useToolGeneration,
  type PanelProps,
  type ToolNotice
} from './WorkspaceTools'
import './branch.css'

type ContextKind = ForkTargetContext['kind']

const labels = {
  en: {
    relationsTitle: 'Relations',
    loading: 'Loading relations…',
    parentSession: 'Physical container',
    parentConversation: 'Logical parent',
    openedBy: 'Opened by',
    openedByRoot: 'Origin root',
    none: 'None',
    missing: 'Not found',
    restricted: 'No access',
    archived: 'Archived',
    childrenUnavailable: 'Child session list is unavailable in this view.',
    setParentTitle: 'Logical parent',
    parentLabel: 'Parent root session ID',
    parentPlaceholder: 'Root session ID',
    saveParent: 'Set parent',
    detachParent: 'Clear parent',
    childTabLocked: 'Child tabs cannot change their logical parent.',
    parentSaved: 'Logical parent updated.',
    parentCleared: 'Logical parent cleared.',
    forkTitle: 'Fork session',
    turnLabel: 'Assistant turn ID',
    turnPlaceholder: 'Completed assistant turn ID',
    contextLabel: 'Target context',
    contextShared: 'Shared workspace',
    contextNewSession: 'New session',
    contextNewWorktree: 'New worktree',
    sidePanel: 'Open in side panel',
    fork: 'Fork',
    forking: 'Forking…',
    confirmDirty: 'Confirm dirty worktree fork',
    dirtyPrompt: 'Source worktree has uncommitted changes. Confirm to fork with a new worktree.',
    forkSuccess: 'Fork requested.',
    forkCompleted: 'Fork completed.',
    forkFailed: 'Fork failed.',
    targetId: 'Target session',
    reason: 'Reason',
    partial: 'Partial result',
    invalidRequest: 'Check the session ID or turn ID and try again.',
    tabsTitle: 'Tabs',
    tabTitleLabel: 'New tab title',
    tabTitlePlaceholder: 'Short tab title',
    openTab: 'Go to tab',
    createTab: 'Create tab',
    creatingTab: 'Creating…',
    closeTab: 'Close tab',
    reopenTab: 'Reopen tab',
    tabCreated: 'Tab created.',
    tabAlreadyExists: 'Tab already exists (reused).',
    tabClosed: 'Tab closed.',
    tabReopened: 'Tab reopened.',
    tabParentUnavailable: 'Parent session link is missing, inaccessible, or archived.',
    tabOpenState: 'Open',
    tabClosedState: 'Closed',
    invalidTabTitle: 'Enter a valid tab title (1–256 UTF-8 bytes, no control characters).'
  },
  zh: {
    relationsTitle: '会话关系',
    loading: '正在加载会话关系…',
    parentSession: '物理容器会话',
    parentConversation: '逻辑父会话',
    openedBy: '创建来源会话',
    openedByRoot: '来源根会话',
    none: '无',
    missing: '不存在',
    restricted: '无权访问',
    archived: '已归档',
    childrenUnavailable: '当前视图暂不提供子会话列表。',
    setParentTitle: '调整逻辑父会话',
    parentLabel: '父根会话 ID',
    parentPlaceholder: '输入根会话 ID',
    saveParent: '设置父会话',
    detachParent: '解除父会话',
    childTabLocked: '子标签页不可修改逻辑父会话。',
    parentSaved: '逻辑父会话已更新。',
    parentCleared: '已解除逻辑父会话。',
    forkTitle: '分叉会话',
    turnLabel: '助手轮次 ID',
    turnPlaceholder: '已完成的助手轮次 ID',
    contextLabel: '目标上下文',
    contextShared: '共享工作区',
    contextNewSession: '新会话',
    contextNewWorktree: '新工作树',
    sidePanel: '在侧栏打开',
    fork: '分叉',
    forking: '分叉中…',
    confirmDirty: '确认脏工作树分叉',
    dirtyPrompt: '源工作树存在未提交改动，确认后将基于新工作树分叉。',
    forkSuccess: '分叉请求已接受。',
    forkCompleted: '分叉已完成。',
    forkFailed: '分叉失败。',
    targetId: '目标会话',
    reason: '原因',
    partial: '部分完成',
    invalidRequest: '请检查会话 ID 或轮次 ID 后重试。',
    tabsTitle: '标签页',
    tabTitleLabel: '新标签页标题',
    tabTitlePlaceholder: '输入简短标题',
    openTab: '前往标签页',
    createTab: '新建标签页',
    creatingTab: '创建中…',
    closeTab: '关闭标签页',
    reopenTab: '重新打开标签页',
    tabCreated: '标签页已创建。',
    tabAlreadyExists: '标签页已存在（已复用）。',
    tabClosed: '标签页已关闭。',
    tabReopened: '标签页已重新打开。',
    tabParentUnavailable: '父会话关联缺失、无权访问或已归档，不可操作。',
    tabOpenState: '已打开',
    tabClosedState: '已关闭',
    invalidTabTitle: '请输入有效的标签页标题（1–256 UTF-8 字节，不含控制字符）。'
  }
}

function makeTargetSessionId(): string {
  return crypto.randomUUID().toLowerCase()
}

function renderRef(ref: RelationRef | null, t: (typeof labels)['en']) {
  if (!ref) return <span className="nx-tool-muted">{t.none}</span>
  return (
    <>
      {ref.exists && ref.accessible && ref.title ? <span>{ref.title}</span> : null}
      <span className="nxb-id">{ref.id}</span>
      {!ref.exists && <span className="nxb-badge">{t.missing}</span>}
      {ref.exists && !ref.accessible && <span className="nxb-badge">{t.restricted}</span>}
      {ref.exists && ref.accessible && ref.archived && (
        <span className="nxb-badge">{t.archived}</span>
      )}
    </>
  )
}

export function BranchPanel({ client, sessionId, onClose, onChange, onLocate }: PanelProps) {
  const t = labels[detectLocale()]
  const parentFieldId = useId()
  const tabTitleFieldId = useId()
  const turnFieldId = useId()
  const contextFieldId = useId()
  const generation = useToolGeneration()

  const api = useMemo(() => {
    const call = (client as unknown as Partial<BranchClient>).branch
    return branchApi(async <T,>(data: unknown) => {
      if (typeof call !== 'function') throw new Error('unsupported')
      return (await call.call(client, data)) as T
    })
  }, [client])

  const [relations, setRelations] = useState<SessionRelations | null>(null)
  const [busy, setBusy] = useState<'relations' | 'setParent' | 'fork' | 'tab' | null>('relations')
  const [notice, setNotice] = useState<ToolNotice>(null)

  const [parentInput, setParentInput] = useState('')
  const [tabTitleInput, setTabTitleInput] = useState('')
  const [pendingTabId, setPendingTabId] = useState<string | null>(null)
  const [lastTab, setLastTab] = useState<{
    sessionId: string
    parentSessionId: string
    title?: string
    isTabClosed: boolean
  } | null>(null)
  const [turnInput, setTurnInput] = useState('')
  const [contextKind, setContextKind] = useState<ContextKind>('shared')
  const [sidePanel, setSidePanel] = useState(false)
  const [pendingTargetId, setPendingTargetId] = useState<string | null>(null)
  const [forkResult, setForkResult] = useState<ForkResponse | null>(null)

  const disabled = !sessionId || busy !== null
  const isChildTab = Boolean(relations?.parentSessionId)
  const parentAccessible = Boolean(
    relations?.parentSessionId?.exists &&
    relations.parentSessionId.accessible &&
    !relations.parentSessionId.archived
  )
  const parentId = relations?.parentSessionId?.id ?? sessionId
  const canToggleCurrentTab = Boolean(
    relations && !relations.archived && parentAccessible && relations.isTabClosed !== null
  )
  const canCreateTab = Boolean(
    relations && !relations.archived && (!isChildTab || canToggleCurrentTab)
  )
  const dirtyPending =
    forkResult?.disposition === 'confirmation-required' &&
    forkResult.reason === 'SOURCE_WORKTREE_DIRTY' &&
    pendingTargetId !== null

  async function loadRelations() {
    if (!sessionId) return
    const id = ++generation.current
    setBusy('relations')
    try {
      const next = await api.relations(sessionId)
      if (generation.current !== id) return
      setRelations(next)
    } catch (error) {
      if (generation.current !== id) return
      setRelations(null)
      setNotice(toolError(error))
    } finally {
      if (generation.current === id) setBusy(null)
    }
  }

  useEffect(() => {
    setRelations(null)
    setNotice(null)
    setForkResult(null)
    setPendingTargetId(null)
    setPendingTabId(null)
    setLastTab(null)
    if (!sessionId) {
      setBusy(null)
      return
    }
    void loadRelations()
  }, [api, sessionId])

  function resetForkAttempt() {
    setPendingTargetId(null)
    setForkResult(null)
  }

  async function submitCreateTab() {
    if (disabled || !sessionId || !canCreateTab) return
    let validTitle: string
    try {
      validTitle = validateTabTitle(tabTitleInput)
    } catch {
      setNotice({ tone: 'error', text: t.invalidTabTitle })
      return
    }
    const targetSessionId = pendingTabId ?? makeTargetSessionId()
    const id = ++generation.current
    setPendingTabId(targetSessionId)
    setBusy('tab')
    setNotice(null)
    try {
      const created = await api.createTab({
        parentSessionId: sessionId,
        sessionId: targetSessionId,
        title: validTitle
      })
      if (generation.current !== id) return
      if (created.parentSessionId !== parentId) throw new Error('unconfirmed')
      setPendingTabId(null)
      setTabTitleInput('')
      setLastTab({
        sessionId: created.sessionId,
        parentSessionId: created.parentSessionId,
        title: created.title,
        isTabClosed: created.isTabClosed
      })
      setNotice({ tone: 'ok', text: created.created ? t.tabCreated : t.tabAlreadyExists })
      onChange()
    } catch (error) {
      if (generation.current !== id) return
      // Keep `pendingTabId` on unconfirmed/timeout so explicit retry reuses the same ID.
      const code = error instanceof Error ? error.message : ''
      if (code === 'invalidRequest' || code === 'unauthorized' || code === 'stale') {
        setPendingTabId(null)
      }
      setNotice(
        code === 'invalidRequest' ? { tone: 'error', text: t.invalidTabTitle } : toolError(error)
      )
    } finally {
      if (generation.current === id) setBusy(null)
    }
  }

  async function submitTabClosed(targetTabId: string, closed: boolean) {
    if (disabled || !sessionId) return
    const allowedCurrent = canToggleCurrentTab && targetTabId === sessionId
    const allowedKnown = lastTab !== null && lastTab.sessionId === targetTabId
    if (!allowedCurrent && !allowedKnown) return
    const id = ++generation.current
    setBusy('tab')
    setNotice(null)
    try {
      const updated = await api.setTabClosed(targetTabId, closed)
      if (generation.current !== id) return
      if (updated.parentSessionId !== parentId) throw new Error('unconfirmed')
      if (allowedCurrent) {
        setRelations((prev) => prev && { ...prev, isTabClosed: updated.isTabClosed })
        onChange()
        if (updated.isTabClosed && onLocate) {
          onClose()
          onLocate(updated.parentSessionId)
        }
        return
      }
      setLastTab((prev) => ({
        sessionId: updated.sessionId,
        parentSessionId: updated.parentSessionId,
        title: prev && prev.sessionId === updated.sessionId ? prev.title : undefined,
        isTabClosed: updated.isTabClosed
      }))
      setNotice({ tone: 'ok', text: updated.isTabClosed ? t.tabClosed : t.tabReopened })
      onChange()
    } catch (error) {
      if (generation.current !== id) return
      setNotice(toolError(error))
    } finally {
      if (generation.current === id) setBusy(null)
    }
  }

  async function submitParent(nextParent: string | null) {
    if (disabled || !sessionId || isChildTab) return
    const normalized = nextParent === null ? null : nextParent.trim()
    if (nextParent !== null && !normalized) {
      setNotice({ tone: 'error', text: t.invalidRequest })
      return
    }
    const id = ++generation.current
    setBusy('setParent')
    setNotice(null)
    try {
      const result = await api.setParent(sessionId, normalized)
      if (generation.current !== id) return
      setNotice({
        tone: 'ok',
        text: result.parentConversationId === null ? t.parentCleared : t.parentSaved
      })
      if (nextParent !== null) {
        setParentInput((current) => (current.trim() === normalized ? '' : current))
      }
      onChange()
      const refreshed = await api.relations(sessionId)
      if (generation.current !== id) return
      setRelations(refreshed)
    } catch (error) {
      if (generation.current !== id) return
      setNotice(
        error instanceof Error && error.message === 'invalidRequest'
          ? { tone: 'error', text: t.invalidRequest }
          : toolError(error)
      )
    } finally {
      if (generation.current === id) setBusy(null)
    }
  }

  async function submitFork(acknowledgeDirtySource: boolean) {
    if (disabled || !sessionId) return
    const turnId = turnInput.trim()
    if (!turnId) {
      setNotice({ tone: 'error', text: t.invalidRequest })
      return
    }
    const targetSessionId =
      acknowledgeDirtySource && pendingTargetId ? pendingTargetId : makeTargetSessionId()
    const targetContext: ForkTargetContext =
      contextKind === 'new-worktree'
        ? acknowledgeDirtySource
          ? { kind: 'new-worktree', acknowledgeDirtySource: true }
          : { kind: 'new-worktree' }
        : { kind: contextKind }

    const id = ++generation.current
    setBusy('fork')
    setNotice(null)
    if (!acknowledgeDirtySource) {
      setPendingTargetId(targetSessionId)
      setForkResult(null)
    }
    try {
      const result = await api.fork({
        sourceSessionId: sessionId,
        sourceTurnId: turnId,
        targetSessionId,
        targetContext,
        targetPlacement: contextKind === 'shared' && sidePanel ? 'side-panel' : undefined
      })
      if (generation.current !== id) return
      setForkResult(result)
      if (
        result.disposition === 'confirmation-required' &&
        result.reason === 'SOURCE_WORKTREE_DIRTY'
      ) {
        setPendingTargetId(result.targetSessionId)
        setNotice({ tone: 'warn', text: t.dirtyPrompt })
      } else {
        setPendingTargetId(null)
        if (result.success) {
          setNotice({
            tone: 'ok',
            text: result.disposition === 'completed' ? t.forkCompleted : t.forkSuccess
          })
          onChange()
        } else {
          setNotice({
            tone: 'error',
            text: result.error?.message || result.reason || t.forkFailed
          })
        }
      }
    } catch (error) {
      if (generation.current !== id) return
      setPendingTargetId(null)
      setNotice(
        error instanceof Error && error.message === 'invalidRequest'
          ? { tone: 'error', text: t.invalidRequest }
          : toolError(error)
      )
    } finally {
      if (generation.current === id) setBusy(null)
    }
  }

  return (
    <ToolPanel
      tool="branch"
      onClose={onClose}
      notice={notice}
      refresh={
        disabled
          ? null
          : () => {
              setNotice(null)
              void loadRelations()
            }
      }
    >
      <section
        className="nxb-section"
        data-testid="next-branch-relations"
        aria-busy={busy === 'relations'}
      >
        <h3>{t.relationsTitle}</h3>
        {relations ? (
          <>
            <dl className="nxb-relations">
              <dt>{t.parentSession}</dt>
              <dd data-testid="next-branch-parent-session">
                {renderRef(relations.parentSessionId, t)}
              </dd>
              <dt>{t.parentConversation}</dt>
              <dd data-testid="next-branch-parent-conversation">
                {renderRef(relations.parentConversationId, t)}
              </dd>
              <dt>{t.openedBy}</dt>
              <dd data-testid="next-branch-opened-by">
                {renderRef(relations.openedBySessionId, t)}
              </dd>
              <dt>{t.openedByRoot}</dt>
              <dd data-testid="next-branch-opened-by-root">
                {renderRef(relations.openedByRootSessionId, t)}
              </dd>
            </dl>
            {!relations.childrenAvailable && (
              <div className="nx-tool-muted" data-testid="next-branch-children-unavailable">
                {t.childrenUnavailable}
              </div>
            )}
          </>
        ) : (
          <div className="nx-tool-muted">{busy === 'relations' ? t.loading : t.none}</div>
        )}
      </section>

      <section className="nxb-section" data-testid="next-branch-set-parent">
        <h3>{t.setParentTitle}</h3>
        {isChildTab && <div className="nx-tool-muted">{t.childTabLocked}</div>}
        <div className="nxb-field">
          <label htmlFor={parentFieldId}>{t.parentLabel}</label>
          <input
            id={parentFieldId}
            type="text"
            className="nx-new-input nx-focusable"
            data-testid="next-branch-parent-input"
            placeholder={t.parentPlaceholder}
            value={parentInput}
            onChange={(event) => setParentInput(event.target.value)}
            disabled={isChildTab}
          />
        </div>
        <div className="nx-tool-row">
          <button
            type="button"
            className="nx-send nx-focusable"
            data-testid="next-branch-parent-save"
            disabled={disabled || !relations || isChildTab || !parentInput.trim()}
            onClick={() => void submitParent(parentInput)}
          >
            {t.saveParent}
          </button>
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            data-testid="next-branch-parent-detach"
            disabled={disabled || !relations || isChildTab || !relations.parentConversationId}
            onClick={() => void submitParent(null)}
          >
            {t.detachParent}
          </button>
        </div>
      </section>

      <section className="nxb-section" data-testid="next-branch-tabs">
        <h3>{t.tabsTitle}</h3>
        {isChildTab && !parentAccessible && (
          <div className="nx-tool-muted" data-testid="next-branch-tab-locked">
            {t.tabParentUnavailable}
          </div>
        )}
        <div className="nxb-field">
          <label htmlFor={tabTitleFieldId}>{t.tabTitleLabel}</label>
          <input
            id={tabTitleFieldId}
            type="text"
            className="nx-new-input nx-focusable"
            data-testid="next-branch-tab-title-input"
            placeholder={t.tabTitlePlaceholder}
            value={tabTitleInput}
            disabled={disabled || !canCreateTab}
            onChange={(event) => {
              setTabTitleInput(event.target.value)
              setPendingTabId(null)
            }}
          />
        </div>
        <div className="nx-tool-row">
          <button
            type="button"
            className="nx-send nx-focusable"
            data-testid="next-branch-tab-create"
            disabled={disabled || !canCreateTab || !tabTitleInput.trim()}
            onClick={() => void submitCreateTab()}
          >
            {busy === 'tab' ? t.creatingTab : t.createTab}
          </button>
          {canToggleCurrentTab && sessionId && (
            <button
              type="button"
              className="nx-btn-ghost nx-focusable"
              data-testid={
                relations?.isTabClosed
                  ? 'next-branch-tab-reopen-current'
                  : 'next-branch-tab-close-current'
              }
              disabled={disabled}
              onClick={() => void submitTabClosed(sessionId, !relations?.isTabClosed)}
            >
              {relations?.isTabClosed ? t.reopenTab : t.closeTab}
            </button>
          )}
        </div>
        {lastTab && (
          <div
            className="nxb-result"
            data-testid="next-branch-tab-result"
            data-closed={lastTab.isTabClosed ? 'true' : 'false'}
          >
            <div>
              {lastTab.title ? <span>{lastTab.title} </span> : null}
              <span className="nxb-id">{lastTab.sessionId}</span>{' '}
              <span className="nxb-badge">
                {lastTab.isTabClosed ? t.tabClosedState : t.tabOpenState}
              </span>
            </div>
            <div className="nx-tool-row">
              {onLocate && !lastTab.isTabClosed && (
                <button
                  type="button"
                  className="nx-btn-ghost nx-focusable"
                  data-testid="next-branch-tab-open"
                  disabled={disabled}
                  onClick={() => {
                    onClose()
                    onLocate(lastTab.sessionId)
                  }}
                >
                  {t.openTab}
                </button>
              )}
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                data-testid={
                  lastTab.isTabClosed ? 'next-branch-tab-reopen' : 'next-branch-tab-close'
                }
                disabled={disabled}
                onClick={() => void submitTabClosed(lastTab.sessionId, !lastTab.isTabClosed)}
              >
                {lastTab.isTabClosed ? t.reopenTab : t.closeTab}
              </button>
            </div>
          </div>
        )}
      </section>

      <section className="nxb-section" data-testid="next-branch-fork-section">
        <h3>{t.forkTitle}</h3>
        <div className="nxb-field">
          <label htmlFor={turnFieldId}>{t.turnLabel}</label>
          <input
            id={turnFieldId}
            type="text"
            className="nx-new-input nx-focusable"
            data-testid="next-branch-turn-input"
            placeholder={t.turnPlaceholder}
            value={turnInput}
            onChange={(event) => {
              setTurnInput(event.target.value)
              resetForkAttempt()
            }}
          />
        </div>
        <div className="nxb-field">
          <label htmlFor={contextFieldId}>{t.contextLabel}</label>
          <select
            id={contextFieldId}
            className="nx-new-input nx-focusable"
            data-testid="next-branch-context"
            value={contextKind}
            onChange={(event) => {
              const next = event.target.value as ContextKind
              setContextKind(next)
              if (next !== 'shared') setSidePanel(false)
              resetForkAttempt()
            }}
          >
            <option value="shared">{t.contextShared}</option>
            <option value="new-session">{t.contextNewSession}</option>
            <option value="new-worktree">{t.contextNewWorktree}</option>
          </select>
        </div>
        <label className="nxb-check">
          <input
            type="checkbox"
            data-testid="next-branch-side-panel"
            checked={contextKind === 'shared' && sidePanel}
            disabled={contextKind !== 'shared'}
            onChange={(event) => {
              setSidePanel(event.target.checked)
              resetForkAttempt()
            }}
          />
          {t.sidePanel}
        </label>
        <div className="nx-tool-row">
          <button
            type="button"
            className="nx-send nx-focusable"
            data-testid="next-branch-fork"
            disabled={disabled || !turnInput.trim()}
            onClick={() => void submitFork(false)}
          >
            {busy === 'fork' ? t.forking : t.fork}
          </button>
          {dirtyPending && (
            <button
              type="button"
              className="nx-btn-ghost nx-focusable"
              data-testid="next-branch-fork-confirm-dirty"
              disabled={disabled}
              onClick={() => void submitFork(true)}
            >
              {t.confirmDirty}
            </button>
          )}
        </div>
        {forkResult && (
          <div
            className="nxb-result"
            data-testid="next-branch-fork-result"
            data-tone={dirtyPending ? 'warn' : forkResult.success ? 'ok' : 'error'}
          >
            <div>
              {t.targetId}: <span className="nxb-id">{forkResult.targetSessionId}</span>
            </div>
            {forkResult.reason && (
              <div>
                {t.reason}: {forkResult.reason}
              </div>
            )}
            {forkResult.partial && <div>{t.partial}</div>}
            {forkResult.error && (
              <div>
                {forkResult.error.code}: {forkResult.error.message}
              </div>
            )}
            {forkResult.warnings.length > 0 && (
              <ul className="nxb-warnings">
                {forkResult.warnings.map((w, idx) => (
                  <li key={`${w.code}-${idx}`}>
                    {w.code}: {w.message}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>
    </ToolPanel>
  )
}
