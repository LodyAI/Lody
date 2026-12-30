import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { detectLocale } from './i18n'
import {
  createScheduleRequestId,
  editableSchedule,
  newScheduleDraft,
  reapplyScheduleChanges,
  reviewSchedule,
  scheduleChanges,
  validateScheduleDraft,
  type ScheduleDetail,
  type ScheduleDraft,
  type SchedulePage,
  type ScheduleTrigger
} from './schedule-api'
import {
  ToolPanel,
  toolError,
  useToolGeneration,
  type PanelProps,
  type ToolNotice
} from './WorkspaceTools'
import './schedule.css'

type Form = {
  scheduleId: string
  requestId: string
  draft: ScheduleDraft
  detail?: ScheduleDetail
  issue?: {
    kind: 'stale' | 'unconfirmed' | 'unsupported'
    latest?: ScheduleDetail
    missing?: boolean
  }
}
type Action = 'pause' | 'resume' | 'run' | 'delete'
const limit = 20
const labels = {
  en: {
    search: 'Filter schedules',
    create: 'New',
    empty: 'No schedules found.',
    loading: 'Loading…',
    details: 'Details',
    pause: 'Pause',
    resume: 'Resume',
    run: 'Run now',
    remove: 'Delete',
    confirm: 'Confirm delete',
    cancel: 'Cancel',
    save: 'Save',
    back: 'Back',
    paused: 'Paused',
    enabled: 'Enabled',
    saving: 'Saving…',
    requested: 'Run requested.',
    saved: 'Saved.',
    deleted: 'Deleted.',
    title: 'Title',
    prompt: 'Prompt',
    agent: 'Agent',
    trigger: 'Trigger',
    manual: 'Manual',
    once: 'Once',
    cron: 'Cron',
    zone: 'Time zone',
    interval: 'Interval',
    destination: 'Destination',
    newSession: 'New conversation',
    thisSession: 'Current conversation',
    noAgents: 'No configured agents',
    more: 'More agents',
    elevated: 'Elevated permissions',
    invalid: 'Check the trigger, agent and destination.',
    invalidPrompt: 'Enter a prompt of up to 32 KiB.',
    invalidTitle: 'Enter a title of up to 200 characters.',
    invalidQuery: 'Shorten the search to 128 bytes.',
    readonly: 'The full schedule is unavailable for editing.',
    stale: 'This schedule changed. Your edits are still here.',
    unconfirmed: 'Save not confirmed. Check the saved version before retrying.',
    review: 'Check saved version',
    current: 'Saved version',
    reapply: 'Keep my edits',
    discard: 'Use saved version',
    retry: 'Retry same request',
    recorded: 'The saved version contains your request.',
    changed: 'The destination or configuration changed. Review it before making a new edit.',
    missing: 'The saved version is unavailable. It may have been removed.',
    existing: 'Existing conversation',
    own: 'Schedule conversation'
  },
  zh: {
    search: '筛选定时任务',
    create: '新建',
    empty: '没有匹配的任务。',
    loading: '加载中…',
    details: '详情',
    pause: '暂停',
    resume: '恢复',
    run: '立即运行',
    remove: '删除',
    confirm: '确认删除',
    cancel: '取消',
    save: '保存',
    back: '返回',
    paused: '已暂停',
    enabled: '已启用',
    saving: '保存中…',
    requested: '已提交运行请求。',
    saved: '已保存。',
    deleted: '已删除。',
    title: '标题',
    prompt: '提示词',
    agent: 'Agent',
    trigger: '触发方式',
    manual: '手动',
    once: '单次',
    cron: 'Cron',
    zone: '时区',
    interval: '间隔',
    destination: '目标会话',
    newSession: '新建会话',
    thisSession: '当前会话',
    noAgents: '无可用 Agent',
    more: '更多 Agent',
    elevated: '高权限',
    invalid: '请检查触发方式、Agent 和目标会话。',
    invalidPrompt: '请输入不超过 32 KiB 的提示词。',
    invalidTitle: '请输入不超过 200 个字符的标题。',
    invalidQuery: '搜索内容不能超过 128 字节。',
    readonly: '当前无法读取完整配置，此任务仅可查看。',
    stale: '此任务已变更，你的修改仍保留在这里。',
    unconfirmed: '尚未确认保存结果，请先核对已保存的版本。',
    review: '核对已保存版本',
    current: '已保存版本',
    reapply: '保留我的修改',
    discard: '使用已保存版本',
    retry: '重试同一请求',
    recorded: '已在保存记录中找到本次请求。',
    changed: '目标或配置已变更，请重新查看后再编辑。',
    missing: '无法读取已保存版本，任务可能已被删除。',
    existing: '已有会话',
    own: '任务专属会话'
  }
}

