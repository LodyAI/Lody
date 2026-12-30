import { useEffect, useRef, useState } from 'react'
import { detectLocale } from './i18n'
import {
  interactionKey,
  isAllowOptionKind,
  reconcileSelection,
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

type Draft = { key: string; option: string; notes: string }

const labels = {
  en: {
    loading: 'Loading…',
    empty: 'No pending requests.',
    approve: 'Submit choice',
    reject: 'Decline',
    sending: 'Sending…',
    notes: 'Notes (optional)',
    accepted: 'Decision sent.',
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

export function InteractionsPanel({ client, sessionId, onClose, onChange }: PanelProps) {
  const t = labels[detectLocale()]
  const generation = useToolGeneration()
  const inFlightRef = useRef(false)
  const [items, setItems] = useState<InteractionItem[]>()
  const [draft, setDraft] = useState<Draft | null>(null)
  const [busy, setBusy] = useState<'list' | 'reply' | null>('list')
  const [notice, setNotice] = useState<ToolNotice>(null)
  const { interaction } = client

  async function refresh() {
    if (!sessionId) return
    const id = ++generation.current
    setBusy('list')
    try {
      const response = await interaction.list(sessionId)
      if (generation.current !== id) return
      setItems(response.items)
      setDraft((prev) => (prev && reconcileSelection(response.items, prev.key) ? prev : null))
    } catch (error) {
      if (generation.current !== id) return
      setItems(undefined)
      setDraft(null)
      setNotice(toolError(error))
    } finally {
      if (generation.current === id) setBusy(null)
    }
  }

  useEffect(() => {
    inFlightRef.current = false
    setDraft(null)
    void refresh()
  }, [interaction, sessionId])

  async function submit(item: InteractionItem, cancelled: boolean) {
    if (!sessionId || busy || inFlightRef.current || !draft || interactionKey(item) !== draft.key) {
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
      setItems((prev) => prev?.filter((entry) => interactionKey(entry) !== submittedDraft.key))
      setNotice({ tone: 'ok', text: t.accepted })
      onChange()
      await refresh()
    } catch (error) {
      if (generation.current !== id) return
      const code = error instanceof Error ? error.message : ''
      if (code === 'stale' || code === 'unauthorized' || code === 'unconfirmed') {
        setItems(undefined)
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
      }
    }
  }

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
              onClick={() => setDraft(active ? null : { key, option: '', notes: '' })}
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
                        name="permission"
                        value={opt.optionId}
                        disabled={!!busy || (allowOption && !item.contextComplete)}
                        checked={draft.option === opt.optionId}
                        data-testid="next-interaction-option"
                        onChange={() => setDraft({ ...draft, option: opt.optionId })}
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
                  onChange={(event) => setDraft({ ...draft, notes: event.target.value })}
                />
                <div className="nx-tool-row">
                  <button
                    type="button"
                    className="nx-btn-stop nx-focusable"
                    data-testid="next-interaction-reject"
                    disabled={!!busy}
                    onClick={() => void submit(item, true)}
                  >
                    {t.reject}
                  </button>
                  <button
                    type="button"
                    className="nx-send nx-focusable"
                    data-testid="next-interaction-submit"
                    disabled={!!busy || !canSubmit}
                    onClick={() => void submit(item, false)}
                  >
                    {t.approve}
                  </button>
                </div>
              </div>
            )}
          </div>
        )
      })}
    </ToolPanel>
  )
}
