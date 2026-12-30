import { useLayoutEffect, useRef, useState } from 'react'
import {
  activeRow,
  canEditRow,
  canSave,
  canWrite,
  createDailyStore,
  initialDailyState,
  localDay,
  shiftDay,
  type DailyState,
  type DailyView
} from './daily-api'
import { detectLocale } from './i18n'
import { ToolPanel, type PanelProps, type ToolNotice } from './WorkspaceTools'
import './daily.css'

const viewFor = createDailyStore()

const labels = {
  en: {
    day: 'Date',
    previous: 'Previous day',
    next: 'Next day',
    today: 'Today',
    loading: 'Loading…',
    empty: 'Nothing here yet.',
    first: 'First page',
    add: 'Add',
    save: 'Save',
    cancel: 'Cancel',
    saving: 'Saving…',
    saved: 'Saved locally.',
    append: 'Add a note',
    replace: 'Edit note',
    blank: 'Empty row',
    collapsed: 'Collapsed',
    todo: 'Make a to-do',
    done: 'Mark complete',
    reopen: 'Reopen to-do',
    none: 'Remove to-do',
    readonly: 'Read only',
    limited: 'This row is read only.',
    registration: 'Saved locally. Registration pending.',
    checking: 'Save not confirmed. Check the original change before continuing.',
    check: 'Check save',
    conflict: 'This day changed. Review your draft against the latest outline.',
    review: 'Keep my draft',
    locate: 'Find original row',
    missing: 'The original row is unavailable for editing.',
    watch: 'Live updates stopped. Refresh to reconnect.',
    load: 'Could not read this day.',
    denied: 'Access to these notes was revoked.',
    full: 'Finish another day’s draft before starting a new one.',
    length: 'Use at most 4096 UTF-8 bytes per row.',
    moved: 'The outline changed. Showing the first page.'
  },
  zh: {
    day: '日期',
    previous: '前一天',
    next: '后一天',
    today: '今天',
    loading: '正在读取…',
    empty: '当天暂无记录。',
    first: '首页',
    add: '添加',
    save: '保存',
    cancel: '取消',
    saving: '保存中…',
    saved: '已保存到本机。',
    append: '添加笔记',
    replace: '编辑笔记',
    blank: '空行',
    collapsed: '已折叠',
    todo: '设为待办',
    done: '标为完成',
    reopen: '恢复待办',
    none: '移除待办',
    readonly: '只读',
    limited: '此行仅可查看。',
    registration: '已保存到本机，待登记。',
    checking: '尚未确认保存结果，请核对原操作。',
    check: '核对保存结果',
    conflict: '当天内容已变更，请对照最新大纲检查草稿。',
    review: '保留我的草稿',
    locate: '定位原行',
    missing: '原行已不可编辑或不在当前页。',
    watch: '实时更新已中断，请刷新重连。',
    load: '无法读取当天内容。',
    denied: '已无权访问这些笔记。',
    full: '请先处理其他日期的草稿，再开始新的一天。',
    length: '每行不能超过 4096 个 UTF-8 字节。',
    moved: '大纲已变更，已返回首页。'
  }
}

function status(state: DailyState, t: (typeof labels)['en']): ToolNotice {
  const { problem, page, draft } = state
  if (problem) return { tone: problem === 'moved' ? 'warn' : 'error', text: t[problem] }
  if (state.busy && draft?.phase === 'checking') return { tone: 'ok', text: t.saving }
  if (draft?.phase === 'checking') return { tone: 'warn', text: t.checking }
  if (draft?.phase === 'conflict') return { tone: 'warn', text: t.conflict }
  if (!page) return { tone: 'ok', text: t.loading }
  if (!page.writable || !page.operationId) return { tone: 'warn', text: t.readonly }
  if (state.saved) return { tone: 'ok', text: page.registered ? t.saved : t.registration }
  return null
}

