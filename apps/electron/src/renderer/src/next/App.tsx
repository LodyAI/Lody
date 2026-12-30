import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { connect, type Client, type Page, type Query, type Row } from './client'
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
  utf8ByteLength,
  type SessionGroup,
  type SessionSort
} from './helpers'
import { detectLocale, getCopy } from './i18n'
import { SessionSidebar } from './SessionSidebar'
import { useDraft } from './useDraft'
import type { ComposeMode } from './send-mode'
import type { AttachmentSubmitPayload } from './Attachments'
import {
  addQuote,
  removeQuote,
  sanitizeQuotesForWire,
  validateQuotes,
  type Quote,
  type QuoteValidationError
} from './quotes'

const LIST_PAGE_ROWS = 40
const HISTORY_PAGE_ROWS = 24
const MAX_HISTORY_WINDOW_PAGES = 3

function buildSessionsQuery(
  workspaceId: string,
  search: string,
  archived: boolean,
  sort: SessionSort,
  group: SessionGroup,
  statusFilter: string
): Query {
  return {
    kind: 'sessions',
    workspaceId,
    filter: {
      search: search.trim(),
      archived,
      ...(statusFilter ? { status: statusFilter } : {})
    },
    sort,
    group
  }
}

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
  const copy = useMemo(() => getCopy(detectLocale()), [])

  const clientRef = useRef<Client | null>(null)
  const mountedRef = useRef(true)
  const listUnsubRef = useRef<(() => void) | null>(null)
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
  const [connectionError, setConnectionError] = useState<string | null>(null)
  const previousOwner = useRef<string | null>(null)
  const [workspaceId, setWorkspaceId] = useState<string | null>(null)
  const [connectSeq, setConnectSeq] = useState(0)
  const attempts = useRef(0)
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const [search, setSearch] = useState('')
  const [archived, setArchived] = useState(false)
  const [sort, setSort] = useState<SessionSort>('updated')
  const [group, setGroup] = useState<SessionGroup>('none')
  const [statusFilter, setStatusFilter] = useState('')
  const [listPage, setListPage] = useState<Page | null>(null)
  const [listLoading, setListLoading] = useState(false)
  const [listError, setListError] = useState<string | null>(null)
  const [listDetached, setListDetached] = useState(false)

  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null)
  const [sessionHeader, setSessionHeader] = useState<Row | null>(null)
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
  quotesBySessionRef.current = quotesBySession
  const [quoteErrorBySession, setQuoteErrorBySession] = useState<Record<string, string | null>>({})
  const [pendingBySession, setPendingBySession] = useState<Record<string, PendingSendState>>({})
  const pendingBySessionRef = useRef<Record<string, PendingSendState>>({})
  pendingBySessionRef.current = pendingBySession
  const [clearedAttachmentInput, setClearedAttachmentInput] = useState<{
    sessionId: string
    inputId: string
    token: number
  } | null>(null)
  const clearedAttachmentTokenRef = useRef(0)
  const [expandedBodies, setExpandedBodies] = useState<Record<string, ExpandedBodyState>>({})
  const expandedBodiesRef = useRef<Record<string, ExpandedBodyState>>({})
  expandedBodiesRef.current = expandedBodies

  const orderedSessionRows = useMemo(
    () => (listPage ? [...listPage.items].reverse() : []),
    [listPage]
  )
  const selectedSession = sessionHeader?.id === selectedSessionId ? sessionHeader : null

  const activeDraft = selectedSessionId ? (draftsBySession[selectedSessionId] ?? '') : ''
  const activeQuotes = selectedSessionId ? (quotesBySession[selectedSessionId] ?? []) : []
  const activeQuoteError = selectedSessionId
    ? (quoteErrorBySession[selectedSessionId] ?? null)
    : null
  const activePending = selectedSessionId ? (pendingBySession[selectedSessionId] ?? null) : null
  const { error: draftError, clearSent } = useDraft({
    client: clientRef.current,
    sessionId: selectedSession?.id ?? null,
    pending: activePending?.phase === 'sending' || activePending?.phase === 'unknown',
    value: activeDraft,
    setValue(sid, body) {
      setDraftsBySession((prev) => (prev[sid] ? prev : { ...prev, [sid]: body }))
    },
    onStored(sid, body) {
      setDraftsBySession((prev) => {
        if (prev[sid] !== body) return prev
        const next = { ...prev }
        delete next[sid]
        return next
      })
    }
  })
  const messages = useMemo(() => flattenHistoryPages(historyPages), [historyPages])
  const hasOlder = Boolean(historyPages[0]?.before)
  const hasNewer = Boolean(historyPages[historyPages.length - 1]?.after)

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

  const stopHistoryWatch = useCallback(() => {
    const unsub = historyUnsubRef.current
    historyUnsubRef.current = null
    if (unsub) unsub()
  }, [])

  // The header (in particular Stop's target) must stay current while the
  // session is off screen, filtered out, or in a separate deep-linked window.
  useEffect(() => {
    const client = clientRef.current
    if (!client || connectionState !== 'connected' || !selectedSessionId) return
    return client.watch(
      { kind: 'session', workspaceId: client.workspaceId, sessionId: selectedSessionId },
      1,
      (page) => setSessionHeader(page.items[0] ?? null),
      (error) => {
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
        setSessionHeader(null)
        historyPagesRef.current = []
        setHistoryPages([])
        setHistoryError(errorMessage(error))
      }
    )
  }, [clearExpandedBodies, connectionState, selectedSessionId, stopHistoryWatch])

  // Establish and recover connection.
  useEffect(() => {
    mountedRef.current = true
    let activeClient: Client | null = null
    let cancelled = false

    setConnectionState('connecting')
    setConnectionError(null)

    const onDisconnect = (reason: 'lost' | 'revoked') => {
      if (cancelled || !mountedRef.current) return
      if (clientRef.current !== activeClient) return
      listEpochRef.current += 1
      historyPageEpochRef.current += 1
      bodyEpochRef.current += 1
      stopListWatch()
      stopHistoryWatch()
      clientRef.current = null
      setConnectionState('disconnected')
      setListDetached(false)
      setHistoryDetached(false)
      setListPage(null)
      setSessionHeader(null)
      historyPagesRef.current = []
      setHistoryPages([])
      setExpandedBodies({})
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
        previousOwner.current = null
        pendingBySessionRef.current = {}
        quotesBySessionRef.current = {}
        setWorkspaceId(null)
        setSelectedSessionId(null)
        setDraftsBySession({})
        setQuotesBySession({})
        setQuoteErrorBySession({})
        setPendingBySession({})
        return
      }
      // Clear in-flight flags and preserve drafts/quotes so user can re-verify or start a new input after reconnecting.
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
        setQuotesBySession((prev) => {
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

    void connect(onDisconnect).then(
      (nextClient) => {
        if (cancelled || !mountedRef.current) {
          nextClient.dispose()
          return
        }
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
          setSelectedSessionId(windowSession(nextClient.workspaceId))
          setDraftsBySession({})
          setQuotesBySession({})
          setQuoteErrorBySession({})
          setPendingBySession({})
        }
        setWorkspaceId(nextClient.workspaceId)
        setConnectionState('connected')
        setConnectionError(null)
      },
      (err: unknown) => {
        if (cancelled || !mountedRef.current) return
        clientRef.current = null
        setConnectionState('disconnected')
        setConnectionError(errorMessage(err) || copy.connectionFailed)
      }
    )

    return () => {
      cancelled = true
      mountedRef.current = false
      listEpochRef.current += 1
      historyPageEpochRef.current += 1
      bodyEpochRef.current += 1
      stopListWatch()
      stopHistoryWatch()
      if (activeClient) {
        if (clientRef.current === activeClient) clientRef.current = null
        activeClient.dispose()
      }
    }
  }, [connectSeq, copy.connectionFailed, copy.disconnected, stopHistoryWatch, stopListWatch])

  useEffect(() => {
    if (connectionState !== 'disconnected' || attempts.current >= 3) return
    const handle = setTimeout(
      () => {
        attempts.current++
        setConnectSeq((n) => n + 1)
      },
      500 * 2 ** attempts.current
    )
    reconnectTimer.current = handle
    return () => clearTimeout(handle)
  }, [connectionState])

  // Subscribe session list tail whenever filters or connection change.
  const listQuery = useMemo(
    () =>
      workspaceId
        ? buildSessionsQuery(workspaceId, search, archived, sort, group, statusFilter)
        : null,
    [archived, group, search, sort, statusFilter, workspaceId]
  )

  useEffect(() => {
    const client = clientRef.current
    if (!client || connectionState !== 'connected' || !listQuery) return
    if (listDetached) return

    listEpochRef.current += 1
    stopListWatch()
    setListLoading(true)
    setListError(null)
    listLoadingRef.current = true
    const done = (err: Error | null) => {
      listLoadingRef.current = false
      setListLoading(false)
      setListError(err?.message ?? null)
      if (err) setListDetached(true)
    }
    listUnsubRef.current = client.watch(
      listQuery,
      LIST_PAGE_ROWS,
      (page) => {
        done(null)
        setListPage(page)
        setSelectedSessionId((current) => current ?? page.items.at(-1)?.id ?? null)
      },
      done
    )
    return stopListWatch
  }, [connectionState, listDetached, listQuery, stopListWatch])

  const resetListToTail = useCallback(() => {
    listEpochRef.current += 1
    stopListWatch()
    listLoadingRef.current = false
    setListDetached(false)
    setListPage(null)
    setListError(null)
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
        // Avoid looping on a stalled empty cursor response.
        if (
          nextPage.items.length === 0 &&
          ((direction === 'next' && nextPage.before === cursor) ||
            (direction === 'prev' && nextPage.after === cursor))
        ) {
          setListPage({
            ...listPage,
            ...(direction === 'next' ? { before: null } : { after: null })
          })
          return
        }
        setListPage(nextPage)
        // Return to live watch when reaching the newest page again.
        if (nextPage.after === null) {
          setListDetached(false)
        }
      } catch (err) {
        if (clientRef.current !== client || epoch !== listEpochRef.current || !mountedRef.current) {
          return
        }
        // The underlying list changed while we were browsing. Reopen the
        // live page instead of keeping a cursor that can no longer succeed.
        if (errorMessage(err) === 'stale') setListDetached(false)
        else setListError(errorMessage(err))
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
    if (historyDetached) return

    historySessionRef.current = selectedSessionId
    stopHistoryWatch()
    historyLoadingRef.current = true
    setHistoryLoading(true)
    setHistoryError(null)
    const done = (err: Error | null) => {
      historyLoadingRef.current = false
      setHistoryLoading(false)
      setHistoryError(err?.message ?? null)
      if (err) setHistoryDetached(true)
    }
    historyUnsubRef.current = client.watch(
      historyQuery,
      HISTORY_PAGE_ROWS,
      (page) => {
        done(null)
        const nextPages = [page]
        historyPagesRef.current = nextPages
        setHistoryPages(nextPages)
        pruneExpandedBodies(nextPages)
        setScrollRevision((n) => n + 1)
      },
      done
    )
    return stopHistoryWatch
  }, [
    connectionState,
    historyDetached,
    historyQuery,
    pruneExpandedBodies,
    selectedSessionId,
    stopHistoryWatch
  ])

  const selectSession = useCallback(
    (sessionId: string) => {
      if (sessionId === selectedSessionId) return
      historyPageEpochRef.current += 1
      historySessionRef.current = sessionId
      stopHistoryWatch()
      clearExpandedBodies()
      historyLoadingRef.current = false
      const matched = orderedSessionRows.find((row) => row.id === sessionId) ?? null
      setSelectedSessionId(sessionId)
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
    [clearExpandedBodies, orderedSessionRows, selectedSessionId, stopHistoryWatch]
  )

  const stepHistory = useCallback(
    async (older: boolean): Promise<boolean> => {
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
        const page = await client.read(
          historyQuery,
          older ? { before: cursor } : { after: cursor },
          HISTORY_PAGE_ROWS
        )
        if (!current()) return false
        if (page.items.length === 0 && (older ? page.before : page.after) === cursor)
          throw new Error('gap')
        const retained = pages[0]?.revision === page.revision ? pages : []
        const next = older
          ? [page, ...retained].slice(0, MAX_HISTORY_WINDOW_PAGES)
          : [...retained, page].slice(-MAX_HISTORY_WINDOW_PAGES)
        historyPagesRef.current = next
        setHistoryPages(next)
        pruneExpandedBodies(next)
        if (!older && page.after === null) setHistoryDetached(false)
        setScrollRevision((n) => n + 1)
        return true
      } catch (err) {
        if (current()) setHistoryError(errorMessage(err))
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
  const loadOlder = useCallback(() => stepHistory(true), [stepHistory])
  const loadNewer = useCallback(() => stepHistory(false), [stepHistory])

  const backToLatest = useCallback(() => {
    if (!selectedSessionId) return
    historyPageEpochRef.current += 1
    stopHistoryWatch()
    clearExpandedBodies()
    historyLoadingRef.current = false
    historyPagesRef.current = []
    setHistoryPages([])
    setHistoryError(null)
    setJumpLoading(false)
    setJumpError(null)
    setJumpTarget(null)
    setHistoryDetached(false)
    setScrollRevision((n) => n + 1)
  }, [clearExpandedBodies, selectedSessionId, stopHistoryWatch])

  const jumpToMessage = useCallback(
    async (rawId: string): Promise<boolean> => {
      const targetId = rawId.trim()
      if (!targetId || utf8ByteLength(targetId) > 512) {
        setJumpError(copy.jumpMessageInvalid)
        return false
      }
      const client = clientRef.current
      const sid = selectedSessionId
      if (!client || !historyQuery || !sid) return false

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
      stopHistoryWatch
    ]
  )

  const handleLoadBodyMore = useCallback(
    async (row: Row) => {
      const client = clientRef.current
      const sid = selectedSessionId
      if (!client || !sid) return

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
          historySessionRef.current !== sid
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
    [copy.bodyLoadFailed, selectedSessionId]
  )

  const handleLoadBodyPrevSlice = useCallback(
    async (row: Row) => {
      const client = clientRef.current
      const sid = selectedSessionId
      const current = expandedBodiesRef.current[row.id]
      if (!client || !sid || !current || current.version !== row.version || current.loading) return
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
          historySessionRef.current !== sid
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
    [copy.bodyLoadFailed, selectedSessionId]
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
      if (!activeClient || !sid) return
      const rawDraft = prepared ? prepared.text : (draftsBySession[sid] ?? '')
      const text = rawDraft.trim()
      const attachments = prepared?.attachments
      const rawQuotes = prepared ? (prepared.quotes ?? []) : (quotesBySessionRef.current[sid] ?? [])
      const quoteErr = validateQuotes(rawQuotes)
      if (quoteErr) {
        setQuoteErrorBySession((prev) => ({ ...prev, [sid]: quoteErrorText(quoteErr) }))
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
      setQuoteErrorBySession((prev) => ({ ...prev, [sid]: null }))
      // Only clear composer draft/quotes when they match what is being submitted.
      setDraftsBySession((prev) => {
        if (!prepared) return { ...prev, [sid]: '' }
        return (prev[sid] ?? '').trim() === text ? { ...prev, [sid]: '' } : prev
      })
      if (wireQuotes) {
        const sentIds = JSON.stringify(wireQuotes.map((q) => [q.id, q.text]))
        setQuotesBySession((prev) => {
          const cur = prev[sid] ?? []
          if (!prepared || JSON.stringify(cur.map((q) => [q.id, q.text])) === sentIds) {
            const next = { ...prev }
            delete next[sid]
            return next
          }
          return prev
        })
      }

      const restoreQuotesIfEmpty = () => {
        if (!wireQuotes) return
        setQuotesBySession((prev) => (prev[sid]?.length ? prev : { ...prev, [sid]: wireQuotes }))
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
      selectedSessionId
    ]
  )

  const handleLookupAttachment = useCallback(
    async (inputId: string) => {
      const activeClient = clientRef.current
      const sid = selectedSessionId
      if (!activeClient || !sid || !inputId) return
      const existing = pendingBySessionRef.current[sid]
      if (existing?.phase === 'sending' || (existing?.inputId === inputId && existing.checking)) {
        return
      }
      const seed: PendingSendState =
        existing && existing.inputId === inputId
          ? { ...existing, checking: true }
          : { inputId, text: '', phase: 'unknown', checking: true }
      pendingBySessionRef.current = { ...pendingBySessionRef.current, [sid]: seed }
      setPendingBySession(pendingBySessionRef.current)
      try {
        const receipt = await activeClient.lookup(sid, inputId)
        if (!mountedRef.current || clientRef.current !== activeClient) return
        if (isAcceptedReceipt(receipt) && pendingBySessionRef.current[sid]?.inputId === inputId) {
          setClearedAttachmentInput({
            sessionId: sid,
            inputId,
            token: ++clearedAttachmentTokenRef.current
          })
        }
        setPendingBySession((prev) => {
          const current = prev[sid]
          if (!current || current.inputId !== inputId) return prev
          if (isAcceptedReceipt(receipt)) {
            return { ...prev, [sid]: { ...current, phase: 'confirmed', checking: false } }
          }
          if (receipt === 'rejected') {
            return {
              ...prev,
              [sid]: { ...current, phase: 'rejected', checking: false, error: copy.sendRejected }
            }
          }
          return {
            ...prev,
            [sid]: { ...current, phase: 'unknown', checking: false, error: copy.sendStillUnknown }
          }
        })
      } catch (err) {
        if (!mountedRef.current || clientRef.current !== activeClient) return
        setPendingBySession((prev) => {
          const current = prev[sid]
          if (!current || current.inputId !== inputId) return prev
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
    [copy.sendRejected, copy.sendStillUnknown, selectedSessionId]
  )

  const handleCheckStatus = useCallback(async () => {
    const activeClient = clientRef.current
    const sid = selectedSessionId
    const pending = sid ? pendingBySessionRef.current[sid] : undefined
    if (!activeClient || !sid || !pending || pending.phase !== 'unknown' || pending.checking) {
      return
    }

    const targetInputId = pending.inputId
    setPendingBySession((prev) => {
      const current = prev[sid]
      if (!current || current.inputId !== targetInputId) return prev
      return { ...prev, [sid]: { ...current, checking: true } }
    })

    try {
      const receipt = await activeClient.lookup(sid, targetInputId)
      if (!mountedRef.current || clientRef.current !== activeClient) {
        return
      }
      if (
        isAcceptedReceipt(receipt) &&
        pendingBySessionRef.current[sid]?.inputId === targetInputId
      ) {
        if (pending.text) clearSent(sid, pending.text)
        setClearedAttachmentInput({
          sessionId: sid,
          inputId: targetInputId,
          token: ++clearedAttachmentTokenRef.current
        })
        // Only discard the automatically restored copy. The user may have
        // started a different draft while the receipt query was in flight.
        setDraftsBySession((prev) =>
          pending.text && prev[sid]?.trim() === pending.text ? { ...prev, [sid]: '' } : prev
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
  }, [clearSent, copy.sendRejected, copy.sendStillUnknown, selectedSessionId])

  const handleStop = useCallback(
    async (turnId: string) => {
      const activeClient = clientRef.current
      const sid = selectedSessionId
      if (!activeClient || !sid || stopping) return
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
    [selectedSessionId, stopping]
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

  // Global keyboard shortcuts: Cmd/Ctrl+K or '/' focuses search.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        searchRef.current?.focus()
        searchRef.current?.select()
        return
      }
      if (
        event.key === '/' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !(
          event.target instanceof HTMLInputElement ||
          event.target instanceof HTMLTextAreaElement ||
          event.target instanceof HTMLSelectElement
        )
      ) {
        event.preventDefault()
        searchRef.current?.focus()
      }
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
          setSearch('')
          setArchived(false)
          setStatusFilter('')
          setListDetached(false)
          selectSession(id)
        }}
        copy={copy}
        searchRef={searchRef}
        search={search}
        archived={archived}
        sort={sort}
        group={group}
        statusFilter={statusFilter}
        listPage={listPage}
        listLoading={listLoading}
        listError={listError}
        onRetryList={resetListToTail}
        selectedSessionId={selectedSessionId}
        onSearchChange={(value) => {
          resetListToTail()
          setSearch(value)
        }}
        onArchivedToggle={() => {
          resetListToTail()
          setArchived((v) => !v)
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
        connectionError={connectionError}
        session={selectedSession}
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
        scrollRevision={scrollRevision}
        draft={activeDraft}
        draftError={draftError}
        quotes={activeQuotes}
        quoteError={activeQuoteError}
        composerRef={composerRef}
        pendingSend={activePending}
        clearedAttachmentInput={clearedAttachmentInput}
        stopping={stopping}
        onReconnect={() => {
          if (connectionState !== 'disconnected') return
          clearTimeout(reconnectTimer.current)
          attempts.current = 0
          setConnectSeq((n) => n + 1)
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
          if (!selectedSessionId) return
          setDraftsBySession((prev) => ({ ...prev, [selectedSessionId]: value }))
        }}
        onAddQuote={(quote) => {
          if (!selectedSessionId) return
          const res = addQuote(quotesBySessionRef.current[selectedSessionId] ?? [], quote)
          if (!res.ok) {
            setQuoteErrorBySession((prev) => ({
              ...prev,
              [selectedSessionId]: quoteErrorText(res.error)
            }))
            return
          }
          setQuoteErrorBySession((prev) => ({ ...prev, [selectedSessionId]: null }))
          setQuotesBySession((prev) => ({ ...prev, [selectedSessionId]: res.quotes }))
        }}
        onRemoveQuote={(id) => {
          if (!selectedSessionId) return
          setQuoteErrorBySession((prev) => ({ ...prev, [selectedSessionId]: null }))
          setQuotesBySession((prev) => ({
            ...prev,
            [selectedSessionId]: removeQuote(prev[selectedSessionId] ?? [], id)
          }))
        }}
        onClearQuoteError={() => {
          if (!selectedSessionId) return
          setQuoteErrorBySession((prev) => ({ ...prev, [selectedSessionId]: null }))
        }}
        onSend={(mode, prepared) => void handleSend(mode, prepared)}
        onLookupAttachment={(inputId) => void handleLookupAttachment(inputId)}
        onStop={(turnId) => void handleStop(turnId)}
        onCheckStatus={() => void handleCheckStatus()}
        onRestoreDraft={() => {
          if (!selectedSessionId || !activePending) return
          setDraftsBySession((prev) => ({
            ...prev,
            [selectedSessionId]: prev[selectedSessionId] || activePending.text
          }))
          if (activePending.quotes?.length) {
            const restored = activePending.quotes
            setQuotesBySession((prev) =>
              prev[selectedSessionId]?.length ? prev : { ...prev, [selectedSessionId]: restored }
            )
          }
        }}
        onAllowNewInput={() => {
          if (!selectedSessionId) return
          const pending = pendingBySessionRef.current[selectedSessionId]
          if (!pending || pending.phase !== 'unknown') return
          // Keep the unconfirmed inputId available for retryable lookup while letting
          // the user explicitly compose and send a new input with a fresh inputId.
          setDraftsBySession((prev) => ({
            ...prev,
            [selectedSessionId]: prev[selectedSessionId] || pending.text
          }))
          if (pending.quotes?.length) {
            const restored = pending.quotes
            setQuotesBySession((prev) =>
              prev[selectedSessionId]?.length ? prev : { ...prev, [selectedSessionId]: restored }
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
      />
    </div>
  )
}
