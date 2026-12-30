import { useCallback, useEffect, useRef, useState } from 'react'
import { isAcceptedReceipt } from './helpers'
import type { Copy } from './i18n'
import { PENDING_PAGE_LIMIT, type PendingApi, type PendingItem } from './pending-api'
import './pending.css'

export interface PendingPanelClient {
  pending: PendingApi
  lookup: (sessionId: string, inputId: string) => Promise<string>
}

interface PendingPanelProps {
  client: PendingPanelClient
  sessionId: string
  copy: Copy
  skipInputId?: string
}

interface ItemFeedback {
  busy: boolean
  confirmingDismiss: boolean
  receipt?: string
  note?: string
  tone?: 'ok' | 'warning' | 'error'
}

function isTerminalReceipt(receipt: string): boolean {
  return receipt === 'rejected' || receipt === 'abandoned'
}

function shortInputId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id
}

function getLabels(copy: Copy) {
  const zh = copy.checkStatus !== 'Check status'
  return zh
    ? {
        heading: '未决提交',
        inFlight: '发送中未确认',
        unconfirmed: '结果待查证',
        loadFailed: '无法读取未决提交。',
        lookupFailed: '查证失败，请重试。',
        dismissFailed: '放弃追查失败，请重试。',
        stopTracking: '放弃追查',
        confirmStop: '确认放弃',
        cancel: '取消',
        loadMore: '更多',
        rejected: '已拒绝',
        abandoned: '已放弃'
      }
    : {
        heading: 'Pending submissions',
        inFlight: 'In flight',
        unconfirmed: 'Unconfirmed',
        loadFailed: 'Could not load pending submissions.',
        lookupFailed: 'Lookup failed. Try again.',
        dismissFailed: 'Could not stop tracking. Try again.',
        stopTracking: 'Stop tracking',
        confirmStop: 'Confirm',
        cancel: 'Cancel',
        loadMore: 'More',
        rejected: 'Rejected',
        abandoned: 'Abandoned'
      }
}

