import { MessageProposal } from './MessageProposal'
import { MessageText } from './MessageText'
import type { NextMarkdownLabels } from '@lody/components/ui/next-markdown'
import type { ProposalsCall } from './proposal-api'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  BLOCKS_DEFAULT_BYTES,
  BLOCKS_DEFAULT_LIMIT,
  type BlocksApi,
  type BlocksPage,
  type MessageBlock
} from './blocks-api'
import './blocks.css'
import type { Row } from './client'
import { asMessageDetail, errorMessage } from './helpers'
import type { Copy } from './i18n'

const MAX_CURSOR_HISTORY = 32

interface MessageBlocksProps {
  client: { blocks: BlocksApi; proposals?: ProposalsCall }
  sessionId: string
  row: Row
  copy: Copy
  readOnly?: boolean
}

interface BlocksViewState {
  rowKey: string
  expanded: boolean
  loading: boolean
  page: BlocksPage | null
  /** Cursor used to fetch `page` (`undefined` for the first page). */
  currentCursor: string | undefined
  /** Earlier page cursors for bounded backward navigation. */
  prevCursors: (string | undefined)[]
  pageNumber: number
  error: string | null
  /** True when the error means the message version changed and must be reloaded manually. */
  stale: boolean
}

function emptyState(rowKey: string): BlocksViewState {
  return {
    rowKey,
    expanded: false,
    loading: false,
    page: null,
    currentCursor: undefined,
    prevCursors: [],
    pageNumber: 1,
    error: null,
    stale: false
  }
}

interface BlocksLabels {
  expand: string
  collapse: string
  loading: string
  empty: string
  thought: string
  toolCall: string
  permission: string
  media: string
  image: string
  file: string
  truncated: string
  first: string
  prev: string
  next: string
  retry: string
  reload: string
  stale: string
  unauthorized: string
  closed: string
  failed: string
  pageBadge: (n: number) => string
  statusLabel: (status: string) => string
}

function getLabels(copy: Copy): BlocksLabels {
  const isZh = copy.roleUser === '你'
  if (isZh) {
    return {
      expand: '查看详情',
      collapse: '收起详情',
      loading: '正在加载详情…',
      empty: '无更多结构化内容',
      thought: '思考',
      toolCall: '工具',
      permission: '权限',
      media: '媒体',
      image: '图片',
      file: '文件',
      truncated: '已截断',
      first: '首页',
      prev: '上一页',
      next: '下一页',
      retry: '重试',
      reload: '重新加载',
      stale: '消息已更新，请重新加载详情。',
      unauthorized: '无权查看此消息详情。',
      closed: '连接已断开。',
      failed: '无法加载结构化详情。',
      pageBadge: (n) => `第 ${n} 页`,
      statusLabel: (status) => {
        switch (status.toLowerCase()) {
          case 'completed':
          case 'resolved':
          case 'done':
            return '已完成'
          case 'pending':
          case 'waiting':
            return '等待中'
          case 'running':
          case 'in_progress':
            return '运行中'
          case 'failed':
          case 'error':
            return '失败'
          case 'denied':
          case 'rejected':
            return '已拒绝'
          case 'cancelled':
          case 'canceled':
            return '已取消'
          default:
            return status
        }
      }
    }
  }
  return {
    expand: 'Details',
    collapse: 'Hide details',
    loading: 'Loading details…',
    empty: 'No structured details',
    thought: 'Thought',
    toolCall: 'Tool',
    permission: 'Permission',
    media: 'Media',
    image: 'Image',
    file: 'File',
    truncated: 'Truncated',
    first: 'First',
    prev: 'Previous',
    next: 'Next',
    retry: 'Retry',
    reload: 'Reload',
    stale: 'Message changed. Reload details to view the latest version.',
    unauthorized: 'Not authorized to read these details.',
    closed: 'Connection closed.',
    failed: 'Could not load structured details.',
    pageBadge: (n) => `Page ${n}`,
    statusLabel: (status) => {
      switch (status.toLowerCase()) {
        case 'completed':
          return 'Completed'
        case 'resolved':
          return 'Resolved'
        case 'pending':
          return 'Pending'
        case 'waiting':
          return 'Waiting'
        case 'running':
        case 'in_progress':
          return 'Running'
        case 'failed':
        case 'error':
          return 'Failed'
        case 'denied':
        case 'rejected':
          return 'Denied'
        case 'cancelled':
        case 'canceled':
          return 'Cancelled'
        default:
          return status
      }
    }
  }
}

