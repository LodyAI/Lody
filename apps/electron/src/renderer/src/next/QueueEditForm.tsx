import { useCallback, useRef, useState, type MutableRefObject } from 'react'
import type { Client } from './client'
import type { ConnectionState } from './ConversationPane'
import { errorMessage } from './helpers'
import {
  buildQueueEditPreview,
  canSaveQueueEdit,
  hasUnsavedQueueEdit,
  resolveEditCancelFailure,
  resolveEditSaveFailure,
  resolveEditStartError,
  validateQueueEditText,
  type QueueEditCopy,
  type QueueEditSession
} from './queue-edit'
import { isPermissionError, type QueueItem } from './send-mode'

type EditBusyKind = 'editStart' | 'editSave' | 'editCancel'
type ItemNotice = { tone: 'warning' | 'error'; text: string }

interface ActiveEditLease {
  client: Client
  sessionId: string
  queueItemId: string
  inputId: string
  editToken: string
}

interface UseQueueEditOptions {
  client: Client | null
  sessionId: string | null
  connectionState: ConnectionState
  archived: boolean
  qe: QueueEditCopy
  mountedRef: MutableRefObject<boolean>
  epochRef: MutableRefObject<number>
  clientRef: MutableRefObject<Client | null>
  sessionRef: MutableRefObject<string | null>
  inFlightRef: MutableRefObject<Set<string>>
  setItemBusy: (qid: string, action: EditBusyKind | null) => void
  setItemNotice: (qid: string, notice: ItemNotice | null) => void
  updateItems: (fn: (rows: QueueItem[]) => QueueItem[]) => void
  onPermissionDenied: () => void
}

/**
 * Owns the single CAS-locked queue edit lease and recoverable draft state.
 * Never retries `editStart`/`editSave`/`editCancel` on lost replies or stale locks.
 */
