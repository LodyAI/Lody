import { useCallback, useEffect, useRef, useState } from 'react'
import type { Client } from './client'
import type { ConnectionState } from './ConversationPane'
import { errorMessage } from './helpers'
import type { Copy } from './i18n'
import {
  applyConfirmedMove,
  getS3Copy,
  isPermissionError,
  isUnknownOutcomeError,
  type QueueItem
} from './send-mode'

interface QueuePanelProps {
  copy: Copy
  client: Client | null
  sessionId: string | null
  connectionState: ConnectionState
  archived: boolean
}

type ActionKind = 'withdraw' | 'send' | 'move'
type ItemNotice = { tone: 'warning' | 'error'; text: string }

function dedupeItems(items: QueueItem[]): QueueItem[] {
  const seen = new Set<string>()
  return items.filter((item) => {
    if (!item.queueItemId || seen.has(item.queueItemId)) return false
    seen.add(item.queueItemId)
    return true
  })
}

/** On-demand single-page queue viewer (no background polling). */
export function QueuePanel({
  copy,
  client,
  sessionId,
  connectionState,
  archived
}: QueuePanelProps) {
  const s3 = getS3Copy(copy)
  const [expanded, setExpanded] = useState(false)
  const [items, setItems] = useState<QueueItem[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [isPaged, setIsPaged] = useState(false)
  const [hasLoaded, setHasLoaded] = useState(false)
  const [loading, setLoading] = useState(false)
  const [moving, setMoving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busyById, setBusyById] = useState<Record<string, ActionKind>>({})
  const [notices, setNotices] = useState<Record<string, ItemNotice>>({})

  const mountedRef = useRef(true)
  const epochRef = useRef(0)
  const clientRef = useRef(client)
  const sessionRef = useRef(sessionId)
  clientRef.current = client
  sessionRef.current = sessionId

  const clearState = useCallback((collapse: boolean, nextError: string | null = null) => {
    epochRef.current += 1
    if (collapse) setExpanded(false)
    setItems([])
    setNextCursor(null)
    setIsPaged(false)
    setHasLoaded(false)
    setLoading(false)
    setMoving(false)
    setError(nextError)
    setBusyById({})
    setNotices({})
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      epochRef.current += 1
    }
  }, [])

  useEffect(() => {
    clearState(true)
  }, [clearState, client, sessionId])

  useEffect(() => {
    if (connectionState !== 'connected') clearState(false)
  }, [clearState, connectionState])

  const loadPage = useCallback(
    async (after?: string) => {
      if (!client || !sessionId || connectionState !== 'connected') return
      const reqClient = client
      const reqSession = sessionId
      const reqEpoch = ++epochRef.current
      const isCurrent = () =>
        mountedRef.current &&
        clientRef.current === reqClient &&
        sessionRef.current === reqSession &&
        epochRef.current === reqEpoch

      setLoading(true)
      setMoving(false)
      setBusyById({})
      setError(null)
      setNotices({})

      try {
        const page = await reqClient.queueList(reqSession, after)
        if (!isCurrent()) return
        const unique = dedupeItems(page.items)
        const stalled = unique.length === 0 && after !== undefined && page.next === after
        setItems(unique)
        setNextCursor(stalled ? null : page.next)
        setIsPaged(after !== undefined)
        setHasLoaded(true)
      } catch (err) {
        if (!isCurrent()) return
        if (isPermissionError(err)) {
          clearState(false, s3.queueNoPermission)
        } else {
          setError(`${s3.queueLoadFailed} (${errorMessage(err)})`)
        }
      } finally {
        if (isCurrent()) setLoading(false)
      }
    },
    [clearState, client, connectionState, s3.queueLoadFailed, s3.queueNoPermission, sessionId]
  )

  const runAction = async (
    item: QueueItem,
    action: ActionKind,
    exec: () => Promise<boolean>,
    onOk: () => void,
    text: { unconfirmed: string; unknown: string; failed: string }
  ) => {
    if (
      !client ||
      !sessionId ||
      archived ||
      item.editing ||
      connectionState !== 'connected' ||
      busyById[item.queueItemId] ||
      (action === 'move' && moving)
    ) {
      return
    }
    const reqClient = client
    const reqSession = sessionId
    const reqEpoch = epochRef.current
    const qid = item.queueItemId
    const isCurrent = () =>
      mountedRef.current &&
      clientRef.current === reqClient &&
      sessionRef.current === reqSession &&
      epochRef.current === reqEpoch

    setBusyById((prev) => ({ ...prev, [qid]: action }))
    if (action === 'move') setMoving(true)
    setNotices((prev) => {
      if (!(qid in prev)) return prev
      const next = { ...prev }
      delete next[qid]
      return next
    })

    try {
      const ok = await exec()
      if (!isCurrent()) return
      if (ok) {
        onOk()
      } else {
        setNotices((prev) => ({ ...prev, [qid]: { tone: 'warning', text: text.unconfirmed } }))
      }
    } catch (err) {
      if (!isCurrent()) return
      if (isPermissionError(err)) {
        clearState(false, s3.queueNoPermission)
      } else if (isUnknownOutcomeError(err)) {
        setNotices((prev) => ({ ...prev, [qid]: { tone: 'warning', text: text.unknown } }))
      } else {
        setNotices((prev) => ({
          ...prev,
          [qid]: { tone: 'error', text: `${text.failed} (${errorMessage(err)})` }
        }))
      }
    } finally {
      if (isCurrent()) {
        if (action === 'move') setMoving(false)
        setBusyById((prev) => {
          if (!(qid in prev)) return prev
          const next = { ...prev }
          delete next[qid]
          return next
        })
      }
    }
  }

  if (!client || !sessionId) return null

  const removeItem = (qid: string) =>
    setItems((prev) => prev.filter((row) => row.queueItemId !== qid))

  return (
    <div className="nx-queue-wrap">
      <div className="nx-queue-toggle-row">
        <button
          type="button"
          data-testid="next-queue-toggle"
          className="nx-chip-toggle nx-focusable"
          aria-pressed={expanded}
          disabled={connectionState !== 'connected'}
          onClick={() => {
            const next = !expanded
            setExpanded(next)
            if (next && !hasLoaded && connectionState === 'connected') void loadPage()
          }}
        >
          {s3.queueToggle}
          {hasLoaded && items.length > 0 ? ` (${items.length}${nextCursor ? '+' : ''})` : ''}
        </button>
      </div>

      {expanded ? (
        <section
          className="nx-queue-panel nx-scroll"
          data-testid="next-queue-panel"
          aria-label={s3.queueTitle}
        >
          <div className="nx-queue-head">
            <span className="nx-queue-title">{s3.queueTitle}</span>
            <div className="nx-queue-head-actions">
              {isPaged ? (
                <button
                  type="button"
                  data-testid="next-queue-first"
                  className="nx-btn-ghost nx-focusable"
                  disabled={loading || connectionState !== 'connected'}
                  onClick={() => void loadPage()}
                >
                  {s3.queueFirst}
                </button>
              ) : null}
              <button
                type="button"
                data-testid="next-queue-refresh"
                className="nx-btn-ghost nx-focusable"
                disabled={loading || connectionState !== 'connected'}
                onClick={() => void loadPage()}
              >
                {s3.queueRefresh}
              </button>
              {nextCursor ? (
                <button
                  type="button"
                  data-testid="next-queue-more"
                  className="nx-btn-ghost nx-focusable"
                  disabled={loading || connectionState !== 'connected'}
                  onClick={() => void loadPage(nextCursor)}
                >
                  {s3.queueMore}
                </button>
              ) : null}
            </div>
          </div>

          {error ? (
            <div className="nx-queue-error" role="alert">
              {error}
            </div>
          ) : null}

          {loading && items.length === 0 ? (
            <div className="nx-queue-empty">{s3.queueLoading}</div>
          ) : items.length === 0 ? (
            error ? null : (
              <div className="nx-queue-empty">{s3.queueEmpty}</div>
            )
          ) : (
            <ul className="nx-queue-list">
              {items.map((item, idx) => {
                const action = busyById[item.queueItemId]
                const disabled =
                  Boolean(action) || archived || item.editing || connectionState !== 'connected'
                const notice = notices[item.queueItemId]
                const prev = items[idx - 1]
                const afterNext = items[idx + 2]
                const canMoveDown =
                  Boolean(afterNext) || (idx === items.length - 2 && nextCursor === null)
                const canMoveEnd = idx < items.length - 1 || nextCursor !== null

                return (
                  <li
                    key={item.queueItemId}
                    className="nx-queue-item"
                    data-testid="next-queue-item"
                    data-queue-item-id={item.queueItemId}
                  >
                    <div className="nx-queue-item-main">
                      <div className="nx-queue-item-text">{item.text}</div>
                      <div className="nx-queue-tags">
                        {item.paused ? (
                          <span className="nx-queue-tag">{s3.queueTagPaused}</span>
                        ) : null}
                        {item.editing ? (
                          <span className="nx-queue-tag" data-tone="warning">
                            {s3.queueTagEditing}
                          </span>
                        ) : null}
                        {item.truncated ? (
                          <span className="nx-queue-tag" data-tone="warning">
                            {s3.queueTagTruncated}
                          </span>
                        ) : null}
                      </div>
                      {notice ? (
                        <div className="nx-queue-item-notice" data-tone={notice.tone}>
                          {notice.text}
                        </div>
                      ) : null}
                    </div>
                    <div className="nx-queue-item-actions">
                      <button
                        type="button"
                        data-testid="next-queue-send-now"
                        className="nx-btn-ghost nx-focusable"
                        disabled={disabled}
                        onClick={() =>
                          void runAction(
                            item,
                            'send',
                            () => client.sendQueued(sessionId, item.queueItemId, item.inputId),
                            () => removeItem(item.queueItemId),
                            {
                              unconfirmed: s3.queueSendUnconfirmed,
                              unknown: s3.queueSendUnknown,
                              failed: s3.queueSendFailed
                            }
                          )
                        }
                      >
                        {action === 'send' ? s3.queueSendingNow : s3.queueSendNow}
                      </button>
                      {prev ? (
                        <button
                          type="button"
                          data-testid="next-queue-move-up"
                          className="nx-btn-ghost nx-focusable"
                          aria-label={s3.queueMoveUp}
                          title={s3.queueMoveUp}
                          disabled={disabled || moving}
                          onClick={() =>
                            void runAction(
                              item,
                              'move',
                              () =>
                                client.moveQueued(
                                  sessionId,
                                  item.queueItemId,
                                  item.inputId,
                                  prev.queueItemId
                                ),
                              () =>
                                setItems((rows) =>
                                  applyConfirmedMove(
                                    rows,
                                    item.queueItemId,
                                    prev.queueItemId,
                                    nextCursor !== null
                                  )
                                ),
                              {
                                unconfirmed: s3.queueMoveUnconfirmed,
                                unknown: s3.queueMoveUnknown,
                                failed: s3.queueMoveFailed
                              }
                            )
                          }
                        >
                          ↑
                        </button>
                      ) : null}
                      {canMoveDown ? (
                        <button
                          type="button"
                          data-testid="next-queue-move-down"
                          className="nx-btn-ghost nx-focusable"
                          aria-label={s3.queueMoveDown}
                          title={s3.queueMoveDown}
                          disabled={disabled || moving}
                          onClick={() => {
                            const target = afterNext ? afterNext.queueItemId : null
                            void runAction(
                              item,
                              'move',
                              () =>
                                client.moveQueued(
                                  sessionId,
                                  item.queueItemId,
                                  item.inputId,
                                  target
                                ),
                              () =>
                                setItems((rows) =>
                                  applyConfirmedMove(
                                    rows,
                                    item.queueItemId,
                                    target,
                                    nextCursor !== null
                                  )
                                ),
                              {
                                unconfirmed: s3.queueMoveUnconfirmed,
                                unknown: s3.queueMoveUnknown,
                                failed: s3.queueMoveFailed
                              }
                            )
                          }}
                        >
                          ↓
                        </button>
                      ) : null}
                      {canMoveEnd ? (
                        <button
                          type="button"
                          data-testid="next-queue-move-end"
                          className="nx-btn-ghost nx-focusable"
                          aria-label={s3.queueMoveEnd}
                          title={s3.queueMoveEnd}
                          disabled={disabled || moving}
                          onClick={() =>
                            void runAction(
                              item,
                              'move',
                              () =>
                                client.moveQueued(sessionId, item.queueItemId, item.inputId, null),
                              () =>
                                setItems((rows) =>
                                  applyConfirmedMove(
                                    rows,
                                    item.queueItemId,
                                    null,
                                    nextCursor !== null
                                  )
                                ),
                              {
                                unconfirmed: s3.queueMoveUnconfirmed,
                                unknown: s3.queueMoveUnknown,
                                failed: s3.queueMoveFailed
                              }
                            )
                          }
                        >
                          {s3.queueMoveEnd}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        data-testid="next-queue-withdraw"
                        className="nx-btn-ghost nx-focusable"
                        disabled={disabled}
                        onClick={() =>
                          void runAction(
                            item,
                            'withdraw',
                            () => client.withdraw(sessionId, item.queueItemId, item.inputId),
                            () => removeItem(item.queueItemId),
                            {
                              unconfirmed: s3.queueWithdrawUnconfirmed,
                              unknown: s3.queueWithdrawUnknown,
                              failed: s3.queueWithdrawFailed
                            }
                          )
                        }
                      >
                        {action === 'withdraw' ? s3.queueWithdrawing : s3.queueWithdraw}
                      </button>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      ) : null}
    </div>
  )
}
