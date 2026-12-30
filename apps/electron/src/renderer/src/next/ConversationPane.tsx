import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import type { Row } from './client'
import { asMessageDetail, asSessionDetail } from './helpers'
import type { Copy } from './i18n'

export type ConnectionState = 'connecting' | 'connected' | 'disconnected'

export interface PendingSendState {
  inputId: string
  text: string
  phase: 'sending' | 'unknown' | 'rejected' | 'confirmed'
  error?: string
  checking?: boolean
  /** User explicitly chose to compose a new input while keeping this lookup available. */
  allowNewInput?: boolean
}

export interface ExpandedBodyState {
  version: number
  /** Starting UTF-8 byte offset of `text` within the full message body. */
  startOffset: number
  /** Next UTF-8 byte offset to request from `client.body(...)`. */
  nextOffset: number
  /** Earlier slice start offsets so oversized messages can page without unbounded append. */
  prevSliceOffsets: number[]
  text: string
  more: boolean
  loading: boolean
  error?: string
}

interface ScrollAnchor {
  messageId: string
  offsetTop: number
}

interface ConversationPaneProps {
  copy: Copy
  connectionState: ConnectionState
  connectionError: string | null
  session: Row | null
  messages: Row[]
  expandedBodies: Record<string, ExpandedBodyState>
  historyLoading: boolean
  historyError: string | null
  hasOlder: boolean
  hasNewer: boolean
  isDetached: boolean
  scrollRevision: number
  draft: string
  composerRef: RefObject<HTMLTextAreaElement | null>
  pendingSend: PendingSendState | null
  stopping: boolean
  onReconnect: () => void
  onLoadOlder: () => Promise<boolean>
  onLoadNewer: () => Promise<boolean>
  onBackToLatest: () => void
  onLoadBodyMore: (row: Row) => void
  onLoadBodyPrevSlice: (row: Row) => void
  onCollapseBody: (messageId: string) => void
  onDraftChange: (value: string) => void
  onSend: () => void
  onStop: (turnId: string) => void
  onCheckStatus: () => void
  onRestoreDraft: () => void
  onAllowNewInput: () => void
  onDismissPending: () => void
}

function roleLabel(role: string, copy: Copy): string {
  if (role === 'user') return copy.roleUser
  if (role === 'assistant') return copy.roleAssistant
  if (role === 'system') return copy.roleSystem
  return role
}

