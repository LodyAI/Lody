import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { normalizeCloudError } from './cloud-api'
import {
  CLOUD_SEND_MAX_BYTES,
  canCheckPendingReceipt,
  cloudSendApi,
  validateCloudSendText,
  type CloudHistoryHandle,
  type CloudInputReceiptState,
  type CloudInputState,
  type CloudPendingSubmission,
  type CloudSendCall,
  type CloudTurnStopState
} from './cloud-send-api'
import type { Locale } from './i18n'

const COPY = {
  en: {
    placeholder: 'Plain-text message (1–8192 UTF-8 bytes)…',
    send: 'Send',
    sending: 'Sending…',
    stop: 'Stop',
    stopping: 'Stopping…',
    checkReceipt: 'Check receipt',
    checkingReceipt: 'Checking…',
    refreshState: 'Refresh state',
    dismiss: 'Dismiss',
    readOnly: 'Sending unavailable — read-only',
    acceptedNotice: 'Input recorded in session (awaiting host execution).',
    unknownNotice: 'Delivery unconfirmed. Check the original receipt before sending again.',
    conflictNotice: 'Conflict detected. Review history before editing or sending again.',
    targetChangedNotice: 'Target changed; the previous ticket cannot be verified here.',
    tooLarge: `Message exceeds ${CLOUD_SEND_MAX_BYTES} UTF-8 bytes.`,
    stopAck: 'Stop request acknowledged (final state follows history).',
    stopConflict: 'Active turn changed; stop was not applied.',
    stopUnknown: 'Stop unconfirmed. No automatic retry.',
    errPrefix: 'Error'
  },
  zh: {
    placeholder: '纯文本消息（1–8192 UTF-8 字节）…',
    send: '发送',
    sending: '发送中…',
    stop: '停止',
    stopping: '停止中…',
    checkReceipt: '查证回执',
    checkingReceipt: '查证中…',
    refreshState: '刷新状态',
    dismiss: '清除提示',
    readOnly: '暂不可发送，保持只读',
    acceptedNotice: '输入已写入会话（不代表执行机接手或完成）。',
    unknownNotice: '提交结果未确认，请查证原票据，勿重发。',
    conflictNotice: '发生冲突，已保留输入，请核对历史后再操作。',
    targetChangedNotice: '目标已变化，旧票据无法在当前目标查证。',
    tooLarge: `消息超过 ${CLOUD_SEND_MAX_BYTES} UTF-8 字节上限。`,
    stopAck: '已收到停止请求回执（终态以历史为准）。',
    stopConflict: '活动轮次已变化，未执行停止。',
    stopUnknown: '停止结果未确认，未自动重试。',
    errPrefix: '错误'
  }
} as const

export interface CloudComposerProps {
  call: CloudSendCall
  handle: CloudHistoryHandle
  locale: Locale
  /** In-memory draft controlled by parent (never persisted to disk). */
  draft: string
  onDraftChange: (text: string) => void
  /** In-memory pending ticket controlled by parent (never persisted to disk). */
  pending: CloudPendingSubmission | null
  onPendingChange: (next: CloudPendingSubmission | null) => void
  /** Monotonic auth/account epoch; late outcomes from an older epoch are discarded by parent. */
  identityEpoch: number
  /** Parent-level outcome sink so late submit/receipt replies survive composer remounts. */
  onTicketOutcome: (
    epoch: number,
    workspaceId: string,
    ticket: { sessionId: string; targetId: string; inputId: string },
    outcome: CloudInputReceiptState
  ) => void
  /** Optional callback invoked only on explicit `unauthorized` for the active history handle. */
  onAuthRevoked?: (code: 'unauthorized') => void
  /** Optional callback to refresh history tail after an accepted receipt or conflict. */
  onRefreshHistory?: () => void
}

