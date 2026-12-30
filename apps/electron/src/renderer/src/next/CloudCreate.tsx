import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { normalizeCloudError } from './cloud-api'
import {
  CLOUD_SEND_MAX_BYTES,
  canCheckCloudCreateReceipt,
  cloudCreateApi,
  shouldLoadCloudCreateOptions,
  validateCloudSendText,
  type CloudCreateCall,
  type CloudCreateOption,
  type CloudCreateScope,
  type CloudCreateTicket,
  type CloudInputReceiptState,
  type CloudPendingCreate
} from './cloud-create-api'
import type { Locale } from './i18n'

const COPY = {
  en: {
    heading: 'New conversation',
    loading: 'Loading eligible targets…',
    empty: 'No eligible machine, project, and agent combinations found.',
    loadFailed: 'Could not load creation options.',
    refresh: 'Refresh',
    loadMore: 'More options',
    placeholder: 'Opening plain-text message (1–8192 UTF-8 bytes)…',
    submit: 'Create & send',
    submitting: 'Submitting…',
    checkReceipt: 'Check receipt',
    checkingReceipt: 'Checking…',
    dismiss: 'Dismiss',
    tooLarge: `Message exceeds ${CLOUD_SEND_MAX_BYTES} UTF-8 bytes.`,
    acceptedNotice:
      'Session catalog and initial input receipt verified. Execution and sync status follow history.',
    unknownNotice:
      'Creation unconfirmed. Check the original receipt before starting a new request.',
    conflictNotice: 'Conflict detected. Review session history before editing or retrying.',
    identityChangedNotice:
      'Account or deployment changed; this previous ticket cannot be verified here.',
    optionsChangedNotice: 'Reserved creation IDs changed; options were refreshed.'
  },
  zh: {
    heading: '新建对话',
    loading: '正在加载可用组合…',
    empty: '暂无可用机器、已登记项目与无需审核的 Agent 组合。',
    loadFailed: '无法加载创建选项。',
    refresh: '刷新',
    loadMore: '更多选项',
    placeholder: '首条纯文本消息（1–8192 UTF-8 字节）…',
    submit: '创建并发送',
    submitting: '提交中…',
    checkReceipt: '查证回执',
    checkingReceipt: '查证中…',
    dismiss: '清除提示',
    tooLarge: `消息超过 ${CLOUD_SEND_MAX_BYTES} UTF-8 字节上限。`,
    acceptedNotice:
      '会话目录与首条封存输入回执已核实（不代表执行机已接手或完成，执行与同步状态以历史为准）。',
    unknownNotice: '创建结果未确认，请查证原票据，勿重发。',
    conflictNotice: '发生冲突，已保留输入，请核对历史后再操作。',
    identityChangedNotice: '账号或部署已变化，旧票据无法在当前上下文查证。',
    optionsChangedNotice: '预留会话/输入 ID 已变更，请重新选择。'
  }
} as const

export interface CloudCreateProps {
  call: CloudCreateCall
  scope: CloudCreateScope
  /** Creation controls are exposed only when the workspace is explicitly writable. */
  writable: boolean
  /** True only when the current scope matches the pending ticket's account and deployment. */
  sameAccountAndDeployment: boolean
  locale: Locale
  /** In-memory draft controlled by parent (never persisted to disk). */
  draft: string
  onDraftChange: (text: string) => void
  /** In-memory pending ticket controlled by parent (never persisted to disk). */
  pending: CloudPendingCreate | null
  onPendingChange: (next: CloudPendingCreate | null) => void
  /** Monotonic auth/account epoch; late outcomes from older epochs are discarded by parent. */
  identityEpoch: number
  /** Returns whether the outcome matched the active epoch and ticket. */
  onTicketOutcome: (
    epoch: number,
    ticket: CloudCreateTicket,
    outcome: CloudInputReceiptState
  ) => boolean
  /** Called with the verified sessionId once `accepted` receipt confirms catalog + first input. */
  onCreated?: (sessionId: string) => void
}

