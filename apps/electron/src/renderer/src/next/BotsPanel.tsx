import { useCallback, useEffect, useRef, useState } from 'react'
import {
  BOTS_DEFAULT_LIMIT,
  BOTS_MAX_CACHED_ITEMS,
  botsApi,
  mergeBotSummaries,
  type BotKind,
  type BotSessionStatus,
  type BotStatusDetail,
  type BotSummary,
  type BotsCall
} from './bots-api'
import { detectLocale } from './i18n'
import { toolError, type ToolNotice } from './WorkspaceTools'
import './bots.css'

export interface BotsPanelClient {
  bots: BotsCall
}

export interface BotsPanelProps {
  client: BotsPanelClient
  onClose: () => void
}

const labels = {
  en: {
    title: 'Bots',
    readOnly:
      'Read-only local Bot view. Editing, messaging, avatars and cloud sync are disabled here.',
    close: 'Close',
    refresh: 'Refresh',
    loading: 'Loading…',
    empty: 'No eligible local Bots found.',
    loadMore: 'Load more',
    cacheCapped: 'Showing up to 100 cached Bots.',
    filterAll: 'All',
    filterPrimary: 'Primary',
    filterSpecialist: 'Specialist',
    kindPrimary: 'Primary',
    kindSpecialist: 'Specialist',
    visPrivate: 'Private',
    visWorkspace: 'Workspace',
    ownerMine: 'Mine',
    ownerPeer: 'Member',
    directChat: 'Direct chat',
    mentionOnly: 'Mention only',
    inspect: 'Status',
    detailTitle: 'Bot status',
    closeDetail: 'Dismiss',
    statusIdle: 'Idle',
    statusRunning: 'Running',
    statusWaitingPermission: 'Waiting approval',
    statusError: 'Error',
    statusUnavailable: 'Unavailable',
    avatar: 'Avatar',
    memory: 'Memory',
    runConfig: 'Custom config',
    mcp: 'MCP',
    skills: 'Skills',
    updated: 'Updated',
    revision: 'Revision',
    machine: 'Machine',
    owner: 'Owner',
    activeSession: 'Active session',
    agentConfig: 'Agent config',
    pendingDecision: 'Pending approval'
  },
  zh: {
    title: 'Bot',
    readOnly: '只读本机 Bot 视图。编辑、对话、头像与云端同步暂不在此开放。',
    close: '关闭',
    refresh: '刷新',
    loading: '加载中…',
    empty: '暂无当前用户有权的本机 Bot。',
    loadMore: '加载更多',
    cacheCapped: '仅保留最多 100 条 Bot 缓存。',
    filterAll: '全部',
    filterPrimary: '主 Bot',
    filterSpecialist: '专职 Bot',
    kindPrimary: '主 Bot',
    kindSpecialist: '专职 Bot',
    visPrivate: '私密',
    visWorkspace: '工作区可见',
    ownerMine: '本人',
    ownerPeer: '成员',
    directChat: '可直接对话',
    mentionOnly: '仅 @ 协作',
    inspect: '查看状态',
    detailTitle: 'Bot 状态',
    closeDetail: '收起',
    statusIdle: '空闲',
    statusRunning: '运行中',
    statusWaitingPermission: '等待审批',
    statusError: '错误',
    statusUnavailable: '不可用',
    avatar: '头像',
    memory: '记忆',
    runConfig: '自定义配置',
    mcp: 'MCP',
    skills: '技能',
    updated: '更新',
    revision: '版本',
    machine: '机器',
    owner: '归属',
    activeSession: '当前会话',
    agentConfig: 'Agent 配置',
    pendingDecision: '待审批'
  }
}

type KindFilter = 'all' | BotKind

function formatTime(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '—'
  return new Date(value).toLocaleString()
}

function statusLabel(
  status: BotSessionStatus,
  t: typeof labels.en
): { text: string; tone?: 'warn' | 'danger' } {
  switch (status) {
    case 'idle':
      return { text: t.statusIdle }
    case 'running':
      return { text: t.statusRunning }
    case 'waitingPermission':
      return { text: t.statusWaitingPermission, tone: 'warn' }
    case 'error':
      return { text: t.statusError, tone: 'danger' }
    default:
      return { text: t.statusUnavailable }
  }
}