export function ConversationPane({
  copy,
  connectionState,
  connectionError,
  session,
  messages,
  expandedBodies,
  historyLoading,
  historyError,
  hasOlder,
  hasNewer,
  isDetached,
  scrollRevision,
  draft,
  composerRef,
  pendingSend,
  stopping,
  onReconnect,
  onLoadOlder,
  onLoadNewer,
  onBackToLatest,
  onLoadBodyMore,
  onLoadBodyPrevSlice,
  onCollapseBody,
  onDraftChange,
  onSend,
  onStop,
  onCheckStatus,
  onRestoreDraft,
  onAllowNewInput,
  onDismissPending
}: ConversationPaneProps) {
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const lastScroll = useRef(0)
  const stickToBottomRef = useRef(true)
  const anchorRef = useRef<ScrollAnchor | null>(null)
  const prevSessionIdRef = useRef<string | null>(null)
  const lazyBusyRef = useRef(false)
  const sessionId = session?.id ?? null
  const sessionDetail = session ? asSessionDetail(session) : null
  const activeTurnId = sessionDetail?.activeTurnId?.trim() || null
  const canSend =
    connectionState === 'connected' &&
    Boolean(sessionId) &&
    draft.trim().length > 0 &&
    pendingSend?.phase !== 'sending' &&
    (pendingSend?.phase !== 'unknown' || Boolean(pendingSend.allowNewInput)) &&
    !sessionDetail?.archived

  // Reset scroll sticking when switching sessions.
  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId
      stickToBottomRef.current = true
      anchorRef.current = null
    }
  }, [sessionId])

  // Auto-resize composer textarea within bounded height.
  useEffect(() => {
    const el = composerRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`
  }, [composerRef, draft])

  const captureFirstVisibleAnchor = (): ScrollAnchor | null => {
    const container = scrollerRef.current
    if (!container) return null
    const containerTop = container.getBoundingClientRect().top
    const nodes = container.querySelectorAll<HTMLElement>('[data-message-id]')
    for (const node of nodes) {
      const rect = node.getBoundingClientRect()
      if (rect.bottom > containerTop + 4) {
        const messageId = node.dataset.messageId
        if (messageId) {
          return {
            messageId,
            offsetTop: rect.top - containerTop
          }
        }
      }
    }
    return null
  }

  const loadPage = async (older: boolean, button = false) => {
    const container = scrollerRef.current
    if (!container || !(older ? hasOlder : hasNewer) || historyLoading || lazyBusyRef.current)
      return
    lazyBusyRef.current = true
    // Buttons must reveal the requested page. Scroll paging keeps the visible row
    // fixed even when trimming the other end of the three-page window.
    const edge = older ? messages.at(0) : messages.at(-1)
    anchorRef.current =
      button && edge
        ? { messageId: edge.id, offsetTop: older ? container.clientHeight - 60 : 0 }
        : captureFirstVisibleAnchor()
    stickToBottomRef.current = false
    try {
      const moved = await (older ? onLoadOlder() : onLoadNewer())
      if (!moved) anchorRef.current = null
    } finally {
      lazyBusyRef.current = false
    }
  }

  // Restore scroll anchor after prepending/appending pages, or follow tail.
  useLayoutEffect(() => {
    const container = scrollerRef.current
    if (!container) return
    const anchor = anchorRef.current
    if (anchor) {
      const target = Array.from(container.querySelectorAll<HTMLElement>('[data-message-id]')).find(
        (node) => node.dataset.messageId === anchor.messageId
      )
      if (target) {
        const containerTop = container.getBoundingClientRect().top
        const delta = target.getBoundingClientRect().top - containerTop - anchor.offsetTop
        if (Math.abs(delta) > 0.5) {
          container.scrollTop += delta
        }
      }
      lastScroll.current = container.scrollTop
      anchorRef.current = null
      return
    }
    if (stickToBottomRef.current && !isDetached) {
      container.scrollTop = container.scrollHeight
      lastScroll.current = container.scrollTop
    }
  }, [isDetached, messages, scrollRevision])

  // Track whether user stays near bottom for live streaming follow.
  const handleScroll = () => {
    const container = scrollerRef.current
    if (!container) return
    const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight
    const delta = container.scrollTop - lastScroll.current
    lastScroll.current = container.scrollTop
    stickToBottomRef.current = distanceFromBottom < 56
    if (delta < 0 && container.scrollTop < 120) void loadPage(true)
    if (delta > 0 && distanceFromBottom < 120) void loadPage(false)
  }

  const handleComposerKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      if (canSend) onSend()
    }
  }

  const connectionLabel =
    connectionState === 'connected'
      ? copy.connected
      : connectionState === 'connecting'
        ? copy.connecting
        : copy.disconnected

  return (
    <main className="nx-main">
      <header className="nx-header nx-drag-region">
        <div className="nx-header-main">
          {session ? (
            <>
              <h1 className="nx-header-title">{session.body.trim() || copy.untitledSession}</h1>
              {sessionDetail?.projectName ? (
                <span className="nx-header-subtitle">{sessionDetail.projectName}</span>
              ) : null}
            </>
          ) : (
            <h1 className="nx-header-title">{copy.appName}</h1>
          )}
        </div>

        <div className="nx-header-actions nx-no-drag">
          {activeTurnId ? (
            <button
              type="button"
              data-testid="next-stop"
              className="nx-btn-stop nx-focusable"
              disabled={stopping || connectionState !== 'connected'}
              onClick={() => onStop(activeTurnId)}
            >
              {stopping ? copy.stopping : copy.stop}
            </button>
          ) : null}

          <div
            data-testid="next-connection"
            className="nx-connection"
            data-state={connectionState}
            title={connectionError ?? connectionLabel}
          >
            <span className="nx-connection-dot" aria-hidden="true" />
            {connectionState !== 'connected' ? <span>{connectionLabel}</span> : null}
            {connectionState === 'disconnected' ? (
              <button type="button" className="nx-btn-ghost nx-focusable" onClick={onReconnect}>
                {copy.reconnect}
              </button>
            ) : null}
          </div>
        </div>
      </header>

      {!session ? (
        <div className="nx-center-state">
          {connectionState === 'disconnected' && connectionError
            ? connectionError
            : (historyError ?? copy.selectSession)}
        </div>
      ) : (
        <>
          <div className="nx-history-bar nx-no-drag">
            <button
              type="button"
              data-testid="next-older"
              className="nx-btn-ghost nx-focusable"
              disabled={!hasOlder || historyLoading || connectionState !== 'connected'}
              onClick={() => void loadPage(true, true)}
            >
              {copy.loadOlder}
            </button>
            <button
              type="button"
              data-testid="next-newer"
              className="nx-btn-ghost nx-focusable"
              disabled={!hasNewer || historyLoading || connectionState !== 'connected'}
              onClick={() => void loadPage(false, true)}
            >
              {copy.loadNewer}
            </button>
            <button
              type="button"
              data-testid="next-latest"
              className="nx-btn-ghost nx-focusable"
              disabled={(!isDetached && !hasNewer) || connectionState !== 'connected'}
              onClick={() => {
                stickToBottomRef.current = true
                anchorRef.current = null
                onBackToLatest()
              }}
            >
              {copy.backToLatest}
            </button>
          </div>

          <div
            ref={scrollerRef}
            data-testid="next-history"
            className="nx-history nx-scroll nx-no-drag"
            onScroll={handleScroll}
          >
            <div className="nx-history-inner">
              {historyError ? (
                <div className="nx-banner" data-tone="error">
                  <span>{historyError}</span>
                </div>
              ) : null}
              {messages.length === 0 ? (
                <div className="nx-center-state">
                  {historyLoading ? (
                    copy.loadingMessages
                  ) : hasOlder || hasNewer ? (
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      onClick={() => void loadPage(hasOlder, true)}
                    >
                      {hasOlder ? copy.loadOlder : copy.loadNewer}
                    </button>
                  ) : (
                    copy.noMessages
                  )}
                </div>
              ) : (
                messages.map((row) => {
                  if (row.detail?.kind === 'unavailable') {
                    return (
                      <article className="nx-message" key={row.id} data-message-id={row.id}>
                        <div className="nx-message-head">{copy.messageUnavailable}</div>
                      </article>
                    )
                  }
                  const detail = asMessageDetail(row)
                  const role = detail?.role || 'assistant'
                  const rawExpanded = expandedBodies[row.id]
                  const expanded =
                    rawExpanded && rawExpanded.version === row.version ? rawExpanded : null
                  const displayBody = expanded ? expanded.text : row.body
                  const isTruncated = Boolean(detail?.truncated)
                  const canLoadMore = expanded ? expanded.more : isTruncated
                  const hasPrevSlice = Boolean(expanded && expanded.prevSliceOffsets.length > 0)
                  const showBodyControls = isTruncated && (canLoadMore || expanded !== null)
                  return (
                    <article
                      key={row.id}
                      data-testid="next-message"
                      data-message-id={row.id}
                      data-role={role}
                      className="nx-message"
                    >
                      <div className="nx-message-head">
                        <span>{roleLabel(role, copy)}</span>
                        {isTruncated && canLoadMore ? (
                          <span className="nx-message-tag">{copy.truncated}</span>
                        ) : null}
                      </div>
                      <div className="nx-message-body">{displayBody}</div>
                      {showBodyControls ? (
                        <div className="nx-message-actions">
                          {hasPrevSlice ? (
                            <button
                              type="button"
                              className="nx-btn-ghost nx-focusable"
                              disabled={
                                Boolean(expanded?.loading) || connectionState !== 'connected'
                              }
                              onClick={() => onLoadBodyPrevSlice(row)}
                            >
                              {copy.prevSlice}
                            </button>
                          ) : null}
                          {canLoadMore ? (
                            <button
                              type="button"
                              className="nx-btn-ghost nx-focusable"
                              disabled={
                                Boolean(expanded?.loading) || connectionState !== 'connected'
                              }
                              data-testid="next-body-more"
                              onClick={() => onLoadBodyMore(row)}
                            >
                              {expanded?.loading ? copy.loadingMoreBody : copy.loadMoreBody}
                            </button>
                          ) : null}
                          {expanded ? (
                            <button
                              type="button"
                              className="nx-btn-ghost nx-focusable"
                              data-testid="next-body-collapse"
                              onClick={() => onCollapseBody(row.id)}
                            >
                              {copy.collapseBody}
                            </button>
                          ) : null}
                          {expanded?.error ? (
                            <span className="nx-message-error">{expanded.error}</span>
                          ) : null}
                        </div>
                      ) : null}
                    </article>
                  )
                })
              )}
            </div>
          </div>

          <div className="nx-composer-dock nx-no-drag">
            {pendingSend && pendingSend.phase !== 'sending' ? (
              <div
                className="nx-banner"
                data-testid="next-receipt"
                data-state={pendingSend.phase}
                data-tone={
                  pendingSend.phase === 'confirmed'
                    ? 'ok'
                    : pendingSend.phase === 'rejected'
                      ? 'error'
                      : 'warning'
                }
              >
                <span>
                  {pendingSend.phase === 'confirmed'
                    ? copy.sendConfirmed
                    : pendingSend.phase === 'rejected'
                      ? pendingSend.error || copy.sendRejected
                      : pendingSend.error || copy.sendUnknown}
                </span>
                <div className="nx-banner-actions">
                  {pendingSend.phase === 'unknown' ? (
                    <>
                      <button
                        type="button"
                        className="nx-btn-ghost nx-focusable"
                        disabled={pendingSend.checking || connectionState !== 'connected'}
                        data-testid="next-check-receipt"
                        onClick={onCheckStatus}
                      >
                        {pendingSend.checking ? copy.checking : copy.checkStatus}
                      </button>
                      <button
                        type="button"
                        className="nx-btn-ghost nx-focusable"
                        onClick={onRestoreDraft}
                      >
                        {copy.restoreDraft}
                      </button>
                      {!pendingSend.allowNewInput ? (
                        <button
                          type="button"
                          className="nx-btn-ghost nx-focusable"
                          data-testid="next-new-input"
                          onClick={onAllowNewInput}
                        >
                          {copy.newInput}
                        </button>
                      ) : null}
                    </>
                  ) : (
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      onClick={onDismissPending}
                    >
                      {copy.dismiss}
                    </button>
                  )}
                </div>
              </div>
            ) : null}

            <div className="nx-composer">
              <textarea
                ref={composerRef}
                data-testid="next-input"
                className="nx-input"
                rows={1}
                value={draft}
                placeholder={copy.composerPlaceholder}
                aria-label={copy.composerPlaceholder}
                disabled={connectionState !== 'connected'}
                onChange={(event) => onDraftChange(event.target.value)}
                onKeyDown={handleComposerKeyDown}
              />
              <button
                type="button"
                data-testid="next-send"
                className="nx-send nx-focusable"
                disabled={!canSend}
                onClick={onSend}
              >
                {copy.send}
              </button>
            </div>
          </div>
        </>
      )}
    </main>
  )
}