function triggerLabel(trigger: ScheduleTrigger) {
  const t = labels[detectLocale()]
  if (trigger.kind === 'once') return trigger.at
  if (trigger.kind === 'cron') return `${trigger.expression} (${trigger.timeZone})`
  if (trigger.kind === 'interval') return `${t.interval} ${trigger.everyMs / 1000}s`
  return t.manual
}

function AgentPicker({
  client,
  copy,
  value,
  onChange
}: {
  client: PanelProps['client']
  copy: PanelProps['copy']
  value: string
  onChange: (id: string) => void
}) {
  const t = labels[detectLocale()]
  const generation = useToolGeneration()
  const [choices, setChoices] = useState<Awaited<ReturnType<typeof client.choices>>>()
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(true)
  async function load(after?: string) {
    const id = ++generation.current
    setFailed(false)
    setLoading(true)
    try {
      const page = await client.choices('agent', after)
      if (generation.current !== id) return
      setChoices((prev) =>
        after && prev
          ? {
              ...page,
              items: [
                ...new Map([...prev.items, ...page.items].map((item) => [item.id, item])).values()
              ]
            }
          : page
      )
      if (!value && page.items[0]) onChange(page.items[0].id)
    } catch {
      if (generation.current === id) setFailed(true)
    } finally {
      if (generation.current === id) setLoading(false)
    }
  }
  useEffect(() => {
    void load()
  }, [client])
  return (
    <div className="nx-tool-row">
      <select
        className="nx-select nx-focusable"
        disabled={loading}
        value={value}
        data-testid="next-schedule-agent"
        aria-label={t.agent}
        onChange={(e) => onChange(e.target.value)}
      >
        {!value && (
          <option value="">
            {loading ? t.loading : failed ? copy.choicesLoadFailed : t.noAgents}
          </option>
        )}
        {value && !choices?.items.some((item) => item.id === value) && (
          <option value={value}>{value}</option>
        )}
        {choices?.items.map((item) => (
          <option key={item.id} value={item.id}>
            {item.name}
          </option>
        ))}
      </select>
      {(choices?.next || failed) && (
        <button
          type="button"
          className="nx-btn-ghost nx-focusable"
          disabled={loading}
          onClick={() => void load(choices?.next ?? undefined)}
        >
          {failed ? copy.retry : t.more}
        </button>
      )}
    </div>
  )
}

