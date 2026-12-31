import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  connect,
  createTransport,
  type Client,
  type Page,
  type Query,
  type Row,
  type Transport
} from './client'
import {
  ConversationPane,
  type ConnectionState,
  type ExpandedBodyState,
  type JumpTargetState,
  type PendingSendState
} from './ConversationPane'
import {
  MAX_EXPANDED_BODY_BYTES,
  createInputId,
  errorMessage,
  flattenHistoryPages,
  isAcceptedReceipt,
  canMutateSession,
  utf8ByteLength,
  type SessionGroup,
  type SessionSort
} from './helpers'
import { detectLocale, getCopy } from './i18n'
import { useLocalePreference } from './useSettings'
import { SessionSidebar } from './SessionSidebar'
import { useDraft } from './useDraft'
import { useWindowBadge } from './useWindowBadge'
import { subscribeSessionTarget } from './session-target'
import { shouldAutoReconnect, type DisconnectReason } from './connection-status'
import { subscribeWindowVisibility } from './window-visibility'
import {
  clearAutoReadSuppression,
  createAutoReadController,
  isAutoReadSuppressed,
  resolveSeenTail,
  setCurrentAutoReadTail,
  type AutoReadController,
  type AutoReadCursor,
  type TailVisibilityState
} from './auto-read'
import {
  GLOBAL_SEARCH_MODAL_SELECTOR,
  buildSessionsQuery,
  hasActiveSessionFilters,
  isGlobalSearchTargetBlocked,
  resetFiltersForNewSession,
  resolveGlobalSearchShortcut
} from './session-filters'
import { isPermissionError, type ComposeMode } from './send-mode'
import type { AttachmentSubmitPayload } from './Attachments'
import {
  addQuote,
  omitRecordKey,
  removeQuote,
  restoreSessionContent,
  sanitizeQuotesForWire,
  setSessionContent,
  validateQuotes,
  type Quote,
  type QuoteValidationError
} from './quotes'
import {
  applyListPageError,
  applyListPageStep,
  clearHistoryCursorsOnError,
  hasPartialCoverage,
  readHistoryStep
} from './paging-state'
import {
  MAX_REWRITE_ID_BYTES,
  MAX_REWRITE_SESSION_ID_BYTES,
  formatRewriteError,
  formatRewriteValidationError,
  parseRewriteErrorCode,
  rewriteApi,
  shouldDemoteRewriteToUnknown,
  validRewriteId,
  validateRewriteSubmit,
  type PendingEditState
} from './rewrite-api'
import { formatTerminateError, terminateApi, type TerminatePromptState } from './terminate-api'

const LIST_PAGE_ROWS = 40
const HISTORY_PAGE_ROWS = 24
const MAX_HISTORY_WINDOW_PAGES = 3

function buildHistoryQuery(workspaceId: string, sessionId: string): Query {
  return {
    kind: 'history',
    workspaceId,
    sessionId,
    projection: 'messages'
  }
}

// Match the existing Electron app.openWindow target in file and dev builds.
// An auxiliary window may open a conversation outside the first list page.
function windowSession(workspace: string): string | null {
  const path = location.hash.startsWith('#/')
    ? location.hash.slice(1).split('?')[0]
    : location.pathname
  const match = path?.match(/^\/([^/]+)\/sessions\/([^/]+)$/)
  if (!match) return null
  try {
    const ws = decodeURIComponent(match[1] ?? '')
    const session = decodeURIComponent(match[2] ?? '')
    return (ws === workspace || ws === 'local') && session ? session : null
  } catch {
    return null
  }
}

