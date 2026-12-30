import { useEffect, useId, useState } from 'react'
import {
  MAX_GOAL_OBJECTIVE_BYTES,
  MAX_GOAL_OBJECTIVE_CHARS,
  canControlGoal,
  utf8Length,
  type GoalAction,
  type SessionGoal
} from './goals-api'
import { detectLocale } from './i18n'
import {
  ToolPanel,
  toolError,
  useToolGeneration,
  type PanelProps,
  type ToolNotice
} from './WorkspaceTools'
import './goals.css'

const labels = {
  en: {
    loading: 'Loading goal…',
    empty: 'No goal set',
    budget: 'Token budget',
    used: 'Tokens used',
    unlimited: 'Unlimited',
    time: 'Time used',
    objective: 'Objective',
    restore: 'Use current goal',
    set: 'Set goal',
    pause: 'Pause',
    resume: 'Resume',
    clear: 'Clear',
    invalid: 'Enter 1–512 characters, up to 1024 UTF-8 bytes, without control characters.',
    generate: 'Suggest title',
    generating: 'Suggesting…',
    copy: 'Copy',
    copied: 'Copied',
    active: 'Active',
    paused: 'Paused',
    completed: 'Completed',
    blocked: 'Blocked',
    cleared: 'Cleared',
    failed: 'Failed',
    applied: 'Applied.',
    turn_started: 'Goal turn started.',
    queued: 'Queued.',
    unsupported: 'This agent does not support goals.',
    error: 'Could not update the goal.'
  },
  zh: {
    loading: '正在加载目标…',
    empty: '尚未设置目标',
    budget: 'Token 预算',
    used: '已用 Token',
    unlimited: '无上限',
    time: '耗时',
    objective: '目标内容',
    restore: '恢复当前目标',
    set: '设置目标',
    pause: '暂停',
    resume: '恢复',
    clear: '清除',
    invalid: '请输入 1–512 个字符，最多 1024 字节，不含控制字符。',
    generate: '生成建议标题',
    generating: '生成中…',
    copy: '复制',
    copied: '已复制',
    active: '进行中',
    paused: '已暂停',
    completed: '已完成',
    blocked: '受阻',
    cleared: '已清除',
    failed: '失败',
    applied: '已应用。',
    turn_started: '目标回合已开始。',
    queued: '已加入队列。',
    unsupported: '此 Agent 不支持目标。',
    error: '无法更新目标。'
  }
}

