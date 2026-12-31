import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent,
  type ReactNode
} from 'react'
import type { Client } from './client'
import type { OrganizeCandidate } from './organize-api'
import { detectLocale, type Copy } from './i18n'
import './workspace-tools.css'

const tools = ['projects', 'agents', 'files'] as const
const moreTools = [
  'terminal',
  'goals',
  'schedule',
  'search',
  'organize',
  'branch',
  'diff',
  'repository',
  'preferences',
  'catalog',
  'daily',
  'inbox',
  'relations',
  'automation',
  'bots',
  'workflow',
  'interactions'
] as const
type ExtraTool = (typeof moreTools)[number]
type Tool = (typeof tools)[number] | ExtraTool
type Props = {
  client: Client | null
  sessionId: string | null
  copy: Copy
  candidates?: readonly OrganizeCandidate[]
  onChange: () => void
  onLocate?: (sessionId: string, turnId?: string) => void
}
type Selection = { tool: Tool; client: Client; sessionId: string | null }
export type PanelProps = Props & { client: Client; onClose: () => void }
type Panel = ComponentType<PanelProps>

const load: Record<Tool, () => Promise<Panel>> = {
  projects: async () => (await import('./ProjectsPanel')).ProjectsPanel,
  agents: async () => (await import('./AgentsPanel')).AgentsPanel,
  files: async () => (await import('./FilesPanel')).FilesPanel,
  terminal: async () => (await import('./TerminalPanel')).TerminalPanel,
  goals: async () => (await import('./GoalsPanel')).GoalsPanel,
  schedule: async () => (await import('./SchedulePanel')).SchedulePanel,
  search: async () => (await import('./SearchPanel')).SearchPanel,
  organize: async () => (await import('./OrganizePanel')).OrganizePanel,
  branch: async () => (await import('./BranchPanel')).BranchPanel,
  diff: async () => (await import('./DiffPanel')).DiffPanel,
  repository: async () => (await import('./RepositoryPanel')).RepositoryPanel,
  preferences: async () => (await import('./PreferencesPanel')).PreferencesPanel,
  catalog: async () => (await import('./CatalogPanel')).CatalogPanel,
  daily: async () => (await import('./DailyOutline')).default,
  inbox: async () => (await import('./InboxPanel')).InboxPanel,
  relations: async () => (await import('./RelationsPanel')).RelationsPanel,
  automation: async () => (await import('./AutomationPanel')).AutomationPanel,
  bots: async () => (await import('./BotsPanel')).BotsPanel,
  workflow: async () => (await import('./WorkflowPanel')).WorkflowPanel,
  interactions: async () => (await import('./InteractionsPanel')).InteractionsPanel
}

const labels = {
  en: {
    title: 'Workspace tools',
    projects: 'Projects',
    agents: 'Agents',
    files: 'Files',
    more: 'More tools',
    terminal: 'Terminal',
    goals: 'Goals and title',
    schedule: 'Schedules',
    search: 'Search history',
    organize: 'Organize conversations',
    branch: 'Related conversations',
    diff: 'Changes',
    repository: 'Git',
    preferences: 'Preferences',
    catalog: 'Extensions',
    daily: 'Today',
    inbox: 'Inbox',
    relations: 'Related sessions',
    automation: 'Automation',
    bots: 'Bots',
    workflow: 'Workflow sharing',
    interactions: 'Pending approvals',
    choose: 'Select a conversation first',
    close: 'Close',
    refresh: 'Refresh',
    busy: 'Temporarily unavailable. Try again.',
    unauthorized: 'You no longer have access.',
    stale: 'This item changed. Refresh and try again.',
    unconfirmed: 'Result unconfirmed. Refresh before retrying.',
    unsupported: 'This action is unavailable.',
    actionFailed: 'Could not complete this action.',
    loading: 'Loading…',
    failed: 'Could not open this panel.'
  },
  zh: {
    title: '工作区工具',
    projects: '项目',
    agents: 'Agent',
    files: '文件',
    more: '更多工具',
    terminal: '终端',
    goals: '目标与标题',
    schedule: '定时任务',
    search: '搜索消息',
    organize: '整理对话',
    branch: '关联对话',
    diff: '变更',
    repository: 'Git',
    preferences: '偏好设置',
    catalog: '扩展配置',
    daily: '今天',
    inbox: '收件箱',
    relations: '相关会话',
    automation: '自动化',
    bots: 'Bot',
    workflow: '工作流分享',
    interactions: '待审批请求',
    choose: '请先选择对话',
    close: '关闭',
    refresh: '刷新',
    busy: '暂时不可用，请稍后重试。',
    unauthorized: '已无权访问此内容。',
    stale: '内容已变更，请刷新后重试。',
    unconfirmed: '结果尚未确认，请刷新后再试。',
    unsupported: '当前不支持此操作。',
    actionFailed: '操作失败。',
    loading: '加载中…',
    failed: '暂时无法打开此面板。'
  }
}