function statusTone(status: string | undefined): 'ok' | 'warn' | 'error' | 'muted' {
  if (!status) return 'muted'
  switch (status.toLowerCase()) {
    case 'completed':
    case 'resolved':
    case 'done':
      return 'ok'
    case 'pending':
    case 'waiting':
    case 'running':
    case 'in_progress':
      return 'warn'
    case 'failed':
    case 'error':
    case 'denied':
    case 'rejected':
      return 'error'
    default:
      return 'muted'
  }
}

function describeError(reason: unknown, labels: BlocksLabels): { message: string; stale: boolean } {
  const raw = errorMessage(reason).toLowerCase()
  if (raw === 'stale') return { message: labels.stale, stale: true }
  if (raw === 'unauthorized') return { message: labels.unauthorized, stale: false }
  if (raw === 'closed') return { message: labels.closed, stale: false }
  return { message: labels.failed, stale: false }
}

function renderBlock(
  block: MessageBlock,
  key: string,
  labels: BlocksLabels,
  codeLabels: NextMarkdownLabels
) {
  switch (block.kind) {
    case 'markdown':
      return (
        <div
          key={key}
          className="nx-blk-item nx-blk-markdown"
          data-testid="next-blocks-item"
          data-kind="markdown"
        >
          {block.truncated ? (
            <span className="nx-blk-badge" data-tone="warn">
              {labels.truncated}
            </span>
          ) : null}
          <MessageText text={block.text} labels={codeLabels} className="nx-blk-md" />
        </div>
      )
    case 'thought':
      return (
        <details
          key={key}
          className="nx-blk-item nx-blk-thought"
          data-testid="next-blocks-item"
          data-kind="thought"
        >
          <summary className="nx-blk-head nx-blk-thought-summary nx-focusable">
            <span className="nx-blk-label">{labels.thought}</span>
            {block.truncated ? (
              <span className="nx-blk-badge" data-tone="warn">
                {labels.truncated}
              </span>
            ) : null}
          </summary>
          <div className="nx-blk-text nx-blk-thought-body">{block.text}</div>
        </details>
      )
    case 'toolCall':
      return (
        <div
          key={key}
          className="nx-blk-item nx-blk-tool"
          data-testid="next-blocks-item"
          data-kind="toolCall"
        >
          <div className="nx-blk-head">
            <span className="nx-blk-label">{labels.toolCall}</span>
            {block.toolName ? <code className="nx-blk-code">{block.toolName}</code> : null}
            {block.toolKind ? <span className="nx-blk-meta">{block.toolKind}</span> : null}
            {block.status ? (
              <span className="nx-blk-badge" data-tone={statusTone(block.status)}>
                {labels.statusLabel(block.status)}
              </span>
            ) : null}
          </div>
          {block.title ? <div className="nx-blk-title">{block.title}</div> : null}
          {block.id ? <div className="nx-blk-sub">{block.id}</div> : null}
        </div>
      )
    case 'permission':
      return (
        <div
          key={key}
          className="nx-blk-item nx-blk-permission"
          data-testid="next-blocks-item"
          data-kind="permission"
        >
          <div className="nx-blk-head">
            <span className="nx-blk-label">{labels.permission}</span>
            {block.status ? (
              <span className="nx-blk-badge" data-tone={statusTone(block.status)}>
                {labels.statusLabel(block.status)}
              </span>
            ) : null}
          </div>
          {block.title ? <div className="nx-blk-title">{block.title}</div> : null}
          {block.toolCallId || block.id ? (
            <div className="nx-blk-sub">{block.toolCallId ?? block.id}</div>
          ) : null}
        </div>
      )
    case 'media': {
      const kindLabel =
        block.mediaKind === 'image'
          ? labels.image
          : block.mediaKind === 'file'
            ? labels.file
            : labels.media
      return (
        <div
          key={key}
          className="nx-blk-item nx-blk-media"
          data-testid="next-blocks-item"
          data-kind="media"
        >
          <span className="nx-blk-label">{kindLabel}</span>
          {block.name ? <span className="nx-blk-title">{block.name}</span> : null}
        </div>
      )
    }
  }
}