export function SchedulePanel({ client, sessionId, copy, onChange, onClose }: PanelProps) {
  const t = labels[detectLocale()]
  const generation = useToolGeneration()
  const titleField = useRef<HTMLInputElement>(null)
  const backButton = useRef<HTMLButtonElement>(null)
  const [page, setPage] = useState<(SchedulePage & { offset: number; query: string }) | null>(null)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(true)
  const [notice, setNotice] = useState<ToolNotice>(null)
  const [confirm, setConfirm] = useState<string | null>(null)
  const [screen, setScreen] = useState<Form | ScheduleDetail | null>(null)
  const form = screen && !('op' in screen) ? screen : null
  const detail = screen && 'op' in screen ? screen.schedule : null
  const draft = form?.draft
  const trigger = draft?.trigger
  const issue = form?.issue
  const latest = issue?.latest
  const verdict =
    form && latest ? reviewSchedule(form.detail, latest, form.requestId, form.draft) : null
  const noChanges =
    form?.detail?.draft && !Object.keys(scheduleChanges(form.detail.draft, form.draft)).length
  const { schedule, machineId } = client

  async function list(filter: string, offset = 0, message?: string) {
    const id = ++generation.current
    setConfirm(null)
    setBusy(true)
    setNotice(message ? { tone: 'ok', text: message } : null)
    try {
      const result = await schedule.list({ query: filter, limit, offset })
      if (generation.current === id) setPage({ ...result, offset, query: filter })
    } catch (error) {
      if (generation.current !== id) return
      setPage(null)
      setNotice(
        error instanceof Error && error.message === 'invalidRequest'
          ? { tone: 'error', text: t.invalidQuery }
          : toolError(error)
      )
    } finally {
      if (generation.current === id) setBusy(false)
    }
  }

  useEffect(() => {
    void list('')
  }, [schedule])
  useLayoutEffect(() => {
    if (titleField.current) titleField.current.focus()
    else backButton.current?.focus()
  }, [form?.scheduleId, detail?.scheduleId])

  function back() {
    if (screen) {
      generation.current += 1
      setBusy(false)
    }
    setScreen(null)
    setConfirm(null)
    setNotice(null)
    if (screen && !page) void list(query)
  }

  function update(changes: Partial<ScheduleDraft>) {
    setScreen((current) =>
      current && !('op' in current) && !current.issue
        ? { ...current, draft: { ...current.draft, ...changes } }
        : current
    )
  }

  async function show(scheduleId: string) {
    const id = ++generation.current
    setBusy(true)
    setNotice(null)
    setConfirm(null)
    try {
      const result = await schedule.get(scheduleId)
      if (generation.current !== id) return
      const base = editableSchedule(result, machineId)
      setScreen(
        base
          ? { scheduleId, requestId: createScheduleRequestId(), draft: base, detail: result }
          : result
      )
    } catch (error) {
      if (generation.current === id) setNotice(toolError(error))
    } finally {
      if (generation.current === id) setBusy(false)
    }
  }

  async function checkSaved(current: Form) {
    if (busy || !current.issue) return
    const id = ++generation.current
    const { kind } = current.issue
    setBusy(true)
    setNotice(null)
    setScreen({ ...current, issue: { kind } })
    try {
      const result = await schedule.get(current.scheduleId)
      if (generation.current !== id) return
      setScreen({ ...current, issue: { kind, latest: result } })
    } catch (error) {
      if (generation.current !== id) return
      if (error instanceof Error && error.message === 'stale') {
        setScreen({ ...current, issue: { kind, missing: true } })
        setNotice({ tone: 'warn', text: t.missing })
      } else {
        setNotice(toolError(error))
      }
    } finally {
      if (generation.current === id) setBusy(false)
    }
  }

  function resumeEdit(keep: boolean) {
    if (!latest || !form || busy) return
    const saved = editableSchedule(latest, machineId)
    if (!saved) return
    const next =
      keep && form.detail?.draft && verdict === 'review'
        ? reapplyScheduleChanges(form.detail.draft, form.draft, saved)
        : saved
    setScreen({
      scheduleId: form.scheduleId,
      requestId: createScheduleRequestId(),
      draft: next,
      detail: latest
    })
    setNotice(null)
    titleField.current?.focus()
  }

  async function mutate(id: string, command: Action | Form) {
    if (busy) return
    const current = ++generation.current
    const saving = typeof command !== 'string'
    if (saving) {
      const invalid = validateScheduleDraft(command.draft, machineId)
      if (invalid) {
        setNotice({
          tone: 'error',
          text: invalid === 'invalidPrompt' || invalid === 'invalidTitle' ? t[invalid] : t.invalid
        })
        return
      }
      setScreen(null)
    } else if (page && command !== 'run') {
      setPage({
        ...page,
        items:
          command === 'delete'
            ? page.items.filter((item) => item.scheduleId !== id)
            : page.items.map((item) =>
                item.scheduleId === id ? { ...item, enabled: command === 'resume' } : item
              )
      })
    }
    setNotice(saving ? { tone: 'ok', text: t.saving } : null)
    setBusy(true)
    setConfirm(null)
    try {
      if (saving) {
        const { detail, requestId, draft } = command
        if (detail) {
          const base = editableSchedule(detail, machineId)
          if (!base) throw new Error('unsupported')
          await schedule.edit(detail, requestId, scheduleChanges(base, draft))
        } else {
          await schedule.create(id, requestId, draft)
        }
      } else if (command === 'delete') {
        await schedule.delete(id)
      } else {
        await schedule[command](id, createScheduleRequestId())
      }
      if (current !== generation.current) return
      onChange()
      const message = command === 'run' ? t.requested : command === 'delete' ? t.deleted : t.saved
      const filter = saving ? '' : (page?.query ?? '')
      setQuery(filter)
      const offset =
        command === 'delete' && page?.items.length === 1
          ? Math.max(0, page.offset - limit)
          : page?.offset
      await list(filter, saving ? 0 : offset, message)
    } catch (error) {
      if (current !== generation.current) return
      const code = error instanceof Error ? error.message : 'unconfirmed'
      if (saving && (code === 'stale' || code === 'unconfirmed' || code === 'unsupported')) {
        setScreen({ ...command, issue: { kind: code } })
        setPage(null)
        setNotice({ tone: 'error', text: code === 'unsupported' ? t.readonly : t[code] })
        return
      }
      if (saving && code !== 'unauthorized') setScreen(command)
      if (['unconfirmed', 'unauthorized', 'stale'].includes(code)) {
        setPage(null)
      } else {
        setPage(page)
      }
      setNotice(
        error instanceof Error && error.message === 'invalidRequest'
          ? { tone: 'error', text: t.invalid }
          : toolError(error)
      )
    } finally {
      if (current === generation.current) setBusy(false)
    }
  }

  return (
    <ToolPanel
      tool="schedule"
      onClose={onClose}
      notice={notice}
      refresh={screen ? undefined : busy ? null : () => void list(query)}
      actions={
        screen ? (
          <button
            ref={backButton}
            type="button"
            className="nx-btn-ghost nx-focusable"
            data-testid="next-schedule-back"
            onClick={back}
          >
            {t.back}
          </button>
        ) : (
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            data-testid="next-schedule-new"
            disabled={busy}
            onClick={() => {
              back()
              setScreen({
                scheduleId: createScheduleRequestId(),
                requestId: createScheduleRequestId(),
                draft: newScheduleDraft(machineId)
              })
            }}
          >
            {t.create}
          </button>
        )
      }
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing || (!screen && !confirm)) return
        event.preventDefault()
        if (issue) backButton.current?.focus()
        else back()
      }}
    >
      {detail ? (
        <div className="nxs-detail">
          <strong>{detail.title}</strong>
          <span className="nx-tool-muted">{triggerLabel(detail.rule)}</span>
          <div data-testid="next-schedule-prompt">{detail.promptText}</div>
          <span className="nx-tool-muted">{t.readonly}</span>
        </div>
      ) : form && draft && trigger ? (
        <form
          className="nxs-form"
          onSubmit={(event) => {
            event.preventDefault()
            if (!issue && !noChanges) void mutate(form.scheduleId, form)
          }}
        >
          {issue && (
            <div className="nxs-review" data-testid="next-schedule-review" data-state={issue.kind}>
              {latest && (
                <>
                  <strong>{t.current}</strong>
                  <span data-testid="next-schedule-current-title">{latest.schedule.title}</span>
                  <span className="nx-tool-muted">{triggerLabel(latest.schedule.rule)}</span>
                  <div data-testid="next-schedule-current-prompt">{latest.schedule.promptText}</div>
                  {(verdict === 'readonly' || verdict === 'recorded' || verdict === 'changed') && (
                    <span role="status">{t[verdict]}</span>
                  )}
                </>
              )}
              <div className="nx-tool-row">
                <button
                  type="button"
                  className="nx-btn-ghost nx-focusable"
                  data-testid="next-schedule-check"
                  disabled={busy}
                  onClick={() => void checkSaved(form)}
                >
                  {busy ? t.loading : t.review}
                </button>
                {verdict === 'review' && (
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    data-testid="next-schedule-reapply"
                    onClick={() => resumeEdit(true)}
                  >
                    {t.reapply}
                  </button>
                )}
                {latest && verdict !== 'readonly' && (
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    data-testid="next-schedule-use-saved"
                    onClick={() => resumeEdit(false)}
                  >
                    {t.discard}
                  </button>
                )}
                {issue.kind === 'unconfirmed' &&
                  (verdict === 'unchanged' || (!form.detail && issue.missing)) && (
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      data-testid="next-schedule-retry"
                      disabled={busy}
                      onClick={() => void mutate(form.scheduleId, form)}
                    >
                      {t.retry}
                    </button>
                  )}
              </div>
            </div>
          )}
          <input
            ref={titleField}
            className="nx-new-input nx-focusable"
            data-testid="next-schedule-title"
            readOnly={!!issue}
            aria-label={t.title}
            placeholder={t.title}
            value={draft.title}
            onChange={(e) => update({ title: e.target.value })}
          />
          {form.detail || issue ? (
            <div className="nx-tool-row nx-tool-muted">
              <span data-testid="next-schedule-agent-id">{draft.agent.agentConfigId}</span>
              <span data-testid="next-schedule-target">
                {draft.destination.kind === 'new_session'
                  ? t.newSession
                  : draft.destination.kind === 'own_session'
                    ? t.own
                    : draft.destination.sessionId === sessionId
                      ? t.thisSession
                      : t.existing}
              </span>
            </div>
          ) : (
            <>
              <AgentPicker
                client={client}
                copy={copy}
                value={draft.agent.agentConfigId}
                onChange={(agentConfigId) => update({ agent: { agentConfigId } })}
              />
              <select
                className="nx-select nx-focusable"
                aria-label={t.destination}
                data-testid="next-schedule-destination"
                value={draft.destination.kind}
                onChange={(e) =>
                  update({
                    destination:
                      e.target.value === 'existing_session' && sessionId
                        ? { kind: 'existing_session', sessionId }
                        : { kind: 'new_session' }
                  })
                }
              >
                <option value="new_session">{t.newSession}</option>
                {sessionId && <option value="existing_session">{t.thisSession}</option>}
              </select>
            </>
          )}
          <div className="nx-tool-row nxs-trigger">
            {trigger.kind === 'interval' ? (
              <span className="nx-tool-muted">{triggerLabel(trigger)}</span>
            ) : (
              <select
                className="nx-select nx-focusable"
                aria-label={t.trigger}
                disabled={!!issue}
                data-testid="next-schedule-trigger"
                value={trigger.kind}
                onChange={(e) =>
                  update({
                    trigger:
                      e.target.value === 'once'
                        ? { kind: 'once', at: '' }
                        : e.target.value === 'cron'
                          ? { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' }
                          : { kind: 'manual' }
                  })
                }
              >
                <option value="manual">{t.manual}</option>
                <option value="once">{t.once}</option>
                <option value="cron">{t.cron}</option>
              </select>
            )}
            {trigger.kind === 'once' && (
              <input
                className="nx-new-input nx-focusable"
                aria-label={t.once}
                readOnly={!!issue}
                placeholder="YYYY-MM-DDTHH:mm:ssZ"
                value={trigger.at}
                onChange={(e) => update({ trigger: { ...trigger, at: e.target.value } })}
              />
            )}
            {trigger.kind === 'cron' && (
              <>
                <input
                  className="nx-new-input nx-focusable"
                  aria-label={t.cron}
                  readOnly={!!issue}
                  placeholder="0 9 * * *"
                  value={trigger.expression}
                  onChange={(e) => update({ trigger: { ...trigger, expression: e.target.value } })}
                />
                <input
                  className="nx-new-input nx-focusable"
                  aria-label={t.zone}
                  readOnly={!!issue}
                  placeholder="UTC"
                  value={trigger.timeZone}
                  onChange={(e) => update({ trigger: { ...trigger, timeZone: e.target.value } })}
                />
              </>
            )}
          </div>
          <textarea
            className="nx-new-input nx-focusable"
            aria-label={t.prompt}
            placeholder={t.prompt}
            rows={4}
            readOnly={!!issue}
            data-testid="next-schedule-prompt"
            value={draft.prompt}
            onChange={(e) => update({ prompt: e.target.value })}
            onKeyDown={(event) => {
              if (
                event.key === 'Enter' &&
                (event.ctrlKey || event.metaKey) &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault()
                if (!event.repeat) event.currentTarget.form?.requestSubmit()
              }
            }}
          />
          <button
            type="submit"
            className="nx-send nx-focusable"
            data-testid="next-schedule-save"
            disabled={busy || !!issue || noChanges || !draft.agent.agentConfigId}
          >
            {t.save}
          </button>
        </form>
      ) : (
        <>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              if (!busy) void list(query)
            }}
          >
            <input
              type="search"
              className="nx-new-input nx-focusable"
              aria-label={t.search}
              placeholder={t.search}
              data-testid="next-schedule-search"
              value={query}
              disabled={busy}
              onChange={(e) => setQuery(e.target.value)}
            />
          </form>
          {busy && !notice && (
            <span className="nx-tool-muted" role="status">
              {t.loading}
            </span>
          )}
          {!busy && page?.items.length === 0 && (
            <span className="nx-tool-muted" data-testid="next-schedule-empty">
              {t.empty}
            </span>
          )}
          {page?.items.map((item) => (
            <div key={item.scheduleId} className="nxs-row" data-testid="next-schedule-row">
              <div className="nxs-heading">
                <strong>{item.title}</strong>
                <div className="nx-tool-muted">
                  {item.enabled ? t.enabled : t.paused} · {triggerLabel(item.trigger)}
                  {item.elevatedPermissions && <span className="nxs-warning"> · {t.elevated}</span>}
                </div>
              </div>
              <div className="nx-tool-row">
                {confirm === item.scheduleId ? (
                  <>
                    <button
                      type="button"
                      className="nx-btn-stop nx-focusable"
                      data-testid="next-schedule-confirm-delete"
                      disabled={busy}
                      onClick={() => void mutate(item.scheduleId, 'delete')}
                    >
                      {t.confirm}
                    </button>
                    <button type="button" className="nx-btn-ghost nx-focusable" onClick={back}>
                      {t.cancel}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      data-testid="next-schedule-details"
                      disabled={busy}
                      onClick={() => void show(item.scheduleId)}
                    >
                      {t.details}
                    </button>
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      data-testid={item.enabled ? 'next-schedule-pause' : 'next-schedule-resume'}
                      disabled={busy}
                      onClick={() =>
                        void mutate(item.scheduleId, item.enabled ? 'pause' : 'resume')
                      }
                    >
                      {item.enabled ? t.pause : t.resume}
                    </button>
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      data-testid="next-schedule-run"
                      disabled={busy || !item.enabled}
                      onClick={() => void mutate(item.scheduleId, 'run')}
                    >
                      {t.run}
                    </button>
                    <button
                      type="button"
                      className="nx-btn-stop nx-focusable"
                      data-testid="next-schedule-delete"
                      disabled={busy}
                      onClick={() => setConfirm(item.scheduleId)}
                    >
                      {t.remove}
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
          {page && query === page.query && (page.offset > 0 || page.nextOffset !== undefined) && (
            <div className="nx-tool-row">
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                disabled={busy || page.offset === 0}
                onClick={() => void list(page.query, Math.max(0, page.offset - limit))}
              >
                {copy.prevPage}
              </button>
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                disabled={busy || page.nextOffset === undefined}
                onClick={() => void list(page.query, page.nextOffset)}
              >
                {copy.nextPage}
              </button>
            </div>
          )}
        </>
      )}
    </ToolPanel>
  )
}