export function useQueueEdit({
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
  updateItems,
  onPermissionDenied
}: UseQueueEditOptions) {
  const [edit, setEdit] = useState<QueueEditSession | null>(null)
  const editRef = useRef<QueueEditSession | null>(null)
  const activeEditRef = useRef<ActiveEditLease | null>(null)
  const editOpInFlightRef = useRef(false)

  const setEditState = useCallback((next: QueueEditSession | null) => {
    editRef.current = next
    setEdit(next)
  }, [])

  const releaseLeaseBestEffort = useCallback(() => {
    const lease = activeEditRef.current
    if (!lease) return
    activeEditRef.current = null
    void lease.client
      .queueEditCancel(lease.sessionId, lease.queueItemId, lease.inputId, lease.editToken)
      .catch(() => undefined)
  }, [])

  const clearEdit = useCallback(
    (dropDraft: boolean, preservedMessage?: string) => {
      releaseLeaseBestEffort()
      editOpInFlightRef.current = false
      const current = editRef.current
      if (dropDraft || !current || !hasUnsavedQueueEdit(current)) {
        setEditState(null)
      } else {
        setEditState({
          ...current,
          editToken: null,
          lockState: 'stale',
          message: preservedMessage ?? qe.disconnectedDraft
        })
      }
    },
    [qe.disconnectedDraft, releaseLeaseBestEffort, setEditState]
  )

  const reconcileAfterListRefresh = useCallback(
    (unique: QueueItem[]) => {
      const current = editRef.current
      if (!current || current.lockState !== 'held') return
      const matched = unique.find((row) => row.queueItemId === current.queueItemId)
      // This response covers one page. An absent row may still hold our lease.
      if (!matched) return
      if (matched.inputId !== current.inputId || !matched.editing) {
        activeEditRef.current = null
        setEditState({
          ...current,
          editToken: null,
          lockState: 'stale',
          message: qe.itemMissingDraft
        })
      }
    },
    [qe.itemMissingDraft, setEditState]
  )

  const start = useCallback(
    async (item: QueueItem) => {
      const qid = item.queueItemId
      if (
        !client ||
        !sessionId ||
        archived ||
        connectionState !== 'connected' ||
        inFlightRef.current.has(qid) ||
        editOpInFlightRef.current ||
        activeEditRef.current !== null ||
        editRef.current !== null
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
      editOpInFlightRef.current = true
      setItemBusy(qid, 'editStart')
      setItemNotice(qid, null)

      try {
        const res = await reqClient.queueEditStart(reqSession, qid, item.inputId)
        if (!isCurrent()) {
          void reqClient
            .queueEditCancel(reqSession, res.queueItemId, res.inputId, res.editToken)
            .catch(() => undefined)
          return
        }
        activeEditRef.current = {
          client: reqClient,
          sessionId: reqSession,
          queueItemId: res.queueItemId,
          inputId: res.inputId,
          editToken: res.editToken
        }
        setEditState({
          queueItemId: res.queueItemId,
          inputId: res.inputId,
          originalText: res.text,
          draftText: res.text,
          paused: res.paused,
          hasAttachments: res.hasAttachments,
          editingStartedAt: res.editingStartedAt,
          editToken: res.editToken,
          expectedVersion: res.version,
          lockState: 'held',
          message: null
        })
        updateItems((rows) =>
          rows.map((row) =>
            row.queueItemId === res.queueItemId
              ? { ...row, editing: true, paused: res.paused }
              : row
          )
        )
      } catch (err) {
        if (!isCurrent()) return
        if (isPermissionError(err)) onPermissionDenied()
        else setItemNotice(qid, resolveEditStartError(err, qe, errorMessage(err)))
      } finally {
        if (isCurrent()) {
          inFlightRef.current.delete(qid)
          editOpInFlightRef.current = false
          setItemBusy(qid, null)
        }
      }
    },
    [
      archived,
      client,
      clientRef,
      connectionState,
      epochRef,
      inFlightRef,
      mountedRef,
      onPermissionDenied,
      qe,
      sessionId,
      sessionRef,
      setEditState,
      setItemBusy,
      setItemNotice,
      updateItems
    ]
  )

  const save = useCallback(async () => {
    const current = editRef.current
    if (
      !client ||
      !sessionId ||
      archived ||
      !current ||
      !canSaveQueueEdit(current) ||
      !current.editToken ||
      connectionState !== 'connected' ||
      editOpInFlightRef.current ||
      inFlightRef.current.has(current.queueItemId)
    ) {
      return
    }
    const validation = validateQueueEditText(current.draftText, current.hasAttachments)
    if (!validation.ok) {
      setEditState({
        ...current,
        message: validation.reason === 'empty' ? qe.emptyError : qe.tooLargeError(validation.bytes)
      })
      return
    }
    const reqClient = client
    const reqSession = sessionId
    const reqEpoch = epochRef.current
    const qid = current.queueItemId
    const token = current.editToken
    const isCurrent = () =>
      mountedRef.current &&
      clientRef.current === reqClient &&
      sessionRef.current === reqSession &&
      epochRef.current === reqEpoch

    inFlightRef.current.add(qid)
    editOpInFlightRef.current = true
    setItemBusy(qid, 'editSave')
    setEditState({ ...current, message: null })

    try {
      const res = await reqClient.queueEditSave(
        reqSession,
        qid,
        current.inputId,
        token,
        current.expectedVersion,
        current.draftText,
        current.hasAttachments
      )
      if (!isCurrent()) return
      activeEditRef.current = null
      const preview = buildQueueEditPreview(res.text)
      updateItems((rows) =>
        rows.map((row) =>
          row.queueItemId === res.queueItemId
            ? {
                ...row,
                text: preview.text,
                truncated: preview.truncated,
                paused: res.paused,
                editing: false
              }
            : row
        )
      )
      setEditState(null)
    } catch (err) {
      if (!isCurrent()) return
      if (isPermissionError(err)) {
        onPermissionDenied()
        return
      }
      const next = resolveEditSaveFailure(current, err, qe, errorMessage(err))
      if (next.releaseLock) activeEditRef.current = null
      if (next.clearRowEditing) {
        updateItems((rows) =>
          rows.map((row) => (row.queueItemId === qid ? { ...row, editing: false } : row))
        )
      }
      setEditState(next.session)
    } finally {
      if (isCurrent()) {
        inFlightRef.current.delete(qid)
        editOpInFlightRef.current = false
        setItemBusy(qid, null)
      }
    }
  }, [
    archived,
    client,
    clientRef,
    connectionState,
    epochRef,
    inFlightRef,
    mountedRef,
    onPermissionDenied,
    qe,
    sessionId,
    sessionRef,
    setEditState,
    setItemBusy,
    updateItems
  ])

  const cancel = useCallback(async () => {
    const current = editRef.current
    if (!current || editOpInFlightRef.current) return
    if (current.lockState !== 'held' || !current.editToken || !client || !sessionId) {
      setEditState(null)
      return
    }
    const reqClient = client
    const reqSession = sessionId
    const reqEpoch = epochRef.current
    const qid = current.queueItemId
    const token = current.editToken
    const unsaved = hasUnsavedQueueEdit(current)
    const isCurrent = () =>
      mountedRef.current &&
      clientRef.current === reqClient &&
      sessionRef.current === reqSession &&
      epochRef.current === reqEpoch

    activeEditRef.current = null
    inFlightRef.current.add(qid)
    editOpInFlightRef.current = true
    setItemBusy(qid, 'editCancel')

    try {
      const res = await reqClient.queueEditCancel(reqSession, qid, current.inputId, token)
      if (!isCurrent()) return
      updateItems((rows) =>
        rows.map((row) =>
          row.queueItemId === res.queueItemId ? { ...row, paused: res.paused, editing: false } : row
        )
      )
      setEditState(null)
    } catch (err) {
      if (!isCurrent()) return
      if (isPermissionError(err)) {
        onPermissionDenied()
        return
      }
      const next = resolveEditCancelFailure(current, unsaved, err, qe, errorMessage(err))
      setEditState(next.session)
      if (next.notice) setItemNotice(qid, next.notice)
    } finally {
      if (isCurrent()) {
        inFlightRef.current.delete(qid)
        editOpInFlightRef.current = false
        setItemBusy(qid, null)
      }
    }
  }, [
    client,
    clientRef,
    epochRef,
    inFlightRef,
    mountedRef,
    onPermissionDenied,
    qe,
    sessionId,
    sessionRef,
    setEditState,
    setItemBusy,
    setItemNotice,
    updateItems
  ])

  return {
    edit,
    editRef,
    editOpInFlightRef,
    setEditDraft: (draftText: string) => {
      const current = editRef.current
      if (!current) return
      setEditState({
        ...current,
        draftText,
        message: current.lockState === 'held' ? null : current.message
      })
    },
    discardEdit: () => setEditState(null),
    clearEdit,
    releaseLeaseBestEffort,
    reconcileAfterListRefresh,
    start,
    save,
    cancel
  }
}

interface QueueEditFormProps {
  session: QueueEditSession
  busyAction?: string
  archived: boolean
  connected: boolean
  qe: QueueEditCopy
  onChange: (text: string) => void
  onSave: () => void
  onCancel: () => void
  onDiscard: () => void
}

export function QueueEditForm({
  session,
  busyAction,
  archived,
  connected,
  qe,
  onChange,
  onSave,
  onCancel,
  onDiscard
}: QueueEditFormProps) {
  const validation = validateQueueEditText(session.draftText, session.hasAttachments)
  const lockHeld = canSaveQueueEdit(session)
  const saveDisabled = !lockHeld || !validation.ok || Boolean(busyAction) || archived || !connected
  const validationHint = !validation.ok
    ? validation.reason === 'empty'
      ? qe.emptyError
      : qe.tooLargeError(validation.bytes)
    : null

  return (
    <div
      className="nx-queue-editor"
      data-testid="next-queue-editor"
      data-queue-item-id={session.queueItemId}
      data-lock-state={session.lockState}
    >
      <textarea
        className="nx-queue-edit-input nx-focusable"
        data-testid="next-queue-edit-input"
        value={session.draftText}
        rows={3}
        disabled={busyAction === 'editSave' || busyAction === 'editCancel'}
        onChange={(event) => onChange(event.target.value)}
      />
      <div className="nx-queue-editor-meta">
        <span className="nx-queue-tag">{qe.bytesLabel(validation.bytes)}</span>
        {session.hasAttachments ? <span className="nx-queue-tag">{qe.hasAttachments}</span> : null}
      </div>
      {session.message ? (
        <div
          className="nx-queue-item-notice"
          data-testid="next-queue-edit-notice"
          data-tone={session.lockState === 'held' ? 'warning' : 'error'}
        >
          {session.message}
        </div>
      ) : validationHint ? (
        <div className="nx-queue-item-notice" data-tone="warning">
          {validationHint}
        </div>
      ) : null}
      <div className="nx-queue-editor-actions">
        <button
          type="button"
          data-testid="next-queue-edit-save"
          className="nx-btn-ghost nx-focusable"
          disabled={saveDisabled}
          onClick={onSave}
        >
          {busyAction === 'editSave' ? qe.saving : qe.save}
        </button>
        {lockHeld ? (
          <button
            type="button"
            data-testid="next-queue-edit-cancel"
            className="nx-btn-ghost nx-focusable"
            disabled={Boolean(busyAction)}
            onClick={onCancel}
          >
            {busyAction === 'editCancel' ? qe.canceling : qe.cancel}
          </button>
        ) : (
          <button
            type="button"
            data-testid="next-queue-edit-discard"
            className="nx-btn-ghost nx-focusable"
            disabled={Boolean(busyAction)}
            onClick={onDiscard}
          >
            {hasUnsavedQueueEdit(session) ? qe.discard : qe.close}
          </button>
        )}
      </div>
    </div>
  )
}
