import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  AUTOMATION_DEFAULT_LIMIT,
  AUTOMATION_MAX_CACHED_ACTIVITIES,
  AUTOMATION_MAX_ITEM_ID_BYTES,
  appendActivityItems,
  automationApi,
  canCancelWait,
  waitPreconditionKey,
  type ActivityCursor,
  type ActivityItem,
  type AutomationCall,
  type SafeSettingEntry,
  type SafeWaitRecord
} from './automation-api'
import { detectLocale } from './i18n'
import { toolError, type ToolNotice } from './WorkspaceTools'
import './automation.css'

export interface AutomationPanelClient {
  automation: AutomationCall
}

export interface AutomationPanelProps {
  client: AutomationPanelClient
  sessionId: string | null
  onClose: () => void
}

const labels = {
  en: {
    title: 'Automation',
    close: 'Close',
    refresh: 'Refresh',
    activities: 'Recent activity',
    scopeSession: 'This session',
    scopeWorkspace: 'Workspace',
    loading: 'Loading…',
    emptyActivities: 'No automation activity yet.',
    loadMore: 'Load more',
    cacheCapped: 'Showing latest 100 cached entries.',
    detailTitle: 'Wait detail',
    detailPlaceholder: 'Wait ID',
    lookup: 'Inspect',
    state: 'State',
    invalidId: 'Enter 1–128 non-empty characters without control chars.',
    settingsTitle: 'Session settings',
    selectSession: 'Select a session to inspect its settings.',
    emptySettings: 'No automation settings recorded.',
    updated: 'Updated',
    attempts: 'Attempts',
    checks: 'Checks',
    errors: 'Errors',
    reason: 'Reason',
    key: 'Key',
    interval: 'Interval',
    nextCheck: 'Next check',
    expires: 'Expires',
    lastError: 'Last error',
    continuation: 'Continuation',
    session: 'Session',
    invocation: 'Invocation',
    cancelWait: 'Cancel wait',
    cancelContinuation: 'Cancel pending continuation',
    cancelling: 'Cancelling…',
    cancelDone: 'Wait cancelled.',
    continuationDone: 'Pending continuation cancelled.',
    cancelFailedHint: 'Check the latest status before trying again.',
    reinspect: 'Check status'
  },
  zh: {
    title: '自动化',
    close: '关闭',
    refresh: '刷新',
    activities: '运行活动',
    scopeSession: '当前会话',
    scopeWorkspace: '工作区',
    loading: '加载中…',
    emptyActivities: '暂无自动化活动。',
    loadMore: '加载更多',
    cacheCapped: '仅保留最近 100 条活动缓存。',
    detailTitle: '等待详情',
    detailPlaceholder: '等待 ID',
    lookup: '查看',
    state: '状态',
    invalidId: '请输入 1–128 字符且不含控制字符的 ID。',
    settingsTitle: '会话配置',
    selectSession: '请选择会话以查看自动化配置。',
    emptySettings: '暂无自动化配置记录。',
    updated: '更新',
    attempts: '重试',
    checks: '检查',
    errors: '连续错误',
    reason: '原因',
    key: '键',
    interval: '间隔',
    nextCheck: '下次检查',
    expires: '过期',
    lastError: '最近错误',
    continuation: '续办',
    session: '会话',
    invocation: '调用',
    cancelWait: '取消等待',
    cancelContinuation: '取消待发送的续跑',
    cancelling: '取消中…',
    cancelDone: '已取消原等待。',
    continuationDone: '已取消待发送的续跑。',
    cancelFailedHint: '请先核实最新状态再试。',
    reinspect: '查看最新状态'
  }
}

function formatTime(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return ''
  return new Date(value).toLocaleString()
}

