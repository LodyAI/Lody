import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { Client, Page, Row } from './client'
import type { OrganizeCandidate } from './organize-api'
import {
  asSessionDetail,
  groupSessionRows,
  statusTone,
  type SessionGroup,
  type SessionSort
} from './helpers'
import { formatRelativeTime, type Copy } from './i18n'
import { NewSession } from './NewSession'
import { ProjectPicker } from './ProjectPicker'
import { hasActiveSessionFilters, shouldIgnoreSidebarKey } from './session-filters'
import { SessionActionError, SessionActions } from './SessionActions'
import { projectSessionEdits, sessionActions, type SessionEdits } from './session-actions'
import { WorkspaceTools } from './WorkspaceTools'

// Matches apps/electron/src/main/session-windows.ts parseWindowTarget.
const WINDOW_TARGET_ID = /^[a-zA-Z0-9_-]{1,128}$/

function isValidWindowTarget(workspace: string, sessionId: string): boolean {
  return WINDOW_TARGET_ID.test(workspace) && WINDOW_TARGET_ID.test(sessionId)
}

interface SessionSidebarProps {
  client: Client | null
  copy: Copy
  searchRef: RefObject<HTMLInputElement | null>
  search: string
  archived: boolean
  unreadOnly: boolean
  sort: SessionSort
  group: SessionGroup
  statusFilter: string
  projectFilter: string | null
  listPage: Page | null
  listLoading: boolean
  listError: string | null
  onRetryList: () => void
  selectedSessionId: string | null
  selectedSessionReadOnly?: boolean
  onCreated: (sessionId: string) => void
  onManaged: (sessionId: string) => void
  onSearchChange: (value: string) => void
  onArchivedToggle: () => void
  onUnreadOnlyToggle: () => void
  onSortChange: (sort: SessionSort) => void
  onGroupChange: (group: SessionGroup) => void
  onStatusFilterChange: (status: string) => void
  onProjectFilterChange: (projectId: string | null) => void
  onLocate: (sessionId: string, turnId?: string) => void
  onSelectSession: (sessionId: string) => void
  onStepList: (direction: 'prev' | 'next') => void
  onNavigateList: (delta: -1 | 1) => void
  onOpenSelected: () => void
}

