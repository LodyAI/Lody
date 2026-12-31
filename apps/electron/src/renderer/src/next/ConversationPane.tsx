import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject
} from 'react'
import type { Client, Row } from './client'
import { ComposerSuggest } from './ComposerSuggest'
import { ComposerModelPicker } from './ComposerModelPicker'
import {
  applyFileMentionSelection,
  fileMentionQueryKey,
  findFileMentionTrigger,
  isSameFileMentionTrigger,
  type FileMentionTrigger
} from './composer-suggest'
import { ConnectionPanel } from './ConnectionPanel'
import type { ConnectionState, DisconnectReason } from './connection-status'
import type { TailVisibilityState } from './auto-read'
import { asMessageDetail, asSessionDetail, canMutateSession, isReadOnlySession } from './helpers'
import { formatHistoryError, type Copy } from './i18n'
import { SettingsPanel } from './SettingsPanel'
import { MessageText } from './MessageText'
import { MessageAssets } from './MessageAssets'
import { MessageBlocks } from './MessageBlocks'
import { PendingPanel } from './PendingPanel'
import { QueuePanel } from './QueuePanel'
import { InlineInteractions } from './InlineInteractions'
import { Attachments, type AttachmentsHandle, type AttachmentSubmitPayload } from './Attachments'
import { extractPastedFiles } from './attachment-api'
import { extractQuoteText, type Quote } from './quotes'
import { findLastEditableUserRow, type PendingEditState } from './rewrite-api'
import type { TerminatePromptState } from './terminate-api'
import {
  getS3Copy,
  resolveComposeMode,
  type ActiveComposeChoice,
  type ComposeMode
} from './send-mode'
import { isNearBottom, shouldEnableBackToLatest } from './paging-state'

export type { ComposeMode } from './send-mode'

export type { ConnectionState } from './connection-status'

export interface PendingSendState {
  inputId: string
  text: string
  quotes?: Quote[]
  phase: 'sending' | 'unknown' | 'rejected' | 'confirmed'
  error?: string
  checking?: boolean
  /** User explicitly chose to compose a new input while keeping this lookup available. */
  allowNewInput?: boolean
}

export interface ExpandedBodyState {
  version: number
  /** Starting UTF-8 byte offset of `text` within the full message body. */
  startOffset: number
  /** Next UTF-8 byte offset to request from `client.body(...)`. */
  nextOffset: number
  /** Earlier slice start offsets so oversized messages can page without unbounded append. */
  prevSliceOffsets: number[]
  text: string
  more: boolean
  loading: boolean
  error?: string
}

interface ScrollAnchor {
  messageId: string
  offsetTop: number
}

export interface JumpTargetState {
  sessionId: string
  messageId: string
  token: number
}

interface ConversationPaneProps {
  copy: Copy
  client: Client | null
  connectionState: ConnectionState
  disconnectReason?: DisconnectReason | null
  connectionError: string | null
  session: Row | null
  canMutate?: boolean
  messages: Row[]
  expandedBodies: Record<string, ExpandedBodyState>
  historyLoading: boolean
  historyError: string | null
  jumpLoading: boolean
  jumpError: string | null
  jumpTarget: JumpTargetState | null
  hasOlder: boolean
  hasNewer: boolean
  isDetached: boolean
  isPartialCoverage?: boolean
  scrollRevision: number
  draft: string
  draftError: string | null
  quotes: Quote[]
  quoteError: string | null
  composerRef: RefObject<HTMLTextAreaElement | null>
  pendingSend: PendingSendState | null
  pendingEdit: PendingEditState | null
  failureAck?: { id: string; state: 'pending' | 'acked' | 'failed'; error?: string } | null
  terminatePrompt?: TerminatePromptState | null
  clearedAttachmentInput?: { sessionId: string; inputId: string; token: number } | null
  stopping: boolean
  onReconnect: () => void
  onLoadOlder: (anchor?: string) => Promise<boolean>
  onLoadNewer: (anchor?: string) => Promise<boolean>
  onBackToLatest: () => void
  onJumpToMessage: (messageId: string) => Promise<boolean>
  onClearJumpError: () => void
  onLoadBodyMore: (row: Row) => void
  onLoadBodyPrevSlice: (row: Row) => void
  onCollapseBody: (messageId: string) => void
  onDraftChange: (value: string) => void
  onAddQuote: (quote: Quote) => void
  onRemoveQuote: (id: string) => void
  onClearQuoteError: () => void
  onSend: (mode: ComposeMode, prepared?: AttachmentSubmitPayload) => void
  onLookupAttachment?: (inputId: string) => void
  onStop: (turnId: string) => void
  onCheckStatus: () => void
  onRestoreDraft: () => void
  onAllowNewInput: () => void
  onDismissPending: () => void
  onStartEdit: (expectedUserTurnId: string, body: string) => void
  onEditChange: (value: string) => void
  onSubmitEdit: () => void
  onCheckEdit: () => void
  onCancelEdit: () => void
  onAcknowledgeFailure: (failedUserMsgId: string) => void
  onRequestTerminate?: () => void
  onConfirmTerminate?: () => void
  onCancelTerminate?: () => void
  onTailVisibleChange?: (state: TailVisibilityState) => void
}

function roleLabel(role: string, copy: Copy): string {
  if (role === 'user') return copy.roleUser
  if (role === 'assistant') return copy.roleAssistant
  if (role === 'system') return copy.roleSystem
  return role
}

