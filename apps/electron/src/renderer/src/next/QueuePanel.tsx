import { useCallback, useEffect, useRef, useState } from 'react'
import type { Client } from './client'
import type { ConnectionState } from './ConversationPane'
import { errorMessage } from './helpers'
import type { Copy } from './i18n'
import { getQueueEditCopy } from './queue-edit'
import { QueueEditForm, useQueueEdit } from './QueueEditForm'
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
  /** Optional opaque key that changes when the current session's queue may have changed. */
  refreshKey?: string
}

type ActionKind = 'withdraw' | 'send' | 'move' | 'editStart' | 'editSave' | 'editCancel'
type ItemNotice = { tone: 'warning' | 'error'; text: string }

function dedupeItems(items: QueueItem[]): QueueItem[] {
  const seen = new Set<string>()
  return items.filter((item) => {
    if (!item.queueItemId || seen.has(item.queueItemId)) return false
    seen.add(item.queueItemId)
    return true
  })
}

/** On-demand single-page queue viewer with CAS-locked inline editing (no background polling). */
export function QueuePanel({
  copy,
  client,
  sessionId,
  connectionState,
  archived,
  refreshKey
}: QueuePanelProps) {
  const s3 = getS3Copy(copy)
  const qe = getQueueEditCopy(copy)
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
  const [refreshTick, setRefreshTick] = useState(0)

  const mountedRef = useRef(true)
  const epochRef = useRef(0)
  const clientRef = useRef(client)
  const sessionRef = useRef(sessionId)
  const inFlightRef = useRef<Set<string>>(new Set())
  const moveInFlightRef = useRef(false)
  const listInFlightRef = useRef(false)
  const staleRefreshRef = useRef(false)
  const prevRefreshRef = useRef<{
    client: Client | null
    sessionId: string | null
    key: string | undefined
  }>({ client, sessionId, key: refreshKey })
  clientRef.current = client
  sessionRef.current = sessionId

  const setItemBusy = useCallback((qid: string, action: ActionKind | null) => {
    setBusyById((prev) => {
      if (action === null) {
        if (!(qid in prev)) return prev
        const next = { ...prev }
        delete next[qid]
        return next
      }
      return { ...prev, [qid]: action }
    })
  }, [])

  const setItemNotice = useCallback((qid: string, notice: ItemNotice | null) => {
    setNotices((prev) => {
      if (notice === null) {
        if (!(qid in prev)) return prev
        const next = { ...prev }
        delete next[qid]
        return next
      }
      return { ...prev, [qid]: notice }
    })
  }, [])

  const clearRef = useRef<
    (collapse: boolean, nextError?: string | null, dropDraft?: boolean, msg?: string) => void
  >(() => undefined)

  const editCtrl = useQueueEdit({
    client,
    sessionId,
    connectionState,
    archived,
    qe,
    mountedRef,
    epochRef,
    clientRef,
    sessionRef,
    inFlightRef,
    setItemBusy,
    setItemNotice,
    updateItems: setItems,
    onPermissionDenied: useCallback(
      () => clearRef.current(false, s3.queueNoPermission, true),
      [s3.queueNoPermission]
    )
  })

  const clearState = useCallback(
    (collapse: boolean, nextError: string | null = null, dropDraft = true, msg?: string) => {
      epochRef.current += 1
      editCtrl.clearEdit(dropDraft, msg)
      inFlightRef.current.clear()
      moveInFlightRef.current = false
      listInFlightRef.current = false
      staleRefreshRef.current = false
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
    },
    [editCtrl.clearEdit]
  )
  clearRef.current = clearState

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      epochRef.current += 1
      editCtrl.releaseLeaseBestEffort()
    }
  }, [editCtrl.releaseLeaseBestEffort])

  useEffect(() => {
    clearState(true, null, true)
  }, [clearState, client, sessionId])

  useEffect(() => {
    if (connectionState !== 'connected') {
      clearState(false, null, false, qe.disconnectedDraft)
    }
  }, [clearState, connectionState, qe.disconnectedDraft])

  const loadPage = useCallback(
    async (after?: string, options?: { preserveNotices?: boolean }) => {
      if (
        !client ||
        !sessionId ||
        connectionState !== 'connected' ||
        listInFlightRef.current ||
        inFlightRef.current.size > 0 ||
        moveInFlightRef.current ||
        editCtrl.editOpInFlightRef.current
      ) {
        return
      }
      const preserveNotices = options?.preserveNotices === true
      const reqClient = client
      const reqSession = sessionId
      const reqEpoch = ++epochRef.current
      const isCurrent = () =>
        mountedRef.current &&
        clientRef.current === reqClient &&
        sessionRef.current === reqSession &&
        epochRef.current === reqEpoch

      listInFlightRef.current = true
      staleRefreshRef.current = false
      setLoading(true)
      if (!preserveNotices) {
        setError(null)
        setNotices({})
      }

      let succeeded = false
      try {
        const page = await reqClient.queueList(reqSession, after)
        if (!isCurrent()) return
        const unique = dedupeItems(page.items)
        const stalled = unique.length === 0 && after !== undefined && page.next === after
        setItems(unique)
        setNextCursor(stalled ? null : page.next)
        setIsPaged(after !== undefined)
        setHasLoaded(true)
        if (preserveNotices) setError(null)
        editCtrl.reconcileAfterListRefresh(unique)
        succeeded = true
      } catch (err) {
        if (!isCurrent()) return
        if (isPermissionError(err)) clearState(false, s3.queueNoPermission, true)
        else setError(`${s3.queueLoadFailed} (${errorMessage(err)})`)
      } finally {
        if (isCurrent()) {
          listInFlightRef.current = false
          setLoading(false)
          // Coalesce at most one follow-up refresh if `refreshKey` moved during a successful load.
          if (succeeded && staleRefreshRef.current) {
            setRefreshTick((n) => n + 1)
          }
        }
      }
    },
    [
      clearState,
      client,
      connectionState,
      editCtrl.editOpInFlightRef,
      editCtrl.reconcileAfterListRefresh,
      s3.queueLoadFailed,
      s3.queueNoPermission,
      sessionId
    ]
  )

  const canAutoRefresh = useCallback(
    () =>
      Boolean(client && sessionId) &&
      expanded &&
      connectionState === 'connected' &&
      !isPaged &&
      !listInFlightRef.current &&
      inFlightRef.current.size === 0 &&
      !moveInFlightRef.current &&
      !editCtrl.editOpInFlightRef.current &&
      editCtrl.editRef.current === null,
    [
      client,
      connectionState,
      editCtrl.editOpInFlightRef,
      editCtrl.editRef,
      expanded,
      isPaged,
      sessionId
    ]
  )

  useEffect(() => {
    const prev = prevRefreshRef.current
    prevRefreshRef.current = { client, sessionId, key: refreshKey }
    if (prev.client !== client || prev.sessionId !== sessionId) return
    if (prev.key === refreshKey || refreshKey === undefined) return
    staleRefreshRef.current = true
    if (canAutoRefresh()) {
      void loadPage(undefined, { preserveNotices: true })
    }
  }, [canAutoRefresh, client, loadPage, refreshKey, sessionId])

  useEffect(() => {
    if (staleRefreshRef.current && canAutoRefresh()) {
      void loadPage(undefined, { preserveNotices: true })
    }
  }, [canAutoRefresh, editCtrl.edit, loadPage, refreshTick])

  const runAction = async (
    item: QueueItem,
    action: 'withdraw' | 'send' | 'move',
    exec: () => Promise<boolean>,
    onOk: () => void,
    text: { unconfirmed: string; unknown: string; failed: string }
  ) => {
    const qid = item.queueItemId
    if (
      !client ||
      !sessionId ||
      archived ||
      item.editing ||
      editCtrl.editRef.current?.queueItemId === qid ||
      connectionState !== 'connected' ||
      listInFlightRef.current ||
      inFlightRef.current.has(qid) ||
      (action === 'move' && moveInFlightRef.current)
    ) {
      return
    }
    const reqClient = client
    const reqSession = sessionId
    const reqEpoch = epochRef.current
    const isCurrent = () =>
      mountedRef.current &&
      clientRef.current === reqClient &&
      sessionRef.current === reqSession &&
      epochRef.current === reqEpoch

    inFlightRef.current.add(qid)
    if (action === 'move') {
      moveInFlightRef.current = true
      setMoving(true)
    }
    setItemBusy(qid, action)
    setItemNotice(qid, null)

    try {
      const ok = await exec()
      if (!isCurrent()) return
      if (ok) onOk()
      else setItemNotice(qid, { tone: 'warning', text: text.unconfirmed })
    } catch (err) {
      if (!isCurrent()) return
      if (isPermissionError(err)) clearState(false, s3.queueNoPermission, true)
      else if (isUnknownOutcomeError(err))
        setItemNotice(qid, { tone: 'warning', text: text.unknown })
      else setItemNotice(qid, { tone: 'error', text: `${text.failed} (${errorMessage(err)})` })
    } finally {
      if (isCurrent()) {
        inFlightRef.current.delete(qid)
        if (action === 'move') {
          moveInFlightRef.current = false
          setMoving(false)
        }
        setItemBusy(qid, null)
        // Locks are already released above; drain any coalesced refresh on the next commit.
        if (staleRefreshRef.current && inFlightRef.current.size === 0 && !moveInFlightRef.current) {
          setRefreshTick((n) => n + 1)
        }
      }
    }
  }

  if (!client || !sessionId) return null

  const { edit } = editCtrl
  const connected = connectionState === 'connected'
  const editBusyOnHeld = Boolean(edit && edit.lockState === 'held' && busyById[edit.queueItemId])
  const detachedEdit =
    edit && !items.some((row) => row.queueItemId === edit.queueItemId) ? edit : null
  const removeItem = (qid: string) =>
    setItems((prev) => prev.filter((row) => row.queueItemId !== qid))

  const handleToggle = () => {
    const next = !expanded
    if (!next) editCtrl.clearEdit(false, qe.collapsedDraft)
    setExpanded(next)
    if (next && (!hasLoaded || staleRefreshRef.current) && connected) {
      void loadPage(undefined, { preserveNotices: hasLoaded && staleRefreshRef.current })
    }
  }

  const renderEditForm = (session: NonNullable<typeof edit>) => (
    <QueueEditForm
      session={session}
      busyAction={busyById[session.queueItemId]}
      archived={archived}
      connected={connected}
      qe={qe}
      onChange={editCtrl.setEditDraft}
      onSave={() => void editCtrl.save()}
      onCancel={() => void editCtrl.cancel()}
      onDiscard={editCtrl.discardEdit}
    />
  )

  return (
    <div className="nx-queue-wrap">
      <div className="nx-queue-toggle-row">
        <button
          type="button"
          data-testid="next-queue-toggle"
          className="nx-chip-toggle nx-focusable"
          aria-pressed={expanded}
          disabled={!connected}
          onClick={handleToggle}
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
                  disabled={loading || !connected || editBusyOnHeld}
                  onClick={() => void loadPage()}
                >
                  {s3.queueFirst}
                </button>
              ) : null}
              <button
                type="button"
                data-testid="next-queue-refresh"
                className="nx-btn-ghost nx-focusable"
                disabled={loading || !connected || editBusyOnHeld}
                onClick={() => void loadPage()}
              >
                {s3.queueRefresh}
              </button>
              {nextCursor ? (
                <button
                  type="button"
                  data-testid="next-queue-more"
                  className="nx-btn-ghost nx-focusable"
                  disabled={loading || !connected || editBusyOnHeld}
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

          {detachedEdit ? renderEditForm(detachedEdit) : null}

          {loading && items.length === 0 ? (
            <div className="nx-queue-empty">{s3.queueLoading}</div>
          ) : items.length === 0 ? (
            error || detachedEdit ? null : (
              <div className="nx-queue-empty">{s3.queueEmpty}</div>
            )
          ) : (
            <ul className="nx-queue-list">
              {items.map((item, idx) => {
                const action = busyById[item.queueItemId]
                const isLocalEditing = edit?.queueItemId === item.queueItemId
                const disabled =
                  Boolean(action) || archived || item.editing || isLocalEditing || !connected
                const editDisabled = Boolean(action) || archived || Boolean(edit) || !connected
                const notice = notices[item.queueItemId]
                const prev = items[idx - 1]
                const afterNext = items[idx + 2]
                const canMoveDown =
                  Boolean(afterNext) || (idx === items.length - 2 && nextCursor === null)
                const canMoveEnd = idx < items.length - 1 || nextCursor !== null

                const moveItem = (target: string | null) =>
                  void runAction(
                    item,
                    'move',
                    () => client.moveQueued(sessionId, item.queueItemId, item.inputId, target),
                    () =>
                      setItems((rows) =>
                        applyConfirmedMove(rows, item.queueItemId, target, nextCursor !== null)
                      ),
                    {
                      unconfirmed: s3.queueMoveUnconfirmed,
                      unknown: s3.queueMoveUnknown,
                      failed: s3.queueMoveFailed
                    }
                  )

                return (
                  <li
                    key={item.queueItemId}
                    className="nx-queue-item"
                    data-testid="next-queue-item"
                    data-queue-item-id={item.queueItemId}
                  >
                    <div className="nx-queue-item-main">
                      {isLocalEditing && edit ? (
                        renderEditForm(edit)
                      ) : (
                        <>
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
                        </>
                      )}
                      {notice ? (
                        <div className="nx-queue-item-notice" data-tone={notice.tone}>
                          {notice.text}
                        </div>
                      ) : null}
                    </div>
                    {isLocalEditing ? null : (
                      <div className="nx-queue-item-actions">
                        <button
                          type="button"
                          data-testid="next-queue-edit"
                          className="nx-btn-ghost nx-focusable"
                          disabled={editDisabled}
                          onClick={() => void editCtrl.start(item)}
                        >
                          {action === 'editStart' ? qe.editingStart : qe.edit}
                        </button>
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
                            onClick={() => moveItem(prev.queueItemId)}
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
                            onClick={() => moveItem(afterNext ? afterNext.queueItemId : null)}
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
                            onClick={() => moveItem(null)}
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
                    )}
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