export function GoalsPanel({ client, copy, sessionId, onClose, onChange }: PanelProps) {
  const t = labels[detectLocale()]
  const fieldId = useId()
  const generation = useToolGeneration()
  const [goal, setGoal] = useState<SessionGoal | null>()
  const [draft, setDraft] = useState<string | null>(null)
  const [suggestion, setSuggestion] = useState<string | null>(null)
  const [busy, setBusy] = useState<'get' | GoalAction | 'title' | null>('get')
  const [notice, setNotice] = useState<ToolNotice>(null)
  const value = draft ?? goal?.objective ?? ''
  const disabled = !sessionId || busy !== null
  const { goals } = client

  async function refresh(saved?: string) {
    if (!sessionId) return
    const id = ++generation.current
    setBusy('get')
    try {
      const result = await goals.get(sessionId)
      if (generation.current !== id) return
      setGoal(result.goal)
      if (saved !== undefined && result.goal?.objective === saved.trim()) {
        setDraft((current) => (current === saved ? null : current))
      }
    } catch (error) {
      if (generation.current !== id) return
      setGoal(undefined)
      setNotice(toolError(error))
    } finally {
      if (generation.current === id) setBusy(null)
    }
  }

  useEffect(() => {
    void refresh()
  }, [goals, sessionId])

  async function submit(action: GoalAction | 'title') {
    if (disabled || !sessionId) return
    const id = ++generation.current
    setBusy(action)
    setNotice(null)
    try {
      if (action === 'title') {
        const result = await goals.generateTitle(sessionId)
        if (generation.current !== id) return
        if (result.success) setSuggestion(result.title)
        else setNotice({ tone: 'error', text: result.error })
        return
      }
      const objective = action === 'set' ? value : undefined
      const result = await goals.control(sessionId, action, objective)
      if (generation.current !== id) return
      setNotice({ tone: result.accepted ? 'ok' : 'error', text: t[result.disposition] })
      if (result.accepted) {
        onChange()
        await refresh(objective)
      }
    } catch (error) {
      if (generation.current !== id) return
      setNotice(
        action === 'set' && error instanceof Error && error.message === 'invalidRequest'
          ? { tone: 'error', text: t.invalid }
          : toolError(error)
      )
    } finally {
      if (generation.current === id) setBusy(null)
    }
  }

  async function copyTitle(title: string) {
    const id = generation.current
    try {
      await navigator.clipboard.writeText(title)
      if (generation.current === id) setNotice({ tone: 'ok', text: t.copied })
    } catch {
      if (generation.current === id) setNotice({ tone: 'error', text: copy.copyMessageIdFailed })
    }
  }

  return (
    <ToolPanel
      tool="goals"
      onClose={onClose}
      notice={notice}
      refresh={
        disabled
          ? null
          : () => {
              setNotice(null)
              void refresh()
            }
      }
    >
      <div className="nx-tool-row" aria-live="polite" aria-busy={busy === 'get'}>
        {goal ? (
          <>
            <strong data-testid="next-goal-status">{t[goal.status]}</strong>
            <span className="nx-tool-muted">
              {t.budget} {goal.tokenBudget ?? t.unlimited}
            </span>
            {goal.tokensUsed !== undefined && (
              <span className="nx-tool-muted">
                {t.used} {goal.tokensUsed}
              </span>
            )}
            {goal.timeUsedSeconds !== undefined && (
              <span className="nx-tool-muted">
                {t.time} {goal.timeUsedSeconds}s
              </span>
            )}
          </>
        ) : (
          <span className="nx-tool-muted">
            {busy === 'get' ? t.loading : goal === null ? t.empty : ''}
          </span>
        )}
      </div>
      <div className="nx-tool-row">
        <label htmlFor={fieldId}>{t.objective}</label>
        <span className="nx-tool-muted">
          {Array.from(value.trim()).length}/{MAX_GOAL_OBJECTIVE_CHARS} · {utf8Length(value.trim())}/
          {MAX_GOAL_OBJECTIVE_BYTES} B
        </span>
        <textarea
          id={fieldId}
          className="nx-new-input nx-focusable"
          data-testid="next-goal-input"
          rows={3}
          value={value}
          maxLength={MAX_GOAL_OBJECTIVE_BYTES}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              (event.metaKey || event.ctrlKey) &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault()
              if (!event.repeat && goal !== undefined) void submit('set')
            }
          }}
        />
      </div>
      <div className="nx-tool-row">
        {(['set', 'pause', 'resume', 'clear'] as const).map((action) => (
          <button
            key={action}
            type="button"
            data-testid={`next-goal-${action}`}
            className={action === 'set' ? 'nx-send nx-focusable' : 'nx-btn-ghost nx-focusable'}
            disabled={disabled || goal === undefined || !canControlGoal(goal, action)}
            onClick={() => void submit(action)}
          >
            {t[action]}
          </button>
        ))}
        {goal && draft !== null && (
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            onClick={() => setDraft(null)}
          >
            {t.restore}
          </button>
        )}
      </div>
      <div className="nx-tool-row nxg-suggestion">
        <button
          type="button"
          className="nx-btn-ghost nx-focusable"
          data-testid="next-goal-generate-title"
          disabled={disabled}
          onClick={() => void submit('title')}
        >
          {busy === 'title' ? t.generating : t.generate}
        </button>
        {suggestion && (
          <>
            <span data-testid="next-goal-suggested-title">{suggestion}</span>
            <button
              type="button"
              className="nx-btn-ghost nx-focusable"
              onClick={() => void copyTitle(suggestion)}
            >
              {t.copy}
            </button>
            <button
              type="button"
              className="nx-btn-ghost nx-focusable"
              onClick={() => setSuggestion(null)}
            >
              {copy.dismiss}
            </button>
          </>
        )}
      </div>
    </ToolPanel>
  )
}
