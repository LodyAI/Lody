import { useCallback, useEffect, useRef, useState } from 'react'
import { detectLocale } from './i18n'
import {
  WORKFLOW_DEFAULT_LIMIT,
  workflowApi,
  type WorkflowCall,
  type WorkflowResourceItem,
  type WorkflowResourceKind
} from './workflow-api'
import { toolError, type ToolNotice } from './WorkspaceTools'
import './workflow.css'

export interface WorkflowPanelClient {
  workflow: WorkflowCall
}

export interface WorkflowPanelProps {
  client: WorkflowPanelClient
  sessionId: string | null
  onClose: () => void
}

const kinds: readonly WorkflowResourceKind[] = ['role', 'prompt', 'schedule']

const labels = {
  en: {
    title: 'Workflow resources',
    readOnly: 'Read-only local resource browser (Roles, Prompts, Schedules).',
    close: 'Close',
    refresh: 'Refresh',
    resourcesTitle: 'Installed resources',
    role: 'Roles',
    prompt: 'Prompts',
    schedule: 'Schedules',
    loading: 'Loading…',
    empty: 'No items yet.',
    loadMore: 'Load more',
    enabled: 'Enabled',
    disabled: 'Disabled'
  },
  zh: {
    title: '工作流资源',
    readOnly: '只读本地资源浏览（角色、快捷提示、定时任务）。',
    close: '关闭',
    refresh: '刷新',
    resourcesTitle: '已安装资源',
    role: '角色',
    prompt: '快捷提示',
    schedule: '定时任务',
    loading: '加载中…',
    empty: '暂无条目。',
    loadMore: '加载更多',
    enabled: '已启用',
    disabled: '已禁用'
  }
}

export function WorkflowPanel({ client, sessionId: _sessionId, onClose }: WorkflowPanelProps) {
  const t = labels[detectLocale()]
  const [api] = useState(() => workflowApi(client.workflow))
  const [kind, setKind] = useState<WorkflowResourceKind>('role')
  const [items, setItems] = useState<WorkflowResourceItem[]>([])
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined)
  const [nextOffset, setNextOffset] = useState<number | undefined>(undefined)
  const [loading, setLoading] = useState(false)
  const [notice, setNotice] = useState<ToolNotice>(null)

  const panelRef = useRef<HTMLElement>(null)
  const generation = useRef(0)

  useEffect(() => {
    panelRef.current
      ?.querySelector<HTMLButtonElement>('[data-testid="next-workflow-close"]')
      ?.focus()
    return () => {
      generation.current += 1
    }
  }, [])

  const loadResources = useCallback(
    async (
      targetKind: WorkflowResourceKind,
      opts?: { after?: string; offset?: number; append?: boolean }
    ) => {
      const gen = ++generation.current
      setLoading(true)
      setNotice(null)
      try {
        const res = await api.resources({
          kind: targetKind,
          limit: WORKFLOW_DEFAULT_LIMIT,
          ...(opts?.after !== undefined ? { after: opts.after } : {}),
          ...(opts?.offset !== undefined ? { offset: opts.offset } : {})
        })
        if (generation.current !== gen) return
        setItems((prev) => {
          if (!opts?.append) return res.items
          const seen = new Set(prev.map((row) => row.id))
          return [...prev, ...res.items.filter((row) => !seen.has(row.id))]
        })
        setNextCursor(res.nextCursor)
        setNextOffset(res.nextOffset)
      } catch (error) {
        if (generation.current !== gen) return
        if (!opts?.append) {
          setItems([])
          setNextCursor(undefined)
          setNextOffset(undefined)
        }
        setNotice(toolError(error))
      } finally {
        if (generation.current === gen) setLoading(false)
      }
    },
    [api]
  )

  useEffect(() => {
    setItems([])
    setNextCursor(undefined)
    setNextOffset(undefined)
    void loadResources(kind)
  }, [kind, loadResources])

  const hasMore = kind === 'schedule' ? nextOffset !== undefined : nextCursor !== undefined

  return (
    <section
      ref={panelRef}
      className="nx-tool-panel nx-scroll"
      data-testid="next-workflow-panel"
      aria-label={t.title}
    >
      <header className="nx-tool-header">
        <h2>{t.title}</h2>
        <button
          type="button"
          className="nx-btn-ghost nx-focusable"
          data-testid="next-workflow-refresh"
          disabled={loading}
          onClick={() => void loadResources(kind)}
        >
          {t.refresh}
        </button>
        <button
          type="button"
          className="nx-btn-ghost nx-focusable"
          data-testid="next-workflow-close"
          onClick={onClose}
        >
          {t.close}
        </button>
      </header>

      <p className="nxw-hint">{t.readOnly}</p>

      {notice && (
        <div
          className="nx-tool-notice"
          data-tone={notice.tone}
          role={notice.tone === 'error' ? 'alert' : 'status'}
          data-testid="next-workflow-notice"
        >
          {notice.text}
        </div>
      )}

      <div className="nxw-section">
        <div className="nxw-section-head">
          <h3>{t.resourcesTitle}</h3>
          <div className="nxw-tabs" role="tablist" aria-label={t.resourcesTitle}>
            {kinds.map((entry) => (
              <button
                key={entry}
                type="button"
                role="tab"
                className="nxw-tab nx-focusable"
                data-testid={`next-workflow-tab-${entry}`}
                aria-selected={kind === entry}
                onClick={() => setKind(entry)}
              >
                {t[entry]}
              </button>
            ))}
          </div>
        </div>

        {loading && items.length === 0 ? (
          <p className="nxw-hint" role="status">
            {t.loading}
          </p>
        ) : items.length === 0 ? (
          <p className="nxw-hint" data-testid="next-workflow-empty">
            {t.empty}
          </p>
        ) : (
          <ul className="nxw-list" data-testid="next-workflow-resources">
            {items.map((item) => (
              <li key={item.id} className="nxw-card" data-testid="next-workflow-item">
                <div className="nxw-card-head">
                  <strong>{item.name}</strong>
                  {typeof item.enabled === 'boolean' && (
                    <span className={`nxw-badge${item.enabled ? ' nxw-badge-ok' : ''}`}>
                      {item.enabled ? t.enabled : t.disabled}
                    </span>
                  )}
                </div>
                {item.description && <p className="nxw-hint">{item.description}</p>}
                <div className="nxw-meta">
                  <span className="nxw-mono">{item.id}</span>
                  {item.slug && <span className="nxw-mono">/{item.slug}</span>}
                  {item.triggerKind && <span>{item.triggerKind}</span>}
                  {item.state && <span>{item.state}</span>}
                </div>
              </li>
            ))}
          </ul>
        )}

        {hasMore && (
          <div>
            <button
              type="button"
              className="nx-btn-ghost nx-focusable"
              data-testid="next-workflow-more"
              disabled={loading}
              onClick={() =>
                void loadResources(kind, {
                  append: true,
                  ...(kind === 'schedule' ? { offset: nextOffset } : { after: nextCursor })
                })
              }
            >
              {loading ? t.loading : t.loadMore}
            </button>
          </div>
        )}
      </div>
    </section>
  )
}