export function App() {
  const locale = useLocalePreference()
  const copy = useMemo(() => getCopy(locale), [locale])

  const clientRef = useRef<Client | null>(null)
  const mountedRef = useRef(true)
  const listUnsubRef = useRef<(() => void) | null>(null)
  const headerUnsubRef = useRef<(() => void) | null>(null)
  const historyUnsubRef = useRef<(() => void) | null>(null)
  const listEpochRef = useRef(0)
  const historyPageEpochRef = useRef(0)
  const jumpTokenRef = useRef(0)
  const bodyEpochRef = useRef(0)
  const historySessionRef = useRef<string | null>(null)
  const listLoadingRef = useRef(false)
  const historyLoadingRef = useRef(false)
  const historyPagesRef = useRef<Page[]>([])
  const searchRef = useRef<HTMLInputElement | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)

  const [connectionState, setConnectionState] = useState<ConnectionState>('connecting')
  const [disconnectReason, setDisconnectReason] = useState<DisconnectReason | null>(null)
  const [connectionError, setConnectionError] = useState<string | null>(null)
  const previousOwner = useRef<string | null>(null)
  const [workspaceId, setWorkspaceId] = useState<string | null>(null)
  const reconnectRef = useRef<(() => boolean) | null>(null)
  const attempts = useRef(0)
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const revokedRef = useRef(false)

  const [search, setSearch] = useState('')
  const [archived, setArchived] = useState(false)
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [sort, setSort] = useState<SessionSort>('updated')
  const [group, setGroup] = useState<SessionGroup>('none')
  const [statusFilter, setStatusFilter] = useState('')
  const [projectFilter, setProjectFilter] = useState<string | null>(null)
  const [listPage, setListPage] = useState<Page | null>(null)
  const [listLoading, setListLoading] = useState(false)
  const [listError, setListError] = useState<string | null>(null)
  const [listDetached, setListDetached] = useState(false)
  const [listWatchSeq, setListWatchSeq] = useState(0)

  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null)
  const [sessionHeader, setSessionHeader] = useState<Row | null>(null)
  const sessionHeaderRef = useRef<Row | null>(null)
  sessionHeaderRef.current = sessionHeader
  // Bumped only by explicit user selection, never by cold-start default selection.
  const userSelectEpochRef = useRef(0)
  const [historyPages, setHistoryPages] = useState<Page[]>([])
  historyPagesRef.current = historyPages
  const [historyDetached, setHistoryDetached] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [jumpLoading, setJumpLoading] = useState(false)
  const [jumpError, setJumpError] = useState<string | null>(null)
  const [jumpTarget, setJumpTarget] = useState<JumpTargetState | null>(null)
  const [scrollRevision, setScrollRevision] = useState(0)
  const [stopping, setStopping] = useState(false)

  const [draftsBySession, setDraftsBySession] = useState<Record<string, string>>({})
  const [quotesBySession, setQuotesBySession] = useState<Record<string, Quote[]>>({})
  const quotesBySessionRef = useRef<Record<string, Quote[]>>({})
  const [quoteErrorBySession, setQuoteErrorBySession] = useState<Record<string, string>>({})

  const updateQuotesBySession = useCallback(
    (updater: (prev: Record<string, Quote[]>) => Record<string, Quote[]>) => {
      const next = updater(quotesBySessionRef.current)
      if (next === quotesBySessionRef.current) return
      quotesBySessionRef.current = next
      setQuotesBySession(next)
    },
    []
  )
  const [pendingBySession, setPendingBySession] = useState<Record<string, PendingSendState>>({})
  const pendingBySessionRef = useRef<Record<string, PendingSendState>>({})
  pendingBySessionRef.current = pendingBySession
  const [pendingEditBySession, setPendingEditBySession] = useState<
    Record<string, PendingEditState>
  >({})
  const pendingEditBySessionRef = useRef<Record<string, PendingEditState>>({})
  pendingEditBySessionRef.current = pendingEditBySession
  const [failureAckBySession, setFailureAckBySession] = useState<
    Record<string, { id: string; state: 'pending' | 'acked' | 'failed'; error?: string }>
  >({})
  const failureAckBySessionRef = useRef<
    Record<string, { id: string; state: 'pending' | 'acked' | 'failed'; error?: string }>
  >({})
  failureAckBySessionRef.current = failureAckBySession
  const [terminatePrompt, setTerminatePrompt] = useState<TerminatePromptState | null>(null)
  const terminatePromptRef = useRef<TerminatePromptState | null>(null)
  terminatePromptRef.current = terminatePrompt
  const terminateGenRef = useRef(0)
  const [clearedAttachmentInput, setClearedAttachmentInput] = useState<{
    sessionId: string
    inputId: string
    token: number
  } | null>(null)
  const clearedAttachmentTokenRef = useRef(0)
  const [expandedBodies, setExpandedBodies] = useState<Record<string, ExpandedBodyState>>({})
  const expandedBodiesRef = useRef<Record<string, ExpandedBodyState>>({})
  expandedBodiesRef.current = expandedBodies
  const autoReadRef = useRef<AutoReadController | null>(null)
  const autoReadClientRef = useRef<Client | null>(null)
  const autoReadCursorRef = useRef<AutoReadCursor | null>(null)
  const tailVisibleRef = useRef<TailVisibilityState | null>(null)
  const [tailVisibleTick, setTailVisibleTick] = useState(0)
  const [windowVisible, setWindowVisible] = useState(false)
  const [focusTick, setFocusTick] = useState(0)

  const orderedSessionRows = useMemo(
    () => (listPage ? [...listPage.items].reverse() : []),
    [listPage]
  )
  const selectedSession = sessionHeader?.id === selectedSessionId ? sessionHeader : null
  const canMutateSelected = canMutateSession(selectedSessionId, sessionHeader)
  const canMutate = useCallback(
    (sid: string | null) =>
      canMutateSession(historySessionRef.current, sessionHeaderRef.current, sid),
    []
  )
  const canReadBody = useCallback((sid: string | null) => {
    const header = sessionHeaderRef.current
    return Boolean(
      sid &&
      historySessionRef.current === sid &&
      header &&
      header.id === sid &&
      header.detail?.kind === 'session'
    )
  }, [])
  const selectedSessionToolsBlocked = Boolean(selectedSessionId && !canMutateSelected)

  const activeDraft = selectedSessionId ? (draftsBySession[selectedSessionId] ?? '') : ''
  const activeQuotes = selectedSessionId ? (quotesBySession[selectedSessionId] ?? []) : []
  const activeQuoteError = selectedSessionId
    ? (quoteErrorBySession[selectedSessionId] ?? null)
    : null
  const activePending = selectedSessionId ? (pendingBySession[selectedSessionId] ?? null) : null
  const activePendingEdit = selectedSessionId
    ? (pendingEditBySession[selectedSessionId] ?? null)
    : null
  useEffect(() => {
    terminateGenRef.current += 1
    terminatePromptRef.current = null
    setTerminatePrompt(null)
  }, [selectedSessionId])

  const activeFailureAck = selectedSessionId
    ? (failureAckBySession[selectedSessionId] ?? null)
    : null
  const { error: draftError, clearSent } = useDraft({
    client: clientRef.current,
    sessionId: canMutateSelected ? selectedSession!.id : null,
    pending: activePending?.phase === 'sending' || activePending?.phase === 'unknown',
    value: activeDraft,
    setValue(sid, body) {
      setDraftsBySession((prev) => restoreSessionContent(prev, sid, body))
    },
    onStored(sid, body) {
      setDraftsBySession((prev) => (prev[sid] === body ? omitRecordKey(prev, sid) : prev))
    }
  })
  const messages = useMemo(() => flattenHistoryPages(historyPages), [historyPages])
  const hasOlder = Boolean(historyPages[0]?.before)
  const hasNewer = Boolean(historyPages[historyPages.length - 1]?.after)
  const isPartialCoverage = hasPartialCoverage(historyPages)

  const pruneExpandedBodies = useCallback((pages: readonly Page[]) => {
    const prev = expandedBodiesRef.current
    if (Object.keys(prev).length === 0) return
    const liveVersions = new Map<string, number>()
    for (const page of pages) {
      for (const item of page.items) {
        liveVersions.set(item.id, item.version)
      }
    }
    let changed = false
    const next: Record<string, ExpandedBodyState> = {}
    for (const [id, entry] of Object.entries(prev)) {
      if (liveVersions.get(id) === entry.version) {
        next[id] = entry
      } else {
        changed = true
      }
    }
    if (changed) {
      expandedBodiesRef.current = next
      setExpandedBodies(next)
    }
  }, [])

  const clearExpandedBodies = useCallback(() => {
    bodyEpochRef.current += 1
    if (Object.keys(expandedBodiesRef.current).length === 0) return
    expandedBodiesRef.current = {}
    setExpandedBodies({})
  }, [])

  const stopListWatch = useCallback(() => {
    const unsub = listUnsubRef.current
    listUnsubRef.current = null
    if (unsub) unsub()
  }, [])

  const stopHeaderWatch = useCallback(() => {
    const unsub = headerUnsubRef.current
    headerUnsubRef.current = null
    if (unsub) unsub()
  }, [])

  const stopHistoryWatch = useCallback(() => {
    const unsub = historyUnsubRef.current
    historyUnsubRef.current = null
    if (unsub) unsub()
  }, [])

  // The header (in particular Stop's target) must stay current while the
  // session is off screen, filtered out, or in a separate deep-linked window.
  useEffect(() => {
    const client = clientRef.current
    if (!client || connectionState !== 'connected' || !selectedSessionId) {
      stopHeaderWatch()
      return
    }
    stopHeaderWatch()
    let active = true
    let unsub: (() => void) | undefined
    const stop = () => {
      if (!active) return
      active = false
      if (headerUnsubRef.current === stop) headerUnsubRef.current = null
      unsub?.()
    }
    headerUnsubRef.current = stop
    const isCurrent = () => active && mountedRef.current && clientRef.current === client
    unsub = client.watch(
      { kind: 'session', workspaceId: client.workspaceId, sessionId: selectedSessionId },
      1,
      (page) => {
        if (!isCurrent()) return
        const next = page.items[0] ?? null
        sessionHeaderRef.current = next
        setSessionHeader(next)
      },
      (error) => {
        if (!isCurrent()) return
        stop()
        // A terminal header failure ends its lease. Drop the selection
        // so clicking the same row can open a fresh pair of observations.
        historyPageEpochRef.current += 1
        historySessionRef.current = null
        historyLoadingRef.current = false
        setHistoryLoading(false)
        setHistoryDetached(false)
        setJumpLoading(false)
        setJumpError(null)
        setJumpTarget(null)
        setStopping(false)
        stopHistoryWatch()
        clearExpandedBodies()
        setSelectedSessionId(null)
        sessionHeaderRef.current = null
        setSessionHeader(null)
        historyPagesRef.current = []
        setHistoryPages([])
        setHistoryError(errorMessage(error))
      }
    )
    if (!active) unsub?.()
    return stop
  }, [clearExpandedBodies, connectionState, selectedSessionId, stopHeaderWatch, stopHistoryWatch])

  // Read translations at failure time. A language change must keep the window’s SDK transport alive.
  useEffect(() => {
    mountedRef.current = true
    let activeClient: Client | null = null
    let transport: Transport | null = null
    let unwatch: (() => void) | undefined
    let opening: AbortController | null = null
    let cancelled = false

    const onDisconnect = (reason: 'lost' | 'revoked') => {
      if (cancelled || !mountedRef.current) return
      if (clientRef.current !== activeClient) return
      listEpochRef.current += 1
      historyPageEpochRef.current += 1
      bodyEpochRef.current += 1
      stopListWatch()
      stopHeaderWatch()
      stopHistoryWatch()
      autoReadRef.current?.dispose()
      autoReadRef.current = null
      autoReadClientRef.current = null
      tailVisibleRef.current = null
      clientRef.current = null
      activeClient = null
      setListDetached(false)
      setHistoryDetached(false)
      setListPage(null)
      historySessionRef.current = null
      sessionHeaderRef.current = null
      setSessionHeader(null)
      historyPagesRef.current = []
      setHistoryPages([])
      setExpandedBodies({})
      const copy = getCopy(detectLocale())
      setConnectionError(copy.disconnected)
      setListLoading(false)
      setHistoryLoading(false)
      setJumpLoading(false)
      setJumpError(null)
      setJumpTarget(null)
      setStopping(false)
      listLoadingRef.current = false
      historyLoadingRef.current = false
      expandedBodiesRef.current = {}
      if (reason === 'revoked') {
        autoReadCursorRef.current = null
        revokedRef.current = true
        clearTimeout(reconnectTimer.current)
        reconnectTimer.current = undefined
        previousOwner.current = null
        pendingBySessionRef.current = {}
        pendingEditBySessionRef.current = {}
        failureAckBySessionRef.current = {}
        updateQuotesBySession(() => ({}))
        terminateGenRef.current += 1
        terminatePromptRef.current = null
        setWorkspaceId(null)
        setSelectedSessionId(null)
        setSearch('')
        setArchived(false)
        setUnreadOnly(false)
        setSort('updated')
        setGroup('none')
        setStatusFilter('')
        setClearedAttachmentInput(null)
        setProjectFilter(null)
        setListError(null)
        setHistoryError(null)
        setDraftsBySession({})
        setQuoteErrorBySession({})
        setPendingBySession({})
        setPendingEditBySession({})
        setFailureAckBySession({})
        setTerminatePrompt(null)
        return
      }
      // Clear in-flight flags and preserve drafts/quotes so user can re-verify or start a new input after reconnecting.
      terminateGenRef.current += 1
      terminatePromptRef.current = null
      setTerminatePrompt(null)
      setFailureAckBySession((prev) => {
        let changed = false
        const next: Record<
          string,
          { id: string; state: 'pending' | 'acked' | 'failed'; error?: string }
        > = {}
        for (const [sid, entry] of Object.entries(prev)) {
          if (entry.state === 'pending') {
            changed = true
          } else {
            next[sid] = entry
          }
        }
        return changed ? next : prev
      })
      setPendingEditBySession((prev) => {
        let changed = false
        const next: Record<string, PendingEditState> = {}
        for (const [sid, entry] of Object.entries(prev)) {
          if (entry.phase === 'sending') {
            changed = true
            next[sid] = {
              ...entry,
              phase: 'unknown',
              checking: false,
              error: formatRewriteError('unconfirmed', copy.send === '发送')
            }
          } else if (entry.checking) {
            changed = true
            next[sid] = { ...entry, checking: false }
          } else {
            next[sid] = entry
          }
        }
        return changed ? next : prev
      })
      const disconnectedDrafts: Array<[string, string]> = Object.entries(
        pendingBySessionRef.current
      )
        .filter(([, entry]) => entry.phase === 'sending' && Boolean(entry.text))
        .map(([sid, entry]) => [sid, entry.text])
      const disconnectedQuotes: Array<[string, Quote[]]> = Object.entries(
        pendingBySessionRef.current
      )
        .filter(([, entry]) => entry.phase === 'sending' && Boolean(entry.quotes?.length))
        .map(([sid, entry]) => [sid, entry.quotes!])
      setPendingBySession((prev) => {
        let changed = false
        const next: Record<string, PendingSendState> = {}
        for (const [sid, entry] of Object.entries(prev)) {
          if (entry.phase === 'sending') {
            changed = true
            next[sid] = {
              ...entry,
              phase: 'unknown',
              checking: false,
              error: copy.sendUnknown
            }
          } else if (entry.checking) {
            changed = true
            next[sid] = { ...entry, checking: false }
          } else {
            next[sid] = entry
          }
        }
        return changed ? next : prev
      })
      if (disconnectedDrafts.length > 0) {
        setDraftsBySession((prev) => {
          let changed = false
          const next = { ...prev }
          for (const [sid, text] of disconnectedDrafts) {
            if (!next[sid] && text) {
              next[sid] = text
              changed = true
            }
          }
          return changed ? next : prev
        })
      }
      if (disconnectedQuotes.length > 0) {
        updateQuotesBySession((prev) => {
          let changed = false
          const next = { ...prev }
          for (const [sid, q] of disconnectedQuotes) {
            if (!next[sid]?.length && q.length > 0) {
              next[sid] = q
              changed = true
            }
          }
          return changed ? next : prev
        })
      }
    }

    async function open(controller: AbortController) {
      let generation: number | null = null
      try {
        if (!transport) {
          const next = await createTransport()
          if (cancelled) {
            next.dispose()
            return
          }
          transport = next
          unwatch = next.watch((snapshot) => {
            if (!cancelled && snapshot.generation !== 0) {
              setConnectionState(snapshot.phase)
              setDisconnectReason(snapshot.phase === 'disconnected' ? snapshot.reason : null)
            }
          })
        }
        const current = transport
        generation = current.reconnect()
        if (generation === null) throw new Error('closed')
        const nextClient = await connect(onDisconnect, {
          generation,
          isCurrent: current.isCurrent,
          disconnect: current.disconnect,
          signal: controller.signal
        })
        if (cancelled || !current.connected(generation)) {
          nextClient.dispose()
          return
        }
        revokedRef.current = false
        attempts.current = 0
        activeClient = nextClient
        clientRef.current = nextClient
        const owner = JSON.stringify([
          nextClient.workspaceId,
          nextClient.machineId,
          nextClient.userId
        ])
        if (previousOwner.current !== owner) {
          previousOwner.current = owner
          pendingBySessionRef.current = {}
          updateQuotesBySession(() => ({}))
          pendingEditBySessionRef.current = {}
          failureAckBySessionRef.current = {}
          terminateGenRef.current += 1
          terminatePromptRef.current = null
          const nextSelectedId = windowSession(nextClient.workspaceId)
          historySessionRef.current = nextSelectedId
          sessionHeaderRef.current = null
          setSelectedSessionId(nextSelectedId)
          setSessionHeader(null)
          setProjectFilter(null)
          setDraftsBySession({})
          setQuoteErrorBySession({})
          setPendingBySession({})
          setPendingEditBySession({})
          setFailureAckBySession({})
          setTerminatePrompt(null)
        }
        setWorkspaceId(nextClient.workspaceId)
        setConnectionError(null)
      } catch (err) {
        if (cancelled) return
        if (generation !== null && transport) {
          const state = transport.state()
          if (state.generation !== generation) return
          if (state.reason !== 'revoked') {
            transport.disconnect(generation, 'failed')
          }
        } else {
          setConnectionState('disconnected')
          setDisconnectReason('failed')
        }
        setConnectionError(errorMessage(err) || getCopy(detectLocale()).connectionFailed)
      } finally {
        if (opening === controller) opening = null
      }
    }

    const reconnect = () => {
      if (cancelled || opening || activeClient) return false
      opening = new AbortController()
      if (!transport) setConnectionState('connecting')
      setConnectionError(null)
      void open(opening)
      return true
    }
    reconnectRef.current = reconnect
    reconnect()

    return () => {
      cancelled = true
      mountedRef.current = false
      reconnectRef.current = null
      unwatch?.()
      opening?.abort()
      listEpochRef.current += 1
      historyPageEpochRef.current += 1
      bodyEpochRef.current += 1
      stopListWatch()
      stopHeaderWatch()
      stopHistoryWatch()
      if (activeClient) {
        if (clientRef.current === activeClient) clientRef.current = null
        activeClient.dispose()
      }
      transport?.dispose()
    }
  }, [stopHeaderWatch, stopHistoryWatch, stopListWatch, updateQuotesBySession])

  useEffect(() => {
    const effectiveReason = revokedRef.current ? 'revoked' : disconnectReason
    if (!shouldAutoReconnect(connectionState, effectiveReason, attempts.current)) return
    const handle = setTimeout(
      () => {
        if (reconnectRef.current?.()) attempts.current++
      },
      500 * 2 ** attempts.current
    )
    reconnectTimer.current = handle
    return () => clearTimeout(handle)
  }, [connectionState, disconnectReason])

  // Local-only WindowBadge watch: resets to zero on disconnect, reconnect, or unmount.
  useWindowBadge(connectionState === 'connected' ? clientRef.current : null, workspaceId)

  useEffect(() => {
    const unsubVisibility = subscribeWindowVisibility((visible) => {
      setWindowVisible(visible)
    })
    const bumpFocus = () => setFocusTick((tick) => tick + 1)
    window.addEventListener('focus', bumpFocus)
    window.addEventListener('blur', bumpFocus)
    // Popover `toggle` and dialog `close` do not bubble; capture phase re-evaluates on close.
    document.addEventListener('toggle', bumpFocus, true)
    document.addEventListener('close', bumpFocus, true)
    return () => {
      unsubVisibility()
      window.removeEventListener('focus', bumpFocus)
      window.removeEventListener('blur', bumpFocus)
      document.removeEventListener('toggle', bumpFocus, true)
      document.removeEventListener('close', bumpFocus, true)
      autoReadRef.current?.dispose()
      autoReadRef.current = null
      autoReadClientRef.current = null
    }
  }, [])

  useEffect(() => {
    const activeClient = clientRef.current
    if (!activeClient || connectionState !== 'connected' || !selectedSessionId) return
    if (!canMutateSelected) {
      setCurrentAutoReadTail(activeClient, selectedSessionId, null)
      return
    }
    if (autoReadClientRef.current !== activeClient) {
      autoReadRef.current?.dispose()
      autoReadClientRef.current = activeClient
      autoReadRef.current = createAutoReadController(
        (cmd) => activeClient.manage(cmd),
        autoReadCursorRef.current,
        (next) => {
          autoReadCursorRef.current = next
        }
      )
    }
    const currentTail =
      historySessionRef.current === selectedSessionId ? resolveSeenTail(historyPages) : null
    setCurrentAutoReadTail(activeClient, selectedSessionId, currentTail?.id ?? null)
    if (selectedSession?.detail?.kind === 'session') {
      autoReadRef.current?.observe(
        selectedSessionId,
        historySessionRef.current,
        historyPages,
        selectedSession.detail.unread === true
      )
    }
    const timer = setTimeout(() => {
      if (!mountedRef.current || clientRef.current !== activeClient) return
      const modalOpen = Array.from(
        document.querySelectorAll<HTMLElement>(
          'dialog[open], [popover]:popover-open, [role="dialog"], [aria-modal="true"], [data-testid="next-workspace-tool"]'
        )
      ).some((element) => element.getClientRects().length > 0)
      const latestTail =
        historySessionRef.current === selectedSessionId
          ? resolveSeenTail(historyPagesRef.current)
          : null
      autoReadRef.current?.maybeSend({
        connected: connectionState === 'connected',
        windowVisible,
        focused: document.hasFocus(),
        modalOpen,
        sessionId: selectedSessionId,
        historySessionId: historySessionRef.current,
        session: selectedSession,
        historyPages: historyPagesRef.current,
        historyLoading,
        historyError,
        historyDetached,
        tailVisible: tailVisibleRef.current,
        hasPendingSend: activePending?.phase === 'sending' || activePending?.phase === 'unknown',
        hasPendingEdit: Boolean(activePendingEdit),
        suppressed: isAutoReadSuppressed(activeClient, selectedSessionId, latestTail?.id ?? null)
      })
    }, 250)
    return () => clearTimeout(timer)
  }, [
    activePending?.phase,
    activePendingEdit,
    connectionState,
    focusTick,
    historyDetached,
    historyError,
    historyLoading,
    historyPages,
    canMutateSelected,
    selectedSession,
    selectedSessionId,
    tailVisibleTick,
    windowVisible
  ])

  // Subscribe session list tail whenever filters or connection change.
  const listQuery = useMemo(
    () =>
      workspaceId
        ? buildSessionsQuery(workspaceId, {
            search,
            archived,
            sort,
            group,
            statusFilter,
            projectId: projectFilter,
            unreadOnly
          })
        : null,
    [archived, group, projectFilter, search, sort, statusFilter, unreadOnly, workspaceId]
  )

  useEffect(() => {
    const client = clientRef.current
    if (!client || connectionState !== 'connected' || !listQuery) return
    if (listDetached) return

    const listEpoch = ++listEpochRef.current
    stopListWatch()
    setListLoading(true)
    setListError(null)
    listLoadingRef.current = true
    const done = (err: Error | null) => {
      if (listEpochRef.current !== listEpoch || !mountedRef.current) return
      listLoadingRef.current = false
      setListLoading(false)
      setListError(err?.message ?? null)
      if (err) {
        if (isPermissionError(err)) setListPage(null)
        setListDetached(true)
      }
    }
    listUnsubRef.current = client.watch(
      listQuery,
      LIST_PAGE_ROWS,
      (page) => {
        if (listEpochRef.current !== listEpoch || !mountedRef.current) return
        done(null)
        setListPage(page)
        setSelectedSessionId((current) => current ?? page.items.at(-1)?.id ?? null)
      },
      done
    )
    return stopListWatch
  }, [connectionState, listDetached, listQuery, listWatchSeq, stopListWatch])

  const resetListToTail = useCallback(() => {
    listEpochRef.current += 1
    stopListWatch()
    listLoadingRef.current = false
    setListDetached(false)
    setListPage(null)
    setListError(null)
    setListWatchSeq((n) => n + 1)
  }, [stopListWatch])

  const stepList = useCallback(
    async (direction: 'prev' | 'next') => {
      const client = clientRef.current
      if (!client || !listQuery || !listPage || listLoadingRef.current) return
      const cursor = direction === 'next' ? listPage.before : listPage.after
      if (!cursor) return

      const epoch = ++listEpochRef.current
      stopListWatch()
      listLoadingRef.current = true
      setListLoading(true)
      setListError(null)
      setListDetached(true)

      try {
        const nextPage = await client.read(
          listQuery,
          direction === 'next' ? { before: cursor } : { after: cursor },
          LIST_PAGE_ROWS
        )
        if (clientRef.current !== client || epoch !== listEpochRef.current || !mountedRef.current) {
          return
        }
        const stepped = applyListPageStep(listPage, nextPage, direction, cursor)
        setListPage(stepped.page)
        setListDetached(stepped.detached)
        if (stepped.stalled) setListError('gap')
      } catch (err) {
        if (clientRef.current !== client || epoch !== listEpochRef.current || !mountedRef.current) {
          return
        }
        // The underlying list changed while we were browsing. Clear expired
        // cursors and reopen the live page instead of looping on a stale seek.
        const handled = applyListPageError(err)
        if (handled.resetToLive) {
          setListPage({ ...listPage, before: null, after: null })
          setListDetached(false)
        } else {
          if (isPermissionError(err)) setListPage(null)
          setListError(handled.error)
        }
      } finally {
        if (clientRef.current === client && epoch === listEpochRef.current && mountedRef.current) {
          listLoadingRef.current = false
          setListLoading(false)
        }
      }
    },
    [listPage, listQuery, stopListWatch]
  )

  // Subscribe active conversation history tail.
  const historyQuery = useMemo(
    () =>
      workspaceId && selectedSessionId ? buildHistoryQuery(workspaceId, selectedSessionId) : null,
    [selectedSessionId, workspaceId]
  )

  useEffect(() => {
    const client = clientRef.current
    if (!client || connectionState !== 'connected' || !historyQuery || !selectedSessionId) {
      historySessionRef.current = selectedSessionId
      stopHistoryWatch()
      return
    }
    if (historyDetached) {
      stopHistoryWatch()
      return
    }

    historySessionRef.current = selectedSessionId
    stopHistoryWatch()
    let active = true
    let unsub: (() => void) | undefined
    const stop = () => {
      if (!active) return
      active = false
      if (historyUnsubRef.current === stop) historyUnsubRef.current = null
      unsub?.()
    }
    historyUnsubRef.current = stop
    const isCurrent = () =>
      active &&
      mountedRef.current &&
      clientRef.current === client &&
      historySessionRef.current === selectedSessionId
    historyLoadingRef.current = true
    setHistoryLoading(true)
    setHistoryError(null)
    const done = (err: Error | null) => {
      if (!isCurrent()) return
      historyLoadingRef.current = false
      setHistoryLoading(false)
      setHistoryError(err?.message ?? null)
      if (err) {
        const handled = clearHistoryCursorsOnError(historyPagesRef.current, err)
        if (handled.clearCursors) {
          historyPagesRef.current = handled.pages
          setHistoryPages(handled.pages)
          pruneExpandedBodies(handled.pages)
        }
        setHistoryDetached(true)
      }
    }
    unsub = client.watch(
      historyQuery,
      HISTORY_PAGE_ROWS,
      (page) => {
        if (!isCurrent()) return
        done(null)
        const nextPages = [page]
        historyPagesRef.current = nextPages
        setHistoryPages(nextPages)
        pruneExpandedBodies(nextPages)
        setScrollRevision((n) => n + 1)
      },
      done
    )
    if (!active) unsub?.()
    return stop
  }, [
    connectionState,
    historyDetached,
    historyQuery,
    pruneExpandedBodies,
    selectedSessionId,
    stopHistoryWatch
  ])

  const handleTailVisibleChange = useCallback((state: TailVisibilityState) => {
    tailVisibleRef.current = state
    setTailVisibleTick((tick) => tick + 1)
  }, [])

  const selectSession = useCallback(
    (sessionId: string) => {
      userSelectEpochRef.current += 1
      if (sessionId === selectedSessionId) return
      clearAutoReadSuppression(clientRef.current, sessionId)
      autoReadCursorRef.current = null
      autoReadRef.current?.resetSession()
      tailVisibleRef.current = null
      historyPageEpochRef.current += 1
      historySessionRef.current = sessionId
      stopHeaderWatch()
      stopHistoryWatch()
      clearExpandedBodies()
      historyLoadingRef.current = false
      const matched = orderedSessionRows.find((row) => row.id === sessionId) ?? null
      setSelectedSessionId(sessionId)
      sessionHeaderRef.current = matched
      setSessionHeader(matched)
      historyPagesRef.current = []
      setHistoryPages([])
      setHistoryDetached(false)
      setHistoryError(null)
      setHistoryLoading(false)
      setJumpLoading(false)
      setJumpError(null)
      setJumpTarget(null)
      setStopping(false)
    },
    [clearExpandedBodies, orderedSessionRows, selectedSessionId, stopHeaderWatch, stopHistoryWatch]
  )

  const selectSessionRef = useRef(selectSession)
  selectSessionRef.current = selectSession

  // Accept deep-link targets only after authorized local handshake, verifying each
  // session with a bounded point read (1 in-flight, at most 1 latest queued) before selecting.
  useEffect(() => {
    const client = clientRef.current
    if (
      connectionState !== 'connected' ||
      !client ||
      !workspaceId ||
      client.workspaceId !== workspaceId
    ) {
      return
    }
    let disposed = false
    let inFlight = false
    let queued: { sessionId: string; userEpoch: number } | null = null

    const drain = async () => {
      if (inFlight || disposed) return
      const next = queued
      if (!next) return
      queued = null
      if (userSelectEpochRef.current !== next.userEpoch) return
      inFlight = true
      try {
        const page = await client.read(
          { kind: 'session', workspaceId, sessionId: next.sessionId },
          'tail',
          1
        )
        if (
          disposed ||
          !mountedRef.current ||
          clientRef.current !== client ||
          queued !== null ||
          userSelectEpochRef.current !== next.userEpoch
        ) {
          return
        }
        const row = page.items.length === 1 ? page.items[0] : null
        if (!row || row.id !== next.sessionId || row.detail?.kind !== 'session') {
          return
        }
        selectSessionRef.current(next.sessionId)
      } catch {
        // Unauthorized, missing, stale, or cancelled targets fail closed without replay.
      } finally {
        inFlight = false
        if (!disposed && queued !== null && clientRef.current === client) {
          void drain()
        }
      }
    }

    const stop = subscribeSessionTarget(workspaceId, (sessionId) => {
      if (disposed || !mountedRef.current || clientRef.current !== client) return
      queued = { sessionId, userEpoch: userSelectEpochRef.current }
      void drain()
    })

    return () => {
      disposed = true
      queued = null
      stop()
    }
  }, [connectionState, workspaceId])

  const stepHistory = useCallback(
    async (older: boolean, anchor?: string): Promise<boolean> => {
      const client = clientRef.current
      const pages = historyPagesRef.current
      const cursor = older ? pages[0]?.before : pages.at(-1)?.after
      if (!client || !historyQuery || !selectedSessionId || !cursor || historyLoadingRef.current)
        return false
      const epoch = ++historyPageEpochRef.current
      const current = () =>
        clientRef.current === client &&
        mountedRef.current &&
        historyPageEpochRef.current === epoch &&
        historySessionRef.current === selectedSessionId
      // A live tail may change revision at any time. Pin all displayed pages
      // to the same revision until the user returns to the latest messages.
      stopHistoryWatch()
      setHistoryDetached(true)
      setJumpLoading(false)
      setJumpError(null)
      setJumpTarget(null)
      historyLoadingRef.current = true
      setHistoryLoading(true)
      setHistoryError(null)
      try {
        const stepped = await readHistoryStep(
          pages,
          older,
          cursor,
          MAX_HISTORY_WINDOW_PAGES,
          anchor,
          current,
          (position) => client.read(historyQuery, position, HISTORY_PAGE_ROWS)
        )
        if (!current()) return false
        if (!stepped.ok) throw new Error(stepped.error)
        historyPagesRef.current = stepped.pages
        setHistoryPages(stepped.pages)
        pruneExpandedBodies(stepped.pages)
        setHistoryDetached(stepped.detached)
        if (!stepped.emptyContinuation) setScrollRevision((n) => n + 1)
        return !stepped.emptyContinuation
      } catch (err) {
        if (current()) {
          const handled = clearHistoryCursorsOnError(historyPagesRef.current, err)
          if (handled.clearCursors) {
            historyPagesRef.current = handled.pages
            setHistoryPages(handled.pages)
            pruneExpandedBodies(handled.pages)
          }
          setHistoryDetached(handled.detached)
          setHistoryError(handled.error)
        }
        return false
      } finally {
        if (current()) {
          historyLoadingRef.current = false
          setHistoryLoading(false)
        }
      }
    },
    [historyQuery, selectedSessionId, stopHistoryWatch, pruneExpandedBodies]
  )
  const loadOlder = useCallback((anchor?: string) => stepHistory(true, anchor), [stepHistory])
  const loadNewer = useCallback((anchor?: string) => stepHistory(false, anchor), [stepHistory])

  const backToLatest = useCallback(() => {
    if (!selectedSessionId) return
    historyPageEpochRef.current += 1
    setJumpLoading(false)
    setJumpError(null)
    setJumpTarget(null)
    // An upward scroll can still have a live tail. Don't close that watch:
    // setting an already-false detached flag would never subscribe again.
    if (historyDetached) {
      stopHistoryWatch()
      clearExpandedBodies()
      historyLoadingRef.current = false
      historyPagesRef.current = []
      setHistoryPages([])
      setHistoryError(null)
      setHistoryDetached(false)
    }
    setScrollRevision((n) => n + 1)
  }, [clearExpandedBodies, historyDetached, selectedSessionId, stopHistoryWatch])

  const jumpToMessage = useCallback(
    async (rawId: string): Promise<boolean> => {
      const targetId = rawId.trim()
      if (!targetId || utf8ByteLength(targetId) > 512) {
        setJumpError(copy.jumpMessageInvalid)
        return false
      }
      const client = clientRef.current
      const sid = selectedSessionId
      if (!client || !historyQuery || !sid || !canMutate(sid)) return false

      const epoch = ++historyPageEpochRef.current
      const current = () =>
        clientRef.current === client &&
        mountedRef.current &&
        historyPageEpochRef.current === epoch &&
        historySessionRef.current === sid

      setJumpLoading(true)
      setJumpError(null)
      try {
        const page = await client.read(historyQuery, { anchor: targetId }, HISTORY_PAGE_ROWS)
        if (!current()) return false
        if (!page.items.some((item) => item.id === targetId)) {
          setJumpError(copy.jumpMessageNotFound)
          return false
        }
        if (page.after !== null) {
          stopHistoryWatch()
        }
        historyLoadingRef.current = false
        setHistoryLoading(false)
        historyPagesRef.current = [page]
        setHistoryPages([page])
        pruneExpandedBodies([page])
        setHistoryError(null)
        setHistoryDetached(page.after !== null)
        const token = ++jumpTokenRef.current
        setJumpTarget({ sessionId: sid, messageId: targetId, token })
        setScrollRevision((n) => n + 1)
        return true
      } catch (err) {
        if (!current()) return false
        const code = errorMessage(err).toLowerCase()
        if (code === 'stale' || code === 'gap') {
          setJumpError(copy.jumpMessageStale)
        } else if (code === 'invalidrequest' || code === 'notfound' || code === 'missing') {
          setJumpError(copy.jumpMessageNotFound)
        } else if (code === 'unauthorized') {
          setJumpError(copy.jumpMessageUnauthorized)
        } else {
          setJumpError(`${copy.jumpMessageFailed} (${errorMessage(err)})`)
        }
        return false
      } finally {
        if (current()) {
          setJumpLoading(false)
        }
      }
    },
    [
      copy.jumpMessageFailed,
      copy.jumpMessageInvalid,
      copy.jumpMessageNotFound,
      copy.jumpMessageStale,
      copy.jumpMessageUnauthorized,
      historyQuery,
      pruneExpandedBodies,
      selectedSessionId,
      canMutate,
      stopHistoryWatch
    ]
  )

  const handleLoadBodyMore = useCallback(
    async (row: Row) => {
      const client = clientRef.current
      const sid = selectedSessionId
      if (!client || !sid || !canReadBody(sid)) return

      const current = expandedBodiesRef.current[row.id]
      const base =
        current && current.version === row.version
          ? current
          : {
              version: row.version,
              startOffset: 0,
              nextOffset: utf8ByteLength(row.body),
              prevSliceOffsets: [],
              text: row.body,
              more: true,
              loading: false
            }
      if (base.loading || !base.more) return

      const bodyEpoch = bodyEpochRef.current
      const requestOffset = base.nextOffset
      const loadingEntry: ExpandedBodyState = { ...base, loading: true, error: undefined }
      expandedBodiesRef.current = { ...expandedBodiesRef.current, [row.id]: loadingEntry }
      setExpandedBodies(expandedBodiesRef.current)

      try {
        const chunk = await client.body(sid, row.id, row.version, requestOffset)
        if (
          !mountedRef.current ||
          clientRef.current !== client ||
          bodyEpoch !== bodyEpochRef.current ||
          historySessionRef.current !== sid ||
          !canReadBody(sid)
        ) {
          return
        }
        const live = expandedBodiesRef.current[row.id]
        if (!live || live.version !== row.version || live.nextOffset !== requestOffset) return

        const chunkBytes = utf8ByteLength(chunk.text)
        if (chunkBytes === 0 && chunk.more) {
          const stalled: ExpandedBodyState = {
            ...live,
            loading: false,
            error: copy.bodyLoadFailed
          }
          expandedBodiesRef.current = { ...expandedBodiesRef.current, [row.id]: stalled }
          setExpandedBodies(expandedBodiesRef.current)
          return
        }
        const currentBytes = utf8ByteLength(live.text)
        const exceedsCap = currentBytes + chunkBytes > MAX_EXPANDED_BODY_BYTES
        const nextEntry: ExpandedBodyState = exceedsCap
          ? {
              version: row.version,
              startOffset: requestOffset,
              nextOffset: requestOffset + chunkBytes,
              prevSliceOffsets: [...live.prevSliceOffsets, live.startOffset],
              text: chunk.text,
              more: chunk.more,
              loading: false
            }
          : {
              version: row.version,
              startOffset: live.startOffset,
              nextOffset: requestOffset + chunkBytes,
              prevSliceOffsets: live.prevSliceOffsets,
              text: live.text + chunk.text,
              more: chunk.more,
              loading: false
            }
        expandedBodiesRef.current = { ...expandedBodiesRef.current, [row.id]: nextEntry }
        setExpandedBodies(expandedBodiesRef.current)
      } catch (err) {
        if (
          !mountedRef.current ||
          clientRef.current !== client ||
          bodyEpoch !== bodyEpochRef.current ||
          historySessionRef.current !== sid
        ) {
          return
        }
        const live = expandedBodiesRef.current[row.id]
        if (!live || live.version !== row.version) return
        const failed: ExpandedBodyState = {
          ...live,
          loading: false,
          error: errorMessage(err) || copy.bodyLoadFailed
        }
        expandedBodiesRef.current = { ...expandedBodiesRef.current, [row.id]: failed }
        setExpandedBodies(expandedBodiesRef.current)
      }
    },
    [copy.bodyLoadFailed, selectedSessionId, canReadBody]
  )

  const handleLoadBodyPrevSlice = useCallback(
    async (row: Row) => {
      const client = clientRef.current
      const sid = selectedSessionId
      const current = expandedBodiesRef.current[row.id]
      if (
        !client ||
        !sid ||
        !canReadBody(sid) ||
        !current ||
        current.version !== row.version ||
        current.loading
      )
        return
      if (current.prevSliceOffsets.length === 0) return

      const prevStart = current.prevSliceOffsets[current.prevSliceOffsets.length - 1]
      if (prevStart === undefined) return
      const remainingPrev = current.prevSliceOffsets.slice(0, -1)
      if (prevStart === 0) {
        const prefixBytes = utf8ByteLength(row.body)
        const restored: ExpandedBodyState = {
          version: row.version,
          startOffset: 0,
          nextOffset: prefixBytes,
          prevSliceOffsets: remainingPrev,
          text: row.body,
          more: true,
          loading: false
        }
        expandedBodiesRef.current = { ...expandedBodiesRef.current, [row.id]: restored }
        setExpandedBodies(expandedBodiesRef.current)
        return
      }

      const bodyEpoch = bodyEpochRef.current
      expandedBodiesRef.current = {
        ...expandedBodiesRef.current,
        [row.id]: { ...current, loading: true, error: undefined }
      }
      setExpandedBodies(expandedBodiesRef.current)

      try {
        const chunk = await client.body(sid, row.id, row.version, prevStart)
        if (
          !mountedRef.current ||
          clientRef.current !== client ||
          bodyEpoch !== bodyEpochRef.current ||
          historySessionRef.current !== sid ||
          !canReadBody(sid)
        ) {
          return
        }
        const live = expandedBodiesRef.current[row.id]
        if (!live || live.version !== row.version) return
        const chunkBytes = utf8ByteLength(chunk.text)
        const nextEntry: ExpandedBodyState = {
          version: row.version,
          startOffset: prevStart,
          nextOffset: prevStart + chunkBytes,
          prevSliceOffsets: remainingPrev,
          text: chunk.text,
          more: true,
          loading: false
        }
        expandedBodiesRef.current = { ...expandedBodiesRef.current, [row.id]: nextEntry }
        setExpandedBodies(expandedBodiesRef.current)
      } catch (err) {
        if (
          !mountedRef.current ||
          clientRef.current !== client ||
          bodyEpoch !== bodyEpochRef.current ||
          historySessionRef.current !== sid
        ) {
          return
        }
        const live = expandedBodiesRef.current[row.id]
        if (!live || live.version !== row.version) return
        expandedBodiesRef.current = {
          ...expandedBodiesRef.current,
          [row.id]: { ...live, loading: false, error: errorMessage(err) || copy.bodyLoadFailed }
        }
        setExpandedBodies(expandedBodiesRef.current)
      }
    },
    [copy.bodyLoadFailed, selectedSessionId, canReadBody]
  )

  const handleCollapseBody = useCallback((messageId: string) => {
    const prev = expandedBodiesRef.current
    if (!(messageId in prev)) return
    const next = { ...prev }
    delete next[messageId]
    expandedBodiesRef.current = next
    setExpandedBodies(next)
  }, [])

  const quoteErrorText = useCallback(
    (err: QuoteValidationError) => {
      const zh = copy.send === '发送'
      const map: Record<QuoteValidationError, [string, string]> = {
        too_many: ['最多引用 8 条消息。', 'At most 8 quotes per message.'],
        empty_id: ['引用消息无效。', 'Invalid quoted message.'],
        id_too_long: ['引用消息 ID 过长。', 'Quoted message ID is too long.'],
        duplicate_id: ['已引用该消息。', 'Message already quoted.'],
        empty_text: ['无法引用空内容。', 'Cannot quote empty text.'],
        total_too_large: [
          '引用总长度不能超过 8192 字节。',
          'Quotes must total 8192 UTF-8 bytes or less.'
        ]
      }
      return map[err][zh ? 0 : 1]
    },
    [copy.send]
  )

  const handleSend = useCallback(
    async (mode: ComposeMode, prepared?: AttachmentSubmitPayload) => {
      const activeClient = clientRef.current
      const sid = selectedSessionId
      if (!activeClient || !sid || !canMutate(sid)) return
      const rawDraft = prepared ? prepared.text : (draftsBySession[sid] ?? '')
      const text = rawDraft.trim()
      const attachments = prepared?.attachments
      const rawQuotes = prepared ? (prepared.quotes ?? []) : (quotesBySessionRef.current[sid] ?? [])
      const quoteErr = validateQuotes(rawQuotes)
      if (quoteErr) {
        setQuoteErrorBySession((prev) => setSessionContent(prev, sid, quoteErrorText(quoteErr)))
        return
      }
      const wireQuotes = sanitizeQuotesForWire(rawQuotes)
      if (!text && !(attachments && attachments.length > 0) && !wireQuotes) return
      const existing = pendingBySessionRef.current[sid]
      if (existing?.phase === 'sending') return
      if (existing?.phase === 'unknown' && !existing.allowNewInput) return

      if (historyDetached) backToLatest()
      const inputId = prepared ? prepared.inputId : createInputId()
      const sendMode = prepared ? prepared.mode : mode
      const nextPending: PendingSendState = {
        inputId,
        text,
        ...(wireQuotes ? { quotes: wireQuotes } : {}),
        phase: 'sending'
      }
      pendingBySessionRef.current = { ...pendingBySessionRef.current, [sid]: nextPending }
      setPendingBySession(pendingBySessionRef.current)
      setQuoteErrorBySession((prev) => omitRecordKey(prev, sid))
      // Only clear composer draft/quotes when they match what is being submitted.
      setDraftsBySession((prev) => {
        if (!prepared || (prev[sid] ?? '').trim() === text) {
          return omitRecordKey(prev, sid)
        }
        return prev
      })
      if (wireQuotes) {
        const sentIds = JSON.stringify(wireQuotes.map((q) => [q.id, q.text]))
        updateQuotesBySession((prev) => {
          const cur = prev[sid] ?? []
          if (!prepared || JSON.stringify(cur.map((q) => [q.id, q.text])) === sentIds) {
            return omitRecordKey(prev, sid)
          }
          return prev
        })
      }

      const restoreQuotesIfEmpty = () => {
        if (!wireQuotes) return
        updateQuotesBySession((prev) => restoreSessionContent(prev, sid, wireQuotes))
      }

      const isStillCurrent = () =>
        mountedRef.current &&
        clientRef.current === activeClient &&
        pendingBySessionRef.current[sid]?.inputId === inputId

      try {
        const receipt = await activeClient.send(
          sid,
          inputId,
          text,
          sendMode,
          attachments,
          wireQuotes
        )
        if (!isStillCurrent()) return
        if (isAcceptedReceipt(receipt)) {
          if (text) clearSent(sid, rawDraft)
          if (attachments && attachments.length > 0) {
            setClearedAttachmentInput({
              sessionId: sid,
              inputId,
              token: ++clearedAttachmentTokenRef.current
            })
          }
          setPendingBySession((prev) => {
            if (prev[sid]?.inputId !== inputId) return prev
            const next = { ...prev }
            delete next[sid]
            return next
          })
        } else if (receipt === 'rejected' || receipt === 'tooLarge') {
          if (rawDraft) {
            setDraftsBySession((prev) => (prev[sid] ? prev : { ...prev, [sid]: rawDraft }))
          }
          restoreQuotesIfEmpty()
          setPendingBySession((prev) => {
            if (prev[sid]?.inputId !== inputId) return prev
            return {
              ...prev,
              [sid]: {
                inputId,
                text,
                ...(wireQuotes ? { quotes: wireQuotes } : {}),
                phase: 'rejected',
                error: receipt === 'tooLarge' ? copy.messageTooLarge : copy.sendRejected
              }
            }
          })
        } else {
          if (rawDraft) {
            setDraftsBySession((prev) => (prev[sid] ? prev : { ...prev, [sid]: rawDraft }))
          }
          restoreQuotesIfEmpty()
          setPendingBySession((prev) => {
            if (prev[sid]?.inputId !== inputId) return prev
            return {
              ...prev,
              [sid]: {
                inputId,
                text,
                ...(wireQuotes ? { quotes: wireQuotes } : {}),
                phase: 'unknown',
                error: copy.sendUnknown
              }
            }
          })
        }
      } catch (err) {
        if (!isStillCurrent()) return
        if (rawDraft) {
          setDraftsBySession((prev) => (prev[sid] ? prev : { ...prev, [sid]: rawDraft }))
        }
        restoreQuotesIfEmpty()
        setPendingBySession((prev) => {
          if (prev[sid]?.inputId !== inputId) return prev
          return {
            ...prev,
            [sid]: {
              inputId,
              text,
              ...(wireQuotes ? { quotes: wireQuotes } : {}),
              phase: 'unknown',
              error: `${copy.sendUnknown} (${errorMessage(err)})`
            }
          }
        })
      }
    },
    [
      backToLatest,
      copy.sendRejected,
      copy.messageTooLarge,
      clearSent,
      copy.sendUnknown,
      draftsBySession,
      historyDetached,
      quoteErrorText,
      selectedSessionId,
      canMutate,
      updateQuotesBySession
    ]
  )

  const handleCheckStatus = useCallback(
    async (attachmentInputId?: string) => {
      const activeClient = clientRef.current
      const sid = selectedSessionId
      if (!activeClient || !sid) return
      const existing = pendingBySessionRef.current[sid]

      if (attachmentInputId) {
        // Never overwrite another tracked input (sending/unknown/confirmed/rejected):
        // perform an isolated lookup, clear only the matching attachment on acceptance,
        // and surface failures through the existing dismissible per-session banner.
        if (existing && existing.inputId !== attachmentInputId) {
          try {
            const receipt = await activeClient.lookup(sid, attachmentInputId)
            if (!mountedRef.current || clientRef.current !== activeClient) return
            if (isAcceptedReceipt(receipt)) {
              setClearedAttachmentInput({
                sessionId: sid,
                inputId: attachmentInputId,
                token: ++clearedAttachmentTokenRef.current
              })
            } else {
              setQuoteErrorBySession((prev) =>
                setSessionContent(
                  prev,
                  sid,
                  receipt === 'rejected' ? copy.sendRejected : copy.sendStillUnknown
                )
              )
            }
          } catch (err) {
            if (!mountedRef.current || clientRef.current !== activeClient) return
            setQuoteErrorBySession((prev) =>
              setSessionContent(prev, sid, `${copy.sendStillUnknown} (${errorMessage(err)})`)
            )
          }
          return
        }
        if (existing?.phase === 'sending' || existing?.checking) return
        if (existing?.phase === 'confirmed') {
          setClearedAttachmentInput({
            sessionId: sid,
            inputId: attachmentInputId,
            token: ++clearedAttachmentTokenRef.current
          })
          return
        }
      } else if (!existing || existing.phase !== 'unknown' || existing.checking) {
        return
      }

      const targetInputId = attachmentInputId ?? existing?.inputId
      if (!targetInputId) return
      const matchedText = existing ? existing.text : ''
      if (!existing) {
        const seed: PendingSendState = {
          inputId: targetInputId,
          text: '',
          phase: 'unknown',
          checking: true
        }
        pendingBySessionRef.current = { ...pendingBySessionRef.current, [sid]: seed }
        setPendingBySession(pendingBySessionRef.current)
      } else {
        setPendingBySession((prev) => {
          const current = prev[sid]
          if (!current || current.inputId !== targetInputId) return prev
          return { ...prev, [sid]: { ...current, checking: true } }
        })
      }

      try {
        const receipt = await activeClient.lookup(sid, targetInputId)
        if (!mountedRef.current || clientRef.current !== activeClient) {
          return
        }
        if (
          isAcceptedReceipt(receipt) &&
          pendingBySessionRef.current[sid]?.inputId === targetInputId
        ) {
          if (matchedText) clearSent(sid, matchedText)
          setClearedAttachmentInput({
            sessionId: sid,
            inputId: targetInputId,
            token: ++clearedAttachmentTokenRef.current
          })
          // Only discard the automatically restored copy. The user may have
          // started a different draft while the receipt query was in flight.
          setDraftsBySession((prev) =>
            matchedText && prev[sid]?.trim() === matchedText ? omitRecordKey(prev, sid) : prev
          )
        }
        setPendingBySession((prev) => {
          const current = prev[sid]
          if (!current || current.inputId !== targetInputId) return prev
          if (isAcceptedReceipt(receipt)) {
            const nextEntry: PendingSendState = { ...current, phase: 'confirmed', checking: false }
            delete nextEntry.allowNewInput
            return { ...prev, [sid]: nextEntry }
          }
          if (receipt === 'rejected') {
            const nextEntry: PendingSendState = {
              ...current,
              phase: 'rejected',
              checking: false,
              error: copy.sendRejected
            }
            delete nextEntry.allowNewInput
            return { ...prev, [sid]: nextEntry }
          }
          return {
            ...prev,
            [sid]: { ...current, phase: 'unknown', checking: false, error: copy.sendStillUnknown }
          }
        })
      } catch (err) {
        if (!mountedRef.current || clientRef.current !== activeClient) {
          return
        }
        setPendingBySession((prev) => {
          const current = prev[sid]
          if (!current || current.inputId !== targetInputId) return prev
          return {
            ...prev,
            [sid]: {
              ...current,
              phase: 'unknown',
              checking: false,
              error: `${copy.sendStillUnknown} (${errorMessage(err)})`
            }
          }
        })
      }
    },
    [clearSent, copy.sendRejected, copy.sendStillUnknown, selectedSessionId]
  )

  const handleStartEdit = useCallback(
    async (expectedUserTurnId: string, body: string) => {
      const sid = selectedSessionId
      const activeClient = clientRef.current
      if (!activeClient || !sid || !canMutate(sid) || pendingEditBySessionRef.current[sid]) return
      const preparing: PendingEditState = {
        expectedUserTurnId,
        replacementUserTurnId: null,
        originalPrompt: body,
        prompt: body,
        phase: 'editing',
        checking: true
      }
      setPendingEditBySession((prev) => ({ ...prev, [sid]: preparing }))
      const finish = (result: PendingEditState) => {
        if (!mountedRef.current || activeClient !== clientRef.current) return
        setPendingEditBySession((prev) =>
          prev[sid] === preparing ? { ...prev, [sid]: result } : prev
        )
      }
      try {
        const draft = await rewriteApi(activeClient.rewrite).prepareEdit(sid, expectedUserTurnId)
        finish({
          ...preparing,
          originalPrompt: draft.prompt,
          prompt: draft.prompt,
          replacementUserTurnId: draft.replacementUserTurnId,
          ...(draft.sourceVersion !== undefined ? { expectedVersion: draft.sourceVersion } : {}),
          ...(draft.fingerprint !== undefined ? { expectedFingerprint: draft.fingerprint } : {}),
          ...(draft.preserved !== undefined ? { preserved: draft.preserved } : {}),
          checking: false
        })
      } catch (error) {
        const code = parseRewriteErrorCode(error)
        const zh = copy.send === '发送'
        finish({
          ...preparing,
          phase: 'error',
          checking: false,
          error: shouldDemoteRewriteToUnknown(code)
            ? zh
              ? '暂时无法读取原消息。'
              : 'Could not load the original message.'
            : formatRewriteError(code, zh)
        })
      }
    },
    [selectedSessionId, copy.send, canMutate]
  )

  const handleEditChange = useCallback(
    (value: string) => {
      const sid = selectedSessionId
      if (!sid) return
      setPendingEditBySession((prev) => {
        const current = prev[sid]
        if (
          !current?.replacementUserTurnId ||
          (current.phase !== 'editing' && current.phase !== 'error')
        ) {
          return prev
        }
        return {
          ...prev,
          [sid]: {
            ...current,
            prompt: value,
            phase: 'editing',
            error: undefined
          }
        }
      })
    },
    [selectedSessionId]
  )

  const handleCancelEdit = useCallback(() => {
    const sid = selectedSessionId
    if (!sid) return
    setPendingEditBySession((prev) => {
      const current = prev[sid]
      if (!current || current.phase === 'sending') return prev
      const next = { ...prev }
      delete next[sid]
      return next
    })
  }, [selectedSessionId])

  const handleSubmitEdit = useCallback(async () => {
    const activeClient = clientRef.current
    const sid = selectedSessionId
    if (!sid || !canMutate(sid)) return
    const pending = pendingEditBySessionRef.current[sid]
    const zh = copy.send === '发送'
    if (
      !activeClient ||
      typeof activeClient.rewrite !== 'function' ||
      !sid ||
      !pending?.replacementUserTurnId ||
      pending.checking ||
      (pending.phase !== 'editing' && pending.phase !== 'error')
    ) {
      return
    }
    if (historyDetached || hasNewer) {
      setPendingEditBySession((prev) => {
        const current = prev[sid]
        if (!current || current.expectedUserTurnId !== pending.expectedUserTurnId) return prev
        return {
          ...prev,
          [sid]: { ...current, phase: 'error', error: formatRewriteError('stale', zh) }
        }
      })
      return
    }
    if (
      !validRewriteId(sid, MAX_REWRITE_SESSION_ID_BYTES) ||
      !validRewriteId(pending.expectedUserTurnId, MAX_REWRITE_ID_BYTES)
    ) {
      setPendingEditBySession((prev) => {
        const current = prev[sid]
        if (!current || current.expectedUserTurnId !== pending.expectedUserTurnId) return prev
        return {
          ...prev,
          [sid]: {
            ...current,
            phase: 'error',
            error: formatRewriteValidationError('invalid_id', zh)
          }
        }
      })
      return
    }
    const validation = validateRewriteSubmit(pending.prompt, pending.originalPrompt)
    if (validation) {
      setPendingEditBySession((prev) => {
        const current = prev[sid]
        if (!current || current.expectedUserTurnId !== pending.expectedUserTurnId) return prev
        return {
          ...prev,
          [sid]: { ...current, phase: 'error', error: formatRewriteValidationError(validation, zh) }
        }
      })
      return
    }
    const hasPreserved = Boolean(
      pending.preserved &&
      (pending.preserved.attachments.length > 0 || pending.preserved.quoteCount > 0)
    )
    if (hasPreserved && (!pending.expectedFingerprint || pending.expectedVersion === undefined)) {
      setPendingEditBySession((prev) => {
        const current = prev[sid]
        if (!current || current.expectedUserTurnId !== pending.expectedUserTurnId) return prev
        return {
          ...prev,
          [sid]: { ...current, phase: 'error', error: formatRewriteError('stale', zh) }
        }
      })
      return
    }
    const cleanPrompt = pending.prompt.trim()
    const expectedUserTurnId = pending.expectedUserTurnId
    const replacementUserTurnId = pending.replacementUserTurnId
    const expectedFingerprint = pending.expectedFingerprint
    const sendingEntry: PendingEditState = {
      ...pending,
      prompt: cleanPrompt,
      replacementUserTurnId,
      phase: 'sending',
      checking: false,
      error: undefined
    }
    pendingEditBySessionRef.current = {
      ...pendingEditBySessionRef.current,
      [sid]: sendingEntry
    }
    setPendingEditBySession((prev) => {
      const current = prev[sid]
      if (
        !current ||
        current.expectedUserTurnId !== expectedUserTurnId ||
        (current.phase !== 'editing' && current.phase !== 'error')
      ) {
        return prev
      }
      return {
        ...prev,
        [sid]: sendingEntry
      }
    })
    try {
      await rewriteApi(activeClient.rewrite).editAndResend({
        sessionId: sid,
        expectedUserTurnId,
        replacementUserTurnId,
        prompt: cleanPrompt,
        ...(pending.expectedVersion !== undefined
          ? { expectedVersion: pending.expectedVersion }
          : {}),
        ...(expectedFingerprint !== undefined ? { expectedFingerprint } : {})
      })
      if (!mountedRef.current || clientRef.current !== activeClient) return
      setPendingEditBySession((prev) => {
        const current = prev[sid]
        if (!current || current.replacementUserTurnId !== replacementUserTurnId) return prev
        const next = { ...prev }
        delete next[sid]
        return next
      })
    } catch (err) {
      if (!mountedRef.current || clientRef.current !== activeClient) return
      const code = parseRewriteErrorCode(err)
      const unknown = shouldDemoteRewriteToUnknown(code)
      setPendingEditBySession((prev) => {
        const current = prev[sid]
        if (!current || current.replacementUserTurnId !== replacementUserTurnId) return prev
        return {
          ...prev,
          [sid]: {
            ...current,
            phase: unknown ? 'unknown' : 'error',
            checking: false,
            replacementUserTurnId,
            error: formatRewriteError(code, zh)
          }
        }
      })
    }
  }, [copy.send, hasNewer, historyDetached, selectedSessionId, canMutate])

  const handleCheckEdit = useCallback(async () => {
    const activeClient = clientRef.current
    const sid = selectedSessionId
    const pending = sid ? pendingEditBySessionRef.current[sid] : undefined
    const zh = copy.send === '发送'
    if (
      !activeClient ||
      typeof activeClient.rewrite !== 'function' ||
      !sid ||
      !pending ||
      pending.phase !== 'unknown' ||
      !pending.replacementUserTurnId ||
      pending.checking
    ) {
      return
    }
    const targetReplacementId = pending.replacementUserTurnId
    const expectedPrompt = pending.prompt.trim()
    const expectedFingerprint = pending.expectedFingerprint
    const hasPreserved = Boolean(
      pending.preserved &&
      (pending.preserved.attachments.length > 0 || pending.preserved.quoteCount > 0)
    )
    if (hasPreserved && !expectedFingerprint) {
      setPendingEditBySession((prev) => {
        const current = prev[sid]
        if (!current || current.replacementUserTurnId !== targetReplacementId) return prev
        return {
          ...prev,
          [sid]: {
            ...current,
            phase: 'unknown',
            checking: false,
            error: formatRewriteError('unconfirmed', zh)
          }
        }
      })
      return
    }
    pendingEditBySessionRef.current = {
      ...pendingEditBySessionRef.current,
      [sid]: { ...pending, checking: true }
    }
    setPendingEditBySession((prev) => {
      const current = prev[sid]
      if (!current || current.replacementUserTurnId !== targetReplacementId) return prev
      return { ...prev, [sid]: { ...current, checking: true } }
    })
    try {
      const res = await rewriteApi(activeClient.rewrite).checkEdit({
        sessionId: sid,
        expectedUserTurnId: pending.expectedUserTurnId,
        replacementUserTurnId: targetReplacementId,
        expectedPrompt,
        ...(expectedFingerprint !== undefined ? { expectedFingerprint } : {})
      })
      if (!mountedRef.current || clientRef.current !== activeClient) return
      setPendingEditBySession((prev) => {
        const current = prev[sid]
        if (!current || current.replacementUserTurnId !== targetReplacementId) return prev
        if (res.present && res.matchesPrompt === true) {
          const next = { ...prev }
          delete next[sid]
          return next
        }
        if (res.present && res.matchesPrompt === false) {
          return {
            ...prev,
            [sid]: {
              ...current,
              phase: 'error',
              checking: false,
              replacementUserTurnId: null,
              error: zh
                ? '已有替换消息与本次编辑内容不一致。请关闭并查看最新记录。'
                : 'The replacement has different content. Close this edit to review the latest messages.'
            }
          }
        }
        return {
          ...prev,
          [sid]: {
            ...current,
            phase: 'unknown',
            checking: false,
            error: zh
              ? '暂未查到替换消息，稍后可以再次查询。'
              : 'No replacement found yet. Check again later.'
          }
        }
      })
    } catch (err) {
      if (!mountedRef.current || clientRef.current !== activeClient) return
      const code = parseRewriteErrorCode(err)
      setPendingEditBySession((prev) => {
        const current = prev[sid]
        if (!current || current.replacementUserTurnId !== targetReplacementId) return prev
        return {
          ...prev,
          [sid]: {
            ...current,
            phase: 'unknown',
            checking: false,
            error: formatRewriteError(code, zh)
          }
        }
      })
    }
  }, [copy.send, selectedSessionId])

  const handleAcknowledgeFailure = useCallback(
    async (failedUserMsgId: string) => {
      const activeClient = clientRef.current
      const sid = selectedSessionId
      if (!activeClient || !sid || !canMutate(sid) || !failedUserMsgId) return
      const existing = failureAckBySessionRef.current[sid]
      if (
        existing &&
        existing.id === failedUserMsgId &&
        (existing.state === 'pending' || existing.state === 'acked')
      ) {
        return
      }
      const nextPending = { id: failedUserMsgId, state: 'pending' as const }
      failureAckBySessionRef.current = {
        ...failureAckBySessionRef.current,
        [sid]: nextPending
      }
      setFailureAckBySession((prev) => ({ ...prev, [sid]: nextPending }))
      try {
        const ok = await activeClient.manage({
          action: 'acknowledgeFailure',
          sessionId: sid,
          failedUserMsgId
        })
        if (!mountedRef.current || clientRef.current !== activeClient) return
        if (ok !== true) throw new Error('unconfirmed')
        setFailureAckBySession((prev) => {
          const current = prev[sid]
          if (current && current.id !== failedUserMsgId) return prev
          return { ...prev, [sid]: { id: failedUserMsgId, state: 'acked' } }
        })
      } catch {
        if (!mountedRef.current || clientRef.current !== activeClient) return
        const zh = copy.send === '发送'
        setFailureAckBySession((prev) => {
          const current = prev[sid]
          if (current && current.id !== failedUserMsgId) return prev
          return {
            ...prev,
            [sid]: {
              id: failedUserMsgId,
              state: 'failed',
              error: zh
                ? '未能确认该失败提醒，请稍后重试。'
                : 'Could not acknowledge failure. Try again.'
            }
          }
        })
      }
    },
    [copy.send, selectedSessionId, canMutate]
  )

  const handleRequestTerminate = useCallback(async () => {
    const activeClient = clientRef.current
    const sid = selectedSessionId
    if (!activeClient || typeof activeClient.organize !== 'function' || !sid || !canMutate(sid))
      return
    const current = terminatePromptRef.current
    if (current && (current.phase === 'loading' || current.phase === 'terminating')) return
    const gen = ++terminateGenRef.current
    const loading: TerminatePromptState = { sessionId: sid, phase: 'loading', target: null }
    terminatePromptRef.current = loading
    setTerminatePrompt(loading)
    try {
      const res = await terminateApi(activeClient.organize).target(sid)
      if (
        !mountedRef.current ||
        clientRef.current !== activeClient ||
        historySessionRef.current !== sid ||
        terminateGenRef.current !== gen
      ) {
        return
      }
      if (res.target?.stopping) throw new Error('busy')
      setTerminatePrompt({ sessionId: sid, phase: 'confirm', target: res.target })
    } catch (err) {
      if (
        !mountedRef.current ||
        clientRef.current !== activeClient ||
        historySessionRef.current !== sid ||
        terminateGenRef.current !== gen
      ) {
        return
      }
      setTerminatePrompt({
        sessionId: sid,
        phase: 'error',
        target: null,
        error: formatTerminateError(err, copy.send === '发送')
      })
    }
  }, [copy.send, selectedSessionId, canMutate])

  const handleConfirmTerminate = useCallback(async () => {
    const activeClient = clientRef.current
    const sid = selectedSessionId
    const current = terminatePromptRef.current
    if (
      !activeClient ||
      typeof activeClient.organize !== 'function' ||
      !sid ||
      !canMutate(sid) ||
      !current ||
      current.sessionId !== sid ||
      current.phase !== 'confirm' ||
      !current.target
    ) {
      return
    }
    const boundTarget = current.target
    const gen = ++terminateGenRef.current
    const running: TerminatePromptState = {
      sessionId: sid,
      phase: 'terminating',
      target: boundTarget
    }
    terminatePromptRef.current = running
    setTerminatePrompt(running)
    try {
      await terminateApi(activeClient.organize).execute(sid, boundTarget)
      if (
        !mountedRef.current ||
        clientRef.current !== activeClient ||
        historySessionRef.current !== sid ||
        terminateGenRef.current !== gen
      ) {
        return
      }
      setTerminatePrompt(null)
    } catch (err) {
      if (
        !mountedRef.current ||
        clientRef.current !== activeClient ||
        historySessionRef.current !== sid ||
        terminateGenRef.current !== gen
      ) {
        return
      }
      setTerminatePrompt({
        sessionId: sid,
        phase: 'error',
        target: null,
        error: formatTerminateError(err, copy.send === '发送')
      })
    }
  }, [copy.send, selectedSessionId, canMutate])

  const handleCancelTerminate = useCallback(() => {
    if (terminatePromptRef.current?.phase === 'terminating') return
    terminateGenRef.current += 1
    terminatePromptRef.current = null
    setTerminatePrompt(null)
  }, [])

  const handleStop = useCallback(
    async (turnId: string) => {
      const activeClient = clientRef.current
      const sid = selectedSessionId
      if (!activeClient || !sid || !canMutate(sid) || stopping) return
      setStopping(true)
      try {
        await activeClient.stop(sid, turnId)
      } catch (err) {
        if (
          mountedRef.current &&
          clientRef.current === activeClient &&
          historySessionRef.current === sid
        ) {
          setHistoryError(errorMessage(err))
        }
      } finally {
        if (
          mountedRef.current &&
          clientRef.current === activeClient &&
          historySessionRef.current === sid
        ) {
          setStopping(false)
        }
      }
    },
    [selectedSessionId, stopping, canMutate]
  )

  const navigateList = useCallback(
    (delta: -1 | 1) => {
      if (orderedSessionRows.length === 0) return
      const index = orderedSessionRows.findIndex((row) => row.id === selectedSessionId)
      const nextIndex =
        index === -1
          ? delta > 0
            ? 0
            : orderedSessionRows.length - 1
          : Math.max(0, Math.min(orderedSessionRows.length - 1, index + delta))
      const nextRow = orderedSessionRows[nextIndex]
      if (nextRow) selectSession(nextRow.id)
    },
    [orderedSessionRows, selectSession, selectedSessionId]
  )

  // Global keyboard shortcuts: Cmd/Ctrl+K or '/' focuses search without stealing
  // keys from IME composition, dialogs, code editors, terminals, or tool panels.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const action = resolveGlobalSearchShortcut(event.key, {
        defaultPrevented: event.defaultPrevented,
        composing: event.isComposing,
        keyCode: event.keyCode,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        blocked: isGlobalSearchTargetBlocked(event.target),
        hasOpenModal: Boolean(document.querySelector(GLOBAL_SEARCH_MODAL_SELECTOR))
      })
      if (!action) return
      event.preventDefault()
      searchRef.current?.focus()
      if (action === 'focus-select') searchRef.current?.select()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  return (
    <div data-testid="next-shell" className="nx-shell">
      <SessionSidebar
        onLocate={(sessionId, turnId) => {
          if (turnId === undefined) selectSession(sessionId)
          else if (selectedSessionId === sessionId) void jumpToMessage(turnId)
        }}
        onManaged={() => {
          if (listDetached) resetListToTail()
        }}
        client={clientRef.current}
        onCreated={(id) => {
          const needsReset =
            hasActiveSessionFilters({
              search,
              archived,
              statusFilter,
              projectId: projectFilter,
              unreadOnly
            }) ||
            listDetached ||
            listUnsubRef.current === null
          if (needsReset) {
            const next = resetFiltersForNewSession({
              search,
              archived,
              sort,
              group,
              statusFilter,
              projectId: projectFilter,
              unreadOnly
            })
            resetListToTail()
            setSearch(next.search)
            setArchived(next.archived)
            setUnreadOnly(next.unreadOnly === true)
            setStatusFilter(next.statusFilter)
            setProjectFilter(next.projectId)
          }
          selectSession(id)
        }}
        copy={copy}
        searchRef={searchRef}
        search={search}
        archived={archived}
        unreadOnly={unreadOnly}
        sort={sort}
        group={group}
        statusFilter={statusFilter}
        projectFilter={projectFilter}
        listPage={listPage}
        listLoading={listLoading}
        listError={listError}
        onRetryList={resetListToTail}
        selectedSessionId={selectedSessionId}
        selectedSessionReadOnly={selectedSessionToolsBlocked}
        onSearchChange={(value) => {
          resetListToTail()
          setSearch(value)
        }}
        onArchivedToggle={() => {
          resetListToTail()
          setArchived((v) => !v)
          setStatusFilter('')
        }}
        onUnreadOnlyToggle={() => {
          resetListToTail()
          setUnreadOnly((v) => !v)
        }}
        onSortChange={(nextSort) => {
          resetListToTail()
          setSort(nextSort)
        }}
        onGroupChange={(nextGroup) => {
          resetListToTail()
          setGroup(nextGroup)
        }}
        onStatusFilterChange={(nextStatus) => {
          resetListToTail()
          setStatusFilter(nextStatus)
        }}
        onProjectFilterChange={(nextProjectId) => {
          resetListToTail()
          setProjectFilter(nextProjectId)
        }}
        onSelectSession={selectSession}
        onStepList={(direction) => void stepList(direction)}
        onNavigateList={navigateList}
        onOpenSelected={() => {
          if (selectedSessionId) composerRef.current?.focus()
        }}
      />

      <ConversationPane
        client={clientRef.current}
        copy={copy}
        connectionState={connectionState}
        disconnectReason={
          connectionState === 'disconnected' && revokedRef.current ? 'revoked' : disconnectReason
        }
        connectionError={connectionError}
        session={selectedSession}
        canMutate={canMutateSelected}
        messages={messages}
        expandedBodies={expandedBodies}
        historyLoading={historyLoading}
        historyError={historyError}
        jumpLoading={jumpLoading}
        jumpError={jumpError}
        jumpTarget={jumpTarget}
        hasOlder={hasOlder}
        hasNewer={hasNewer}
        isDetached={historyDetached}
        isPartialCoverage={isPartialCoverage}
        scrollRevision={scrollRevision}
        draft={activeDraft}
        draftError={draftError}
        quotes={activeQuotes}
        quoteError={activeQuoteError}
        composerRef={composerRef}
        pendingSend={activePending}
        pendingEdit={activePendingEdit}
        failureAck={activeFailureAck}
        terminatePrompt={terminatePrompt}
        clearedAttachmentInput={clearedAttachmentInput}
        stopping={stopping}
        onReconnect={() => {
          if (connectionState !== 'disconnected') return
          clearTimeout(reconnectTimer.current)
          // Keep revokedRef set until connect() returns a newly authorized connection.
          if (reconnectRef.current?.()) attempts.current = 0
        }}
        onLoadOlder={loadOlder}
        onLoadNewer={loadNewer}
        onBackToLatest={backToLatest}
        onJumpToMessage={jumpToMessage}
        onClearJumpError={() => setJumpError(null)}
        onLoadBodyMore={(row) => void handleLoadBodyMore(row)}
        onLoadBodyPrevSlice={(row) => void handleLoadBodyPrevSlice(row)}
        onCollapseBody={handleCollapseBody}
        onDraftChange={(value) => {
          if (!selectedSessionId || !canMutate(selectedSessionId)) return
          setDraftsBySession((prev) => setSessionContent(prev, selectedSessionId, value))
        }}
        onAddQuote={(quote) => {
          if (!selectedSessionId || !canMutate(selectedSessionId)) return
          const res = addQuote(quotesBySessionRef.current[selectedSessionId] ?? [], quote)
          if (!res.ok) {
            setQuoteErrorBySession((prev) =>
              setSessionContent(prev, selectedSessionId, quoteErrorText(res.error))
            )
            return
          }
          setQuoteErrorBySession((prev) => omitRecordKey(prev, selectedSessionId))
          updateQuotesBySession((prev) => setSessionContent(prev, selectedSessionId, res.quotes))
        }}
        onRemoveQuote={(id) => {
          if (!selectedSessionId) return
          setQuoteErrorBySession((prev) => omitRecordKey(prev, selectedSessionId))
          updateQuotesBySession((prev) =>
            setSessionContent(
              prev,
              selectedSessionId,
              removeQuote(prev[selectedSessionId] ?? [], id)
            )
          )
        }}
        onClearQuoteError={() => {
          if (!selectedSessionId) return
          setQuoteErrorBySession((prev) => omitRecordKey(prev, selectedSessionId))
        }}
        onSend={(mode, prepared) => void handleSend(mode, prepared)}
        onLookupAttachment={(inputId) => void handleCheckStatus(inputId)}
        onStop={(turnId) => void handleStop(turnId)}
        onCheckStatus={() => void handleCheckStatus()}
        onRestoreDraft={() => {
          if (!selectedSessionId || !activePending) return
          setDraftsBySession((prev) =>
            restoreSessionContent(prev, selectedSessionId, activePending.text)
          )
          if (activePending.quotes?.length) {
            const restored = activePending.quotes
            updateQuotesBySession((prev) =>
              restoreSessionContent(prev, selectedSessionId, restored)
            )
          }
        }}
        onAllowNewInput={() => {
          if (!selectedSessionId) return
          const pending = pendingBySessionRef.current[selectedSessionId]
          if (!pending || pending.phase !== 'unknown') return
          // Keep the unconfirmed inputId available for retryable lookup while letting
          // the user explicitly compose and send a new input with a fresh inputId.
          setDraftsBySession((prev) => restoreSessionContent(prev, selectedSessionId, pending.text))
          if (pending.quotes?.length) {
            const restored = pending.quotes
            updateQuotesBySession((prev) =>
              restoreSessionContent(prev, selectedSessionId, restored)
            )
          }
          setPendingBySession((prev) => {
            const current = prev[selectedSessionId]
            if (!current || current.inputId !== pending.inputId || current.phase !== 'unknown') {
              return prev
            }
            return { ...prev, [selectedSessionId]: { ...current, allowNewInput: true } }
          })
          composerRef.current?.focus()
        }}
        onDismissPending={() => {
          if (!selectedSessionId) return
          setPendingBySession((prev) => {
            const current = prev[selectedSessionId]
            if (!current || current.phase === 'sending' || current.phase === 'unknown') {
              return prev
            }
            const next = { ...prev }
            delete next[selectedSessionId]
            return next
          })
        }}
        onStartEdit={handleStartEdit}
        onEditChange={handleEditChange}
        onSubmitEdit={() => void handleSubmitEdit()}
        onCheckEdit={() => void handleCheckEdit()}
        onCancelEdit={handleCancelEdit}
        onAcknowledgeFailure={(failedUserMsgId) => void handleAcknowledgeFailure(failedUserMsgId)}
        onTailVisibleChange={handleTailVisibleChange}
        onRequestTerminate={() => void handleRequestTerminate()}
        onConfirmTerminate={() => void handleConfirmTerminate()}
        onCancelTerminate={handleCancelTerminate}
      />
    </div>
  )
}