export function BotsPanel({ client, onClose }: BotsPanelProps) {
  const t = labels[detectLocale()]
  const apiRef = useRef<{ call: BotsCall; api: ReturnType<typeof botsApi> } | null>(null)
  if (!apiRef.current || apiRef.current.call !== client.bots) {
    apiRef.current = { call: client.bots, api: botsApi(client.bots) }
  }
  const api = apiRef.current.api

  const mountedRef = useRef(true)
  const listGenRef = useRef(0)
  const detailGenRef = useRef(0)

  const [filter, setFilter] = useState<KindFilter>('all')
  const [items, setItems] = useState<BotSummary[]>([])
  const [total, setTotal] = useState(0)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [listBusy, setListBusy] = useState(false)
  const [listNotice, setListNotice] = useState<ToolNotice>(null)

  const [detail, setDetail] = useState<BotStatusDetail | null>(null)
  const [detailBusy, setDetailBusy] = useState(false)
  const [detailNotice, setDetailNotice] = useState<ToolNotice>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      listGenRef.current += 1
      detailGenRef.current += 1
    }
  }, [])

  const clearAll = useCallback((notice: ToolNotice = null) => {
    listGenRef.current += 1
    detailGenRef.current += 1
    setItems([])
    setTotal(0)
    setNextCursor(null)
    setListBusy(false)
    setDetail(null)
    setDetailBusy(false)
    setDetailNotice(null)
    setListNotice(notice)
  }, [])

  const loadList = useCallback(
    async (nextFilter: KindFilter, after?: string) => {
      const gen = ++listGenRef.current
      const append = after !== undefined
      setListBusy(true)
      setListNotice(null)
      if (!append) {
        detailGenRef.current += 1
        setDetail(null)
        setDetailBusy(false)
        setDetailNotice(null)
      }
      try {
        const res = await api.list({
          limit: BOTS_DEFAULT_LIMIT,
          ...(nextFilter === 'all' ? {} : { kind: nextFilter }),
          ...(after ? { after } : {})
        })
        if (!mountedRef.current || listGenRef.current !== gen) return
        setItems((prev) => (append ? mergeBotSummaries(prev, res.items) : res.items))
        setTotal(res.total)
        setNextCursor(res.next)
      } catch (err) {
        if (!mountedRef.current || listGenRef.current !== gen) return
        const code = err instanceof Error ? err.message : ''
        if (code === 'unauthorized') {
          clearAll(toolError(err))
        } else {
          setListNotice(toolError(err))
        }
      } finally {
        if (mountedRef.current && listGenRef.current === gen) {
          setListBusy(false)
        }
      }
    },
    [api, clearAll]
  )

  const inspectBot = useCallback(
    async (botId: string) => {
      const gen = ++detailGenRef.current
      setDetailBusy(true)
      setDetailNotice(null)
      try {
        const res = await api.status(botId)
        if (!mountedRef.current || detailGenRef.current !== gen) return
        setDetail(res.item)
      } catch (err) {
        if (!mountedRef.current || detailGenRef.current !== gen) return
        const code = err instanceof Error ? err.message : ''
        if (code === 'unauthorized') {
          clearAll(toolError(err))
        } else {
          setDetail(null)
          setDetailNotice(toolError(err))
        }
      } finally {
        if (mountedRef.current && detailGenRef.current === gen) {
          setDetailBusy(false)
        }
      }
    },
    [api, clearAll]
  )

  useEffect(() => {
    clearAll()
    void loadList(filter)
  }, [clearAll, filter, loadList])

  return (
    <section className="nxb-panel" data-testid="next-bots-panel" aria-label={t.title}>
      <div className="nxb-head">
        <h2>
          {t.title}
          {total > 0 ? ` (${total})` : ''}
        </h2>
        <div className="nxb-head-actions">
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            data-testid="next-bots-refresh"
            disabled={listBusy}
            onClick={() => void loadList(filter)}
          >
            {listBusy ? t.loading : t.refresh}
          </button>
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            data-testid="next-bots-close"
            onClick={onClose}
          >
            {t.close}
          </button>
        </div>
      </div>

      <p className="nxb-hint">{t.readOnly}</p>

      <div className="nxb-filters" role="group" aria-label={t.title}>
        {(
          [
            ['all', t.filterAll],
            ['primary', t.filterPrimary],
            ['specialist', t.filterSpecialist]
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            className="nx-chip-toggle nx-focusable"
            data-testid={`next-bots-filter-${value}`}
            aria-pressed={filter === value}
            disabled={listBusy}
            onClick={() => setFilter(value)}
          >
            {label}
          </button>
        ))}
      </div>

      {listNotice ? (
        <div className="nxb-notice" role="alert" data-testid="next-bots-notice">
          {listNotice.text}
        </div>
      ) : null}

      {!listBusy && items.length === 0 && !listNotice ? (
        <p className="nxb-empty" data-testid="next-bots-empty">
          {t.empty}
        </p>
      ) : null}

      {items.length > 0 ? (
        <div className="nxb-list">
          {items.map((bot) => {
            const st = statusLabel(bot.sessionStatus, t)
            return (
              <div
                key={bot.id}
                className="nxb-card"
                data-testid="next-bot-item"
                data-bot-id={bot.id}
                data-owner={String(bot.isOwner)}
                data-session-status={bot.sessionStatus}
              >
                <div className="nxb-card-head">
                  <span className="nxb-name">{bot.name}</span>
                  <div className="nxb-badges">
                    <span className="nxb-badge">
                      {bot.kind === 'primary' ? t.kindPrimary : t.kindSpecialist}
                    </span>
                    <span className="nxb-badge">
                      {bot.visibility === 'private' ? t.visPrivate : t.visWorkspace}
                    </span>
                    <span className="nxb-badge" data-tone={st.tone}>
                      {st.text}
                    </span>
                  </div>
                </div>
                {bot.description ? <p className="nxb-desc">{bot.description}</p> : null}
                {bot.isOwner && bot.pendingDecision ? (
                  <div className="nxb-decision" data-testid="next-bot-pending-decision">
                    {t.pendingDecision}
                    {bot.pendingDecision.title ? `: ${bot.pendingDecision.title}` : ''} (
                    {formatTime(bot.pendingDecision.at)})
                  </div>
                ) : null}
                <div className="nxb-meta">
                  <span>{bot.isOwner ? t.ownerMine : t.ownerPeer}</span>
                  <span>{bot.canDirectChat ? t.directChat : t.mentionOnly}</span>
                  {bot.hasAvatar ? <span>{t.avatar}</span> : null}
                  {bot.hasMemory ? <span>{t.memory}</span> : null}
                  {bot.hasRunConfig ? <span>{t.runConfig}</span> : null}
                  <span>
                    {t.mcp}: {bot.mcpServerCount}
                  </span>
                  <span>
                    {t.skills}: {bot.skillCount}
                  </span>
                  <span>
                    {t.updated}: {formatTime(bot.updatedAt)}
                  </span>
                </div>
                <div className="nxb-card-foot">
                  <code className="nxb-mono">{bot.id}</code>
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    data-testid="next-bot-status-btn"
                    disabled={detailBusy}
                    onClick={() => void inspectBot(bot.id)}
                  >
                    {t.inspect}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      ) : null}

      {items.length >= BOTS_MAX_CACHED_ITEMS ? (
        <span className="nxb-cap">{t.cacheCapped}</span>
      ) : null}

      {nextCursor && items.length < BOTS_MAX_CACHED_ITEMS ? (
        <button
          type="button"
          className="nx-btn-ghost nx-focusable nxb-more"
          data-testid="next-bots-more"
          disabled={listBusy}
          onClick={() => void loadList(filter, nextCursor)}
        >
          {t.loadMore}
        </button>
      ) : null}

      {detailNotice ? (
        <div className="nxb-notice" role="alert" data-testid="next-bot-detail-notice">
          {detailNotice.text}
        </div>
      ) : null}

      {detail ? (
        <section className="nxb-detail" data-testid="next-bot-detail" data-bot-id={detail.id}>
          <div className="nxb-detail-head">
            <h3>{t.detailTitle}</h3>
            <button
              type="button"
              className="nx-btn-ghost nx-focusable"
              data-testid="next-bot-detail-close"
              onClick={() => {
                detailGenRef.current += 1
                setDetail(null)
              }}
            >
              {t.closeDetail}
            </button>
          </div>
          <dl className="nxb-kv">
            <div className="nxb-kv-row">
              <dt>ID</dt>
              <dd className="nxb-mono">{detail.id}</dd>
            </div>
            <div className="nxb-kv-row">
              <dt>{t.owner}</dt>
              <dd className="nxb-mono">{detail.ownerUserId}</dd>
            </div>
            <div className="nxb-kv-row">
              <dt>{t.machine}</dt>
              <dd className="nxb-mono">{detail.machineId}</dd>
            </div>
            <div className="nxb-kv-row">
              <dt>{t.revision}</dt>
              <dd>{detail.revision}</dd>
            </div>
            {detail.isOwner && detail.activeSessionId ? (
              <div className="nxb-kv-row">
                <dt>{t.activeSession}</dt>
                <dd className="nxb-mono">{detail.activeSessionId}</dd>
              </div>
            ) : null}
            {detail.isOwner && detail.agentConfigId ? (
              <div className="nxb-kv-row">
                <dt>{t.agentConfig}</dt>
                <dd className="nxb-mono">{detail.agentConfigId}</dd>
              </div>
            ) : null}
          </dl>
        </section>
      ) : null}
    </section>
  )
}
