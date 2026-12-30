import { useEffect, useMemo, useRef, useState } from 'react'
import { detectLocale } from './i18n'
import {
  INBOX_DEFAULT_LIMIT,
  INBOX_MAX_CURSOR_HISTORY,
  automationGuardKey,
  canCancelAutomation,
  canCancelOperation,
  formatInboxStatus,
  formatInboxTimestamp,
  inboxApi,
  isGuardMatch,
  operationGuardKey,
  operationItems,
  type ActivityCursor,
  type AutomationRecord,
  type OperationRecord,
  type OperationStateFilter
} from './inbox-api'
import {
  ToolPanel,
  toolError,
  useToolGeneration,
  type PanelProps,
  type ToolNotice
} from './WorkspaceTools'
import './inbox.css'

type Tab = 'operations' | 'activities'
type ScopeFilter = 'session' | 'all'
type OpFilter = 'all' | OperationStateFilter
type DetailView =
  | { kind: 'operation'; id: string; record: OperationRecord }
  | { kind: 'automation'; id: string; record: AutomationRecord }
  | { kind: 'settings'; sessionId: string; settings: Record<string, unknown> }
type PendingCancel =
  | { kind: 'operation'; id: string; guardKey: string }
  | { kind: 'automation'; id: string; guardKey: string }

const labels = {
  en: {
    operations: 'Operations',
    activities: 'Automations',
    chooseSession: 'Select a conversation to inspect its delegated operations.',
    filterAll: 'All states',
    filterActive: 'Active',
    filterFinished: 'Finished',
    scopeSession: 'Current conversation',
    scopeAll: 'Accessible workspace',
    settings: 'Automation settings',
    loading: 'Loading…',
    emptyOps: 'No delegated operations.',
    emptyActivities: 'No automation activity.',
    details: 'Details',
    back: 'Back',
    cancel: 'Cancel',
    confirmCancel: 'Confirm cancel',
    keep: 'Keep',
    confirmPrompt: 'Cancel this item? It cannot be undone.',
    cancelled: 'Cancelled.',
    expiredOrChanged: 'This item expired or changed. Refresh before cancelling.',
    ackNote: 'Reading a finished operation may acknowledge its receipt.',
    readonlyNote: 'Read-only view. Creating or running automations is disabled here.',
    firstPage: 'First page',
    prevPage: 'Previous',
    nextPage: 'Next',
    page: 'Page',
    id: 'ID',
    kind: 'Kind',
    state: 'State',
    session: 'Session',
    created: 'Created',
    updated: 'Updated',
    deadline: 'Deadline',
    expires: 'Expires',
    finished: 'Finished',
    reason: 'Reason',
    error: 'Error',
    items: 'Items',
    retryable: 'Retryable',
    noSettings: 'No settings recorded.',
    targetTurn: 'Turn',
    assistantTurn: 'Assistant turn',
    unknownItem: 'Unnamed item'
  },
  zh: {
    operations: '后台操作',
    activities: '自动化记录',
    chooseSession: '请先选择对话以查看其委派操作。',
    filterAll: '全部状态',
    filterActive: '进行中',
    filterFinished: '已结束',
    scopeSession: '当前对话',
    scopeAll: '可访问工作区',
    settings: '自动化设置',
    loading: '加载中…',
    emptyOps: '暂无后台操作。',
    emptyActivities: '暂无自动化活动记录。',
    details: '详情',
    back: '返回',
    cancel: '取消',
    confirmCancel: '确认取消',
    keep: '保留',
    confirmPrompt: '确认取消此项？取消后不可恢复。',
    cancelled: '已取消。',
    expiredOrChanged: '此项已过期或状态已变更，请刷新后再操作。',
    ackNote: '查看已结束操作时，后端可能会自动确认回执。',
    readonlyNote: '只读视图：此处不支持创建或执行自动化任务。',
    firstPage: '首页',
    prevPage: '上一页',
    nextPage: '下一页',
    page: '第',
    id: '编号',
    kind: '类型',
    state: '状态',
    session: '会话',
    created: '创建时间',
    updated: '更新时间',
    deadline: '截止时间',
    expires: '过期时间',
    finished: '结束时间',
    reason: '原因',
    error: '错误',
    items: '明细',
    retryable: '可重试',
    noSettings: '暂无设置记录。',
    targetTurn: '目标轮次',
    assistantTurn: '助手轮次',
    unknownItem: '未命名记录'
  }
}