const icons: Record<(typeof tools)[number], string> = {
  projects: 'M2 5a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2ZM2 8h16',
  agents:
    'M10 2v3M5 5h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM7 10v2m6-2v2',
  files: 'M4 4a2 2 0 0 1 2-2h5l5 5v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2ZM11 2v5h5M7 10h6m-6 4h4'
}

export type ToolNotice = { tone: 'ok' | 'warn' | 'error'; text: string } | null

export function toolError(error: unknown): NonNullable<ToolNotice> {
  const text = labels[detectLocale()]
  const code = error instanceof Error ? error.message : ''
  switch (code) {
    case 'busy':
    case 'unauthorized':
    case 'stale':
    case 'unsupported':
    case 'unconfirmed':
      return { tone: 'error', text: text[code] }
    default:
      return { tone: 'error', text: text.actionFailed }
  }
}

// The dialog is unmounted on every client or session change. Invalidate
// completions before effects from a new selection can run.
export function useToolGeneration() {
  const generation = useRef(0)
  useLayoutEffect(
    () => () => {
      generation.current += 1
    },
    []
  )
  return generation
}

export function ToolPanel({
  tool,
  title,
  onClose,
  refresh,
  actions,
  notice,
  children,
  onKeyDown
}: {
  tool: ExtraTool
  title?: string
  onClose: () => void
  refresh?: (() => void) | null
  actions?: ReactNode
  notice?: ToolNotice
  children: ReactNode
  onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void
}) {
  const text = labels[detectLocale()]
  return (
    <section
      className="nx-tool-panel nx-scroll"
      data-testid={`next-${tool}-panel`}
      aria-label={text[tool]}
      onKeyDown={onKeyDown}
    >
      <header className="nx-tool-header">
        <h2>{title || text[tool]}</h2>
        {actions}
        {refresh !== undefined && (
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            disabled={!refresh}
            data-testid={`next-${tool}-refresh`}
            onClick={refresh ?? undefined}
          >
            {text.refresh}
          </button>
        )}
        <button
          type="button"
          className="nx-btn-ghost nx-focusable"
          data-testid={`next-${tool}-close`}
          onClick={onClose}
        >
          {text.close}
        </button>
      </header>
      {notice && (
        <div
          className="nx-tool-notice"
          data-tone={notice.tone}
          role={notice.tone === 'error' ? 'alert' : 'status'}
          data-testid={`next-${tool}-notice`}
        >
          {notice.text}
        </div>
      )}
      {children}
    </section>
  )
}

function ToolDialog({
  tool,
  client,
  sessionId,
  copy,
  candidates,
  onChange,
  onClose,
  onLocate
}: Selection & PanelProps) {
  const ref = useRef<HTMLDialogElement>(null)
  const text = labels[detectLocale()]
  const [View, setView] = useState<Panel | 'failed' | null>(null)
  const [attempt, setAttempt] = useState(0)

  useLayoutEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    dialog.showModal()
    return () => dialog.close()
  }, [])

  useEffect(() => {
    let disposed = false
    void load[tool]().then(
      (loaded) => {
        if (!disposed) setView(() => loaded)
      },
      () => {
        if (!disposed) setView('failed')
      }
    )
    return () => {
      disposed = true
    }
  }, [tool, attempt])

  // Replace focus on the loading screen once its controls leave the dialog.
  useLayoutEffect(() => {
    ref.current
      ?.querySelector<HTMLElement>(
        ':is(.nxp-head-actions, .nx-ag-head-actions, .nxf-head-actions, .nxb-head-actions, .nx-tool-header, .nx-tool-load) > button:last-child'
      )
      ?.focus({ preventScroll: true })
  }, [View])

  function requestClose() {
    if (tool === 'files' && View && View !== 'failed') {
      // The editor alone decides whether closing needs discard confirmation.
      ref.current?.querySelector<HTMLButtonElement>('[data-testid="next-files-close"]')?.click()
      return
    }
    onClose()
  }

  return (
    <dialog
      ref={ref}
      className="nx-tool-dialog nx-no-drag"
      data-testid="next-workspace-tool"
      data-tool={tool}
      aria-label={text[tool]}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing)
          return
        event.preventDefault()
        if (!event.repeat) requestClose()
      }}
      onCancel={(event) => {
        event.preventDefault()
        requestClose()
      }}
    >
      {View && View !== 'failed' ? (
        <View
          client={client}
          sessionId={sessionId}
          copy={copy}
          onClose={onClose}
          onLocate={onLocate}
          {...(tool === 'organize' && candidates ? { candidates } : {})}
          onChange={() => {
            if (ref.current?.open) onChange()
          }}
        />
      ) : (
        <div className="nx-tool-load">
          <span role="status">{View === 'failed' ? text.failed : text.loading}</span>
          {View === 'failed' && (
            <button
              type="button"
              className="nx-btn-ghost nx-focusable"
              onClick={() => {
                setView(null)
                setAttempt((n) => n + 1)
              }}
            >
              {copy.retry}
            </button>
          )}
          <button type="button" className="nx-btn-ghost nx-focusable" onClick={onClose}>
            {copy.dismiss}
          </button>
        </div>
      )}
    </dialog>
  )
}

