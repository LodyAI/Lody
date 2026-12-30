import { useEffect, useLayoutEffect, useRef, useState, type ComponentType } from 'react'
import type { Client } from './client'
import { detectLocale, type Copy } from './i18n'
import './workspace-tools.css'

const tools = ['projects', 'agents', 'files'] as const
type Tool = (typeof tools)[number]
type Props = {
  client: Client | null
  sessionId: string | null
  copy: Copy
  onChange: () => void
}
type Selection = { tool: Tool; client: Client; sessionId: string | null }
type PanelProps = Props & { client: Client; onClose: () => void }
type Panel = ComponentType<PanelProps>

const load: Record<Tool, () => Promise<Panel>> = {
  projects: async () => (await import('./ProjectsPanel')).ProjectsPanel,
  agents: async () => (await import('./AgentsPanel')).AgentsPanel,
  files: async () => (await import('./FilesPanel')).FilesPanel
}

const labels = {
  en: {
    title: 'Workspace tools',
    projects: 'Projects',
    agents: 'Agents',
    files: 'Files',
    choose: 'Select a conversation to view files',
    loading: 'Loading…',
    failed: 'Could not open this panel.'
  },
  zh: {
    title: '工作区工具',
    projects: '项目',
    agents: 'Agent',
    files: '文件',
    choose: '选择对话后查看文件',
    loading: '加载中…',
    failed: '暂时无法打开此面板。'
  }
}

const icons: Record<Tool, string> = {
  projects: 'M2 5a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2ZM2 8h16',
  agents:
    'M10 2v3M5 5h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM7 10v2m6-2v2',
  files: 'M4 4a2 2 0 0 1 2-2h5l5 5v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2ZM11 2v5h5M7 10h6m-6 4h4'
}

function ToolDialog({ tool, client, sessionId, copy, onChange, onClose }: Selection & PanelProps) {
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
        ':is(.nxp-head-actions, .nx-ag-head-actions, .nxf-head-actions, .nx-tool-load) > button:last-child'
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

export function WorkspaceTools({ client, sessionId, copy, onChange }: Props) {
  const text = labels[detectLocale()]
  const [selected, setSelected] = useState<Selection | null>(null)
  // A newly authorized SDK client must never inherit an old modal, even if
  // the workspace and session IDs happen to match after a reconnect.
  const active = selected && selected.client === client && selected.sessionId === sessionId
  useLayoutEffect(() => {
    if (selected && !active) setSelected(null)
  }, [selected, active])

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
      </nav>
      {selected && active && (
        <ToolDialog
          {...selected}
          copy={copy}
          onChange={onChange}
          onClose={() => setSelected((current) => (current === selected ? null : current))}
        />
      )}
    </>
  )
}
