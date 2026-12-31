import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode
} from 'react'
import { clearAutoReadSuppression, suppressAutoRead } from './auto-read'
import type { Client, Row } from './client'
import { getCopy, type Copy } from './i18n'
import {
  shouldClearMarkUnreadSuppression,
  validSessionTitle,
  type SessionAction,
  type SessionEdit
} from './session-actions'
import './session-actions.css'

function labels(copy: Copy) {
  const zh = copy === getCopy('zh')
  return {
    actions: zh ? '会话操作' : 'Session actions',
    rename: zh ? '重命名' : 'Rename',
    save: zh ? '保存' : 'Save',
    cancel: zh ? '取消' : 'Cancel',
    archived: zh ? '归档' : 'Archive',
    restore: zh ? '取消归档' : 'Unarchive',
    pin: zh ? '置顶' : 'Pin',
    unpin: zh ? '取消置顶' : 'Unpin',
    markRead: zh ? '标为已读' : 'Mark as read',
    markUnread: zh ? '标为未读' : 'Mark as unread',
    markUnreadNoTimestamp: zh
      ? '该会话暂无可用活动时间戳，无法标为未读。'
      : 'This conversation has no activity timestamp to mark unread.',
    invalidTitle: zh ? '请输入 1–200 字符，最多 256 字节' : 'Use 1–200 characters, up to 256 bytes',
    busy: zh ? '会话正忙，请稍后重试' : 'Session is busy. Try again later.',
    failed: zh ? '未能更新会话' : 'Could not update session'
  }
}

export function SessionActionError({
  copy,
  edit,
  retry,
  dismiss
}: {
  copy: Copy
  edit: SessionEdit
  retry: () => void
  dismiss: () => void
}) {
  const t = labels(copy)
  return (
    <div
      role="alert"
      className="nx-action-error nx-no-drag"
      data-testid="next-session-action-error"
    >
      <span>
        {edit.command.action === 'markUnread' && edit.reason === 'invalidRequest'
          ? t.markUnreadNoTimestamp
          : edit.reason === 'busy'
            ? t.busy
            : t.failed}
      </span>
      <button
        type="button"
        className="nx-btn-ghost nx-focusable"
        onClick={retry}
        data-testid="next-session-action-retry"
      >
        {copy.retry}
      </button>
      <button
        type="button"
        className="nx-btn-ghost nx-focusable"
        aria-label={copy.dismiss}
        onClick={dismiss}
      >
        ×
      </button>
    </div>
  )
}

type Panel = { kind: 'menu' | 'rename'; right: number; top?: number; bottom?: number }