export function WorkspaceTools({ client, sessionId, copy, candidates, onChange, onLocate }: Props) {
  const text = labels[detectLocale()]
  const menuId = useId()
  const menu = useRef<HTMLDivElement>(null)
  const more = useRef<HTMLButtonElement>(null)
  const [selected, setSelected] = useState<Selection | null>(null)
  // A newly authorized SDK client must never inherit an old modal, even if
  // the workspace and session IDs happen to match after a reconnect.
  const active = selected && selected.client === client && selected.sessionId === sessionId
  useLayoutEffect(() => {
    if (selected && !active) setSelected(null)
  }, [selected, active])
  useLayoutEffect(() => {
    menu.current?.hidePopover()
  }, [client, sessionId])

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    event.stopPropagation()
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')
    )
    const current = items.findIndex((button) => button === document.activeElement)
    const offset = event.key === 'ArrowDown' ? 1 : -1
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : (current + offset + items.length) % items.length
    items[next]?.focus()
  }

  return (
    <>
      <nav
        className="nx-workspace-tools nx-no-drag"
        aria-label={text.title}
        onKeyDown={(event) => {
          if (event.key === 'ArrowUp' || event.key === 'ArrowDown') event.stopPropagation()
        }}
      >
        {tools.map((tool) => {
          const needsSession = tool === 'files' && !sessionId
          return (
            <button
              key={tool}
              type="button"
              className="nx-workspace-entry nx-focusable"
              data-testid={`next-tool-${tool}`}
              aria-haspopup="dialog"
              title={needsSession ? text.choose : text[tool]}
              disabled={!client || needsSession}
              onClick={(event) => {
                if (!client || needsSession) return
                event.currentTarget.focus()
                setSelected({ tool, client, sessionId })
              }}
            >
              <svg
                aria-hidden="true"
                width="16"
                height="16"
                viewBox="0 0 20 20"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d={icons[tool]} />
              </svg>
              {text[tool]}
            </button>
          )
        })}
        <button
          ref={more}
          type="button"
          className="nx-workspace-entry nx-focusable"
          data-testid="next-tool-more"
          disabled={!client}
          aria-label={text.more}
          title={text.more}
          popoverTarget={menuId}
        >
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
            <circle cx="3" cy="8" r="1.25" />
            <circle cx="8" cy="8" r="1.25" />
            <circle cx="13" cy="8" r="1.25" />
          </svg>
        </button>
        <div
          ref={menu}
          id={menuId}
          popover="auto"
          className="nx-tool-more nx-no-drag nx-scroll"
          role="group"
          aria-label={text.more}
          onKeyDown={navigate}
          onToggle={(event) => {
            if (event.currentTarget.matches(':popover-open')) {
              event.currentTarget.querySelector<HTMLButtonElement>('button:enabled')?.focus()
            }
          }}
        >
          {moreTools.map((tool) => {
            const needsSession =
              ![
                'schedule',
                'catalog',
                'preferences',
                'daily',
                'bots',
                'workflow',
                'repository'
              ].includes(tool) && !sessionId
            return (
              <button
                key={tool}
                type="button"
                className="nx-workspace-entry nx-focusable"
                data-testid={`next-tool-${tool}`}
                aria-haspopup="dialog"
                disabled={!client || needsSession}
                title={needsSession ? text.choose : text[tool]}
                onClick={() => {
                  if (!client || needsSession) return
                  menu.current?.hidePopover()
                  more.current?.focus({ preventScroll: true })
                  setSelected({ tool, client, sessionId })
                }}
              >
                {text[tool]}
              </button>
            )
          })}
        </div>
      </nav>
      {selected && active && (
        <ToolDialog
          {...selected}
          candidates={selected.tool === 'organize' ? candidates : undefined}
          onLocate={onLocate}
          copy={copy}
          onChange={onChange}
          onClose={() => setSelected((current) => (current === selected ? null : current))}
        />
      )}
    </>
  )
}