/**
 * Lazy, bounded, text-only viewer for structured message blocks returned by
 * `client.blocks`. Reads happen exclusively on user click and every in-flight
 * result is fenced by `(sessionId, row.id, row.version)` and request epoch.
 */
export function MessageBlocks({
  client,
  sessionId,
  row,
  copy,
  readOnly = false
}: MessageBlocksProps) {
  const panelId = useId()
  const detail = asMessageDetail(row)
  const labels = getLabels(copy)
  const codeLabels = useMemo(
    () => ({
      copy: copy.copyCode,
      copied: copy.copiedMessageId,
      failed: copy.copyMessageIdFailed
    }),
    [copy]
  )
  const rowKey = `${sessionId}\0${row.id}\0${row.version}`

  const [rawState, setState] = useState<BlocksViewState>(() => emptyState(rowKey))
  const state = rawState.rowKey === rowKey ? rawState : emptyState(rowKey)
  const mountedRef = useRef(true)
  const activeKeyRef = useRef(rowKey)
  const epochRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      epochRef.current += 1
    }
  }, [])

  // Reset and fence any pending response whenever the row identity or version changes.
  useEffect(() => {
    if (activeKeyRef.current !== rowKey) {
      activeKeyRef.current = rowKey
      epochRef.current += 1
      setState(emptyState(rowKey))
    }
  }, [rowKey])

  if (!detail) return null

  const requestPage = async (
    cursor: string | undefined,
    nextPrevCursors: (string | undefined)[],
    nextPageNumber: number
  ) => {
    const reqEpoch = ++epochRef.current
    const reqKey = rowKey
    const reqSessionId = sessionId
    const reqId = row.id
    const reqVersion = row.version

    setState((prev) => ({
      ...(prev.rowKey === reqKey ? prev : emptyState(reqKey)),
      expanded: true,
      loading: true,
      error: null,
      stale: false
    }))

    try {
      const page = await client.blocks(reqSessionId, reqId, reqVersion, {
        cursor,
        limit: BLOCKS_DEFAULT_LIMIT,
        bytes: BLOCKS_DEFAULT_BYTES
      })
      if (!mountedRef.current || epochRef.current !== reqEpoch || activeKeyRef.current !== reqKey) {
        return
      }
      if (page.id !== reqId || page.version !== reqVersion) {
        setState((prev) => ({
          ...(prev.rowKey === reqKey ? prev : emptyState(reqKey)),
          expanded: true,
          loading: false,
          page: null,
          error: labels.stale,
          stale: true
        }))
        return
      }
      setState({
        rowKey: reqKey,
        expanded: true,
        loading: false,
        page,
        currentCursor: cursor,
        prevCursors: nextPrevCursors,
        pageNumber: nextPageNumber,
        error: null,
        stale: false
      })
    } catch (reason) {
      if (!mountedRef.current || epochRef.current !== reqEpoch || activeKeyRef.current !== reqKey) {
        return
      }
      const { message, stale } = describeError(reason, labels)
      setState((prev) => {
        const base = prev.rowKey === reqKey ? prev : emptyState(reqKey)
        return {
          ...base,
          expanded: true,
          loading: false,
          page: stale ? null : base.page,
          error: message,
          stale
        }
      })
    }
  }

  const handleToggle = () => {
    if (state.expanded) {
      epochRef.current += 1
      setState(emptyState(rowKey))
      return
    }
    void requestPage(undefined, [], 1)
  }

  const handleNext = () => {
    const nextCursor = state.page?.nextCursor
    if (!nextCursor || state.loading || state.stale) return
    const nextPrev = [...state.prevCursors, state.currentCursor].slice(-MAX_CURSOR_HISTORY)
    void requestPage(nextCursor, nextPrev, state.pageNumber + 1)
  }

  const handlePrev = () => {
    if (state.prevCursors.length === 0 || state.loading || state.stale) return
    const prevCursor = state.prevCursors[state.prevCursors.length - 1]
    const remaining = state.prevCursors.slice(0, -1)
    void requestPage(prevCursor, remaining, Math.max(1, state.pageNumber - 1))
  }

  const handleFirst = () => {
    if (state.loading) return
    void requestPage(undefined, [], 1)
  }

  const handleRetry = () => {
    if (state.loading) return
    if (state.stale) {
      void requestPage(undefined, [], 1)
      return
    }
    void requestPage(state.currentCursor, state.prevCursors, state.pageNumber)
  }

  const hasPrev = state.prevCursors.length > 0
  const hasNext = Boolean(state.page?.nextCursor)
  const showPagination = hasPrev || hasNext || state.pageNumber > 1

  return (
    <div className="nx-blk-root">
      <button
        type="button"
        className="nx-blk-toggle nx-focusable"
        data-testid="next-blocks-toggle"
        aria-expanded={state.expanded}
        aria-controls={state.expanded ? panelId : undefined}
        onClick={handleToggle}
      >
        {state.expanded ? labels.collapse : labels.expand}
      </button>

      {state.expanded ? (
        <section
          id={panelId}
          className="nx-blk-panel"
          data-testid="next-blocks-panel"
          aria-live="polite"
        >
          {state.error ? (
            <div className="nx-blk-error" data-testid="next-blocks-error">
              <span>{state.error}</span>
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                data-testid="next-blocks-retry"
                disabled={state.loading}
                onClick={handleRetry}
              >
                {state.stale ? labels.reload : labels.retry}
              </button>
            </div>
          ) : null}

          {state.loading && !state.page ? (
            <div className="nx-blk-empty">{labels.loading}</div>
          ) : state.page && state.page.items.length === 0 ? (
            <div className="nx-blk-empty">{labels.empty}</div>
          ) : state.page ? (
            <div className="nx-blk-list">
              {state.page.items.map((block, idx) =>
                renderBlock(
                  block,
                  `${rowKey}\0${state.pageNumber}\0${state.currentCursor ?? ''}\0${idx}`,
                  labels,
                  codeLabels
                )
              )}
            </div>
          ) : null}

          {showPagination ? (
            <div className="nx-blk-pager">
              {state.pageNumber > 1 && !hasPrev ? (
                <button
                  type="button"
                  className="nx-btn-ghost nx-focusable"
                  data-testid="next-blocks-first"
                  disabled={state.loading}
                  onClick={handleFirst}
                >
                  {labels.first}
                </button>
              ) : null}
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                data-testid="next-blocks-prev"
                disabled={!hasPrev || state.loading || state.stale}
                onClick={handlePrev}
              >
                {labels.prev}
              </button>
              <span className="nx-blk-page-num">{labels.pageBadge(state.pageNumber)}</span>
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                data-testid="next-blocks-next"
                disabled={!hasNext || state.loading || state.stale}
                onClick={handleNext}
              >
                {labels.next}
              </button>
            </div>
          ) : null}
          {!readOnly && client.proposals ? (
            <MessageProposal
              client={{ proposals: client.proposals }}
              sessionId={sessionId}
              row={row}
              copy={copy}
            />
          ) : null}
        </section>
      ) : null}
    </div>
  )
}