export default function DailyOutline({ client, copy, onClose }: PanelProps) {
  const t = labels[detectLocale()]
  const today = localDay()
  const [date, setDate] = useState(() => viewFor.resumeDate(client))
  const [state, setState] = useState(initialDailyState)
  const current = useRef<DailyView | null>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const composing = useRef(false)
  const { page, draft, busy } = state
  const change = draft?.change
  const selected = activeRow(state)
  const checking = draft?.phase === 'checking'
  const conflict = draft?.phase === 'conflict'
  const editable = canWrite(state)
  const canReview = change?.kind === 'append' || canEditRow(selected)
  const readonly =
    !page?.writable || !page.operationId || checking || (!draft && state.problem === 'watch')

  useLayoutEffect(() => {
    const view = viewFor(client, date, setState)
    current.current = view
    setState(initialDailyState)
    const visibility = () => view.setVisible(!document.hidden)
    document.addEventListener('visibilitychange', visibility)
    visibility()
    void view.open()
    return () => {
      document.removeEventListener('visibilitychange', visibility)
      composing.current = false
      current.current = null
      view.close()
    }
  }, [client, date])

  function selectDay(value: string) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value) && value >= '0001-01-01' && value <= '9999-12-31') {
      setDate(value)
    }
  }

  function submit() {
    if (!composing.current && canSave(state)) void current.current?.save()
  }

  return (
    <ToolPanel
      tool="daily"
      onClose={onClose}
      notice={status(state, t)}
      refresh={busy || state.problem === 'denied' ? null : () => void current.current?.refresh()}
    >
      <div className="nx-tool-row nxd-date">
        <button
          type="button"
          className="nx-btn-ghost nx-focusable"
          data-testid="next-daily-previous-day"
          aria-label={t.previous}
          onClick={() => selectDay(shiftDay(date, -1))}
        >
          ‹
        </button>
        <input
          type="date"
          className="nx-new-input nx-focusable"
          aria-label={t.day}
          data-testid="next-daily-date"
          value={date}
          min="0001-01-01"
          max="9999-12-31"
          onChange={(event) => selectDay(event.target.value)}
        />
        <button
          type="button"
          className="nx-btn-ghost nx-focusable"
          data-testid="next-daily-next-day"
          aria-label={t.next}
          onClick={() => selectDay(shiftDay(date, 1))}
        >
          ›
        </button>
        {today !== date && (
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            onClick={() => setDate(today)}
          >
            {t.today}
          </button>
        )}
      </div>

      {page && (
        <div
          data-testid="next-daily-outline"
          className="nxd-outline nx-scroll"
          data-date={date}
          data-state={draft?.phase ?? (state.saved ? 'saved' : 'ready')}
          data-registered={page.registered}
          aria-busy={!!busy}
        >
          {!page.items.length && (
            <div className="nx-tool-muted" data-testid="next-daily-empty">
              {t.empty}
            </div>
          )}
          {page.items.map((row) => {
            const mutable = canEditRow(row)
            const blocked = !mutable || !editable || !!draft
            const selectedRow = selected?.anchor === row.anchor
            const target =
              selectedRow && change?.kind === 'setTodo' && checking && busy
                ? change.state
                : row.todo
            const todo = target === 'none' ? null : target
            return (
              <div
                key={row.anchor}
                className="nxd-row"
                data-testid="next-daily-row"
                data-active={selectedRow}
                data-todo={todo || 'none'}
                style={{ paddingInlineStart: `${Math.min(row.depth, 8) * 1.1}rem` }}
              >
                <span className="nxd-marker" title={row.collapsed ? t.collapsed : undefined}>
                  {row.hasChildren ? (row.collapsed ? '▸' : '▾') : '•'}
                </span>
                {todo && (
                  <input
                    type="checkbox"
                    className="nx-focusable"
                    data-testid="next-daily-toggle"
                    aria-label={todo === 'done' ? t.reopen : t.done}
                    checked={todo === 'done'}
                    disabled={blocked}
                    onChange={(event) => {
                      void current.current?.todo(row.anchor, event.target.checked ? 'done' : 'todo')
                    }}
                  />
                )}
                {mutable ? (
                  <button
                    type="button"
                    className="nxd-text nx-focusable"
                    disabled={blocked}
                    data-testid="next-daily-edit"
                    onClick={() => {
                      current.current?.edit(row.anchor)
                      input.current?.focus()
                    }}
                  >
                    {row.text || t.blank}
                  </button>
                ) : (
                  <span className="nxd-text" title={t.limited}>
                    {row.text || t.blank}
                    {row.truncated && '…'}
                  </span>
                )}
                {mutable && (
                  <button
                    type="button"
                    className="nxd-todo nx-focusable"
                    data-testid={todo ? 'next-daily-untodo' : 'next-daily-todo'}
                    aria-label={todo ? t.none : t.todo}
                    title={todo ? t.none : t.todo}
                    disabled={blocked}
                    onClick={() => void current.current?.todo(row.anchor, todo ? 'none' : 'todo')}
                  >
                    {todo ? '×' : '☐'}
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}

      {page && (page.next || state.hasPrevious) && (
        <div className="nx-tool-row">
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            data-testid="next-daily-first"
            disabled={!state.hasPrevious || !!busy || !!draft}
            onClick={() => void current.current?.first()}
          >
            {t.first}
          </button>
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            data-testid="next-daily-previous"
            disabled={!state.hasPrevious || !!busy || !!draft}
            onClick={() => void current.current?.previous()}
          >
            {copy.prevPage}
          </button>
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            data-testid="next-daily-next"
            disabled={!page.next || !!busy || !!draft}
            onClick={() => void current.current?.next()}
          >
            {copy.nextPage}
          </button>
        </div>
      )}

      {(page || draft) && (
        <form
          className="nxd-compose"
          onSubmit={(event) => {
            event.preventDefault()
            submit()
          }}
        >
          {change?.kind === 'setTodo' ? (
            <span className="nx-tool-muted">{t[change.state]}</span>
          ) : (
            <textarea
              ref={input}
              key={date}
              className="nx-new-input nx-focusable"
              rows={2}
              placeholder={t.append}
              aria-label={change?.kind === 'replace' ? t.replace : t.append}
              data-testid="next-daily-input"
              readOnly={readonly}
              value={change?.text ?? ''}
              onChange={(event) => current.current?.text(event.target.value)}
              onCompositionStart={() => {
                composing.current = true
              }}
              onCompositionEnd={() => {
                composing.current = false
              }}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing &&
                  !composing.current
                ) {
                  event.preventDefault()
                  if (!event.repeat) submit()
                }
              }}
            />
          )}
          <div className="nx-tool-row">
            {checking ? (
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                data-testid="next-daily-check"
                disabled={!!busy}
                onClick={() => void current.current?.refresh()}
              >
                {t.check}
              </button>
            ) : (
              <>
                {draft && (
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    data-testid="next-daily-cancel"
                    onClick={() => current.current?.cancel()}
                  >
                    {t.cancel}
                  </button>
                )}
                {conflict &&
                  (canReview ? (
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      data-testid="next-daily-rebase"
                      disabled={!editable}
                      onClick={() => current.current?.rebase()}
                    >
                      {t.review}
                    </button>
                  ) : !selected && page && state.problem !== 'moved' ? (
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      data-testid="next-daily-locate"
                      disabled={!!busy}
                      onClick={() => void current.current?.locate()}
                    >
                      {t.locate}
                    </button>
                  ) : (
                    <span className="nx-tool-muted">{t.missing}</span>
                  ))}
                <button
                  type="submit"
                  className="nx-send nx-focusable"
                  data-testid="next-daily-save"
                  disabled={!canSave(state)}
                >
                  {change && change.kind !== 'append' ? t.save : t.add}
                </button>
              </>
            )}
          </div>
        </form>
      )}
    </ToolPanel>
  )
}