export function AutomationPanel({ client, sessionId, onClose }: AutomationPanelProps) {
  const t = labels[detectLocale()]
  const apiRef = useRef<{ call: AutomationCall; api: ReturnType<typeof automationApi> } | null>(
    null
  )
  if (!apiRef.current || apiRef.current.call !== client.automation) {
    apiRef.current = { call: client.automation, api: automationApi(client.automation) }
  }
  const api = apiRef.current.api

  // Independent generation counters keep errors and slow responses isolated per section.
  const activitiesGenRef = useRef(0)
  const detailGenRef = useRef(0)
  const settingsGenRef = useRef(0)

  const [scopeMode, setScopeMode] = useState<'session' | 'workspace'>(
    sessionId ? 'session' : 'workspace'
  )
  const [items, setItems] = useState<ActivityItem[]>([])
  const [nextCursor, setNextCursor] = useState<ActivityCursor | undefined>(undefined)
  const [activitiesBusy, setActivitiesBusy] = useState(false)
  const [activitiesLoaded, setActivitiesLoaded] = useState(false)
  const [activitiesNotice, setActivitiesNotice] = useState<ToolNotice>(null)

  const [itemIdInput, setItemIdInput] = useState('')
  const [detail, setDetail] = useState<SafeWaitRecord | null>(null)
  const [detailBusy, setDetailBusy] = useState(false)
  const [detailNotice, setDetailNotice] = useState<ToolNotice>(null)
  const [cancelBusy, setCancelBusy] = useState(false)
  const [cancelNotice, setCancelNotice] = useState<ToolNotice>(null)
  const [blockedCancelKey, setBlockedCancelKey] = useState<string | null>(null)
  const cancelInFlightRef = useRef(false)

  const [settings, setSettings] = useState<SafeSettingEntry[] | null>(null)
  const [settingsBusy, setSettingsBusy] = useState(false)
  const [settingsNotice, setSettingsNotice] = useState<ToolNotice>(null)

  const activeScopeSession = scopeMode === 'session' ? (sessionId ?? undefined) : undefined

  const loadActivities = useCallback(
    async (before?: ActivityCursor) => {
      const gen = ++activitiesGenRef.current
      setActivitiesBusy(true)
      if (!before) setActivitiesNotice(null)
      try {
        const page = await api.activities({
          ...(activeScopeSession !== undefined ? { sessionId: activeScopeSession } : {}),
          limit: AUTOMATION_DEFAULT_LIMIT,
          ...(before !== undefined ? { before } : {})
        })
        if (activitiesGenRef.current !== gen) return
        setItems((prev) =>
          before ? appendActivityItems(prev, page.items) : appendActivityItems([], page.items)
        )
        setNextCursor(page.nextCursor)
        setActivitiesLoaded(true)
      } catch (error) {
        if (activitiesGenRef.current !== gen) return
        if (!before) setItems([])
        setActivitiesLoaded(true)
        setActivitiesNotice(toolError(error))
      } finally {
        if (activitiesGenRef.current === gen) setActivitiesBusy(false)
      }
    },
    [activeScopeSession, api]
  )

  const loadSettings = useCallback(async () => {
    const gen = ++settingsGenRef.current
    if (!sessionId) {
      setSettings(null)
      setSettingsBusy(false)
      setSettingsNotice(null)
      return
    }
    setSettingsBusy(true)
    setSettingsNotice(null)
    try {
      const response = await api.settings(sessionId)
      if (settingsGenRef.current !== gen) return
      setSettings(response.settings)
    } catch (error) {
      if (settingsGenRef.current !== gen) return
      setSettings(null)
      setSettingsNotice(toolError(error))
    } finally {
      if (settingsGenRef.current === gen) setSettingsBusy(false)
    }
  }, [api, sessionId])

  const loadDetail = useCallback(
    async (targetId: string) => {
      const gen = ++detailGenRef.current
      cancelInFlightRef.current = false
      setCancelBusy(false)
      setCancelNotice(null)
      setBlockedCancelKey(null)
      setDetailBusy(true)
      setDetailNotice(null)
      try {
        const response = await api.show(targetId)
        if (detailGenRef.current !== gen) return
        setDetail(response.item)
      } catch (error) {
        if (detailGenRef.current !== gen) return
        setDetail(null)
        setDetailNotice(
          error instanceof Error && error.message === 'invalidRequest'
            ? { tone: 'error', text: t.invalidId }
            : toolError(error)
        )
      } finally {
        if (detailGenRef.current === gen) setDetailBusy(false)
      }
    },
    [api, t.invalidId]
  )

  const handleCancelWait = useCallback(
    async (target: SafeWaitRecord) => {
      if (cancelInFlightRef.current || detailBusy || !canCancelWait(target)) return
      const key = waitPreconditionKey(target)
      if (blockedCancelKey === key) return
      const gen = ++detailGenRef.current
      cancelInFlightRef.current = true
      setCancelBusy(true)
      setCancelNotice(null)
      try {
        const response = await api.cancel(target)
        if (detailGenRef.current !== gen) return
        setDetail(response.item)
        setBlockedCancelKey(null)
        setCancelNotice({
          tone: 'ok',
          text: target.invocationId ? t.continuationDone : t.cancelDone
        })
        void loadActivities()
      } catch (error) {
        if (detailGenRef.current !== gen) return
        // Never auto-retry cancel. Lock this snapshot so the user must re-inspect first.
        setBlockedCancelKey(key)
        const base = toolError(error)?.text ?? ''
        setCancelNotice({
          tone: 'error',
          text: base ? `${base} ${t.cancelFailedHint}` : t.cancelFailedHint
        })
      } finally {
        if (detailGenRef.current === gen) {
          cancelInFlightRef.current = false
          setCancelBusy(false)
        }
      }
    },
    [
      api,
      blockedCancelKey,
      detailBusy,
      loadActivities,
      t.cancelDone,
      t.continuationDone,
      t.cancelFailedHint
    ]
  )

  useEffect(() => {
    void loadActivities()
    return () => {
      activitiesGenRef.current += 1
    }
  }, [loadActivities])

  useEffect(() => {
    void loadSettings()
    return () => {
      settingsGenRef.current += 1
    }
  }, [loadSettings])

  useEffect(
    () => () => {
      detailGenRef.current += 1
      cancelInFlightRef.current = false
    },
    []
  )

  const handleLookupSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (cancelInFlightRef.current || detailBusy) return
    void loadDetail(itemIdInput)
  }

  const handleRefreshAll = () => {
    void loadActivities()
    void loadSettings()
    if (detail) void loadDetail(detail.id)
  }

  return (
    <section
      className="nx-tool-panel nx-scroll"
      data-testid="next-automation-panel"
      aria-label={t.title}
    >
      <header className="nx-tool-header">
        <h2>{t.title}</h2>
        <button
          type="button"
          className="nx-btn-ghost nx-focusable"
          data-testid="next-automation-refresh"
          disabled={activitiesBusy || settingsBusy || detailBusy || cancelBusy}
          onClick={handleRefreshAll}
        >
          {t.refresh}
        </button>
        <button
          type="button"
          className="nx-btn-ghost nx-focusable"
          data-testid="next-automation-close"
          onClick={onClose}
        >
          {t.close}
        </button>
      </header>

      <section className="nxa-section" data-testid="next-automation-activities">
        <div className="nxa-section-head">
          <h3>{t.activities}</h3>
          {sessionId ? (
            <button
              type="button"
              className="nx-btn-ghost nx-focusable"
              data-testid="next-automation-scope-toggle"
              data-scope={scopeMode}
              disabled={activitiesBusy}
              onClick={() => setScopeMode((prev) => (prev === 'session' ? 'workspace' : 'session'))}
            >
              {scopeMode === 'session' ? t.scopeWorkspace : t.scopeSession}
            </button>
          ) : null}
        </div>

        {activitiesNotice ? (
          <div
            className="nx-tool-notice"
            data-tone={activitiesNotice.tone}
            role="alert"
            data-testid="next-automation-activities-notice"
          >
            {activitiesNotice.text}
          </div>
        ) : null}

        {activitiesBusy && items.length === 0 ? (
          <span className="nx-tool-muted" role="status">
            {t.loading}
          </span>
        ) : activitiesLoaded && items.length === 0 && !activitiesNotice ? (
          <span className="nx-tool-muted" data-testid="next-automation-empty">
            {t.emptyActivities}
          </span>
        ) : null}

        {items.length > 0 ? (
          <div className="nxa-list">
            {items.map((item) => (
              <div
                key={item.id}
                className="nxa-card"
                data-testid="next-automation-activity"
                data-activity-id={item.id}
              >
                <div className="nxa-card-head">
                  <code className="nxa-mono">{item.id}</code>
                  {item.state ? <span className="nxa-badge">{item.state}</span> : null}
                </div>
                <div className="nxa-card-meta nx-tool-muted">
                  {item.kind ? <span>{item.kind}</span> : null}
                  {item.ruleId ? <span>{item.ruleId}</span> : null}
                  {item.attempts !== undefined ? (
                    <span>
                      {t.attempts}: {item.attempts}
                    </span>
                  ) : null}
                  <span>
                    {t.updated}: {formatTime(item.updatedAt)}
                  </span>
                </div>
                {item.reason ? <p className="nxa-reason">{item.reason}</p> : null}
              </div>
            ))}
          </div>
        ) : null}

        {items.length >= AUTOMATION_MAX_CACHED_ACTIVITIES ? (
          <span className="nx-tool-muted nxa-cap">{t.cacheCapped}</span>
        ) : null}

        {nextCursor && items.length < AUTOMATION_MAX_CACHED_ACTIVITIES ? (
          <button
            type="button"
            className="nx-btn-ghost nx-focusable nxa-more"
            data-testid="next-automation-more"
            disabled={activitiesBusy}
            onClick={() => void loadActivities(nextCursor)}
          >
            {t.loadMore}
          </button>
        ) : null}
      </section>

      <section className="nxa-section" data-testid="next-automation-detail">
        <div className="nxa-section-head">
          <h3>{t.detailTitle}</h3>
        </div>
        <form className="nxa-lookup" onSubmit={handleLookupSubmit}>
          <input
            type="text"
            className="nx-new-input nx-focusable"
            data-testid="next-automation-show-id"
            placeholder={t.detailPlaceholder}
            aria-label={t.detailPlaceholder}
            maxLength={AUTOMATION_MAX_ITEM_ID_BYTES}
            value={itemIdInput}
            disabled={cancelBusy || detailBusy}
            onChange={(event) => {
              setItemIdInput(event.target.value)
              setDetail(null)
              setDetailNotice(null)
              setCancelNotice(null)
            }}
          />
          <button
            type="submit"
            className="nx-btn-ghost nx-focusable"
            data-testid="next-automation-show-submit"
            disabled={detailBusy || cancelBusy}
          >
            {detailBusy ? t.loading : t.lookup}
          </button>
        </form>

        {detailNotice ? (
          <div
            className="nx-tool-notice"
            data-tone={detailNotice.tone}
            role="alert"
            data-testid="next-automation-show-notice"
          >
            {detailNotice.text}
          </div>
        ) : null}

        {detail ? (
          <>
            <dl className="nxa-kv" data-testid="next-automation-show-card">
              <dt>ID</dt>
              <dd className="nxa-mono">{detail.id}</dd>
              {detail.sessionId ? (
                <>
                  <dt>{t.session}</dt>
                  <dd className="nxa-mono" data-testid="next-automation-show-session">
                    {detail.sessionId}
                  </dd>
                </>
              ) : null}
              {detail.state ? (
                <>
                  <dt>{t.state}</dt>
                  <dd data-testid="next-automation-show-state">{detail.state}</dd>
                </>
              ) : null}
              {detail.invocationId ? (
                <>
                  <dt>{t.invocation}</dt>
                  <dd className="nxa-mono">{detail.invocationId}</dd>
                </>
              ) : null}
              {detail.updatedAt !== undefined ? (
                <>
                  <dt>{t.updated}</dt>
                  <dd>{formatTime(detail.updatedAt)}</dd>
                </>
              ) : null}
              {detail.key ? (
                <>
                  <dt>{t.key}</dt>
                  <dd className="nxa-mono">{detail.key}</dd>
                </>
              ) : null}
              {detail.reason ? (
                <>
                  <dt>{t.reason}</dt>
                  <dd>{detail.reason}</dd>
                </>
              ) : null}
              {detail.checks !== undefined ? (
                <>
                  <dt>{t.checks}</dt>
                  <dd>{detail.checks}</dd>
                </>
              ) : null}
              {detail.consecutiveErrors !== undefined ? (
                <>
                  <dt>{t.errors}</dt>
                  <dd>{detail.consecutiveErrors}</dd>
                </>
              ) : null}
              {detail.intervalMs !== undefined ? (
                <>
                  <dt>{t.interval}</dt>
                  <dd>{detail.intervalMs} ms</dd>
                </>
              ) : null}
              {detail.nextCheckAt ? (
                <>
                  <dt>{t.nextCheck}</dt>
                  <dd>{formatTime(detail.nextCheckAt)}</dd>
                </>
              ) : null}
              {detail.expiresAt ? (
                <>
                  <dt>{t.expires}</dt>
                  <dd>{formatTime(detail.expiresAt)}</dd>
                </>
              ) : null}
              {detail.continuation ? (
                <>
                  <dt>{t.continuation}</dt>
                  <dd>{detail.continuation}</dd>
                </>
              ) : null}
              {detail.lastError ? (
                <>
                  <dt>{t.lastError}</dt>
                  <dd className="nxa-error-text">{detail.lastError}</dd>
                </>
              ) : null}
            </dl>

            {canCancelWait(detail) && (
              <div className="nxa-actions">
                <button
                  type="button"
                  className="nx-btn-stop nx-focusable"
                  data-testid="next-automation-cancel"
                  disabled={
                    cancelBusy || detailBusy || blockedCancelKey === waitPreconditionKey(detail)
                  }
                  onClick={() => void handleCancelWait(detail)}
                >
                  {cancelBusy
                    ? t.cancelling
                    : detail.invocationId
                      ? t.cancelContinuation
                      : t.cancelWait}
                </button>
                {blockedCancelKey === waitPreconditionKey(detail) ? (
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    data-testid="next-automation-cancel-refresh"
                    disabled={detailBusy || cancelBusy}
                    onClick={() => void loadDetail(detail.id)}
                  >
                    {t.reinspect}
                  </button>
                ) : null}
              </div>
            )}

            {cancelNotice ? (
              <div
                className="nx-tool-notice"
                data-tone={cancelNotice.tone}
                role="alert"
                data-testid="next-automation-cancel-notice"
              >
                {cancelNotice.text}
              </div>
            ) : null}
          </>
        ) : null}
      </section>

      <section className="nxa-section" data-testid="next-automation-settings">
        <div className="nxa-section-head">
          <h3>{t.settingsTitle}</h3>
        </div>

        {settingsNotice ? (
          <div
            className="nx-tool-notice"
            data-tone={settingsNotice.tone}
            role="alert"
            data-testid="next-automation-settings-notice"
          >
            {settingsNotice.text}
          </div>
        ) : null}

        {!sessionId ? (
          <span className="nx-tool-muted">{t.selectSession}</span>
        ) : settingsBusy ? (
          <span className="nx-tool-muted" role="status">
            {t.loading}
          </span>
        ) : settings && settings.length > 0 ? (
          <dl className="nxa-kv" data-testid="next-automation-settings-list">
            {settings.map((entry) => (
              <div key={entry.key} className="nxa-kv-row">
                <dt className="nxa-mono">{entry.key}</dt>
                <dd>{entry.value}</dd>
              </div>
            ))}
          </dl>
        ) : !settingsNotice ? (
          <span className="nx-tool-muted" data-testid="next-automation-settings-empty">
            {t.emptySettings}
          </span>
        ) : null}
      </section>
    </section>
  )
}