export function SessionActions({
  client,
  copy,
  row,
  edit,
  onAction,
  children
}: {
  client: Client | null
  copy: Copy
  row: Row
  edit?: SessionEdit
  onAction: (command: SessionAction) => void
  children: ReactNode
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [panel, setPanel] = useState<Panel | null>(null)
  const [title, setTitle] = useState('')
  const detail = row.detail?.kind === 'session' ? row.detail : null
  const disabled = !client || !detail || edit?.state === 'pending'
  const t = labels(copy)

  useLayoutEffect(() => {
    setPanel(null)
    setTitle('')
  }, [client])

  useEffect(() => {
    if (edit && shouldClearMarkUnreadSuppression(edit)) {
      clearAutoReadSuppression(client, edit.command.sessionId)
    }
  }, [client, edit])

  useLayoutEffect(() => {
    if (!panel) return
    if (panel.kind === 'menu') {
      menu.current?.querySelector('button')?.focus({ preventScroll: true })
    } else {
      input.current?.focus({ preventScroll: true })
      input.current?.select()
    }
    const close = () => setPanel(null)
    window.addEventListener('resize', close)
    const list = trigger.current?.closest('.nx-list')
    list?.addEventListener('scroll', close)
    return () => {
      window.removeEventListener('resize', close)
      list?.removeEventListener('scroll', close)
    }
  }, [panel])

  const open = (kind: Panel['kind']) => {
    if (disabled || !trigger.current) return
    const box = trigger.current.getBoundingClientRect()
    const edge =
      box.bottom + 176 < window.innerHeight
        ? { top: box.bottom }
        : { bottom: window.innerHeight - box.top }
    setPanel({ kind, right: window.innerWidth - box.right, ...edge })
    if (kind === 'rename') {
      setTitle(
        edit?.state === 'failed' && edit.command.action === 'rename' ? edit.command.title : row.body
      )
    }
  }
  const close = () => {
    setPanel(null)
    trigger.current?.focus({ preventScroll: true })
  }
  const submit = (command: SessionAction) => {
    close()
    if (command.action === 'markUnread') {
      suppressAutoRead(client, command.sessionId)
    } else if (command.action === 'markRead') {
      clearAutoReadSuppression(client, command.sessionId)
    }
    onAction(command)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if ((event.shiftKey && event.key === 'F10') || event.key === 'ContextMenu') {
      event.preventDefault()
      open('menu')
      return
    }
    if (!panel) return
    event.stopPropagation()
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      close()
    } else if (
      panel.kind === 'menu' &&
      ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)
    ) {
      event.preventDefault()
      const buttons = Array.from(
        menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []
      )
      const i = buttons.findIndex((button) => button === document.activeElement)
      const offset = event.key === 'ArrowDown' ? 1 : -1
      const next =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? buttons.length - 1
            : (i + offset + buttons.length) % buttons.length
      buttons[next]?.focus({ preventScroll: true })
    }
  }
  const archived = Boolean(detail?.archived)
  const pinned = Boolean(detail?.isPinned)
  const unread = Boolean(detail?.unread)
  const valid = validSessionTitle(title)
  const sessionId = row.id
  const canArchive =
    !detail?.activeTurnId && ['idle', 'error', 'archived'].includes(detail?.status ?? '')
  return (
    <div
      className="nx-action-row"
      onKeyDown={handleKeyDown}
      onContextMenu={(event) => {
        if (event.target instanceof HTMLInputElement) return
        event.preventDefault()
        open('menu')
      }}
    >
      {children}
      <div
        className="nx-session-actions"
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setPanel(null)
        }}
      >
        <button
          ref={trigger}
          className="nx-session-more nx-focusable"
          type="button"
          data-testid="next-session-actions"
          data-session-id={sessionId}
          aria-label={t.actions + ' · ' + row.body}
          title={t.actions}
          aria-haspopup="menu"
          aria-expanded={Boolean(panel)}
          disabled={disabled}
          onClick={() => (panel ? close() : open('menu'))}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
            <circle cx="3" cy="8" r="1.25" />
            <circle cx="8" cy="8" r="1.25" />
            <circle cx="13" cy="8" r="1.25" />
          </svg>
        </button>
        {panel && !disabled ? (
          <div
            className="nx-action-panel"
            style={{ right: panel.right, top: panel.top, bottom: panel.bottom }}
          >
            {panel.kind === 'menu' ? (
              <div ref={menu} role="menu" aria-label={t.actions} className="nx-action-menu">
                <button
                  type="button"
                  role="menuitem"
                  data-testid="next-session-rename"
                  onClick={() => open('rename')}
                >
                  {t.rename}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid={pinned ? 'next-session-unpin' : 'next-session-pin'}
                  onClick={() => submit({ sessionId, action: 'pin', pinned: !pinned })}
                >
                  {pinned ? t.unpin : t.pin}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid={unread ? 'next-session-mark-read' : 'next-session-mark-unread'}
                  onClick={() =>
                    submit(
                      unread
                        ? { sessionId, action: 'markRead' }
                        : { sessionId, action: 'markUnread' }
                    )
                  }
                >
                  {unread ? t.markRead : t.markUnread}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid={archived ? 'next-session-restore' : 'next-session-archive'}
                  disabled={!canArchive}
                  title={!canArchive ? t.busy : undefined}
                  onClick={() => submit({ sessionId, action: 'archive', archived: !archived })}
                >
                  {archived ? t.restore : t.archived}
                </button>
              </div>
            ) : (
              <form
                className="nx-rename-form"
                onSubmit={(event) => {
                  event.preventDefault()
                  if (valid) submit({ sessionId, action: 'rename', title: title.trim() })
                }}
              >
                <input
                  className="nx-new-input"
                  ref={input}
                  data-testid="next-session-rename-input"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  aria-label={t.rename}
                  aria-invalid={!valid}
                />
                {!valid ? <span className="nx-new-error">{t.invalidTitle}</span> : null}
                <div className="nx-new-actions">
                  <button type="button" className="nx-btn-ghost nx-focusable" onClick={close}>
                    {t.cancel}
                  </button>
                  <button
                    type="submit"
                    className="nx-send nx-new-submit nx-focusable"
                    data-testid="next-session-rename-save"
                    disabled={!valid}
                  >
                    {t.save}
                  </button>
                </div>
              </form>
            )}
          </div>
        ) : null}
      </div>
    </div>
  )
}