/**
 * T2+ authorized plaintext cloud session creation panel.
 *
 * Wiring example (inside `CloudEntry.tsx` after selecting a workspace):
 * ```tsx
 * <CloudCreate
 *   call={nextCloudCall}
 *   scope={{ workspaceId, scopeId }}
 *   writable={workspace.permissions === 'readWrite' && !workspace.encrypted}
 *   sameAccountAndDeployment={accountMatchesPendingTicket}
 *   locale={locale}
 *   draft={createDraft}
 *   onDraftChange={setCreateDraft}
 *   pending={pendingCreate}
 *   onPendingChange={setPendingCreate}
 *   identityEpoch={identityEpoch}
 *   onTicketOutcome={handleCreateOutcome}
 *   onCreated={(sessionId) => refreshSessionsAndSelect(sessionId)}
 * />
 * ```
 */
export function CloudCreate({
  call,
  scope,
  writable,
  sameAccountAndDeployment,
  locale,
  draft,
  onDraftChange,
  pending,
  onPendingChange,
  identityEpoch,
  onTicketOutcome,
  onCreated
}: CloudCreateProps) {
  const text = useMemo(() => COPY[locale], [locale])
  const api = useMemo(() => cloudCreateApi(call), [call])
  const { workspaceId, scopeId } = scope
  const stableScope = useMemo<CloudCreateScope>(
    () => ({ workspaceId, scopeId }),
    [workspaceId, scopeId]
  )
  const scopeKey = `${workspaceId}\0${scopeId}`
  const genRef = useRef(0)

  const [options, setOptions] = useState<CloudCreateOption[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [reserved, setReserved] = useState<{ sessionId: string; inputId: string } | null>(null)
  const [selectedOptionId, setSelectedOptionId] = useState<string | null>(null)
  const [optionsLoading, setOptionsLoading] = useState(false)
  const [optionsLoaded, setOptionsLoaded] = useState(false)
  const [submitBusy, setSubmitBusy] = useState(false)
  const [receiptBusy, setReceiptBusy] = useState(false)
  const [notice, setNotice] = useState<{ tone: 'info' | 'warn' | 'error'; message: string } | null>(
    null
  )

  const identityEpochRef = useRef(identityEpoch)
  useEffect(() => {
    identityEpochRef.current = identityEpoch
  }, [identityEpoch])

  const reservedRef = useRef(reserved)
  reservedRef.current = reserved
  const pendingRef = useRef(pending)
  pendingRef.current = pending

  const loadOptions = useCallback(
    async (gen: number, after?: string, preserveNotice = false) => {
      setOptionsLoading(true)
      if (!after && !preserveNotice) setNotice(null)
      try {
        const page = await api.createOptions(stableScope, after ? { after } : {})
        if (genRef.current !== gen) return
        const currentReserved = reservedRef.current
        if (
          after &&
          currentReserved &&
          (page.sessionId !== currentReserved.sessionId || page.inputId !== currentReserved.inputId)
        ) {
          setReserved({ sessionId: page.sessionId, inputId: page.inputId })
          setOptions(page.items)
          setSelectedOptionId(
            page.items.length === 1 && page.next === null ? (page.items[0]?.optionId ?? null) : null
          )
          setNextCursor(page.next)
          setOptionsLoaded(true)
          setNotice({ tone: 'warn', message: text.optionsChangedNotice })
          return
        }
        setReserved({ sessionId: page.sessionId, inputId: page.inputId })
        setOptions((prev) => {
          if (!after) return page.items
          const seen = new Set(prev.map((item) => item.optionId))
          return [...prev, ...page.items.filter((item) => !seen.has(item.optionId))]
        })
        if (!after) {
          setSelectedOptionId(
            page.items.length === 1 && page.next === null ? (page.items[0]?.optionId ?? null) : null
          )
        }
        setNextCursor(page.next)
        setOptionsLoaded(true)
      } catch (reason) {
        if (genRef.current !== gen) return
        if (!after) {
          setOptions([])
          setReserved(null)
          setSelectedOptionId(null)
        }
        setOptionsLoaded(true)
        const code = normalizeCloudError(reason)
        setNotice({ tone: 'error', message: `${text.loadFailed} (${code})` })
      } finally {
        if (genRef.current === gen) setOptionsLoading(false)
      }
    },
    [api, stableScope, text.loadFailed, text.optionsChangedNotice]
  )

  useEffect(() => {
    const gen = ++genRef.current
    setOptions([])
    setNextCursor(null)
    setReserved(null)
    setSelectedOptionId(null)
    setOptionsLoaded(false)
    setSubmitBusy(false)
    setReceiptBusy(false)
    setNotice(null)
    if (shouldLoadCloudCreateOptions({ writable, hasPending: pendingRef.current !== null })) {
      void loadOptions(gen)
    }
    return () => {
      genRef.current += 1
    }
  }, [loadOptions, scopeKey, writable])

  const textCheck = useMemo(() => validateCloudSendText(draft), [draft])
  const hasPendingLock = pending !== null
  const canCheckReceipt = canCheckCloudCreateReceipt(pending, workspaceId, sameAccountAndDeployment)
  const identityMismatch =
    pending !== null && (pending.workspaceId !== workspaceId || !sameAccountAndDeployment)
  const canSubmit =
    writable &&
    !hasPendingLock &&
    !submitBusy &&
    !optionsLoading &&
    reserved !== null &&
    selectedOptionId !== null &&
    textCheck.ok

  // Expose creation controls only when writable; if read-only, keep only an
  // existing in-memory ticket visible for receipt lookup/dismissal.
  if (!writable && !pending) return null

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canSubmit || !reserved || !selectedOptionId) return
    const gen = genRef.current
    const submitEpoch = identityEpochRef.current
    const submittedText = draft
    const ticket: CloudCreateTicket = {
      workspaceId,
      sessionId: reserved.sessionId,
      inputId: reserved.inputId
    }
    onPendingChange({
      ...ticket,
      optionId: selectedOptionId,
      text: submittedText,
      state: 'submitting'
    })
    setSubmitBusy(true)
    setNotice(null)
    try {
      const receipt = await api.createSubmit(stableScope, {
        sessionId: ticket.sessionId,
        inputId: ticket.inputId,
        optionId: selectedOptionId,
        text: submittedText
      })
      const matched = onTicketOutcome(submitEpoch, ticket, receipt.state)
      if (genRef.current !== gen) return
      if (receipt.state === 'accepted') {
        if (!matched) return
        setNotice({ tone: 'info', message: text.acceptedNotice })
        onCreated?.(ticket.sessionId)
      } else if (receipt.state === 'conflict') {
        setNotice({ tone: 'warn', message: text.conflictNotice })
      } else {
        setNotice({ tone: 'warn', message: text.unknownNotice })
      }
    } catch {
      // Dropped reply, timeout, or error: demote to `unknown`; never auto-resend.
      onTicketOutcome(submitEpoch, ticket, 'unknown')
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
    const ticket: CloudCreateTicket = {
      workspaceId: pending.workspaceId,
      sessionId: pending.sessionId,
      inputId: pending.inputId
    }
    setReceiptBusy(true)
    try {
      const receipt = await api.createReceipt(stableScope, {
        sessionId: ticket.sessionId,
        inputId: ticket.inputId
      })
      const matched = onTicketOutcome(checkEpoch, ticket, receipt.state)
      if (genRef.current !== gen) return
      if (receipt.state === 'accepted') {
        if (!matched) return
        setNotice({ tone: 'info', message: text.acceptedNotice })
        onCreated?.(ticket.sessionId)
      } else if (receipt.state === 'conflict') {
        setNotice({ tone: 'warn', message: text.conflictNotice })
      } else {
        setNotice({ tone: 'warn', message: text.unknownNotice })
      }
    } catch (reason) {
      onTicketOutcome(checkEpoch, ticket, 'unknown')
      if (genRef.current !== gen) return
      const code = normalizeCloudError(reason)
      setNotice({ tone: 'warn', message: `${text.unknownNotice} (${code})` })
    } finally {
      if (genRef.current === gen) setReceiptBusy(false)
    }
  }

  const showPendingBanner = pending !== null && !submitBusy
  const needsReceiptCheck =
    pending !== null &&
    (pending.state === 'unknown' || (pending.state === 'submitting' && !submitBusy))
  const statusTone = notice?.tone === 'error' ? 'error' : notice?.tone === 'warn' ? 'warn' : 'info'

  return (
    <form
      className="nxc-composer"
      data-testid="next-cloud-create"
      data-workspace-id={workspaceId}
      data-pending-state={pending?.state ?? undefined}
      onSubmit={(event) => void handleSubmit(event)}
    >
      {showPendingBanner ? (
        <div
          className="nxc-composer-banner"
          data-testid="next-cloud-create-banner"
          data-tone="warn"
          data-state={pending.state}
          role="status"
        >
          <span>
            {identityMismatch
              ? text.identityChangedNotice
              : pending.state === 'conflict'
                ? text.conflictNotice
                : text.unknownNotice}
          </span>
          <div className="nxc-detail-actions">
            {needsReceiptCheck ? (
              <button
                type="button"
                className="nxc-btn"
                data-testid="next-cloud-create-receipt-check"
                disabled={!canCheckReceipt || receiptBusy}
                onClick={() => void handleCheckReceipt()}
              >
                {receiptBusy ? text.checkingReceipt : text.checkReceipt}
              </button>
            ) : null}
            {pending.state === 'conflict' || identityMismatch ? (
              <button
                type="button"
                className="nxc-btn"
                data-testid="next-cloud-create-dismiss"
                onClick={() => {
                  onPendingChange(null)
                  setNotice(null)
                  if (writable) void loadOptions(genRef.current)
                }}
              >
                {text.dismiss}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {notice && !showPendingBanner ? (
        <div
          className="nxc-composer-banner"
          data-testid="next-cloud-create-banner"
          data-tone={statusTone}
          role={statusTone === 'error' ? 'alert' : 'status'}
        >
          <span>{notice.message}</span>
        </div>
      ) : null}

      {writable ? (
        <>
          <div className="nxc-detail-meta">
            <strong>{text.heading}</strong>
            <button
              type="button"
              className="nxc-btn"
              data-testid="next-cloud-create-refresh"
              disabled={optionsLoading || submitBusy || hasPendingLock}
              onClick={() => {
                if (hasPendingLock) return
                void loadOptions(genRef.current)
              }}
            >
              {text.refresh}
            </button>
          </div>

          {optionsLoading && options.length === 0 ? (
            <span className="nxc-status-note" role="status">
              {text.loading}
            </span>
          ) : optionsLoaded && options.length === 0 ? (
            <span className="nxc-status-note" data-testid="next-cloud-create-empty">
              {text.empty}
            </span>
          ) : (
            <div className="nxc-detail-actions">
              {options.map((opt) => (
                <button
                  key={opt.optionId}
                  type="button"
                  className="nxc-session"
                  data-testid="next-cloud-create-option"
                  data-option-id={opt.optionId}
                  aria-pressed={selectedOptionId === opt.optionId}
                  disabled={submitBusy || hasPendingLock}
                  onClick={() => setSelectedOptionId(opt.optionId)}
                >
                  <span>
                    {opt.machineName} · {opt.agentName} · {opt.projectName}
                  </span>
                </button>
              ))}
              {nextCursor ? (
                <button
                  type="button"
                  className="nxc-btn"
                  data-testid="next-cloud-create-more"
                  disabled={optionsLoading || submitBusy || hasPendingLock}
                  onClick={() => void loadOptions(genRef.current, nextCursor)}
                >
                  {text.loadMore}
                </button>
              ) : null}
            </div>
          )}

          {!textCheck.ok && textCheck.reason === 'tooLarge' ? (
            <div className="nxc-composer-banner" data-tone="error" role="alert">
              {text.tooLarge} ({textCheck.byteLength}/{CLOUD_SEND_MAX_BYTES})
            </div>
          ) : null}

          <textarea
            className="nxc-composer-input"
            data-testid="next-cloud-create-input"
            rows={2}
            value={draft}
            placeholder={text.placeholder}
            disabled={submitBusy}
            onChange={(event) => onDraftChange(event.target.value)}
          />

          <div className="nxc-composer-foot">
            <span className="nxc-status-note">
              {textCheck.byteLength}/{CLOUD_SEND_MAX_BYTES}
            </span>
            <button
              type="submit"
              className="nxc-btn nxc-btn-primary"
              data-testid="next-cloud-create-submit"
              disabled={!canSubmit}
            >
              {submitBusy ? text.submitting : text.submit}
            </button>
          </div>
        </>
      ) : null}
    </form>
  )
}