export function SessionSidebar({
  client,
  copy,
  searchRef,
  search,
  archived,
  unreadOnly,
  sort,
  group,
  statusFilter,
  projectFilter,
  listPage,
  listLoading,
  listError,
  onRetryList,
  selectedSessionId,
  selectedSessionReadOnly = false,
  onCreated,
  onManaged,
  onSearchChange,
  onArchivedToggle,
  onUnreadOnlyToggle,
  onSortChange,
  onGroupChange,
  onStatusFilterChange,
  onProjectFilterChange,
  onLocate,
  onSelectSession,
  onStepList,
  onNavigateList,
  onOpenSelected
}: SessionSidebarProps) {
  const [creatingOpen, setCreatingOpen] = useState(false)
  const [edits, setEdits] = useState<SessionEdits>(() => new Map())
  const [openingIds, setOpeningIds] = useState<ReadonlySet<string>>(() => new Set())
  const [openWindowErrorId, setOpenWindowErrorId] = useState<string | null>(null)
  const openingRef = useRef<Set<string>>(new Set())
  const openWindowEpochRef = useRef(0)
  const actions = useRef<ReturnType<typeof sessionActions> | null>(null)
  const managed = useRef(onManaged)
  useLayoutEffect(() => {
    managed.current = onManaged
  }, [onManaged])
  useLayoutEffect(() => {
    openWindowEpochRef.current += 1
    openingRef.current.clear()
    setOpeningIds(new Set())
    setOpenWindowErrorId(null)
    setEdits(new Map())
    if (!client) return
    const active = sessionActions(client.manage, setEdits, (id) => managed.current(id))
    actions.current = active
    return () => {
      openWindowEpochRef.current += 1
      active.dispose()
      actions.current = null
    }
  }, [client])
  useLayoutEffect(() => {
    setOpenWindowErrorId(null)
  }, [selectedSessionId])
  useLayoutEffect(() => {
    actions.current?.observed()
  }, [listPage])
  // Position::Tail returns the list in reverse display order; reverse for newest / title A first.
  const orderedRows: Row[] = projectSessionEdits(
    listPage ? [...listPage.items].reverse() : [],
    edits
  )
  const organizeCandidates = useMemo<OrganizeCandidate[]>(() => {
    if (!client || !listPage || listError) return []
    const seen = new Set<string>()
    const out: OrganizeCandidate[] = []
    for (const row of orderedRows) {
      const detail = asSessionDetail(row)
      if (!detail || detail.readOnly || !row.id || seen.has(row.id)) continue
      seen.add(row.id)
      out.push({ id: row.id, title: row.body || row.id })
    }
    return out
  }, [client, listError, listPage, orderedRows])
  const hasOpenWindowBridge =
    typeof window !== 'undefined' && typeof window.ipc?.invoke === 'function'
  const clearOpening = (sessionId: string, epoch: number) => {
    if (openWindowEpochRef.current !== epoch) return
    openingRef.current.delete(sessionId)
    setOpeningIds((prev) => {
      if (!prev.has(sessionId)) return prev
      const next = new Set(prev)
      next.delete(sessionId)
      return next
    })
  }
  const openInNewWindow = (sessionId: string) => {
    if (!client || !hasOpenWindowBridge || !isValidWindowTarget(client.workspaceId, sessionId)) {
      return
    }
    if (openingRef.current.has(sessionId)) return
    const epoch = openWindowEpochRef.current
    openingRef.current.add(sessionId)
    setOpeningIds((prev) => {
      const next = new Set(prev)
      next.add(sessionId)
      return next
    })
    setOpenWindowErrorId((current) => (current === sessionId ? null : current))
    try {
      void window.ipc
        .invoke('app.openWindow', {
          workspace: client.workspaceId,
          sessionId
        })
        .catch(() => {
          if (openWindowEpochRef.current !== epoch) return
          setOpenWindowErrorId(sessionId)
        })
        .finally(() => clearOpening(sessionId, epoch))
    } catch {
      setOpenWindowErrorId(sessionId)
      clearOpening(sessionId, epoch)
    }
  }
  const sections = groupSessionRows(orderedRows, group, copy)
  const hasPrev = Boolean(listPage?.after)
  const hasNext = Boolean(listPage?.before)
  const showFooter = hasPrev || hasNext
  const selectedRowReadOnly =
    selectedSessionReadOnly ||
    Boolean(
      selectedSessionId &&
      orderedRows.some((row) => row.id === selectedSessionId && asSessionDetail(row)?.readOnly)
    )

  const handleKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented) return
    const target = event.target instanceof HTMLElement ? event.target : null
    if (
      target?.closest(
        '[role="dialog"], [role="menu"], [aria-modal="true"], [data-testid="next-workspace-tool"]'
      )
    ) {
      return
    }
    const composing = Boolean(event.nativeEvent.isComposing)
    const modifier = event.metaKey || event.ctrlKey || event.altKey || event.shiftKey
    if (shouldIgnoreSidebarKey(event.key, { composing, keyCode: event.keyCode, modifier })) {
      return
    }
    if (target?.closest('.nx-new-form')) {
      if (event.key === 'Escape') {
        event.preventDefault()
        setCreatingOpen(false)
      }
      return
    }
    if (target?.closest('[data-testid="next-project-filter-picker"]')) {
      if (event.key === 'Escape' && projectFilter) {
        event.preventDefault()
        onProjectFilterChange(null)
      }
      return
    }
    const isSearch = event.target === searchRef.current
    const blocked = Boolean(
      event.target instanceof HTMLSelectElement ||
      (!isSearch &&
        target &&
        (target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target.isContentEditable))
    )
    if (
      shouldIgnoreSidebarKey(event.key, { composing, keyCode: event.keyCode, modifier, blocked })
    ) {
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      onNavigateList(1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      onNavigateList(-1)
    } else if (event.key === 'Enter' && isSearch) {
      event.preventDefault()
      onOpenSelected()
    } else if (event.key === 'Escape' && isSearch) {
      if (search) {
        event.preventDefault()
        onSearchChange('')
      } else {
        searchRef.current?.blur()
      }
    }
  }

  return (
    <aside className="nx-sidebar" onKeyDown={handleKeyDown}>
      <div className="nx-sidebar-chrome nx-drag-region">
        <span className="nx-brand">{copy.appName}</span>
        <button
          type="button"
          data-testid="next-new-session"
          className="nx-new-toggle nx-no-drag nx-focusable"
          aria-expanded={creatingOpen}
          aria-label={creatingOpen ? copy.closeNewSession : copy.newSession}
          title={creatingOpen ? copy.closeNewSession : copy.newSession}
          onClick={() => setCreatingOpen((open) => !open)}
        >
          {creatingOpen ? '×' : '+'}
        </button>
      </div>

      {creatingOpen ? (
        <NewSession
          client={client}
          copy={copy}
          onCreated={onCreated}
          onClose={() => setCreatingOpen(false)}
        />
      ) : null}

      <div className="nx-sidebar-controls nx-no-drag">
        <div className="nx-search-wrap">
          <svg
            className="nx-search-icon"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            aria-hidden="true"
          >
            <circle cx="7" cy="7" r="4.75" />
            <path d="M10.6 10.6 14 14" strokeLinecap="round" />
          </svg>
          <input
            ref={searchRef}
            data-testid="next-search"
            className="nx-search"
            type="search"
            value={search}
            placeholder={copy.searchPlaceholder}
            aria-label={copy.searchPlaceholder}
            onChange={(event) => onSearchChange(event.target.value)}
          />
          {search ? (
            <button
              type="button"
              className="nx-search-clear nx-focusable"
              aria-label={copy.clearSearch}
              onClick={() => {
                onSearchChange('')
                searchRef.current?.focus()
              }}
            >
              ×
            </button>
          ) : null}
        </div>

        <div className="nx-filter-row">
          <button
            type="button"
            data-testid="next-archived"
            className="nx-chip-toggle nx-focusable"
            aria-pressed={archived}
            onClick={onArchivedToggle}
          >
            {archived ? copy.archived : copy.activeOnly}
          </button>

          <select
            data-testid="next-sort"
            className="nx-select nx-focusable"
            aria-label={copy.sortLabel}
            value={sort}
            onChange={(event) => onSortChange(event.target.value as SessionSort)}
          >
            <option value="updated">{copy.sortUpdated}</option>
            <option value="created">{copy.sortCreated}</option>
            <option value="title">{copy.sortTitle}</option>
          </select>

          <select
            data-testid="next-group"
            className="nx-select nx-focusable"
            aria-label={copy.groupLabel}
            value={group}
            onChange={(event) => onGroupChange(event.target.value as SessionGroup)}
          >
            <option value="none">{copy.groupNone}</option>
            <option value="project">{copy.groupProject}</option>
            <option value="status">{copy.groupStatus}</option>
          </select>
        </div>

        <div className="nx-filter-row">
          <select
            className="nx-select nx-focusable"
            data-testid="next-status-filter"
            aria-label={copy.statusAll}
            disabled={archived}
            value={archived ? '' : statusFilter}
            onChange={(event) => onStatusFilterChange(event.target.value)}
          >
            <option value="">{copy.statusAll}</option>
            <option value="running">{copy.statusRunning}</option>
            <option value="waiting_permission">{copy.statusWaiting}</option>
            <option value="idle">{copy.statusIdle}</option>
            <option value="error">{copy.statusError}</option>
          </select>

          <label className="nx-check-toggle">
            <input
              type="checkbox"
              data-testid="next-unread-only"
              checked={unreadOnly}
              onChange={onUnreadOnlyToggle}
            />
            <span>{copy.send === '发送' ? '只看未读' : 'Unread only'}</span>
          </label>
        </div>

        <div className="nx-filter-row">
          {client ? (
            <ProjectPicker
              client={client}
              value={projectFilter}
              onSelect={onProjectFilterChange}
              testIdPrefix="next-project-filter"
              placeholder={copy.projectAll}
              ariaLabel={copy.projectFilterLabel}
            />
          ) : (
            <select
              className="nx-select nx-focusable"
              data-testid="next-project-filter-select"
              aria-label={copy.projectFilterLabel}
              value=""
              disabled
            >
              <option value="">{copy.projectAll}</option>
            </select>
          )}
        </div>
      </div>

      <div
        data-testid="next-list"
        className="nx-list nx-scroll nx-no-drag"
        role="listbox"
        aria-label={copy.appName}
      >
        {listError ? (
          <div className="nx-list-empty">
            {listError}
            <button type="button" className="nx-btn-ghost nx-focusable" onClick={onRetryList}>
              {copy.retry}
            </button>
          </div>
        ) : null}
        {orderedRows.length === 0 ? (
          listError ? null : showFooter ? (
            <div className="nx-list-empty">
              {listLoading
                ? copy.loadingMessages
                : copy.send === '发送'
                  ? '本页暂无可见会话，可继续翻页。'
                  : 'No visible conversations on this page. Continue paging.'}
            </div>
          ) : (
            <div className="nx-list-empty">
              {listLoading
                ? copy.loadingMessages
                : unreadOnly ||
                    hasActiveSessionFilters({
                      search,
                      archived,
                      statusFilter,
                      projectId: projectFilter
                    })
                  ? copy.noMatchingSessions
                  : copy.noSessions}
            </div>
          )
        ) : (
          sections.map((section) => (
            <div key={section.key}>
              {group !== 'none' ? <div className="nx-group-label">{section.label}</div> : null}
              {section.rows.map((row) => {
                const detail = asSessionDetail(row)
                const title = row.body.trim() || copy.untitledSession
                const isSelected = row.id === selectedSessionId
                const timeText = detail
                  ? formatRelativeTime(
                      sort === 'created' ? detail.createdAt : detail.updatedAt,
                      copy
                    )
                  : ''
                const projectText = detail?.projectName?.trim() || ''
                const edit = edits.get(row.id)
                const isReadOnly = Boolean(detail?.readOnly)
                const isOpeningWindow = openingIds.has(row.id)
                const canOpenWindow = Boolean(
                  client && hasOpenWindowBridge && isValidWindowTarget(client.workspaceId, row.id)
                )
                const rowButton = (
                  <button
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-testid="next-session"
                    data-session-id={row.id}
                    data-pinned={Boolean(detail?.isPinned)}
                    data-unread={Boolean(detail?.unread)}
                    data-readonly={isReadOnly ? 'true' : undefined}
                    className="nx-session-item nx-focusable"
                    onClick={() => onSelectSession(row.id)}
                  >
                    <div className="nx-session-top">
                      <span
                        className="nx-status-dot"
                        data-tone={statusTone(detail?.status)}
                        aria-hidden="true"
                      />
                      <span className="nx-session-title">{title}</span>
                      {isReadOnly ? (
                        <span className="nx-session-time" data-testid="next-session-readonly-badge">
                          {copy.send === '发送' ? '只读' : 'Read-only'}
                        </span>
                      ) : null}
                      {detail?.isPinned ? (
                        <svg
                          width="12"
                          height="12"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.3"
                          viewBox="0 0 16 16"
                          className="nx-pin-icon"
                          aria-hidden="true"
                        >
                          <path
                            d="M7 2h7v7l-1.5-1.5-3 3v2L3.5 6.5h2l3-3L7 2ZM6.5 9.5 2 14"
                            strokeLinejoin="round"
                          />
                        </svg>
                      ) : null}
                      {timeText ? <span className="nx-session-time">{timeText}</span> : null}
                    </div>
                    {projectText && group !== 'project' ? (
                      <div className="nx-session-meta">
                        <span className="nx-session-project">{projectText}</span>
                      </div>
                    ) : null}
                  </button>
                )
                return (
                  <div key={row.id} className="nx-session-row-wrap">
                    {isReadOnly ? (
                      rowButton
                    ) : (
                      <SessionActions
                        client={client}
                        copy={copy}
                        row={row}
                        edit={edit}
                        onAction={(command) => void actions.current?.apply(command)}
                      >
                        {rowButton}
                      </SessionActions>
                    )}
                    {canOpenWindow ? (
                      <button
                        type="button"
                        className="nx-session-open-window nx-no-drag nx-focusable"
                        data-testid="next-session-open-window"
                        data-session-id={row.id}
                        aria-label={`${copy.openInNewWindow} · ${title}`}
                        title={copy.openInNewWindow}
                        disabled={isOpeningWindow}
                        aria-busy={isOpeningWindow || undefined}
                        onClick={() => openInNewWindow(row.id)}
                      >
                        <svg
                          width="13"
                          height="13"
                          viewBox="0 0 16 16"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.4"
                          aria-hidden="true"
                        >
                          <path
                            d="M9.5 2.5h4v4M13.5 2.5 7.5 8.5M12.5 9.5v3a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h3"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      </button>
                    ) : null}
                    {openWindowErrorId === row.id ? (
                      <div
                        role="alert"
                        className="nx-action-error nx-no-drag"
                        data-testid="next-session-open-window-error"
                      >
                        <span>
                          {copy.send === '发送'
                            ? '无法在新窗口打开。'
                            : 'Could not open in a new window.'}
                        </span>
                        <button
                          type="button"
                          className="nx-btn-ghost nx-focusable"
                          aria-label={copy.dismiss}
                          onClick={() => setOpenWindowErrorId(null)}
                        >
                          ×
                        </button>
                      </div>
                    ) : null}
                    {edit?.state === 'failed' ? (
                      <SessionActionError
                        copy={copy}
                        edit={edit}
                        retry={() => void actions.current?.apply(edit.command)}
                        dismiss={() => actions.current?.dismiss(row.id)}
                      />
                    ) : null}
                  </div>
                )
              })}
            </div>
          ))
        )}
      </div>

      {showFooter ? (
        <div className="nx-sidebar-footer nx-no-drag">
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            disabled={!hasPrev || listLoading}
            data-testid="next-list-prev"
            onClick={() => onStepList('prev')}
          >
            {copy.prevPage}
          </button>
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            disabled={!hasNext || listLoading}
            data-testid="next-list-next"
            onClick={() => onStepList('next')}
          >
            {copy.nextPage}
          </button>
        </div>
      ) : null}

      <WorkspaceTools
        onLocate={onLocate}
        client={client}
        sessionId={selectedRowReadOnly ? null : selectedSessionId}
        copy={copy}
        candidates={organizeCandidates}
        onChange={() => {
          if (selectedSessionId && !selectedRowReadOnly) managed.current(selectedSessionId)
        }}
      />
    </aside>
  )
}
