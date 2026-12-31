import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { detectLocale, type Locale } from './i18n'
import {
  interactionKey,
  isAllowOptionKind,
  nextExpiryDelayMs,
  pruneExpiredInteractions,
  reconcileSelection,
  type InteractionApi,
  type InteractionItem
} from './interaction-api'
import {
  ToolPanel,
  toolError,
  useToolGeneration,
  type PanelProps,
  type ToolNotice
} from './WorkspaceTools'
import './interactions.css'

export type InteractionDraft = { key: string; option: string; notes: string }

export const interactionLabels = {
  en: {
    loading: 'Loading…',
    empty: 'No pending requests.',
    approve: 'Submit choice',
    reject: 'Decline',
    sending: 'Sending…',
    notes: 'Notes (optional)',
    accepted: 'Decision sent.',
    expired: 'Approval expired. Refresh to check for new requests.',
    expires: 'Expires',
    turn: 'Turn',
    tool: 'Tool',
    gen: 'Gen',
    missingContextTitle: 'Missing permission details',
    missingContextHint:
      'Approval is disabled because the request is missing context. You can decline this request.',
    invalidOptionsHint:
      'Options are missing or malformed. Selection is disabled; you can safely cancel this request.',
    invalid: 'Use up to 4096 UTF-8 bytes for notes.'
  },
  zh: {
    loading: '加载中…',
    empty: '暂无待审批请求。',
    approve: '提交所选',
    reject: '拒绝',
    sending: '提交中…',
    notes: '备注（可选）',
    accepted: '已提交决定。',
    expired: '审批已过期，请刷新确认是否仍有待处理请求。',
    expires: '截止',
    turn: '轮次',
    tool: '工具',
    gen: '代际',
    missingContextTitle: '缺少权限上下文',
    missingContextHint: '该请求缺少说明上下文，已禁止直接批准；你仍可拒绝。',
    invalidOptionsHint: '选项缺失或格式异常，已禁止选择；你仍可安全取消该请求。',
    invalid: '备注不能超过 4096 字节。'
  }
}

const SILENT_REFRESH_DEBOUNCE_MS = 250

export interface UseInteractionsOptions {
  interaction: InteractionApi | null
  sessionId: string | null
  enabled: boolean
  refreshSignal?: string | undefined
  locale?: Locale
  autoExpandSingle?: boolean
  onChange?: (() => void) | undefined
}