export function CloudComposer({
  call,
  handle,
  locale,
  draft,
  onDraftChange,
  pending,
  onPendingChange,
  identityEpoch,
  onTicketOutcome,
  onAuthRevoked,
  onRefreshHistory
}: CloudComposerProps) {
  const text = useMemo(() => COPY[locale], [locale])
  const api = useMemo(() => cloudSendApi(call), [call])
  const { workspaceId, scopeId, sessionId, historyId } = handle
  const stableHandle = useMemo<CloudHistoryHandle>(
    () => ({ workspaceId, scopeId, sessionId, historyId }),
    [workspaceId, scopeId, sessionId, historyId]
  )
  const handleKey = `${workspaceId}\0${scopeId}\0${sessionId}\0${historyId}`
  const genRef = useRef(0)

  const [inputState, setInputState] = useState<CloudInputState | null>(null)
  const [stateUnavailable, setStateUnavailable] = useState(false)
  const [stateLoading, setStateLoading] = useState(false)
  const [submitBusy, setSubmitBusy] = useState(false)
  const [receiptBusy, setReceiptBusy] = useState(false)
  const [stopBusy, setStopBusy] = useState(false)
  const [stopOutcome, setStopOutcome] = useState<CloudTurnStopState | null>(null)
  const [notice, setNotice] = useState<{ tone: 'info' | 'warn' | 'error'; message: string } | null>(
    null
  )

  const draftRef = useRef(draft)
  useEffect(() => {
    draftRef.current = draft
  }, [draft])

  const identityEpochRef = useRef(identityEpoch)
  useEffect(() => {
    identityEpochRef.current = identityEpoch
  }, [identityEpoch])

  const onAuthRevokedRef = useRef(onAuthRevoked)
  useEffect(() => {
    onAuthRevokedRef.current = onAuthRevoked
  }, [onAuthRevoked])

  const loadInputState = useCallback(
    async (gen: number) => {
      setStateLoading(true)
      try {
        const next = await api.inputState(stableHandle)
        if (genRef.current !== gen) return
        setInputState(next)
        setStateUnavailable(false)
      } catch (reason) {
        if (genRef.current !== gen) return
        if (normalizeCloudError(reason) === 'unauthorized') {
          onAuthRevokedRef.current?.('unauthorized')
          return
        }
        // Per contract: failure/forbidden/unsupported keeps history reading and draft intact.
        setInputState(null)
        setStateUnavailable(true)
      } finally {
        if (genRef.current === gen) setStateLoading(false)
      }
    },
    [api, stableHandle]
  )

  useEffect(() => {
    const gen = ++genRef.current
    setInputState(null)
    setStateUnavailable(false)
    setSubmitBusy(false)
    setReceiptBusy(false)
    setStopBusy(false)
    setStopOutcome(null)
    setNotice(null)
    void loadInputState(gen)
    return () => {
      genRef.current += 1
    }
  }, [handleKey, loadInputState])

  const textCheck = useMemo(() => validateCloudSendText(draft), [draft])
  const hasPendingLock = pending !== null
  const canCheckReceipt = canCheckPendingReceipt(pending, handle.sessionId, inputState)
  const targetMismatch =
    pending !== null && inputState !== null && inputState.targetId !== pending.targetId
  const canSendNow =
    !stateUnavailable &&
    !hasPendingLock &&
    !submitBusy &&
    !stateLoading &&
    inputState?.canSend === true &&
    inputState.inputId !== null &&
    textCheck.ok
  const canStopNow =
    !stateUnavailable &&
    !stopBusy &&
    inputState?.canStop === true &&
    inputState.activeTurnId !== null

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canSendNow || !inputState || !inputState.inputId) return
    const gen = genRef.current
    const submitEpoch = identityEpochRef.current
    const targetId = inputState.targetId
    const inputId = inputState.inputId
    const submittedText = draft
    const ticket = { sessionId: handle.sessionId, targetId, inputId }
    const frozen: CloudPendingSubmission = {
      sessionId: handle.sessionId,
      targetId,
      inputId,
      text: submittedText,
      state: 'submitting'
    }
    onPendingChange(frozen)
    setSubmitBusy(true)
    setNotice(null)
    try {
      const receipt = await api.inputSubmit(stableHandle, targetId, inputId, submittedText)
      // Always route the receipt through parent's epoch- and ticket-fenced handler
      // so a storage-seal `historyWait` remount never drops an in-flight confirmation.
      onTicketOutcome(submitEpoch, workspaceId, ticket, receipt.state)
      if (genRef.current !== gen) return
      if (receipt.state === 'accepted') {
        if (draftRef.current === submittedText) onDraftChange('')
        setNotice({ tone: 'info', message: text.acceptedNotice })
        onRefreshHistory?.()
        void loadInputState(gen)
      } else if (receipt.state === 'conflict') {
        setNotice({ tone: 'warn', message: text.conflictNotice })
      } else {
        setNotice({ tone: 'warn', message: text.unknownNotice })
      }
    } catch (reason) {
      if (
        normalizeCloudError(reason) === 'unauthorized' &&
        submitEpoch === identityEpochRef.current &&
        genRef.current === gen
      ) {
        onAuthRevokedRef.current?.('unauthorized')
        return
      }
      // Timeout, disconnect, or any error: demote to `unknown`; never auto-resend.
      onTicketOutcome(submitEpoch, workspaceId, ticket, 'unknown')
      if (genRef.current !== gen) return
      setNotice({ tone: 'warn', message: text.unknownNotice })
    } finally {
      if (genRef.current === gen) setSubmitBusy(false)
    }
  }

  const handleCheckReceipt = async () => {
    if (!pending || !canCheckReceipt || receiptBusy) return
    const gen = genRef.current
    const checkEpoch = identityEpochRef.current
    const ticket = {
      sessionId: pending.sessionId,
      targetId: pending.targetId,
      inputId: pending.inputId
    }
    setReceiptBusy(true)
    try {
      const receipt = await api.inputReceipt(stableHandle, ticket.targetId, ticket.inputId)
      onTicketOutcome(checkEpoch, workspaceId, ticket, receipt.state)
      if (genRef.current !== gen) return
      if (receipt.state === 'accepted') {
        if (draftRef.current === pending.text) onDraftChange('')
        setNotice({ tone: 'info', message: text.acceptedNotice })
        onRefreshHistory?.()
        void loadInputState(gen)
      } else if (receipt.state === 'conflict') {
        setNotice({ tone: 'warn', message: text.conflictNotice })
      } else {
        setNotice({ tone: 'warn', message: text.unknownNotice })
      }
    } catch (reason) {
      const code = normalizeCloudError(reason)
      if (
        code === 'unauthorized' &&
        checkEpoch === identityEpochRef.current &&
        genRef.current === gen
      ) {
        onAuthRevokedRef.current?.('unauthorized')
        return
      }
      onTicketOutcome(checkEpoch, workspaceId, ticket, 'unknown')
      if (genRef.current !== gen) return
      setNotice({ tone: 'warn', message: `${text.unknownNotice} (${code})` })
    } finally {
      if (genRef.current === gen) setReceiptBusy(false)
    }
  }

  const handleStop = async () => {
    if (!canStopNow || !inputState || !inputState.activeTurnId) return
    const gen = genRef.current
    setStopBusy(true)
    setStopOutcome(null)
    try {
      const res = await api.turnStop(stableHandle, inputState.targetId, inputState.activeTurnId)
      if (genRef.current !== gen) return
      setStopOutcome(res.state)
      if (res.state === 'acknowledged') {
        setNotice({ tone: 'info', message: text.stopAck })
      } else if (res.state === 'conflict') {
        setNotice({ tone: 'warn', message: text.stopConflict })
      } else {
        setNotice({ tone: 'warn', message: text.stopUnknown })
      }
    } catch (reason) {
      if (genRef.current !== gen) return
      const code = normalizeCloudError(reason)
      if (code === 'unauthorized') {
        onAuthRevokedRef.current?.('unauthorized')
        return
      }
      setStopOutcome('unknown')
      setNotice({ tone: 'warn', message: `${text.stopUnknown} (${code})` })
    } finally {
      if (genRef.current === gen) setStopBusy(false)
    }
  }

  const showPendingBanner = pending !== null && !submitBusy
  const needsReceiptCheck =
    pending !== null &&
    (pending.state === 'unknown' || (pending.state === 'submitting' && !submitBusy))
  const canRefreshState = stateUnavailable || (!hasPendingLock && inputState?.canSend === false)
  const statusTone = notice?.tone === 'error' ? 'error' : notice?.tone === 'warn' ? 'warn' : 'info'

  return (
    <form
      className="nxc-composer"
      data-testid="next-cloud-composer"
      data-session-id={handle.sessionId}
      data-pending-state={pending?.state ?? undefined}
      data-stop-state={stopOutcome ?? undefined}
      onSubmit={(event) => void handleSubmit(event)}
    >
      {showPendingBanner ? (
        <div className="nxc-composer-banner" data-tone="warn" role="status">
          <span>
            {targetMismatch
              ? text.targetChangedNotice
              : pending.state === 'conflict'
                ? text.conflictNotice
                : text.unknownNotice}
          </span>
          <div className="nxc-detail-actions">
            {needsReceiptCheck ? (
              <button
                type="button"
                className="nxc-btn"
                data-testid="next-cloud-receipt-check"
                disabled={!canCheckReceipt || receiptBusy}
                onClick={() => void handleCheckReceipt()}
              >
                {receiptBusy ? text.checkingReceipt : text.checkReceipt}
              </button>
            ) : null}
            {pending.state === 'conflict' || targetMismatch ? (
              <button
                type="button"
                className="nxc-btn"
                onClick={() => {
                  onPendingChange(null)
                  setNotice(null)
                  void loadInputState(genRef.current)
                }}
              >
                {text.dismiss}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {notice && !showPendingBanner ? (
        <div className="nxc-composer-banner" data-tone={statusTone} role="status">
          <span>{notice.message}</span>
        </div>
      ) : null}

      {!textCheck.ok && textCheck.reason === 'tooLarge' ? (
        <div className="nxc-composer-banner" data-tone="error" role="alert">
          {text.tooLarge} ({textCheck.byteLength}/{CLOUD_SEND_MAX_BYTES})
        </div>
      ) : null}

      <textarea
        className="nxc-composer-input"
        data-testid="next-cloud-composer-input"
        rows={2}
        value={draft}
        placeholder={stateUnavailable ? text.readOnly : text.placeholder}
        disabled={submitBusy}
        onChange={(event) => onDraftChange(event.target.value)}
      />

      <div className="nxc-composer-foot">
        <span className="nxc-status-note">
          {stateUnavailable ? text.readOnly : `${textCheck.byteLength}/${CLOUD_SEND_MAX_BYTES}`}
        </span>
        <div className="nxc-detail-actions">
          {canRefreshState ? (
            <button
              type="button"
              className="nxc-btn"
              data-testid="next-cloud-state-refresh"
              disabled={stateLoading}
              onClick={() => void loadInputState(genRef.current)}
            >
              {text.refreshState}
            </button>
          ) : null}
          {inputState?.canStop && inputState.activeTurnId ? (
            <button
              type="button"
              className="nxc-btn"
              data-testid="next-cloud-stop"
              disabled={!canStopNow}
              onClick={() => void handleStop()}
            >
              {stopBusy ? text.stopping : text.stop}
            </button>
          ) : null}
          <button
            type="submit"
            className="nxc-btn nxc-btn-primary"
            data-testid="next-cloud-send"
            disabled={!canSendNow}
          >
            {submitBusy ? text.sending : text.send}
          </button>
        </div>
      </div>
    </form>
  )
}