export function PendingPanel({ client, sessionId, copy, skipInputId }: PendingPanelProps) {
  const labels = getLabels(copy)
  const genRef = useRef(0)
  const [items, setItems] = useState<PendingItem[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Record<string, ItemFeedback>>({})

  const fetchPage = useCallback(
    async (cursor?: string) => {
      const gen = genRef.current
      setLoading(true)
      setLoadError(null)
      try {
        const page = await client.pending.list(sessionId, cursor, PENDING_PAGE_LIMIT)
        if (genRef.current !== gen) return
        setItems((prev) => {
          if (!cursor) return page.items
          const seen = new Set(prev.map((entry) => entry.inputId))
          return [...prev, ...page.items.filter((entry) => !seen.has(entry.inputId))]
        })
        setNextCursor(page.nextCursor)
        setHasMore(page.hasMore)
      } catch {
        if (genRef.current !== gen) return
        setLoadError(labels.loadFailed)
      } finally {
        if (genRef.current === gen) setLoading(false)
      }
    },
    [client, labels.loadFailed, sessionId]
  )

  useEffect(() => {
    genRef.current += 1
    setItems([])
    setNextCursor(null)
    setHasMore(false)
    setLoadError(null)
    setFeedback({})
    void fetchPage()
    return () => {
      genRef.current += 1
    }
  }, [fetchPage])

  const patchFeedback = (inputId: string, patch: Partial<ItemFeedback>) => {
    setFeedback((prev) => {
      const current = prev[inputId] ?? { busy: false, confirmingDismiss: false }
      return { ...prev, [inputId]: { ...current, ...patch } }
    })
  }

  const receiptOutcome = (receipt: string): Pick<ItemFeedback, 'receipt' | 'note' | 'tone'> => {
    if (isAcceptedReceipt(receipt)) {
      return { receipt, note: copy.sendConfirmed, tone: 'ok' }
    }
    if (receipt === 'rejected') {
      return { receipt, note: labels.rejected, tone: 'error' }
    }
    if (receipt === 'abandoned') {
      return { receipt, note: labels.abandoned, tone: 'error' }
    }
    return { note: copy.sendStillUnknown, tone: 'warning' }
  }

  const handleCheck = async (inputId: string) => {
    const gen = genRef.current
    patchFeedback(inputId, { busy: true, confirmingDismiss: false })
    try {
      const receipt = await client.lookup(sessionId, inputId)
      if (genRef.current !== gen) return
      patchFeedback(inputId, { busy: false, ...receiptOutcome(receipt) })
    } catch {
      if (genRef.current !== gen) return
      patchFeedback(inputId, { busy: false, note: labels.lookupFailed, tone: 'error' })
    }
  }

  const handleDismiss = async (inputId: string) => {
    const gen = genRef.current
    patchFeedback(inputId, { busy: true, confirmingDismiss: false })
    try {
      const res = await client.pending.dismiss(sessionId, inputId)
      if (genRef.current !== gen) return
      if (res.receipt) {
        patchFeedback(inputId, { busy: false, ...receiptOutcome(res.receipt) })
        return
      }
      setItems((prev) => prev.filter((entry) => entry.inputId !== inputId))
      setFeedback((prev) => {
        const next = { ...prev }
        delete next[inputId]
        return next
      })
    } catch {
      if (genRef.current !== gen) return
      patchFeedback(inputId, { busy: false, note: labels.dismissFailed, tone: 'error' })
    }
  }

  const skipLower = skipInputId?.toLowerCase()
  const visibleItems = skipLower
    ? items.filter((entry) => entry.inputId.toLowerCase() !== skipLower)
    : items

  if (visibleItems.length === 0 && !loadError && !hasMore) return null

  return (
    <section className="nx-pending" data-testid="next-pending-panel" aria-label={labels.heading}>
      {loadError ? (
        <div className="nx-pending-error" role="alert">
          <span>{loadError}</span>
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            data-testid="next-pending-retry"
            disabled={loading}
            onClick={() => void fetchPage(nextCursor ?? undefined)}
          >
            {copy.retry}
          </button>
        </div>
      ) : null}

      {visibleItems.length > 0 ? (
        <div className="nx-pending-list">
          {visibleItems.map((item) => {
            const state = feedback[item.inputId]
            const busy = Boolean(state?.busy)
            const confirmed = state?.receipt
              ? isAcceptedReceipt(state.receipt) || isTerminalReceipt(state.receipt)
              : false
            const statusText =
              state?.note ?? (item.state === 'inFlight' ? labels.inFlight : labels.unconfirmed)
            const tone = state?.tone ?? 'warning'

            return (
              <div
                key={item.inputId}
                className="nx-pending-row"
                data-testid="next-pending-item"
                data-input-id={item.inputId}
                data-tone={tone}
              >
                <div className="nx-pending-meta">
                  <code className="nx-pending-id" title={item.inputId}>
                    {shortInputId(item.inputId)}
                  </code>
                  <span className="nx-pending-note">{statusText}</span>
                </div>

                {!confirmed ? (
                  <div className="nx-pending-actions">
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      data-testid="next-pending-check"
                      disabled={busy}
                      onClick={() => void handleCheck(item.inputId)}
                    >
                      {busy ? copy.checking : copy.checkStatus}
                    </button>
                    {state?.confirmingDismiss ? (
                      <>
                        <button
                          type="button"
                          className="nx-btn-ghost nx-pending-danger nx-focusable"
                          data-testid="next-pending-dismiss-confirm"
                          disabled={busy}
                          onClick={() => void handleDismiss(item.inputId)}
                        >
                          {labels.confirmStop}
                        </button>
                        <button
                          type="button"
                          className="nx-btn-ghost nx-focusable"
                          disabled={busy}
                          onClick={() => patchFeedback(item.inputId, { confirmingDismiss: false })}
                        >
                          {labels.cancel}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="nx-btn-ghost nx-focusable"
                        data-testid="next-pending-dismiss"
                        disabled={busy}
                        onClick={() => patchFeedback(item.inputId, { confirmingDismiss: true })}
                      >
                        {labels.stopTracking}
                      </button>
                    )}
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : null}

      {hasMore && nextCursor && !loadError ? (
        <div className="nx-pending-more">
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            data-testid="next-pending-more"
            disabled={loading}
            onClick={() => void fetchPage(nextCursor)}
          >
            {labels.loadMore}
          </button>
        </div>
      ) : null}
    </section>
  )
}