export function useInteractions({
  interaction,
  sessionId,
  enabled,
  refreshSignal,
  locale,
  autoExpandSingle = false,
  onChange
}: UseInteractionsOptions) {
  const t = interactionLabels[locale ?? detectLocale()]
  const generation = useToolGeneration()
  const inFlightRef = useRef(false)
  const pendingRefreshRef = useRef(false)
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lastSignalRef = useRef<{ scope: string; signal: string } | null>(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const [items, setItems] = useState<InteractionItem[]>()
  const [draft, setDraft] = useState<InteractionDraft | null>(null)
  const draftRef = useRef<InteractionDraft | null>(null)
  draftRef.current = draft
  const [busy, setBusy] = useState<'list' | 'reply' | null>(null)
  const [notice, setNotice] = useState<ToolNotice>(null)

  const refresh = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!enabled || !interaction || !sessionId) return
      if (opts?.silent && inFlightRef.current) {
        pendingRefreshRef.current = true
        return
      }
      const id = ++generation.current
      if (!opts?.silent) setBusy('list')
      try {
        const response = await interaction.list(sessionId)
        if (generation.current !== id) return
        setItems(response.items)
        setDraft((prev) => {
          if (prev && reconcileSelection(response.items, prev.key)) return prev
          if (autoExpandSingle && response.items.length === 1) {
            return { key: interactionKey(response.items[0]), option: '', notes: '' }
          }
          return null
        })
      } catch (error) {
        if (generation.current !== id) return
        if (opts?.silent) return
        setItems(undefined)
        setDraft(null)
        setNotice(toolError(error))
      } finally {
        if (generation.current === id) setBusy(null)
      }
    },
    [autoExpandSingle, enabled, generation, interaction, sessionId]
  )

  const scheduleSilentRefresh = useCallback(() => {
    clearTimeout(refreshTimerRef.current)
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = undefined
      if (inFlightRef.current) {
        pendingRefreshRef.current = true
        return
      }
      void refresh({ silent: true })
    }, SILENT_REFRESH_DEBOUNCE_MS)
  }, [refresh])

  useEffect(() => {
    // Invalidate any in-flight list/reply on session, client, connection, or status change.
    clearTimeout(refreshTimerRef.current)
    refreshTimerRef.current = undefined
    pendingRefreshRef.current = false
    lastSignalRef.current = null
    generation.current += 1
    inFlightRef.current = false
    setItems(undefined)
    setDraft(null)
    setNotice(null)
    if (!enabled || !interaction || !sessionId) {
      setBusy(null)
      return
    }
    void refresh()
    return () => {
      clearTimeout(refreshTimerRef.current)
      refreshTimerRef.current = undefined
    }
  }, [enabled, generation, interaction, refresh, sessionId])

  // Re-fetch once (debounced, non-interrupting) when live history/turn metadata advances
  // while `waiting_permission` itself stays unchanged. Never polls.
  useEffect(() => {
    if (!enabled || !interaction || !sessionId || refreshSignal === undefined) return
    const scope = `${sessionId}\0${enabled ? '1' : '0'}`
    const prev = lastSignalRef.current
    if (!prev || prev.scope !== scope) {
      lastSignalRef.current = { scope, signal: refreshSignal }
      return
    }
    if (prev.signal === refreshSignal) return
    lastSignalRef.current = { scope, signal: refreshSignal }
    if (inFlightRef.current) {
      pendingRefreshRef.current = true
      return
    }
    scheduleSilentRefresh()
  }, [enabled, interaction, refreshSignal, scheduleSilentRefresh, sessionId])

  // Schedule a single local timer for the soonest finite approval deadline (no polling).
  useEffect(() => {
    if (!items || items.length === 0) return
    const delay = nextExpiryDelayMs(items)
    if (delay === null) return
    const timer = setTimeout(() => {
      const pruned = pruneExpiredInteractions(items)
      if (pruned === items) return
      const activeDraft = draftRef.current
      const activeExpired = Boolean(activeDraft && !reconcileSelection(pruned, activeDraft.key))
      setItems(pruned)
      if (activeExpired) {
        setDraft(null)
        setNotice({ tone: 'warn', text: t.expired })
      }
    }, delay)
    return () => clearTimeout(timer)
  }, [items, t.expired])

  const submit = useCallback(
    async (item: InteractionItem, cancelled: boolean) => {
      if (
        !enabled ||
        !interaction ||
        !sessionId ||
        busy ||
        inFlightRef.current ||
        !draft ||
        interactionKey(item) !== draft.key
      ) {
        return
      }
      const submittedDraft = draft
      const selectedOption = item.options.find((opt) => opt.optionId === submittedDraft.option)
      if (!cancelled) {
        if (!selectedOption) {
          setNotice({ tone: 'error', text: t.invalidOptionsHint })
          return
        }
        if (isAllowOptionKind(selectedOption.kind) && !item.contextComplete) {
          setNotice({ tone: 'error', text: t.missingContextHint })
          return
        }
      }
      const id = ++generation.current
      clearTimeout(refreshTimerRef.current)
      refreshTimerRef.current = undefined
      let refreshedAfterReply = false
      inFlightRef.current = true
      setBusy('reply')
      setDraft(null)
      setNotice(null)
      try {
        await interaction.reply(
          sessionId,
          item,
          cancelled
            ? { cancelled: true, notes: submittedDraft.notes }
            : {
                cancelled: false,
                selectedOptionId: submittedDraft.option,
                notes: submittedDraft.notes
              }
        )
        if (generation.current !== id) return
        inFlightRef.current = false
        pendingRefreshRef.current = false
        refreshedAfterReply = true
        setItems((prev) => prev?.filter((entry) => interactionKey(entry) !== submittedDraft.key))
        setNotice({ tone: 'ok', text: t.accepted })
        onChangeRef.current?.()
        await refresh()
      } catch (error) {
        if (generation.current !== id) return
        const code = error instanceof Error ? error.message : ''
        if (code === 'stale' || code === 'unauthorized' || code === 'unconfirmed') {
          setItems(undefined)
          if (code === 'stale') onChangeRef.current?.()
        } else {
          setDraft(submittedDraft)
        }
        if (code === 'missingContext') {
          setNotice({ tone: 'error', text: t.missingContextHint })
        } else if (code === 'invalidRequest') {
          setNotice({ tone: 'error', text: t.invalid })
        } else {
          setNotice(toolError(error))
        }
      } finally {
        if (generation.current === id) {
          inFlightRef.current = false
          setBusy(null)
          if (!refreshedAfterReply && pendingRefreshRef.current) {
            pendingRefreshRef.current = false
            scheduleSilentRefresh()
          }
        }
      }
    },
    [busy, draft, enabled, generation, interaction, refresh, scheduleSilentRefresh, sessionId, t]
  )

  return { t, items, draft, setDraft, busy, notice, setNotice, refresh, submit }
}

export interface InteractionListProps {
  items: InteractionItem[] | undefined
  draft: InteractionDraft | null
  busy: 'list' | 'reply' | null
  locale?: Locale
  onSelect: (draft: InteractionDraft | null) => void
  onSubmit: (item: InteractionItem, cancelled: boolean) => void
}

