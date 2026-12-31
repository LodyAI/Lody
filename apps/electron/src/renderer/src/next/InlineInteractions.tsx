import type { Client } from './client'
import type { ConnectionState } from './connection-status'
import { detectLocale, type Copy, type Locale } from './i18n'
import { canFetchInlineInteractions } from './interaction-api'
import { InteractionList, useInteractions } from './InteractionsPanel'
import './inline-interactions.css'

export interface InlineInteractionsProps {
  client: Pick<Client, 'interaction'> | null
  sessionId: string | null
  sessionStatus: string | undefined
  refreshSignal?: string | undefined
  connectionState: ConnectionState
  archived?: boolean | undefined
  copy?: Copy | undefined
  onChange?: (() => void) | undefined
}

const chromeLabels: Record<Locale, { title: string; refresh: string }> = {
  en: { title: 'Approval required', refresh: 'Refresh' },
  zh: { title: '需要审批', refresh: '刷新' }
}

/**
 * Compact inline permission approval card for the active conversation.
 *
 * Performs one bounded single-session `nextInteraction` list request only when the
 * session is connected, non-archived, and in a waiting-permission state. Never polls
 * and immediately clears stale state on disconnect, session switch, or revocation.
 */
export function InlineInteractions({
  client,
  sessionId,
  sessionStatus,
  refreshSignal,
  connectionState,
  archived,
  copy,
  onChange
}: InlineInteractionsProps) {
  const locale: Locale = copy ? (copy.send === '发送' ? 'zh' : 'en') : detectLocale()
  const chrome = chromeLabels[locale]
  const enabled = canFetchInlineInteractions({
    hasClient: Boolean(client),
    sessionId,
    sessionStatus,
    connected: connectionState === 'connected',
    archived
  })
  const { items, draft, setDraft, busy, notice, setNotice, refresh, submit } = useInteractions({
    interaction: client?.interaction ?? null,
    sessionId,
    enabled,
    refreshSignal,
    locale,
    autoExpandSingle: true,
    onChange
  })

  if (!enabled) return null

  return (
    <section
      className="nx-inline-perm"
      data-testid="next-inline-interactions"
      aria-label={chrome.title}
    >
      <div className="nx-inline-perm-head">
        <span className="nx-inline-perm-title">{chrome.title}</span>
        <button
          type="button"
          className="nx-btn-ghost nx-focusable"
          data-testid="next-inline-interactions-refresh"
          disabled={Boolean(busy)}
          onClick={() => {
            setNotice(null)
            void refresh()
          }}
        >
          {chrome.refresh}
        </button>
      </div>
      {notice ? (
        <div
          className="nx-inline-perm-notice"
          role={notice.tone === 'error' ? 'alert' : 'status'}
          data-testid="next-inline-interactions-notice"
          data-tone={notice.tone}
        >
          {notice.text}
        </div>
      ) : null}
      <div className="nx-inline-perm-body">
        <InteractionList
          items={items}
          draft={draft}
          busy={busy}
          locale={locale}
          onSelect={setDraft}
          onSubmit={(item, cancelled) => void submit(item, cancelled)}
        />
      </div>
    </section>
  )
}