function stateTone(state: string): 'live' | 'warn' | 'neutral' {
  if (state === 'active' || state === 'waiting' || state === 'checking' || state === 'running') {
    return 'live'
  }
  if (state === 'failed' || state === 'expired' || state === 'timed_out' || state === 'blocked') {
    return 'warn'
  }
  return 'neutral'
}

function backendNotice(code: string, message: string): NonNullable<ToolNotice> {
  return { tone: 'error', text: `${code}: ${message}` }
}

function formatBoundedJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

export function InboxPanel({ client, sessionId, onClose, onChange }: PanelProps) {
  const t = labels[detectLocale()]
  const generation = useToolGeneration()
  const backButton = useRef<HTMLButtonElement>(null)
  const api = useMemo(() => inboxApi((data) => client.inbox(data)), [client])

  const [tab, setTab] = useState<Tab>(sessionId ? 'operations' : 'activities')
  const [opFilter, setOpFilter] = useState<OpFilter>('all')
  const [scope, setScope] = useState<ScopeFilter>(sessionId ? 'session' : 'all')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<ToolNotice>(null)
  const [detail, setDetail] = useState<DetailView | null>(null)
  const [pendingCancel, setPendingCancel] = useState<PendingCancel | null>(null)

  // Bounded forward-cursor pagination state for operations.
  const [ops, setOps] = useState<OperationRecord[]>([])
  const [opsLoaded, setOpsLoaded] = useState(false)
  const [opsNext, setOpsNext] = useState<string | undefined>()
  const [opsCursor, setOpsCursor] = useState<string | undefined>()
  const [opsHistory, setOpsHistory] = useState<(string | undefined)[]>([])

  // Bounded forward-cursor pagination state for automation activities.
  const [activities, setActivities] = useState<AutomationRecord[]>([])
  const [activitiesLoaded, setActivitiesLoaded] = useState(false)
  const [activitiesNext, setActivitiesNext] = useState<ActivityCursor | undefined>()
  const [activitiesCursor, setActivitiesCursor] = useState<ActivityCursor | undefined>()
  const [activitiesHistory, setActivitiesHistory] = useState<(ActivityCursor | undefined)[]>([])

  async function loadOps(filter: OpFilter, cursor?: string, history: (string | undefined)[] = []) {
    if (!sessionId) {
      setOps([])
      setOpsLoaded(true)
      setOpsNext(undefined)
      return
    }
    const gen = ++generation.current
    setBusy(true)
    setPendingCancel(null)
    setNotice(null)
    try {
      const res = await api.listOperations({
        sessionId,
        limit: INBOX_DEFAULT_LIMIT,
        ...(filter === 'all' ? {} : { state: filter }),
        ...(cursor ? { cursor } : {})
      })
      if (generation.current !== gen) return
      if (!res.ok) {
        setOps([])
        setOpsLoaded(false)
        setOpsNext(undefined)
        setNotice(backendNotice(res.errorCode, res.error))
        return
      }
      setOps(res.operations)
      setOpsLoaded(true)
      setOpsCursor(cursor)
      setOpsHistory(history)
      setOpsNext(res.nextCursor)
    } catch (error) {
      if (generation.current !== gen) return
      setOps([])
      setOpsLoaded(false)
      setOpsNext(undefined)
      setNotice(toolError(error))
    } finally {
      if (generation.current === gen) setBusy(false)
    }
  }

  async function loadActivities(
    nextScope: ScopeFilter,
    before?: ActivityCursor,
    history: (ActivityCursor | undefined)[] = []
  ) {
    const gen = ++generation.current
    setBusy(true)
    setPendingCancel(null)
    setNotice(null)
    try {
      const res = await api.listActivities({
        limit: INBOX_DEFAULT_LIMIT,
        ...(nextScope === 'session' && sessionId ? { sessionId } : {}),
        ...(before ? { before } : {})
      })
      if (generation.current !== gen) return
      setActivities(res.items)
      setActivitiesLoaded(true)
      setActivitiesCursor(before)
      setActivitiesHistory(history)
      setActivitiesNext(res.nextCursor)
    } catch (error) {
      if (generation.current !== gen) return
      setActivities([])
      setActivitiesLoaded(false)
      setActivitiesNext(undefined)
      setNotice(toolError(error))
    } finally {
      if (generation.current === gen) setBusy(false)
    }
  }

  useEffect(() => {
    setDetail(null)
    setPendingCancel(null)
    if (tab === 'operations') {
      void loadOps(opFilter)
    } else {
      void loadActivities(scope)
    }
  }, [api, sessionId, tab, opFilter, scope])

  const detailKind = detail?.kind ?? null
  const detailKey = detail ? (detail.kind === 'settings' ? detail.sessionId : detail.id) : null
  useEffect(() => {
    if (detailKind) backButton.current?.focus({ preventScroll: true })
  }, [detailKind, detailKey])

  function refresh() {
    if (busy) return
    if (detail?.kind === 'operation') {
      void openOperation(detail.id)
    } else if (detail?.kind === 'automation') {
      void openAutomation(detail.id)
    } else if (detail?.kind === 'settings') {
      void openSettings()
    } else if (tab === 'operations') {
      void loadOps(opFilter, opsCursor, opsHistory)
    } else {
      void loadActivities(scope, activitiesCursor, activitiesHistory)
    }
  }

  async function openOperation(operationId: string) {
    if (!sessionId) return
    const gen = ++generation.current
    setBusy(true)
    setPendingCancel(null)
    setNotice(null)
    try {
      const res = await api.getOperation(sessionId, operationId)
      if (generation.current !== gen) return
      if (!res.ok) {
        setNotice(backendNotice(res.errorCode, res.error))
        return
      }
      setDetail({ kind: 'operation', id: operationId, record: res.operation })
    } catch (error) {
      if (generation.current === gen) setNotice(toolError(error))
    } finally {
      if (generation.current === gen) setBusy(false)
    }
  }

  async function openAutomation(itemId: string) {
    const gen = ++generation.current
    setBusy(true)
    setPendingCancel(null)
    setNotice(null)
    try {
      const res = await api.showAutomation(itemId)
      if (generation.current !== gen) return
      setDetail({ kind: 'automation', id: itemId, record: res.item })
    } catch (error) {
      if (generation.current === gen) setNotice(toolError(error))
    } finally {
      if (generation.current === gen) setBusy(false)
    }
  }

  async function openSettings() {
    if (!sessionId) return
    const gen = ++generation.current
    setBusy(true)
    setPendingCancel(null)
    setNotice(null)
    try {
      const res = await api.getAutomationSettings(sessionId)
      if (generation.current !== gen) return
      setDetail({ kind: 'settings', sessionId: res.sessionId, settings: res.settings })
    } catch (error) {
      if (generation.current === gen) setNotice(toolError(error))
    } finally {
      if (generation.current === gen) setBusy(false)
    }
  }

  async function confirmCancelOperation(record: OperationRecord) {
    if (!sessionId || busy || !pendingCancel || pendingCancel.kind !== 'operation') return
    const currentKey = operationGuardKey(record)
    if (
      !isGuardMatch(pendingCancel.guardKey, currentKey) ||
      !canCancelOperation(record, Date.now())
    ) {
      setPendingCancel(null)
      setNotice({ tone: 'warn', text: t.expiredOrChanged })
      return
    }
    const gen = ++generation.current
    setBusy(true)
    setPendingCancel(null)
    setNotice(null)
    try {
      const res = await api.cancelOperation(sessionId, record, Date.now())
      if (generation.current !== gen) return
      if (!res.ok) {
        setNotice(backendNotice(res.errorCode, res.error))
        return
      }
      setNotice({ tone: 'ok', text: t.cancelled })
      onChange()
      if (detail?.kind === 'operation' && detail.id === record.id) {
        setDetail({ kind: 'operation', id: detail.id, record: res.operation })
      } else {
        await loadOps(opFilter, opsCursor, opsHistory)
      }
    } catch (error) {
      if (generation.current !== gen) return
      const code = error instanceof Error ? error.message : ''
      setNotice(code === 'stale' ? { tone: 'warn', text: t.expiredOrChanged } : toolError(error))
    } finally {
      if (generation.current === gen) setBusy(false)
    }
  }

  async function confirmCancelAutomation(record: AutomationRecord) {
    if (busy || !pendingCancel || pendingCancel.kind !== 'automation') return
    const currentKey = automationGuardKey(record)
    if (
      !isGuardMatch(pendingCancel.guardKey, currentKey) ||
      !canCancelAutomation(record, Date.now())
    ) {
      setPendingCancel(null)
      setNotice({ tone: 'warn', text: t.expiredOrChanged })
      return
    }
    const gen = ++generation.current
    setBusy(true)
    setPendingCancel(null)
    setNotice(null)
    try {
      const res = await api.cancelAutomation(record, Date.now())
      if (generation.current !== gen) return
      setNotice({ tone: 'ok', text: t.cancelled })
      onChange()
      if (detail?.kind === 'automation' && detail.id === record.id) {
        setDetail({ kind: 'automation', id: detail.id, record: res.result })
      } else {
        await loadActivities(scope, activitiesCursor, activitiesHistory)
      }
    } catch (error) {
      if (generation.current !== gen) return
      const code = error instanceof Error ? error.message : ''
      setNotice(code === 'stale' ? { tone: 'warn', text: t.expiredOrChanged } : toolError(error))
    } finally {
      if (generation.current === gen) setBusy(false)
    }
  }

  function pushCursor<T>(history: (T | undefined)[], current: T | undefined): (T | undefined)[] {
    const next = [...history, current]
    return next.length > INBOX_MAX_CURSOR_HISTORY
      ? next.slice(next.length - INBOX_MAX_CURSOR_HISTORY)
      : next
  }

  function handleBack() {
    generation.current += 1
    setBusy(false)
    setPendingCancel(null)
    setDetail(null)
    setNotice(null)
  }

  return (
    <ToolPanel
      tool="inbox"
      onClose={onClose}
      notice={notice}
      refresh={busy ? null : refresh}
      actions={
        detail ? (
          <button
            ref={backButton}
            type="button"
            className="nx-btn-ghost nx-focusable"
            data-testid="next-inbox-back"
            onClick={handleBack}
          >
            {t.back}
          </button>
        ) : undefined
      }
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        if (pendingCancel) {
          event.preventDefault()
          setPendingCancel(null)
        } else if (detail) {
          event.preventDefault()
          handleBack()
        }
      }}
    >
      {!detail && (
        <div className="nx-inb-tabs" role="tablist" aria-label={t.operations}>
          <button
            type="button"
            role="tab"
            className="nx-inb-tab nx-focusable"
            data-testid="next-inbox-tab-operations"
            aria-selected={tab === 'operations'}
            disabled={!sessionId || busy}
            onClick={() => setTab('operations')}
          >
            {t.operations}
          </button>
          <button
            type="button"
            role="tab"
            className="nx-inb-tab nx-focusable"
            data-testid="next-inbox-tab-activities"
            aria-selected={tab === 'activities'}
            disabled={busy}
            onClick={() => setTab('activities')}
          >
            {t.activities}
          </button>
        </div>
      )}

      {detail?.kind === 'operation' &&
        (() => {
          const rec = detail.record
          const stateText = formatInboxStatus(rec.state)
          const cancellable = canCancelOperation(rec)
          const guardKey = operationGuardKey(rec)
          const confirming =
            pendingCancel?.kind === 'operation' &&
            pendingCancel.id === detail.id &&
            isGuardMatch(pendingCancel.guardKey, guardKey)
          const items = operationItems(rec)
          return (
            <div className="nx-inb-detail" data-testid="next-inbox-detail">
              <div className="nx-inb-row-head">
                <span className="nx-inb-title">{rec.id || detail.id}</span>
                <span
                  className="nx-inb-state"
                  data-tone={stateTone(stateText)}
                  data-testid="next-inbox-detail-state"
                >
                  {stateText}
                </span>
              </div>
              <dl className="nx-inb-kv">
                {rec.kind && (
                  <>
                    <dt>{t.kind}</dt>
                    <dd>{formatInboxStatus(rec.kind)}</dd>
                  </>
                )}
                {formatInboxTimestamp(rec.createdAt) && (
                  <>
                    <dt>{t.created}</dt>
                    <dd>{formatInboxTimestamp(rec.createdAt)}</dd>
                  </>
                )}
                {formatInboxTimestamp(rec.deadlineAt) && (
                  <>
                    <dt>{t.deadline}</dt>
                    <dd>{formatInboxTimestamp(rec.deadlineAt)}</dd>
                  </>
                )}
                {formatInboxTimestamp(rec.finishedAt) && (
                  <>
                    <dt>{t.finished}</dt>
                    <dd>{formatInboxTimestamp(rec.finishedAt)}</dd>
                  </>
                )}
              </dl>
              {rec.state === 'finished' && <span className="nx-tool-muted">{t.ackNote}</span>}
              {cancellable && !confirming && (
                <div className="nx-tool-row">
                  <button
                    type="button"
                    className="nx-btn-stop nx-focusable"
                    data-testid="next-inbox-cancel"
                    disabled={busy}
                    onClick={() => setPendingCancel({ kind: 'operation', id: detail.id, guardKey })}
                  >
                    {t.cancel}
                  </button>
                </div>
              )}
              {confirming && (
                <div className="nx-inb-confirm" data-testid="next-inbox-confirm">
                  <span>{t.confirmPrompt}</span>
                  <button
                    type="button"
                    className="nx-btn-stop nx-focusable"
                    data-testid="next-inbox-confirm-cancel"
                    disabled={busy}
                    onClick={() => void confirmCancelOperation(rec)}
                  >
                    {t.confirmCancel}
                  </button>
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    onClick={() => setPendingCancel(null)}
                  >
                    {t.keep}
                  </button>
                </div>
              )}
              {items.length > 0 && (
                <div className="nx-inb-detail">
                  <span className="nx-tool-muted">
                    {t.items} ({items.length})
                  </span>
                  {items.map((item, idx) => (
                    <div
                      className="nx-inb-item-card"
                      key={`${item.target?.sessionId ?? 'item'}-${idx}`}
                    >
                      <div className="nx-inb-row-head">
                        <span>{item.target?.sessionId || `${t.items} #${idx + 1}`}</span>
                        <span className="nx-inb-state">{formatInboxStatus(item.status)}</span>
                      </div>
                      {item.target?.userTurnId && (
                        <span className="nx-tool-muted">
                          {t.targetTurn}: {item.target.userTurnId}
                        </span>
                      )}
                      {item.assistantTurnId && (
                        <span className="nx-tool-muted">
                          {t.assistantTurn}: {item.assistantTurnId}
                        </span>
                      )}
                      {item.output?.text && <pre className="nx-inb-pre">{item.output.text}</pre>}
                      {item.error?.message && (
                        <span className="nx-tool-notice" data-tone="error">
                          {formatInboxStatus(item.error.code)}: {item.error.message}
                          {item.error.retryable ? ` (${t.retryable})` : ''}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )
        })()}

      {detail?.kind === 'automation' &&
        (() => {
          const rec = detail.record
          const stateText = formatInboxStatus(rec.state ?? rec.status)
          const cancellable = canCancelAutomation(rec)
          const guardKey = automationGuardKey(rec)
          const confirming =
            pendingCancel?.kind === 'automation' &&
            pendingCancel.id === detail.id &&
            isGuardMatch(pendingCancel.guardKey, guardKey)
          const sid =
            typeof rec.sessionId === 'string'
              ? rec.sessionId
              : typeof rec.targetSessionId === 'string'
                ? rec.targetSessionId
                : undefined
          return (
            <div className="nx-inb-detail" data-testid="next-inbox-detail">
              <div className="nx-inb-row-head">
                <span className="nx-inb-title">{rec.id || detail.id}</span>
                <span
                  className="nx-inb-state"
                  data-tone={stateTone(stateText)}
                  data-testid="next-inbox-detail-state"
                >
                  {stateText}
                </span>
              </div>
              <dl className="nx-inb-kv">
                {sid && (
                  <>
                    <dt>{t.session}</dt>
                    <dd>{sid}</dd>
                  </>
                )}
                {typeof rec.reason === 'string' && rec.reason && (
                  <>
                    <dt>{t.reason}</dt>
                    <dd>{rec.reason}</dd>
                  </>
                )}
                {formatInboxTimestamp(rec.createdAt) && (
                  <>
                    <dt>{t.created}</dt>
                    <dd>{formatInboxTimestamp(rec.createdAt)}</dd>
                  </>
                )}
                {formatInboxTimestamp(rec.updatedAt) && (
                  <>
                    <dt>{t.updated}</dt>
                    <dd>{formatInboxTimestamp(rec.updatedAt)}</dd>
                  </>
                )}
                {formatInboxTimestamp(rec.expiresAt) && (
                  <>
                    <dt>{t.expires}</dt>
                    <dd>{formatInboxTimestamp(rec.expiresAt)}</dd>
                  </>
                )}
                {typeof rec.lastError === 'string' && rec.lastError && (
                  <>
                    <dt>{t.error}</dt>
                    <dd>{rec.lastError}</dd>
                  </>
                )}
              </dl>
              <span className="nx-tool-muted">{t.readonlyNote}</span>
              {cancellable && !confirming && (
                <div className="nx-tool-row">
                  <button
                    type="button"
                    className="nx-btn-stop nx-focusable"
                    data-testid="next-inbox-cancel"
                    disabled={busy}
                    onClick={() =>
                      setPendingCancel({ kind: 'automation', id: detail.id, guardKey })
                    }
                  >
                    {t.cancel}
                  </button>
                </div>
              )}
              {confirming && (
                <div className="nx-inb-confirm" data-testid="next-inbox-confirm">
                  <span>{t.confirmPrompt}</span>
                  <button
                    type="button"
                    className="nx-btn-stop nx-focusable"
                    data-testid="next-inbox-confirm-cancel"
                    disabled={busy}
                    onClick={() => void confirmCancelAutomation(rec)}
                  >
                    {t.confirmCancel}
                  </button>
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    onClick={() => setPendingCancel(null)}
                  >
                    {t.keep}
                  </button>
                </div>
              )}
              <pre className="nx-inb-pre">{formatBoundedJson(rec)}</pre>
            </div>
          )
        })()}

      {detail?.kind === 'settings' && (
        <div className="nx-inb-detail" data-testid="next-inbox-settings">
          <div className="nx-inb-row-head">
            <span className="nx-inb-title">{t.settings}</span>
            <span className="nx-tool-muted">{detail.sessionId}</span>
          </div>
          <span className="nx-tool-muted">{t.readonlyNote}</span>
          {Object.keys(detail.settings).length === 0 ? (
            <span className="nx-tool-muted">{t.noSettings}</span>
          ) : (
            <pre className="nx-inb-pre">{formatBoundedJson(detail.settings)}</pre>
          )}
        </div>
      )}

      {!detail && tab === 'operations' && (
        <>
          <div className="nx-inb-filters">
            <select
              className="nx-select nx-focusable"
              aria-label={t.state}
              data-testid="next-inbox-op-filter"
              value={opFilter}
              disabled={!sessionId || busy}
              onChange={(event) => setOpFilter(event.target.value as OpFilter)}
            >
              <option value="all">{t.filterAll}</option>
              <option value="active">{t.filterActive}</option>
              <option value="finished">{t.filterFinished}</option>
            </select>
          </div>
          {!sessionId ? (
            <span className="nx-tool-muted" data-testid="next-inbox-empty">
              {t.chooseSession}
            </span>
          ) : busy && !opsLoaded ? (
            <span className="nx-tool-muted" role="status">
              {t.loading}
            </span>
          ) : opsLoaded && ops.length === 0 ? (
            <span className="nx-tool-muted" data-testid="next-inbox-empty">
              {t.emptyOps}
            </span>
          ) : (
            <div className="nx-inb-list" data-testid="next-inbox-list">
              {ops.map((op, idx) => {
                const id = op.id ?? ''
                const stateText = formatInboxStatus(op.state)
                const cancellable = canCancelOperation(op)
                const guardKey = operationGuardKey(op)
                const confirming =
                  pendingCancel?.kind === 'operation' &&
                  pendingCancel.id === id &&
                  isGuardMatch(pendingCancel.guardKey, guardKey)
                return (
                  <div className="nx-inb-row" key={id || `op-${idx}`} data-testid="next-inbox-row">
                    <div className="nx-inb-row-head">
                      <span className="nx-inb-title">{id || t.unknownItem}</span>
                      <span className="nx-inb-state" data-tone={stateTone(stateText)}>
                        {stateText}
                      </span>
                    </div>
                    <div className="nx-tool-muted">
                      {op.kind ? `${formatInboxStatus(op.kind)}` : ''}
                      {formatInboxTimestamp(op.createdAt)
                        ? ` · ${formatInboxTimestamp(op.createdAt)}`
                        : ''}
                      {formatInboxTimestamp(op.deadlineAt)
                        ? ` · ${t.deadline} ${formatInboxTimestamp(op.deadlineAt)}`
                        : ''}
                    </div>
                    {confirming ? (
                      <div className="nx-inb-confirm" data-testid="next-inbox-confirm">
                        <span>{t.confirmPrompt}</span>
                        <button
                          type="button"
                          className="nx-btn-stop nx-focusable"
                          data-testid="next-inbox-confirm-cancel"
                          disabled={busy}
                          onClick={() => void confirmCancelOperation(op)}
                        >
                          {t.confirmCancel}
                        </button>
                        <button
                          type="button"
                          className="nx-btn-ghost nx-focusable"
                          onClick={() => setPendingCancel(null)}
                        >
                          {t.keep}
                        </button>
                      </div>
                    ) : (
                      <div className="nx-tool-row">
                        {id && (
                          <button
                            type="button"
                            className="nx-btn-ghost nx-focusable"
                            data-testid="next-inbox-details"
                            disabled={busy}
                            onClick={() => void openOperation(id)}
                          >
                            {t.details}
                          </button>
                        )}
                        {cancellable && (
                          <button
                            type="button"
                            className="nx-btn-stop nx-focusable"
                            data-testid="next-inbox-cancel"
                            disabled={busy}
                            onClick={() => setPendingCancel({ kind: 'operation', id, guardKey })}
                          >
                            {t.cancel}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
          {opsLoaded && (opsCursor !== undefined || opsNext !== undefined) && (
            <div className="nx-inb-pager">
              <span className="nx-tool-muted">
                {t.page} {opsHistory.length + 1}
              </span>
              {opsCursor !== undefined && (
                <button
                  type="button"
                  className="nx-btn-ghost nx-focusable"
                  disabled={busy}
                  onClick={() => void loadOps(opFilter)}
                >
                  {t.firstPage}
                </button>
              )}
              {opsHistory.length > 0 && (
                <button
                  type="button"
                  className="nx-btn-ghost nx-focusable"
                  data-testid="next-inbox-prev"
                  disabled={busy}
                  onClick={() => {
                    const prev = opsHistory[opsHistory.length - 1]
                    void loadOps(opFilter, prev, opsHistory.slice(0, -1))
                  }}
                >
                  {t.prevPage}
                </button>
              )}
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                data-testid="next-inbox-next"
                disabled={busy || opsNext === undefined}
                onClick={() => void loadOps(opFilter, opsNext, pushCursor(opsHistory, opsCursor))}
              >
                {t.nextPage}
              </button>
            </div>
          )}
        </>
      )}

      {!detail && tab === 'activities' && (
        <>
          <div className="nx-inb-filters">
            <select
              className="nx-select nx-focusable"
              aria-label={t.session}
              data-testid="next-inbox-scope"
              value={scope}
              disabled={busy}
              onChange={(event) => setScope(event.target.value as ScopeFilter)}
            >
              {sessionId && <option value="session">{t.scopeSession}</option>}
              <option value="all">{t.scopeAll}</option>
            </select>
            {sessionId && (
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                data-testid="next-inbox-open-settings"
                disabled={busy}
                onClick={() => void openSettings()}
              >
                {t.settings}
              </button>
            )}
          </div>
          <span className="nx-tool-muted">{t.readonlyNote}</span>
          {busy && !activitiesLoaded ? (
            <span className="nx-tool-muted" role="status">
              {t.loading}
            </span>
          ) : activitiesLoaded && activities.length === 0 ? (
            <span className="nx-tool-muted" data-testid="next-inbox-empty">
              {t.emptyActivities}
            </span>
          ) : (
            <div className="nx-inb-list" data-testid="next-inbox-list">
              {activities.map((item, idx) => {
                const id = typeof item.id === 'string' ? item.id : ''
                const stateText = formatInboxStatus(item.state ?? item.status)
                const cancellable = canCancelAutomation(item)
                const guardKey = automationGuardKey(item)
                const confirming =
                  pendingCancel?.kind === 'automation' &&
                  pendingCancel.id === id &&
                  isGuardMatch(pendingCancel.guardKey, guardKey)
                const title =
                  (typeof item.reason === 'string' && item.reason) || id || t.unknownItem
                return (
                  <div className="nx-inb-row" key={id || `act-${idx}`} data-testid="next-inbox-row">
                    <div className="nx-inb-row-head">
                      <span className="nx-inb-title">{title}</span>
                      <span className="nx-inb-state" data-tone={stateTone(stateText)}>
                        {stateText}
                      </span>
                    </div>
                    <div className="nx-tool-muted">
                      {id && title !== id ? id : ''}
                      {formatInboxTimestamp(item.updatedAt)
                        ? ` · ${formatInboxTimestamp(item.updatedAt)}`
                        : ''}
                      {formatInboxTimestamp(item.expiresAt)
                        ? ` · ${t.expires} ${formatInboxTimestamp(item.expiresAt)}`
                        : ''}
                    </div>
                    {confirming ? (
                      <div className="nx-inb-confirm" data-testid="next-inbox-confirm">
                        <span>{t.confirmPrompt}</span>
                        <button
                          type="button"
                          className="nx-btn-stop nx-focusable"
                          data-testid="next-inbox-confirm-cancel"
                          disabled={busy}
                          onClick={() => void confirmCancelAutomation(item)}
                        >
                          {t.confirmCancel}
                        </button>
                        <button
                          type="button"
                          className="nx-btn-ghost nx-focusable"
                          onClick={() => setPendingCancel(null)}
                        >
                          {t.keep}
                        </button>
                      </div>
                    ) : (
                      <div className="nx-tool-row">
                        {id && (
                          <button
                            type="button"
                            className="nx-btn-ghost nx-focusable"
                            data-testid="next-inbox-details"
                            disabled={busy}
                            onClick={() => void openAutomation(id)}
                          >
                            {t.details}
                          </button>
                        )}
                        {cancellable && (
                          <button
                            type="button"
                            className="nx-btn-stop nx-focusable"
                            data-testid="next-inbox-cancel"
                            disabled={busy}
                            onClick={() => setPendingCancel({ kind: 'automation', id, guardKey })}
                          >
                            {t.cancel}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
          {activitiesLoaded && (activitiesCursor !== undefined || activitiesNext !== undefined) && (
            <div className="nx-inb-pager">
              <span className="nx-tool-muted">
                {t.page} {activitiesHistory.length + 1}
              </span>
              {activitiesCursor !== undefined && (
                <button
                  type="button"
                  className="nx-btn-ghost nx-focusable"
                  disabled={busy}
                  onClick={() => void loadActivities(scope)}
                >
                  {t.firstPage}
                </button>
              )}
              {activitiesHistory.length > 0 && (
                <button
                  type="button"
                  className="nx-btn-ghost nx-focusable"
                  data-testid="next-inbox-prev"
                  disabled={busy}
                  onClick={() => {
                    const prev = activitiesHistory[activitiesHistory.length - 1]
                    void loadActivities(scope, prev, activitiesHistory.slice(0, -1))
                  }}
                >
                  {t.prevPage}
                </button>
              )}
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                data-testid="next-inbox-next"
                disabled={busy || activitiesNext === undefined}
                onClick={() =>
                  void loadActivities(
                    scope,
                    activitiesNext,
                    pushCursor(activitiesHistory, activitiesCursor)
                  )
                }
              >
                {t.nextPage}
              </button>
            </div>
          )}
        </>
      )}
    </ToolPanel>
  )
}
