import { useEffect, useId, useState } from 'react'
import type { Client } from './client'
import {
  canShowWorkspaceStatus,
  disconnectReasonKey,
  type ConnectionState,
  type ConnectionStatus,
  type DisconnectReason
} from './connection-status'
import { formatDiagnosticsTime, type DiagnosticsSummary } from './diagnostics-api'
import { detectLocale, type Copy } from './i18n'
import './connection-panel.css'

const labels = {
  en: {
    title: 'Connection details',
    service: 'Desktop service',
    network: 'Device network',
    local: 'Local workspace',
    permissions: 'Permissions',
    meta: 'Conversation list',
    agent: 'Local Agent',
    owner: 'Owner',
    unconfirmed: 'Unverified',
    readOnly: 'Read only',
    readWrite: 'Read and write',
    ready: 'Ready',
    unavailable: 'Unavailable',
    unknown: 'Unknown',
    online: 'Online',
    offline: 'Offline',
    running: 'Running',
    starting: 'Starting',
    draining: 'Stopping',
    stopped: 'Stopped',
    checking: 'Checking…',
    refresh: 'Refresh',
    failed: 'Could not verify workspace status.',
    reason: 'Reason',
    reasonRevoked: 'Access revoked — reconnect to re-verify',
    reasonLost: 'Connection lost',
    reasonFailed: 'Connection failed',
    revokedShort: 'Access revoked',
    revokedHint: 'Automatic reconnect paused after revocation.',
    diagnostics: 'Diagnostics',
    hideDiagnostics: 'Hide',
    activeWindows: 'Active windows',
    diagEvents: 'Events in the last hour',
    diagEmpty: 'No recent events.',
    diagFailed: 'Could not load diagnostics.',
    truncated: 'Showing the most recent events only.'
  },
  zh: {
    title: '连接详情',
    service: '桌面服务',
    network: '设备网络',
    local: '本地工作区',
    permissions: '权限',
    meta: '对话列表',
    agent: '本机 Agent',
    owner: '所有者',
    unconfirmed: '未核实',
    readOnly: '只读',
    readWrite: '可读写',
    ready: '就绪',
    unavailable: '不可用',
    unknown: '未知',
    online: '在线',
    offline: '离线',
    running: '运行中',
    starting: '启动中',
    draining: '停止中',
    stopped: '已停止',
    checking: '检查中…',
    refresh: '刷新',
    failed: '暂时无法核实工作区状态。',
    reason: '原因',
    reasonRevoked: '授权已失效，请重新连接以重新核验',
    reasonLost: '连接已中断',
    reasonFailed: '连接失败',
    revokedShort: '授权已失效',
    revokedHint: '授权失效后已暂停自动重连。',
    diagnostics: '诊断',
    hideDiagnostics: '收起',
    activeWindows: '活跃窗口',
    diagEvents: '近一小时事件',
    diagEmpty: '暂无近期事件。',
    diagFailed: '暂时无法读取诊断信息。',
    truncated: '仅显示最近的部分事件。'
  }
}

interface Props {
  connectionState: ConnectionState
  disconnectReason?: DisconnectReason | null
  client: Client | null
  onReconnect: () => void
  copy: Copy
}

// Chromium reports the device link, not whether the local service is reachable.
function deviceNetwork(): 'unknown' | 'online' | 'offline' {
  if (typeof navigator.onLine !== 'boolean') return 'unknown'
  return navigator.onLine ? 'online' : 'offline'
}