export function InteractionList({
  items,
  draft,
  busy,
  locale,
  onSelect,
  onSubmit
}: InteractionListProps) {
  const t = interactionLabels[locale ?? detectLocale()]
  const radioScope = useId()

  return (
    <>
      {busy ? (
        <span className="nx-tool-muted" role="status">
          {busy === 'reply' ? t.sending : t.loading}
        </span>
      ) : items?.length === 0 ? (
        <span className="nx-tool-muted" data-testid="next-interactions-empty">
          {t.empty}
        </span>
      ) : null}
      {items?.map((item) => {
        const key = interactionKey(item)
        const active = draft?.key === key
        const selectedOpt = item.options.find((opt) => opt.optionId === draft?.option)
        const canSubmit =
          selectedOpt !== undefined &&
          (item.contextComplete || !isAllowOptionKind(selectedOpt.kind))
        const hasInvalidOptions = item.options.length === 0
        return (
          <div className="nxi-item" key={key}>
            <button
              type="button"
              className="nx-tool-row nx-focusable"
              disabled={!!busy}
              data-testid="next-interaction-item"
              aria-expanded={active}
              onClick={() => onSelect(active ? null : { key, option: '', notes: '' })}
            >
              <span className="nxi-summary">
                <span
                  className="nxi-summary-title"
                  data-missing={!item.contextComplete ? 'true' : undefined}
                >
                  {item.title ?? t.missingContextTitle}
                </span>
                <span className="nxi-summary-meta">
                  {item.kind ? <span className="nxi-kind">{item.kind}</span> : null}
                  <span className="nx-tool-muted nxi-mono">{item.toolCallId}</span>
                </span>
              </span>
              {item.deadlineMs !== null && (
                <span className="nx-tool-muted nxi-deadline">
                  {t.expires} {new Date(item.deadlineMs).toLocaleString()}
                </span>
              )}
            </button>
            {active && (
              <div className="nxi-decision">
                <div className="nxi-context" data-testid="next-interaction-context">
                  <div className="nxi-context-head">
                    <span className="nxi-context-title" data-testid="next-interaction-title">
                      {item.title ?? t.missingContextTitle}
                    </span>
                    {item.kind ? (
                      <span className="nxi-kind" data-testid="next-interaction-kind">
                        {item.kind}
                      </span>
                    ) : null}
                  </div>
                  <div
                    className="nxi-context-meta nx-tool-muted"
                    data-testid="next-interaction-meta"
                  >
                    <span>
                      {t.tool}: {item.toolCallId}
                    </span>
                    <span>
                      {t.turn}: {item.userTurnId}
                    </span>
                    <span>
                      {t.gen}: {item.generation}
                    </span>
                  </div>
                </div>
                {hasInvalidOptions ? (
                  <div
                    className="nxi-warning"
                    role="alert"
                    data-testid="next-interaction-missing-context"
                  >
                    {t.invalidOptionsHint}
                  </div>
                ) : !item.contextComplete ? (
                  <div
                    className="nxi-warning"
                    role="alert"
                    data-testid="next-interaction-missing-context"
                  >
                    {t.missingContextHint}
                  </div>
                ) : null}
                {item.options.map((opt) => {
                  const allowOption = isAllowOptionKind(opt.kind)
                  return (
                    <label
                      key={opt.optionId}
                      className="nx-tool-row"
                      data-decision={allowOption ? 'allow' : 'reject'}
                    >
                      <input
                        type="radio"
                        name={`permission-${radioScope}`}
                        value={opt.optionId}
                        disabled={!!busy || (allowOption && !item.contextComplete)}
                        checked={draft.option === opt.optionId}
                        data-testid="next-interaction-option"
                        onChange={() => onSelect({ ...draft, option: opt.optionId })}
                      />
                      <span>{opt.name}</span>
                      <span className="nx-tool-muted">{opt.kind}</span>
                    </label>
                  )
                })}
                <textarea
                  className="nx-new-input nx-focusable"
                  placeholder={t.notes}
                  aria-label={t.notes}
                  value={draft.notes}
                  disabled={!!busy}
                  rows={2}
                  onChange={(event) => onSelect({ ...draft, notes: event.target.value })}
                />
                <div className="nx-tool-row">
                  <button
                    type="button"
                    className="nx-btn-stop nx-focusable"
                    data-testid="next-interaction-reject"
                    disabled={!!busy}
                    onClick={() => onSubmit(item, true)}
                  >
                    {t.reject}
                  </button>
                  <button
                    type="button"
                    className="nx-send nx-focusable"
                    data-testid="next-interaction-submit"
                    disabled={!!busy || !canSubmit}
                    onClick={() => onSubmit(item, false)}
                  >
                    {t.approve}
                  </button>
                </div>
              </div>
            )}
          </div>
        )
      })}
    </>
  )
}

export function InteractionsPanel({ client, sessionId, onClose, onChange }: PanelProps) {
  const locale = detectLocale()
  const { items, draft, setDraft, busy, notice, setNotice, refresh, submit } = useInteractions({
    interaction: client.interaction,
    sessionId,
    enabled: Boolean(sessionId),
    locale,
    onChange
  })

  return (
    <ToolPanel
      tool="interactions"
      onClose={onClose}
      notice={notice}
      refresh={
        busy
          ? null
          : () => {
              setNotice(null)
              void refresh()
            }
      }
    >
      <InteractionList
        items={items}
        draft={draft}
        busy={busy}
        locale={locale}
        onSelect={setDraft}
        onSubmit={(item, cancelled) => void submit(item, cancelled)}
      />
    </ToolPanel>
  )
}