export function ConversationPane({
  copy,
  client,
  connectionState,
  disconnectReason = null,
  connectionError,
  session,
  canMutate: canMutateProp,
  messages,
  expandedBodies,
  historyLoading,
  historyError,
  jumpLoading,
  jumpError,
  jumpTarget,
  hasOlder,
  hasNewer,
  isDetached,
  isPartialCoverage = false,
  scrollRevision,
  draft,
  draftError,
  quotes,
  quoteError,
  composerRef,
  pendingSend,
  pendingEdit,
  failureAck = null,
  terminatePrompt = null,
  clearedAttachmentInput,
  stopping,
  onReconnect,
  onLoadOlder,
  onLoadNewer,
  onBackToLatest,
  onJumpToMessage,
  onClearJumpError,
  onLoadBodyMore,
  onLoadBodyPrevSlice,
  onCollapseBody,
  onDraftChange,
  onAddQuote,
  onRemoveQuote,
  onClearQuoteError,
  onSend,
  onLookupAttachment,
  onStop,
  onCheckStatus,
  onRestoreDraft,
  onAllowNewInput,
  onDismissPending,
  onStartEdit,
  onEditChange,
  onSubmitEdit,
  onCheckEdit,
  onCancelEdit,
  onAcknowledgeFailure,
  onRequestTerminate,
  onConfirmTerminate,
  onCancelTerminate,
  onTailVisibleChange
}: ConversationPaneProps) {
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const jumpInputRef = useRef<HTMLInputElement | null>(null)
  const lastScroll = useRef(0)
  const stickToBottomRef = useRef(true)
  const anchorRef = useRef<ScrollAnchor | null>(null)
  const prevSessionIdRef = useRef<string | null>(null)
  const lazyBusyRef = useRef(false)
  const mountedRef = useRef(true)
  const handledJumpTokenRef = useRef(0)
  const lastTailVisRef = useRef<string>('')
  const codeLabels = useMemo(
    () => ({
      copy: copy.copyCode,
      copied: copy.copiedMessageId,
      failed: copy.copyMessageIdFailed
    }),
    [copy]
  )
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [composeChoice, setComposeChoice] = useState<ActiveComposeChoice>('queue')
  const attachmentsRef = useRef<AttachmentsHandle | null>(null)
  const [pastedFiles, setPastedFiles] = useState<File[]>([])
  const pendingFilesBatchRef = useRef(false)
  const [dragActive, setDragActive] = useState(false)
  const [dropNotice, setDropNotice] = useState<string | null>(null)
  const dragDepthRef = useRef(0)
  const [stagedAttachmentCount, setStagedAttachmentCount] = useState(0)
  const [attachmentUploading, setAttachmentUploading] = useState(false)
  const [jumpOpen, setJumpOpen] = useState(false)
  const [jumpValue, setJumpValue] = useState('')
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null)
  const [copyErrorId, setCopyErrorId] = useState<string | null>(null)
  const [highlightedId, setHighlightedId] = useState<string | null>(null)
  const [isScrolledUp, setIsScrolledUp] = useState(false)
  const [mentionTrigger, setMentionTrigger] = useState<FileMentionTrigger | null>(null)
  const [mentionResult, setMentionResult] = useState<{ key: string; items: string[] }>({
    key: '',
    items: []
  })
  const [mentionActiveIndex, setMentionActiveIndex] = useState(0)
  const [mentionDismissedAt, setMentionDismissedAt] = useState<number | null>(null)
  const composingRef = useRef(false)
  const justEndedCompositionRef = useRef(false)
  const compositionResetTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const pendingCaretRef = useRef<number | null>(null)
  const s3 = getS3Copy(copy)
  const isZh = copy.send === '发送'
  const sessionId = session?.id ?? null
  const sessionDetail = session ? asSessionDetail(session) : null
  const isReadOnly = isReadOnlySession(session)
  const canReadBody = Boolean(sessionId && sessionDetail)
  const canMutate =
    Boolean(canMutateProp ?? canMutateSession(sessionId, session)) &&
    Boolean(sessionId) &&
    !isReadOnly
  const canReadReadOnlyBlocks =
    isReadOnly &&
    canReadBody &&
    connectionState === 'connected' &&
    Boolean(client && typeof client.blocks === 'function')
  const activeSessionIdRef = useRef<string | null>(sessionId)
  activeSessionIdRef.current = sessionId
  const clientRef = useRef<Client | null>(client)
  clientRef.current = client
  const connectedRef = useRef(connectionState === 'connected')
  connectedRef.current = connectionState === 'connected'
  const uploadEpochRef = useRef(0)
  const prevUploadScopeRef = useRef<{
    client: Client | null
    sessionId: string | null
    connected: boolean
  }>({ client, sessionId, connected: connectionState === 'connected' })
  if (
    prevUploadScopeRef.current.client !== client ||
    prevUploadScopeRef.current.sessionId !== sessionId ||
    prevUploadScopeRef.current.connected !== (connectionState === 'connected')
  ) {
    uploadEpochRef.current += 1
    prevUploadScopeRef.current = {
      client,
      sessionId,
      connected: connectionState === 'connected'
    }
  }
  const canMutateRef = useRef(canMutate)
  canMutateRef.current = canMutate
  const canSuggestFiles =
    canMutate &&
    connectionState === 'connected' &&
    Boolean(client && typeof client.files === 'function') &&
    Boolean(sessionId && sessionDetail?.projectId && !sessionDetail?.archived)
  const mentionScopeKey =
    canSuggestFiles && client && sessionId ? `${client.workspaceId}\0${sessionId}` : ''
  const currentMentionKey = fileMentionQueryKey(mentionScopeKey, mentionTrigger)
  const activeMentionItems =
    currentMentionKey && mentionResult.key === currentMentionKey ? mentionResult.items : []
  const activeTurnId = canMutate ? sessionDetail?.activeTurnId?.trim() || null : null
  const lastLiveHistoryRow =
    !isDetached && !hasNewer && messages.length > 0 ? messages[messages.length - 1] : null
  const interactionRefreshSignal = canMutate
    ? `${session?.version ?? ''}\0${activeTurnId ?? ''}\0${lastLiveHistoryRow ? `${lastLiveHistoryRow.id}:${lastLiveHistoryRow.version}` : ''}`
    : undefined
  const failedUserMsgId =
    canMutate &&
    sessionDetail &&
    !sessionDetail.archived &&
    typeof sessionDetail.failedUserMsgId === 'string' &&
    sessionDetail.failedUserMsgId.length > 0
      ? sessionDetail.failedUserMsgId
      : null
  const matchingFailureAck =
    failedUserMsgId && failureAck?.id === failedUserMsgId ? failureAck : null
  const showFailureBanner =
    Boolean(failedUserMsgId) &&
    connectionState === 'connected' &&
    (!matchingFailureAck || matchingFailureAck.state === 'failed')
  const activeTerminatePrompt =
    canMutate && terminatePrompt && sessionId && terminatePrompt.sessionId === sessionId
      ? terminatePrompt
      : null
  const lastEditableUserRow =
    canMutate && client && typeof client.rewrite === 'function'
      ? findLastEditableUserRow(messages, {
          connected: connectionState === 'connected',
          archived: Boolean(sessionDetail?.archived),
          isDetached,
          hasNewer
        })
      : null
  const pendingEditRowVisible = Boolean(
    pendingEdit &&
    messages.some((row) => {
      const detail = asMessageDetail(row)
      const turnId = detail?.turnId?.trim() || row.id
      return detail?.role === 'user' && turnId === pendingEdit.expectedUserTurnId
    })
  )
  const prevActiveTurnRef = useRef<string | null>(activeTurnId)
  const composeMode = resolveComposeMode(composeChoice, activeTurnId)
  const sendLabel =
    composeMode.mode === 'queue'
      ? s3.actionQueue
      : composeMode.mode === 'steer'
        ? s3.actionSteer
        : composeMode.mode === 'interruptAndSend'
          ? s3.actionInterrupt
          : copy.send
  const canSend =
    canMutate &&
    connectionState === 'connected' &&
    Boolean(sessionId) &&
    (draft.trim().length > 0 || quotes.length > 0 || stagedAttachmentCount > 0) &&
    !attachmentUploading &&
    !(stagedAttachmentCount > 0 && composeMode.mode === 'steer') &&
    pendingSend?.phase !== 'sending' &&
    (pendingSend?.phase !== 'unknown' || Boolean(pendingSend.allowNewInput)) &&
    !sessionDetail?.archived

  const triggerSend = () => {
    if (!canSend || pendingFilesBatchRef.current) return
    const handle = attachmentsRef.current
    if (handle?.isBusy()) return
    if (handle?.hasStagedFiles()) {
      const originSessionId = sessionId
      const originClient = client
      const originEpoch = uploadEpochRef.current
      void handle.uploadForSend(draft, composeMode).then((payload) => {
        if (
          payload &&
          mountedRef.current &&
          uploadEpochRef.current === originEpoch &&
          clientRef.current === originClient &&
          activeSessionIdRef.current === originSessionId &&
          connectedRef.current &&
          canMutateRef.current
        ) {
          onSend(payload.mode, payload)
        }
      })
      return
    }
    onSend(composeMode)
  }

  const enqueueIncomingFiles = (files: File[]): boolean => {
    if (files.length === 0) return false
    if (pendingFilesBatchRef.current) {
      setDropNotice(
        isZh
          ? '上一批附件尚未处理完，请稍后再添加。'
          : 'The previous attachment batch is still pending. Please try again in a moment.'
      )
      return false
    }
    pendingFilesBatchRef.current = true
    setPastedFiles(files)
    return true
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      uploadEpochRef.current += 1
      clearTimeout(copyTimerRef.current)
      clearTimeout(highlightTimerRef.current)
      clearTimeout(compositionResetTimerRef.current)
    }
  }, [])

  // Reset scroll sticking, jump controls, and copy feedback when switching sessions.
  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId
      stickToBottomRef.current = true
      anchorRef.current = null
      clearTimeout(copyTimerRef.current)
      clearTimeout(highlightTimerRef.current)
      setComposeChoice('queue')
      pendingFilesBatchRef.current = false
      setPastedFiles([])
      setStagedAttachmentCount(0)
      setAttachmentUploading(false)
      setJumpOpen(false)
      setJumpValue('')
      setCopiedMessageId(null)
      setCopyErrorId(null)
      setHighlightedId(null)
      setIsScrolledUp(false)
      setMentionTrigger(null)
      setMentionResult({ key: '', items: [] })
      setMentionActiveIndex(0)
      setMentionDismissedAt(null)
      composingRef.current = false
      justEndedCompositionRef.current = false
      clearTimeout(compositionResetTimerRef.current)
      pendingCaretRef.current = null
      dragDepthRef.current = 0
      setDragActive(false)
      setDropNotice(null)
    }
  }, [sessionId])

  useEffect(() => {
    if (connectionState !== 'connected') {
      pendingFilesBatchRef.current = false
      setPastedFiles([])
      dragDepthRef.current = 0
      setDragActive(false)
      setDropNotice(null)
    }
  }, [connectionState])

  useEffect(() => {
    if (!canSuggestFiles) {
      setMentionTrigger(null)
      setMentionResult({ key: '', items: [] })
      setMentionActiveIndex(0)
      setMentionDismissedAt(null)
    }
  }, [canSuggestFiles])

  useLayoutEffect(() => {
    const caret = pendingCaretRef.current
    if (caret === null) return
    pendingCaretRef.current = null
    const el = composerRef.current
    if (!el) return
    el.focus()
    el.setSelectionRange(caret, caret)
  }, [composerRef, draft])

  const closeMentionSuggest = useCallback((dismissAt?: number) => {
    if (dismissAt !== undefined) setMentionDismissedAt(dismissAt)
    setMentionTrigger(null)
    setMentionResult({ key: '', items: [] })
    setMentionActiveIndex(0)
  }, [])

  const handleMentionItemsChange = useCallback((items: string[], key: string) => {
    setMentionResult({ key, items })
  }, [])

  const syncMentionTrigger = useCallback(
    (value: string, caret: number | null) => {
      if (!canSuggestFiles || composingRef.current || caret === null) {
        closeMentionSuggest()
        return
      }
      const next = findFileMentionTrigger(value, caret)
      if (!next) {
        setMentionDismissedAt(null)
        setMentionTrigger(null)
        setMentionResult({ key: '', items: [] })
        setMentionActiveIndex(0)
        return
      }
      if (mentionDismissedAt !== null && next.start === mentionDismissedAt) return
      setMentionDismissedAt(null)
      setMentionTrigger((prev) => {
        if (isSameFileMentionTrigger(prev, next)) return prev
        // Immediately drop stale candidates before React commits ComposerSuggest's effect.
        setMentionResult({ key: '', items: [] })
        setMentionActiveIndex(0)
        return next
      })
    },
    [canSuggestFiles, closeMentionSuggest, mentionDismissedAt]
  )

  const handleSelectMention = useCallback(
    (path: string, expectedKey?: string) => {
      if (!mentionTrigger || !currentMentionKey) return
      if (expectedKey !== undefined && expectedKey !== currentMentionKey) return
      if (!activeMentionItems.includes(path)) return
      const applied = applyFileMentionSelection(draft, mentionTrigger, path)
      if (!applied) return
      pendingCaretRef.current = applied.caret
      onDraftChange(applied.value)
      closeMentionSuggest()
    },
    [
      activeMentionItems,
      closeMentionSuggest,
      currentMentionKey,
      draft,
      mentionTrigger,
      onDraftChange
    ]
  )

  useEffect(() => {
    if (jumpOpen) {
      jumpInputRef.current?.focus()
      jumpInputRef.current?.select()
    }
  }, [jumpOpen])

  // Never silently re-bind steer / interruptAndSend onto a newer active turn.
  useEffect(() => {
    if (prevActiveTurnRef.current !== activeTurnId) {
      prevActiveTurnRef.current = activeTurnId
      setComposeChoice('queue')
    }
  }, [activeTurnId])

  // Auto-resize composer textarea within bounded height.
  useEffect(() => {
    const el = composerRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`
  }, [composerRef, draft])

  const captureFirstVisibleAnchor = (): ScrollAnchor | null => {
    const container = scrollerRef.current
    if (!container) return null
    const containerTop = container.getBoundingClientRect().top
    const nodes = container.querySelectorAll<HTMLElement>('[data-message-id]')
    for (const node of nodes) {
      const rect = node.getBoundingClientRect()
      if (rect.bottom > containerTop + 4) {
        const messageId = node.dataset.messageId
        if (messageId) {
          return {
            messageId,
            offsetTop: rect.top - containerTop
          }
        }
      }
    }
    return null
  }

  const loadPage = async (older: boolean, button = false) => {
    const container = scrollerRef.current
    if (!container || !(older ? hasOlder : hasNewer) || historyLoading || lazyBusyRef.current)
      return
    lazyBusyRef.current = true
    // Buttons must reveal the requested page. Scroll paging keeps the visible row
    // fixed even when trimming the other end of the three-page window.
    const edge = older ? messages.at(0) : messages.at(-1)
    const previous = captureFirstVisibleAnchor()
    anchorRef.current =
      button && edge
        ? { messageId: edge.id, offsetTop: older ? container.clientHeight - 60 : 0 }
        : previous
    stickToBottomRef.current = false
    try {
      const moved = await (older ? onLoadOlder : onLoadNewer)(anchorRef.current?.messageId)
      if (!moved && prevSessionIdRef.current === sessionId) anchorRef.current = previous
    } finally {
      lazyBusyRef.current = false
    }
  }

  // Restore scroll anchor after prepending/appending pages, jump to anchor, or follow tail.
  useLayoutEffect(() => {
    const container = scrollerRef.current
    if (!container || (historyLoading && lazyBusyRef.current)) return
    if (
      jumpTarget &&
      jumpTarget.sessionId === sessionId &&
      jumpTarget.token !== handledJumpTokenRef.current
    ) {
      const target = Array.from(container.querySelectorAll<HTMLElement>('[data-message-id]')).find(
        (node) => node.dataset.messageId === jumpTarget.messageId
      )
      if (target) {
        handledJumpTokenRef.current = jumpTarget.token
        anchorRef.current = null
        stickToBottomRef.current = false
        const containerRect = container.getBoundingClientRect()
        const targetRect = target.getBoundingClientRect()
        const desiredOffset =
          targetRect.height < container.clientHeight
            ? (container.clientHeight - targetRect.height) / 2
            : 16
        const delta = targetRect.top - containerRect.top - desiredOffset
        if (Math.abs(delta) > 0.5) {
          container.scrollTop += delta
        }
        lastScroll.current = container.scrollTop
        clearTimeout(highlightTimerRef.current)
        setHighlightedId(jumpTarget.messageId)
        highlightTimerRef.current = setTimeout(() => {
          if (mountedRef.current) {
            setHighlightedId((cur) => (cur === jumpTarget.messageId ? null : cur))
          }
        }, 2000)
        return
      }
    }
    const anchor = anchorRef.current
    if (anchor) {
      const target = Array.from(container.querySelectorAll<HTMLElement>('[data-message-id]')).find(
        (node) => node.dataset.messageId === anchor.messageId
      )
      if (target) {
        const containerTop = container.getBoundingClientRect().top
        const delta = target.getBoundingClientRect().top - containerTop - anchor.offsetTop
        if (Math.abs(delta) > 0.5) {
          container.scrollTop += delta
        }
      }
      lastScroll.current = container.scrollTop
      anchorRef.current =
        !stickToBottomRef.current && !isDetached ? captureFirstVisibleAnchor() : null
      return
    }
    if (stickToBottomRef.current && !isDetached) {
      container.scrollTop = container.scrollHeight
      lastScroll.current = container.scrollTop
    }
  }, [historyLoading, isDetached, jumpTarget, messages, scrollRevision, sessionId])

  const emitTailVisibility = useCallback(() => {
    if (!onTailVisibleChange || !sessionId) return
    const container = scrollerRef.current
    const last = messages.at(-1)
    let tailId: string | null = null
    let visible = false
    if (container && last && !isDetached && !hasNewer && !historyLoading) {
      const nearBottom =
        stickToBottomRef.current ||
        isNearBottom(container.scrollHeight, container.scrollTop, container.clientHeight)
      if (nearBottom) {
        const node = Array.from(container.querySelectorAll<HTMLElement>('[data-message-id]')).find(
          (el) => el.dataset.messageId === last.id
        )
        if (node) {
          const cRect = container.getBoundingClientRect()
          const nRect = node.getBoundingClientRect()
          tailId = last.id
          visible = nRect.bottom <= cRect.bottom + 8 && nRect.bottom > cRect.top
        }
      }
    }
    const key = `${sessionId}\0${tailId ?? ''}\0${visible ? 1 : 0}`
    if (lastTailVisRef.current === key) return
    lastTailVisRef.current = key
    onTailVisibleChange({ sessionId, tailId, visible })
  }, [hasNewer, historyLoading, isDetached, messages, onTailVisibleChange, sessionId])

  useLayoutEffect(() => {
    emitTailVisibility()
  }, [emitTailVisibility, scrollRevision])

  useEffect(() => {
    if (!onTailVisibleChange) return
    const onResize = () => emitTailVisibility()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [emitTailVisibility, onTailVisibleChange])

  const handleCopyMessageId = async (messageId: string) => {
    clearTimeout(copyTimerRef.current)
    const activeSession = sessionId
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('clipboard unavailable')
      }
      await navigator.clipboard.writeText(messageId)
      if (!mountedRef.current || prevSessionIdRef.current !== activeSession) return
      setCopyErrorId(null)
      setCopiedMessageId(messageId)
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) {
          setCopiedMessageId((cur) => (cur === messageId ? null : cur))
        }
      }, 1600)
    } catch {
      if (!mountedRef.current || prevSessionIdRef.current !== activeSession) return
      setCopiedMessageId(null)
      setCopyErrorId(messageId)
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) {
          setCopyErrorId((cur) => (cur === messageId ? null : cur))
        }
      }, 2200)
    }
  }

  const handleJumpSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canMutate) return
    const targetId = jumpValue.trim()
    if (!targetId || connectionState !== 'connected') return
    const activeSession = sessionId
    const ok = await onJumpToMessage(targetId)
    if (ok && mountedRef.current && prevSessionIdRef.current === activeSession) {
      setJumpOpen(false)
      setJumpValue('')
    }
  }

  // Track whether user stays near bottom for live streaming follow.
  const handleScroll = () => {
    const container = scrollerRef.current
    if (!container) return
    const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight
    const delta = container.scrollTop - lastScroll.current
    lastScroll.current = container.scrollTop
    const nearBottom = isNearBottom(
      container.scrollHeight,
      container.scrollTop,
      container.clientHeight
    )
    stickToBottomRef.current = nearBottom
    setIsScrolledUp((prev) => (prev === !nearBottom ? prev : !nearBottom))
    if (!lazyBusyRef.current) {
      anchorRef.current = nearBottom ? null : captureFirstVisibleAnchor()
    }
    if (delta < 0 && container.scrollTop < 120) void loadPage(true)
    if (delta > 0 && distanceFromBottom < 120) void loadPage(false)
    emitTailVisibility()
  }

  const handleComposerKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || composingRef.current || event.keyCode === 229) {
      return
    }
    if (justEndedCompositionRef.current) {
      justEndedCompositionRef.current = false
      clearTimeout(compositionResetTimerRef.current)
      if (event.key === 'Enter') return
    }
    if (mentionTrigger) {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeMentionSuggest(mentionTrigger.start)
        return
      }
      if (activeMentionItems.length > 0) {
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          setMentionActiveIndex((prev) => (prev + 1) % activeMentionItems.length)
          return
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault()
          setMentionActiveIndex(
            (prev) => (prev - 1 + activeMentionItems.length) % activeMentionItems.length
          )
          return
        }
        if (
          (event.key === 'Enter' || event.key === 'Tab') &&
          !event.shiftKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey
        ) {
          const picked =
            activeMentionItems[Math.min(mentionActiveIndex, activeMentionItems.length - 1)] ??
            activeMentionItems[0]
          if (picked) {
            event.preventDefault()
            handleSelectMention(picked, currentMentionKey)
            return
          }
        }
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      triggerSend()
    }
  }

  const canAcceptFileDrop =
    canMutate &&
    connectionState === 'connected' &&
    Boolean(client?.attachments) &&
    !sessionDetail?.archived &&
    !pendingEdit &&
    !attachmentUploading &&
    pendingSend?.phase !== 'sending' &&
    (pendingSend?.phase !== 'unknown' || Boolean(pendingSend.allowNewInput))

  const hasDraggedFiles = (dt: DataTransfer | null) =>
    Boolean(dt && Array.from(dt.types ?? []).includes('Files'))

  const hasOpenModal = () =>
    Array.from(
      document.querySelectorAll(
        '[role="dialog"], [aria-modal="true"], [data-testid="next-workspace-tool"]'
      )
    ).some((el) =>
      el.hasAttribute('popover') ? el.matches(':popover-open') : el.getClientRects().length > 0
    )

  const handleDragEnter = (event: React.DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return
    event.preventDefault()
    dragDepthRef.current += 1
    if (canAcceptFileDrop && !hasOpenModal()) {
      setDragActive(true)
    }
  }

  const handleDragOver = (event: React.DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return
    event.preventDefault()
    const allowed = canAcceptFileDrop && !hasOpenModal()
    event.dataTransfer.dropEffect = allowed ? 'copy' : 'none'
    setDragActive(allowed)
  }

  const handleDragLeave = (event: React.DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) {
      setDragActive(false)
    }
  }

  const handleDrop = (event: React.DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return
    event.preventDefault()
    dragDepthRef.current = 0
    setDragActive(false)
    if (!canAcceptFileDrop || hasOpenModal()) return

    const dt = event.dataTransfer
    const files: File[] = []
    let skippedDirectory = false
    if (dt.items && dt.items.length > 0) {
      for (let i = 0; i < dt.items.length; i += 1) {
        const item = dt.items[i]
        if (!item || item.kind !== 'file') continue
        const entry = (
          item as DataTransferItem & {
            webkitGetAsEntry?: () => { isDirectory?: boolean } | null
          }
        ).webkitGetAsEntry?.()
        if (entry?.isDirectory) {
          skippedDirectory = true
          continue
        }
        const file = item.getAsFile()
        if (file) files.push(file)
      }
    } else {
      files.push(...extractPastedFiles(dt))
    }

    if (skippedDirectory) {
      setDropNotice(isZh ? '不支持拖放文件夹。' : 'Folders cannot be dropped.')
    } else {
      setDropNotice(null)
    }
    if (files.length > 0) {
      enqueueIncomingFiles(files)
    }
  }

  return (
    <main
      className="nx-main"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {dragActive ? (
        <div className="nx-drop-overlay" data-testid="next-drop-overlay" aria-hidden="true">
          <span>{isZh ? '松开以添加附件' : 'Drop files to attach'}</span>
        </div>
      ) : null}
      <header className="nx-header nx-drag-region">
        <div className="nx-header-main">
          {session ? (
            <>
              <h1 className="nx-header-title">{session.body.trim() || copy.untitledSession}</h1>
              {sessionDetail?.projectName ? (
                <span className="nx-header-subtitle">{sessionDetail.projectName}</span>
              ) : null}
              {isReadOnly ? (
                <span className="nx-message-tag" data-testid="next-session-readonly">
                  {isZh ? '只读' : 'Read-only'}
                </span>
              ) : null}
            </>
          ) : (
            <h1 className="nx-header-title">{copy.appName}</h1>
          )}
        </div>

        <div className="nx-header-actions nx-no-drag">
          {activeTurnId ? (
            <button
              type="button"
              data-testid="next-stop"
              className="nx-btn-stop nx-focusable"
              disabled={stopping || connectionState !== 'connected'}
              onClick={() => onStop(activeTurnId)}
            >
              {stopping ? copy.stopping : copy.stop}
            </button>
          ) : null}
          {canMutate &&
          client &&
          typeof client.organize === 'function' &&
          session &&
          !sessionDetail?.archived &&
          onRequestTerminate ? (
            <button
              type="button"
              data-testid="next-terminate"
              className="nx-btn-ghost nx-focusable"
              disabled={
                connectionState !== 'connected' ||
                activeTerminatePrompt?.phase === 'loading' ||
                activeTerminatePrompt?.phase === 'terminating'
              }
              onClick={onRequestTerminate}
            >
              {activeTerminatePrompt?.phase === 'terminating'
                ? isZh
                  ? '正在终止…'
                  : 'Terminating…'
                : isZh
                  ? '终止实例'
                  : 'Terminate'}
            </button>
          ) : null}

          <SettingsPanel />
          <ConnectionPanel
            client={client}
            copy={copy}
            connectionState={connectionState}
            disconnectReason={disconnectReason}
            onReconnect={onReconnect}
          />
        </div>
      </header>

      {!session ? (
        <div className="nx-center-state">
          {connectionState === 'disconnected' && connectionError
            ? connectionError
            : historyError
              ? formatHistoryError(historyError, copy)
              : copy.selectSession}
        </div>
      ) : (
        <>
          <div className="nx-history-bar nx-no-drag" style={{ flexWrap: 'wrap' }}>
            <button
              type="button"
              data-testid="next-older"
              className="nx-btn-ghost nx-focusable"
              disabled={!hasOlder || historyLoading || connectionState !== 'connected'}
              onClick={() => void loadPage(true, true)}
            >
              {copy.loadOlder}
            </button>
            <button
              type="button"
              data-testid="next-newer"
              className="nx-btn-ghost nx-focusable"
              disabled={!hasNewer || historyLoading || connectionState !== 'connected'}
              onClick={() => void loadPage(false, true)}
            >
              {copy.loadNewer}
            </button>
            <button
              type="button"
              data-testid="next-latest"
              className="nx-btn-ghost nx-focusable"
              disabled={
                !shouldEnableBackToLatest(
                  isDetached,
                  hasNewer,
                  isScrolledUp,
                  connectionState === 'connected'
                )
              }
              onClick={() => {
                stickToBottomRef.current = true
                anchorRef.current = null
                setIsScrolledUp(false)
                onBackToLatest()
              }}
            >
              {copy.backToLatest}
            </button>
            {isPartialCoverage ? (
              <span className="nx-message-tag" data-testid="next-history-partial">
                {isZh ? '部分历史' : 'Partial history'}
              </span>
            ) : null}
            {isReadOnly ? null : (
              <button
                type="button"
                data-testid="next-jump-toggle"
                className="nx-btn-ghost nx-focusable"
                aria-expanded={jumpOpen}
                disabled={connectionState !== 'connected' || !canMutate}
                onClick={() => {
                  if (jumpOpen) onClearJumpError()
                  setJumpOpen((v) => !v)
                }}
              >
                {copy.jumpMessage}
              </button>
            )}
            {canMutate && jumpOpen ? (
              <form
                data-testid="next-jump-form"
                onSubmit={(event) => void handleJumpSubmit(event)}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
              >
                <input
                  ref={jumpInputRef}
                  type="text"
                  data-testid="next-jump-input"
                  value={jumpValue}
                  placeholder={copy.jumpMessagePlaceholder}
                  aria-label={copy.jumpMessagePlaceholder}
                  disabled={connectionState !== 'connected'}
                  onChange={(event) => {
                    setJumpValue(event.target.value)
                    if (jumpError) onClearJumpError()
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault()
                      setJumpOpen(false)
                      onClearJumpError()
                    }
                  }}
                  style={{
                    width: 196,
                    height: 26,
                    paddingInline: 8,
                    border: 0,
                    borderRadius: 7,
                    background: 'var(--nx-bg-well)',
                    boxShadow: 'var(--nx-shadow-inset)',
                    color: 'var(--nx-label)',
                    fontFamily: 'var(--nx-mono)',
                    fontSize: 11.5
                  }}
                />
                <button
                  type="submit"
                  data-testid="next-jump-submit"
                  className="nx-btn-ghost nx-focusable"
                  disabled={jumpLoading || connectionState !== 'connected' || !jumpValue.trim()}
                >
                  {jumpLoading ? copy.jumpingMessage : copy.jumpMessageSubmit}
                </button>
              </form>
            ) : null}
          </div>
          {jumpError ? (
            <div
              role="status"
              data-testid="next-jump-error"
              className="nx-banner nx-no-drag"
              data-tone="error"
              style={{ marginBlockEnd: 0, maxWidth: 760, width: 'calc(100% - 48px)' }}
            >
              <span>{jumpError}</span>
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                onClick={onClearJumpError}
              >
                {copy.dismiss}
              </button>
            </div>
          ) : null}

          <div
            ref={scrollerRef}
            data-testid="next-history"
            className="nx-history nx-scroll nx-no-drag"
            onScroll={handleScroll}
          >
            <div className="nx-history-inner">
              {historyError ? (
                <div className="nx-banner" data-tone="error">
                  <span>{formatHistoryError(historyError, copy)}</span>
                </div>
              ) : null}
              {messages.length === 0 ? (
                <div className="nx-center-state">
                  {historyLoading
                    ? copy.loadingMessages
                    : hasOlder || hasNewer
                      ? isZh
                        ? '此区间暂无可见消息，可继续翻页。'
                        : 'No visible messages in this range. Continue paging.'
                      : copy.noMessages}
                </div>
              ) : (
                messages.map((row) => {
                  if (row.detail?.kind === 'unavailable') {
                    return (
                      <article className="nx-message" key={row.id} data-message-id={row.id}>
                        <div className="nx-message-head">{copy.messageUnavailable}</div>
                      </article>
                    )
                  }
                  const detail = asMessageDetail(row)
                  const role = detail?.role || 'assistant'
                  const rawExpanded = expandedBodies[row.id]
                  const expanded =
                    rawExpanded && rawExpanded.version === row.version ? rawExpanded : null
                  const displayBody = expanded ? expanded.text : row.body
                  const isTruncated = Boolean(detail?.truncated)
                  const canLoadMore = expanded ? expanded.more : isTruncated
                  const hasPrevSlice = Boolean(expanded && expanded.prevSliceOffsets.length > 0)
                  const showBodyControls =
                    canReadBody && isTruncated && (canLoadMore || expanded !== null)
                  const isHighlighted = highlightedId === row.id
                  const isCopied = copiedMessageId === row.id
                  const isCopyFailed = copyErrorId === row.id
                  const rowTurnId = detail?.turnId?.trim() || row.id
                  const isLastEditable = lastEditableUserRow?.rowId === row.id
                  const isEditingThisRow = Boolean(
                    pendingEdit && role === 'user' && rowTurnId === pendingEdit.expectedUserTurnId
                  )
                  return (
                    <article
                      key={row.id}
                      data-testid="next-message"
                      data-message-id={row.id}
                      data-role={role}
                      data-highlighted={isHighlighted ? 'true' : undefined}
                      className="nx-message"
                      style={
                        isHighlighted
                          ? {
                              outline: '1px solid var(--nx-accent)',
                              outlineOffset: 6,
                              borderRadius: 10
                            }
                          : undefined
                      }
                    >
                      <div className="nx-message-head">
                        <span>{roleLabel(role, copy)}</span>
                        {isTruncated && canLoadMore ? (
                          <span className="nx-message-tag">{copy.truncated}</span>
                        ) : null}
                        <button
                          type="button"
                          data-testid="next-copy-message-id"
                          className="nx-focusable"
                          title={row.id}
                          aria-label={`${copy.copyMessageId}: ${row.id}`}
                          onClick={() => void handleCopyMessageId(row.id)}
                          style={{
                            border: 0,
                            background: 'transparent',
                            color: isCopyFailed
                              ? 'var(--nx-danger)'
                              : isCopied
                                ? 'var(--nx-success)'
                                : 'var(--nx-label-3)',
                            fontSize: 11,
                            lineHeight: 1.2,
                            paddingInline: 4,
                            paddingBlock: 1,
                            borderRadius: 4
                          }}
                        >
                          {isCopyFailed
                            ? copy.copyMessageIdFailed
                            : isCopied
                              ? copy.copiedMessageId
                              : copy.copyMessageId}
                        </button>
                        {!isReadOnly ? (
                          <button
                            type="button"
                            data-testid="next-quote-message"
                            className="nx-focusable"
                            disabled={
                              !canMutate ||
                              connectionState !== 'connected' ||
                              Boolean(sessionDetail?.archived) ||
                              !displayBody.trim()
                            }
                            aria-label={isZh ? '引用此消息' : 'Quote message'}
                            onClick={(event) => {
                              const bodyEl =
                                event.currentTarget
                                  .closest('article')
                                  ?.querySelector('.nx-message-body') ?? null
                              const quoted = extractQuoteText(bodyEl, displayBody)
                              if (!quoted) return
                              onAddQuote({ id: row.id, text: quoted })
                              composerRef.current?.focus()
                            }}
                            style={{
                              border: 0,
                              background: 'transparent',
                              color: 'var(--nx-label-3)',
                              fontSize: 11,
                              lineHeight: 1.2,
                              paddingInline: 4,
                              paddingBlock: 1,
                              borderRadius: 4
                            }}
                          >
                            {isZh ? '引用' : 'Quote'}
                          </button>
                        ) : null}
                        {isLastEditable && !isEditingThisRow && lastEditableUserRow ? (
                          <button
                            type="button"
                            data-testid="next-edit-message"
                            className="nx-focusable"
                            disabled={Boolean(pendingEdit)}
                            aria-label={isZh ? '编辑并重发此消息' : 'Edit and resend message'}
                            onClick={() =>
                              onStartEdit(
                                lastEditableUserRow.expectedUserTurnId,
                                lastEditableUserRow.body
                              )
                            }
                            style={{
                              border: 0,
                              background: 'transparent',
                              color: 'var(--nx-label-3)',
                              fontSize: 11,
                              lineHeight: 1.2,
                              paddingInline: 4,
                              paddingBlock: 1,
                              borderRadius: 4
                            }}
                          >
                            {isZh ? '编辑' : 'Edit'}
                          </button>
                        ) : null}
                      </div>
                      {isEditingThisRow && pendingEdit ? (
                        <div
                          data-testid="next-edit-form"
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 6,
                            padding: 8,
                            borderRadius: 8,
                            background: 'var(--nx-bg-well)',
                            border: '1px solid var(--nx-separator)'
                          }}
                        >
                          <textarea
                            data-testid="next-edit-input"
                            className="nx-input"
                            rows={3}
                            value={pendingEdit.prompt}
                            disabled={
                              !pendingEdit.replacementUserTurnId ||
                              pendingEdit.phase === 'sending' ||
                              pendingEdit.phase === 'unknown' ||
                              Boolean(pendingEdit.checking)
                            }
                            aria-label={isZh ? '编辑最后一条消息' : 'Edit last message'}
                            onChange={(event) => onEditChange(event.target.value)}
                            onKeyDown={(event) => {
                              if (
                                event.key === 'Escape' &&
                                pendingEdit.phase !== 'sending' &&
                                pendingEdit.phase !== 'unknown'
                              ) {
                                event.preventDefault()
                                onCancelEdit()
                              } else if (
                                (event.metaKey || event.ctrlKey) &&
                                event.key === 'Enter' &&
                                pendingEdit.phase !== 'sending' &&
                                pendingEdit.phase !== 'unknown' &&
                                connectionState === 'connected' &&
                                !sessionDetail?.archived &&
                                !isDetached &&
                                !hasNewer &&
                                pendingEdit.prompt.trim().length > 0
                              ) {
                                event.preventDefault()
                                onSubmitEdit()
                              }
                            }}
                          />
                          {pendingEdit.preserved &&
                            (pendingEdit.preserved.attachments.length > 0 ||
                              pendingEdit.preserved.quoteCount > 0) && (
                              <small className="nx-tool-muted" data-testid="next-edit-preserved">
                                {isZh ? '保留' : 'Keeping'}{' '}
                                {[
                                  ...pendingEdit.preserved.attachments.map(
                                    (item) =>
                                      item.name ??
                                      (item.kind === 'image'
                                        ? isZh
                                          ? '图片'
                                          : 'Image'
                                        : isZh
                                          ? '文件'
                                          : 'File')
                                  ),
                                  ...(pendingEdit.preserved.quoteCount > 0
                                    ? [
                                        isZh
                                          ? `${pendingEdit.preserved.quoteCount} 条引用`
                                          : `${pendingEdit.preserved.quoteCount} ${pendingEdit.preserved.quoteCount === 1 ? 'quote' : 'quotes'}`
                                      ]
                                    : [])
                                ].join(isZh ? '、' : ', ')}
                              </small>
                            )}
                          {pendingEdit.error ? (
                            <div
                              data-testid="next-edit-error"
                              role="status"
                              className="nx-message-error"
                            >
                              {pendingEdit.error}
                            </div>
                          ) : null}
                          <div
                            style={{
                              display: 'flex',
                              flexWrap: 'wrap',
                              justifyContent: 'flex-end',
                              gap: 6
                            }}
                          >
                            {pendingEdit.phase === 'unknown' &&
                            pendingEdit.replacementUserTurnId ? (
                              <button
                                type="button"
                                data-testid="next-edit-check"
                                className="nx-btn-ghost nx-focusable"
                                disabled={
                                  Boolean(pendingEdit.checking) || connectionState !== 'connected'
                                }
                                onClick={onCheckEdit}
                              >
                                {pendingEdit.checking ? copy.checking : copy.checkStatus}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              data-testid="next-edit-cancel"
                              className="nx-btn-ghost nx-focusable"
                              disabled={pendingEdit.phase === 'sending'}
                              onClick={onCancelEdit}
                            >
                              {pendingEdit.phase === 'unknown'
                                ? copy.dismiss
                                : isZh
                                  ? '取消'
                                  : 'Cancel'}
                            </button>
                            {pendingEdit.phase !== 'unknown' &&
                            pendingEdit.replacementUserTurnId ? (
                              <button
                                type="button"
                                data-testid="next-edit-submit"
                                className="nx-send nx-focusable"
                                disabled={
                                  pendingEdit.phase === 'sending' ||
                                  !isLastEditable ||
                                  connectionState !== 'connected' ||
                                  Boolean(sessionDetail?.archived) ||
                                  isDetached ||
                                  hasNewer ||
                                  pendingEdit.prompt.trim().length === 0
                                }
                                onClick={onSubmitEdit}
                              >
                                {pendingEdit.phase === 'sending'
                                  ? isZh
                                    ? '发送中…'
                                    : 'Sending…'
                                  : isZh
                                    ? '重新发送'
                                    : 'Resend'}
                              </button>
                            ) : null}
                          </div>
                        </div>
                      ) : (
                        <div className="nx-message-body">
                          <MessageText text={displayBody} labels={codeLabels} />
                        </div>
                      )}
                      {canMutate && client && sessionId && (
                        <MessageAssets
                          client={client}
                          sessionId={sessionId}
                          row={row}
                          copy={copy}
                        />
                      )}
                      {(canMutate || canReadReadOnlyBlocks) &&
                        client &&
                        sessionId &&
                        role === 'assistant' && (
                          <MessageBlocks
                            client={canMutate ? client : { blocks: client.blocks }}
                            sessionId={sessionId}
                            row={row}
                            copy={copy}
                            readOnly={!canMutate}
                          />
                        )}
                      {showBodyControls ? (
                        <div className="nx-message-actions">
                          {hasPrevSlice ? (
                            <button
                              type="button"
                              className="nx-btn-ghost nx-focusable"
                              disabled={
                                !canReadBody ||
                                Boolean(expanded?.loading) ||
                                connectionState !== 'connected'
                              }
                              onClick={() => onLoadBodyPrevSlice(row)}
                            >
                              {copy.prevSlice}
                            </button>
                          ) : null}
                          {canLoadMore ? (
                            <button
                              type="button"
                              className="nx-btn-ghost nx-focusable"
                              disabled={
                                !canReadBody ||
                                Boolean(expanded?.loading) ||
                                connectionState !== 'connected'
                              }
                              data-testid="next-body-more"
                              onClick={() => onLoadBodyMore(row)}
                            >
                              {expanded?.loading ? copy.loadingMoreBody : copy.loadMoreBody}
                            </button>
                          ) : null}
                          {expanded ? (
                            <button
                              type="button"
                              className="nx-btn-ghost nx-focusable"
                              data-testid="next-body-collapse"
                              onClick={() => onCollapseBody(row.id)}
                            >
                              {copy.collapseBody}
                            </button>
                          ) : null}
                          {expanded?.error ? (
                            <span className="nx-message-error">{expanded.error}</span>
                          ) : null}
                        </div>
                      ) : null}
                    </article>
                  )
                })
              )}
            </div>
          </div>

          <div className="nx-composer-dock nx-no-drag">
            {isReadOnly ? (
              <div
                className="nx-banner"
                role="status"
                data-testid="next-readonly-notice"
                data-tone="info"
              >
                <span>
                  {isZh ? '旧版会话，当前仅支持只读浏览。' : 'Legacy conversation — read-only.'}
                </span>
              </div>
            ) : (
              <>
                {activeTerminatePrompt && activeTerminatePrompt.phase !== 'terminating' ? (
                  <div
                    className="nx-banner"
                    role={
                      activeTerminatePrompt.phase === 'confirm' && activeTerminatePrompt.target
                        ? 'alertdialog'
                        : 'status'
                    }
                    aria-label={isZh ? '确认终止运行实例' : 'Confirm instance termination'}
                    data-testid="next-terminate-confirm"
                    data-phase={activeTerminatePrompt.phase}
                    data-tone={activeTerminatePrompt.phase === 'error' ? 'error' : 'warning'}
                  >
                    <span
                      data-testid={
                        activeTerminatePrompt.phase === 'error' ? 'next-terminate-error' : undefined
                      }
                    >
                      {activeTerminatePrompt.phase === 'loading'
                        ? isZh
                          ? '正在读取当前运行实例…'
                          : 'Inspecting active runtime instance…'
                        : activeTerminatePrompt.phase === 'error'
                          ? activeTerminatePrompt.error
                          : activeTerminatePrompt.target
                            ? isZh
                              ? activeTerminatePrompt.target.activeTurnId
                                ? '终止当前实例并停止这一轮回复？'
                                : '终止当前空闲实例？'
                              : activeTerminatePrompt.target.activeTurnId
                                ? 'Terminate this agent and stop the current reply?'
                                : 'Terminate this idle agent?'
                            : isZh
                              ? '当前会话没有可终止的运行实例。'
                              : 'No active runtime instance for this session.'}
                    </span>
                    <div className="nx-banner-actions">
                      {activeTerminatePrompt.phase === 'confirm' && activeTerminatePrompt.target ? (
                        <button
                          type="button"
                          className="nx-btn-stop nx-focusable"
                          data-testid="next-terminate-submit"
                          disabled={connectionState !== 'connected' || !canMutate}
                          onClick={onConfirmTerminate}
                        >
                          {isZh ? '确认终止' : 'Confirm terminate'}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="nx-btn-ghost nx-focusable"
                        data-testid="next-terminate-cancel"
                        onClick={onCancelTerminate}
                      >
                        {activeTerminatePrompt.phase === 'confirm' && activeTerminatePrompt.target
                          ? isZh
                            ? '取消'
                            : 'Cancel'
                          : copy.dismiss}
                      </button>
                    </div>
                  </div>
                ) : null}
                {showFailureBanner && failedUserMsgId ? (
                  <div
                    className="nx-banner"
                    role="status"
                    data-testid="next-failure-banner"
                    data-failed-id={failedUserMsgId}
                    data-tone="warning"
                  >
                    <span>
                      {matchingFailureAck?.state === 'failed' && matchingFailureAck.error
                        ? matchingFailureAck.error
                        : isZh
                          ? '有一条消息执行失败，确认后不再提示。'
                          : 'A message failed to run. Acknowledge to dismiss this alert.'}
                    </span>
                    <div className="nx-banner-actions">
                      <button
                        type="button"
                        className="nx-btn-ghost nx-focusable"
                        data-testid="next-failure-ack"
                        onClick={() => onAcknowledgeFailure(failedUserMsgId)}
                      >
                        {isZh ? '知道了' : 'Acknowledge'}
                      </button>
                    </div>
                  </div>
                ) : null}
                {pendingEdit && !pendingEditRowVisible ? (
                  <div
                    className="nx-banner"
                    data-testid="next-edit-recovery"
                    data-state={pendingEdit.phase}
                    data-tone={pendingEdit.phase === 'error' ? 'error' : 'warning'}
                  >
                    <span
                      style={{
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap'
                      }}
                      title={pendingEdit.prompt}
                    >
                      {pendingEdit.error ||
                        (pendingEdit.phase === 'sending'
                          ? isZh
                            ? '正在提交消息编辑…'
                            : 'Submitting message edit…'
                          : isZh
                            ? `已保留未提交的消息编辑：${pendingEdit.prompt}`
                            : `Preserved message edit: ${pendingEdit.prompt}`)}
                    </span>
                    <div className="nx-banner-actions">
                      {pendingEdit.phase === 'unknown' && pendingEdit.replacementUserTurnId ? (
                        <button
                          type="button"
                          className="nx-btn-ghost nx-focusable"
                          disabled={
                            Boolean(pendingEdit.checking) || connectionState !== 'connected'
                          }
                          data-testid="next-edit-check"
                          onClick={onCheckEdit}
                        >
                          {pendingEdit.checking ? copy.checking : copy.checkStatus}
                        </button>
                      ) : null}
                      {pendingEdit.phase !== 'sending' ? (
                        <button
                          type="button"
                          className="nx-btn-ghost nx-focusable"
                          data-testid="next-edit-cancel"
                          onClick={onCancelEdit}
                        >
                          {copy.dismiss}
                        </button>
                      ) : null}
                    </div>
                  </div>
                ) : null}
                {pendingSend && pendingSend.phase !== 'sending' ? (
                  <div
                    className="nx-banner"
                    data-testid="next-receipt"
                    data-state={pendingSend.phase}
                    data-tone={
                      pendingSend.phase === 'confirmed'
                        ? 'ok'
                        : pendingSend.phase === 'rejected'
                          ? 'error'
                          : 'warning'
                    }
                  >
                    <span>
                      {pendingSend.phase === 'confirmed'
                        ? copy.sendConfirmed
                        : pendingSend.phase === 'rejected'
                          ? pendingSend.error || copy.sendRejected
                          : pendingSend.error || copy.sendUnknown}
                    </span>
                    <div className="nx-banner-actions">
                      {pendingSend.phase === 'unknown' ? (
                        <>
                          <button
                            type="button"
                            className="nx-btn-ghost nx-focusable"
                            disabled={pendingSend.checking || connectionState !== 'connected'}
                            data-testid="next-check-receipt"
                            onClick={onCheckStatus}
                          >
                            {pendingSend.checking ? copy.checking : copy.checkStatus}
                          </button>
                          <button
                            type="button"
                            className="nx-btn-ghost nx-focusable"
                            onClick={onRestoreDraft}
                          >
                            {copy.restoreDraft}
                          </button>
                          {!pendingSend.allowNewInput ? (
                            <button
                              type="button"
                              className="nx-btn-ghost nx-focusable"
                              data-testid="next-new-input"
                              onClick={onAllowNewInput}
                            >
                              {copy.newInput}
                            </button>
                          ) : null}
                        </>
                      ) : (
                        <button
                          type="button"
                          className="nx-btn-ghost nx-focusable"
                          onClick={onDismissPending}
                        >
                          {copy.dismiss}
                        </button>
                      )}
                    </div>
                  </div>
                ) : null}

                {canMutate ? (
                  <>
                    <InlineInteractions
                      client={client}
                      sessionId={sessionId}
                      sessionStatus={sessionDetail?.status}
                      refreshSignal={interactionRefreshSignal}
                      connectionState={connectionState}
                      archived={Boolean(sessionDetail?.archived)}
                      copy={copy}
                    />
                    {client && sessionId && (
                      <PendingPanel
                        key={sessionId}
                        client={client}
                        sessionId={sessionId}
                        copy={copy}
                        skipInputId={pendingSend?.inputId}
                      />
                    )}
                  </>
                ) : null}
                {activeTurnId && !sessionDetail?.archived ? (
                  <div
                    className="nx-send-modes"
                    data-testid="next-send-modes"
                    role="group"
                    aria-label={s3.modeLabel}
                  >
                    <button
                      type="button"
                      data-testid="next-mode-queue"
                      className="nx-chip-toggle nx-focusable"
                      aria-pressed={composeChoice === 'queue'}
                      onClick={() => setComposeChoice('queue')}
                    >
                      {s3.modeQueue}
                    </button>
                    <button
                      type="button"
                      data-testid="next-mode-steer"
                      className="nx-chip-toggle nx-focusable"
                      aria-pressed={composeChoice === 'steer'}
                      title={s3.boundTurnTitle(activeTurnId)}
                      onClick={() => setComposeChoice('steer')}
                    >
                      {s3.modeSteer}
                    </button>
                    <button
                      type="button"
                      data-testid="next-mode-interrupt"
                      className="nx-chip-toggle nx-focusable"
                      aria-pressed={composeChoice === 'interruptAndSend'}
                      title={s3.boundTurnTitle(activeTurnId)}
                      onClick={() => setComposeChoice('interruptAndSend')}
                    >
                      {s3.modeInterrupt}
                    </button>
                  </div>
                ) : null}

                {draftError && (
                  <div role="status" className="nx-banner" data-tone="error">
                    {copy.send === '发送'
                      ? '此窗口暂时无法保存或恢复草稿。'
                      : 'This window could not save or restore the draft.'}
                  </div>
                )}

                {dropNotice ? (
                  <div
                    role="status"
                    className="nx-banner"
                    data-tone="warning"
                    data-testid="next-drop-notice"
                  >
                    <span>{dropNotice}</span>
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      onClick={() => setDropNotice(null)}
                    >
                      {copy.dismiss}
                    </button>
                  </div>
                ) : null}

                {quoteError ? (
                  <div role="status" className="nx-banner" data-tone="error">
                    <span>{quoteError}</span>
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      onClick={onClearQuoteError}
                    >
                      {copy.dismiss}
                    </button>
                  </div>
                ) : null}

                {quotes.length > 0 ? (
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: 6,
                      marginBlockEnd: 6
                    }}
                  >
                    {quotes.map((quote) => (
                      <span
                        key={quote.id}
                        data-testid="next-quote-chip"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          maxWidth: '100%',
                          padding: '3px 8px',
                          borderRadius: 6,
                          background: 'var(--nx-bg-well)',
                          border: '1px solid var(--nx-separator)',
                          color: 'var(--nx-label-2)',
                          fontSize: 11.5
                        }}
                      >
                        <span
                          style={{
                            maxWidth: 260,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap'
                          }}
                        >
                          {quote.text}
                        </span>
                        <button
                          type="button"
                          data-testid="next-quote-remove"
                          className="nx-focusable"
                          aria-label={copy.send === '发送' ? '移除引用' : 'Remove quote'}
                          onClick={() => onRemoveQuote(quote.id)}
                          style={{
                            border: 0,
                            background: 'transparent',
                            color: 'var(--nx-label-3)',
                            padding: 0,
                            lineHeight: 1
                          }}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}

                {canMutate ? (
                  <div className="nx-composer-tools">
                    <QueuePanel
                      copy={copy}
                      client={client}
                      sessionId={sessionId}
                      connectionState={connectionState}
                      archived={Boolean(sessionDetail?.archived)}
                      refreshKey={
                        connectionState === 'connected' &&
                        session &&
                        sessionDetail &&
                        !sessionDetail.archived
                          ? `${session.id}:${session.version}:${sessionDetail.updatedAt}:${sessionDetail.status}:${sessionDetail.activeTurnId ?? ''}`
                          : undefined
                      }
                    />
                    <Attachments
                      ref={attachmentsRef}
                      copy={copy}
                      api={client?.attachments ?? null}
                      sessionId={sessionId}
                      connected={connectionState === 'connected'}
                      archived={Boolean(sessionDetail?.archived)}
                      draftText={draft}
                      draftQuotes={quotes}
                      composeMode={composeMode}
                      pastedFiles={pastedFiles}
                      onPastedConsumed={() => {
                        pendingFilesBatchRef.current = false
                        setPastedFiles([])
                      }}
                      onStagedCountChange={setStagedAttachmentCount}
                      onUploadingChange={setAttachmentUploading}
                      clearedInputId={clearedAttachmentInput}
                      onReadySubmit={(payload) => {
                        if (mountedRef.current && connectedRef.current && canMutateRef.current) {
                          onSend(payload.mode, payload)
                        }
                      }}
                      onLookupSubmitted={onLookupAttachment}
                    />
                    <ComposerModelPicker
                      client={client}
                      sessionId={sessionId}
                      sessionStatus={sessionDetail?.status}
                      activeTurnId={activeTurnId}
                      archived={Boolean(sessionDetail?.archived)}
                      connected={connectionState === 'connected'}
                      copy={copy}
                    />
                  </div>
                ) : null}

                <ComposerSuggest
                  client={client}
                  copy={copy}
                  sessionId={sessionId}
                  enabled={canSuggestFiles}
                  trigger={mentionTrigger}
                  activeIndex={mentionActiveIndex}
                  onActiveIndexChange={setMentionActiveIndex}
                  onItemsChange={handleMentionItemsChange}
                  onSelect={handleSelectMention}
                />

                <div className="nx-composer">
                  <textarea
                    ref={composerRef}
                    data-testid="next-input"
                    className="nx-input"
                    rows={1}
                    value={draft}
                    placeholder={copy.composerPlaceholder}
                    aria-label={copy.composerPlaceholder}
                    disabled={connectionState !== 'connected' || !canMutate}
                    onChange={(event) => {
                      const nextValue = event.target.value
                      onDraftChange(nextValue)
                      syncMentionTrigger(nextValue, event.target.selectionStart)
                    }}
                    onCompositionStart={() => {
                      composingRef.current = true
                      justEndedCompositionRef.current = false
                      clearTimeout(compositionResetTimerRef.current)
                      closeMentionSuggest()
                    }}
                    onCompositionEnd={(event) => {
                      composingRef.current = false
                      justEndedCompositionRef.current = true
                      clearTimeout(compositionResetTimerRef.current)
                      compositionResetTimerRef.current = setTimeout(() => {
                        justEndedCompositionRef.current = false
                      }, 0)
                      syncMentionTrigger(
                        event.currentTarget.value,
                        event.currentTarget.selectionStart
                      )
                    }}
                    onClick={(event) =>
                      syncMentionTrigger(
                        event.currentTarget.value,
                        event.currentTarget.selectionStart
                      )
                    }
                    onKeyUp={(event) => {
                      if (
                        event.key === 'ArrowDown' ||
                        event.key === 'ArrowUp' ||
                        event.key === 'Escape' ||
                        event.key === 'Enter' ||
                        event.key === 'Tab'
                      ) {
                        return
                      }
                      syncMentionTrigger(
                        event.currentTarget.value,
                        event.currentTarget.selectionStart
                      )
                    }}
                    onBlur={() => closeMentionSuggest()}
                    onPaste={(event) => {
                      const files = extractPastedFiles(event.clipboardData)
                      if (files.length > 0) {
                        event.preventDefault()
                        enqueueIncomingFiles(files)
                      }
                    }}
                    onKeyDown={handleComposerKeyDown}
                  />
                  <button
                    type="button"
                    data-testid="next-send"
                    className="nx-send nx-focusable"
                    disabled={!canSend}
                    title={
                      'expectedTurnId' in composeMode
                        ? s3.boundTurnTitle(composeMode.expectedTurnId)
                        : undefined
                    }
                    onClick={triggerSend}
                  >
                    {sendLabel}
                  </button>
                </div>
              </>
            )}
          </div>
        </>
      )}
    </main>
  )
}