export function ConnectionPanel({
  client,
  copy,
  connectionState,
  disconnectReason = null,
  onReconnect
}: Props) {
  const panelId = useId()
  const text = labels[detectLocale()]
  const [open, setOpen] = useState(false)
  const [network, setNetwork] = useState(deviceNetwork)
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<{
    client: Client
    revision: number
    status: ConnectionStatus | null
  } | null>(null)
  const [diagOpen, setDiagOpen] = useState(false)
  const [diagRevision, setDiagRevision] = useState(0)
  const [diagResult, setDiagResult] = useState<{
    client: Client
    revision: number
    summary: DiagnosticsSummary | null
  } | null>(null)
  const reasonKey = disconnectReasonKey(connectionState, disconnectReason)
  const active =
    open && canShowWorkspaceStatus(connectionState, disconnectReason, Boolean(client))
      ? client
      : null
  const diagActive = diagOpen && active ? active : null

  useEffect(() => {
    if (!open) return
    const update = () => setNetwork(deviceNetwork())
    update()
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => {
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  }, [open])

  useEffect(() => {
    if (!active) {
      setResult(null)
      return
    }
    let cancelled = false
    const finish = (status: ConnectionStatus | null) => {
      if (!cancelled) setResult({ client: active, revision, status })
    }
    void active.status().then(finish, () => finish(null))
    return () => {
      cancelled = true
    }
  }, [active, revision])

  useEffect(() => {
    if (!diagActive) {
      setDiagResult(null)
      return
    }
    let cancelled = false
    const finish = (summary: DiagnosticsSummary | null) => {
      if (!cancelled) setDiagResult({ client: diagActive, revision: diagRevision, summary })
    }
    void diagActive.diagnostics().then(finish, () => finish(null))
    return () => {
      cancelled = true
    }
  }, [diagActive, diagRevision])

  const current = result && result.client === active && result.revision === revision ? result : null
  const status = current?.status?.cloud === 'notApplicable' ? current.status : null
  const checking = Boolean(active && !current)
  const diagCurrent =
    diagResult && diagResult.client === diagActive && diagResult.revision === diagRevision
      ? diagResult
      : null
  const diagLoading = Boolean(diagActive && !diagCurrent)
  const label = reasonKey === 'revoked' ? text.revokedShort : copy[connectionState]
  const reasonText =
    reasonKey === 'revoked'
      ? text.reasonRevoked
      : reasonKey === 'lost'
        ? text.reasonLost
        : reasonKey === 'failed'
          ? text.reasonFailed
          : null

  return (
    <div
      data-testid="next-connection"
      className="nx-connection"
      data-state={connectionState}
      data-reason={reasonKey ?? undefined}
    >
      <button
        type="button"
        data-testid="next-connection-toggle"
        className="nx-connection-toggle nx-focusable"
        title={text.title}
        aria-label={`${text.title}, ${label}`}
        popoverTarget={panelId}
      >
        <span className="nx-connection-dot" aria-hidden="true" />
        {connectionState !== 'connected' && label}
      </button>
      {connectionState === 'disconnected' && (
        <button
          type="button"
          data-testid="next-reconnect"
          className="nx-btn-ghost nx-focusable"
          onClick={onReconnect}
        >
          {copy.reconnect}
        </button>
      )}
      <div
        id={panelId}
        role="dialog"
        aria-label={text.title}
        data-testid="next-connection-panel"
        className="nx-connection-panel nx-no-drag nx-scroll"
        popover="auto"
        onToggle={(event) => {
          const isOpen = event.currentTarget.matches(':popover-open')
          setOpen(isOpen)
          if (!isOpen) {
            setDiagOpen(false)
            setDiagResult(null)
          }
        }}
      >
        <div className="nx-connection-heading">
          <strong>{text.title}</strong>
          {active && (
            <button
              type="button"
              data-testid="next-connection-refresh"
              className="nx-btn-ghost nx-focusable"
              disabled={checking}
              onClick={() => setRevision((n) => n + 1)}
            >
              {checking ? text.checking : text.refresh}
            </button>
          )}
        </div>
        <dl aria-live="polite" aria-busy={checking}>
          <dt>{text.service}</dt>
          <dd>{label}</dd>
          {reasonText && (
            <>
              <dt>{text.reason}</dt>
              <dd data-testid="next-disconnect-reason">{reasonText}</dd>
            </>
          )}
          <dt>{text.network}</dt>
          <dd data-testid="next-device-network">{text[network]}</dd>
          {status && (
            <>
              <dt>{text.local}</dt>
              <dd data-testid="next-workspace-access">{text[status.access]}</dd>
              <dt>{text.permissions}</dt>
              <dd data-testid="next-workspace-permissions">{text[status.permissions]}</dd>
              <dt>{text.meta}</dt>
              <dd data-testid="next-workspace-meta">{text[status.meta]}</dd>
              <dt>{text.agent}</dt>
              <dd data-testid="next-local-agent">{text[status.agent]}</dd>
            </>
          )}
        </dl>
        {reasonKey === 'revoked' && (
          <div role="status" data-testid="next-revoked-notice">
            {text.revokedHint}
          </div>
        )}
        {current && !status && <div role="status">{text.failed}</div>}
        {active && (
          <div className="nx-diag-wrap">
            <div className="nx-diag-bar">
              <button
                type="button"
                data-testid="next-diagnostics-toggle"
                className="nx-btn-ghost nx-focusable"
                aria-expanded={diagOpen}
                onClick={() => setDiagOpen((prev) => !prev)}
              >
                {diagOpen ? text.hideDiagnostics : text.diagnostics}
              </button>
              {diagOpen && (
                <button
                  type="button"
                  data-testid="next-diagnostics-refresh"
                  className="nx-btn-ghost nx-focusable"
                  disabled={diagLoading}
                  onClick={() => setDiagRevision((n) => n + 1)}
                >
                  {diagLoading ? text.checking : text.refresh}
                </button>
              )}
            </div>
            {diagOpen && (
              <div
                className="nx-diag-panel"
                data-testid="next-diagnostics-panel"
                aria-busy={diagLoading}
              >
                {diagLoading ? (
                  <div className="nx-diag-muted">{text.checking}</div>
                ) : !diagCurrent?.summary ? (
                  <div role="status" data-testid="next-diagnostics-error">
                    {text.diagFailed}
                  </div>
                ) : (
                  <>
                    <dl className="nx-diag-meta">
                      <dt>{text.activeWindows}</dt>
                      <dd data-testid="next-diagnostics-windows">
                        {diagCurrent.summary.activeWindows}
                      </dd>
                      <dt>{text.diagEvents}</dt>
                      <dd data-testid="next-diagnostics-count">
                        {diagCurrent.summary.recentCount}
                      </dd>
                    </dl>
                    {diagCurrent.summary.truncated && (
                      <div className="nx-diag-muted">{text.truncated}</div>
                    )}
                    {diagCurrent.summary.events.length === 0 ? (
                      <div className="nx-diag-muted" data-testid="next-diagnostics-empty">
                        {text.diagEmpty}
                      </div>
                    ) : (
                      <ul
                        className="nx-diag-events"
                        aria-label={text.diagEvents}
                        data-testid="next-diagnostics-events"
                      >
                        {diagCurrent.summary.events.map((ev, idx) => (
                          <li
                            key={`${ev.atMs}-${ev.category}-${ev.code}-${idx}`}
                            className="nx-diag-event"
                            data-testid="next-diagnostics-event"
                          >
                            <span className="nx-diag-time">{formatDiagnosticsTime(ev.atMs)}</span>
                            <span className="nx-diag-code">
                              {ev.category}:{ev.code}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
