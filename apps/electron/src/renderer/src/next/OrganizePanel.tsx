import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { Client } from './client'
import { detectLocale, formatRelativeTime, formatStatusLabel } from './i18n'
import {
  MAX_BATCH_ITEMS,
  buildBatchOperation,
  failedBatchIds,
  isKnownErrorCode,
  mergeBatchIds,
  normalizeOrganizeCandidates,
  organizeApi,
  parseBatchIds,
  selectedBatchIdsSet,
  toggleBatchCandidateId,
  type BatchChoice,
  type BatchResponse,
  type OrganizeCall,
  type OrganizeCandidate,
  type RelatedItem,
  type RelatedResponse,
  type RelationKind
} from './organize-api'
import { ToolPanel, toolError, type PanelProps, type ToolNotice } from './WorkspaceTools'
import { clearAutoReadSuppression, suppressAutoRead } from './auto-read'
import './organize.css'

const labels = {
  en: {
    current: 'Current conversation',
    markRead: 'Mark read',
    markUnread: 'Mark unread',
    pin: 'Pin',
    unpin: 'Unpin',
    applied: 'Updated.',
    markUnreadNoTimestamp: 'This conversation has no activity timestamp to mark unread.',
    relatedTitle: 'Related conversations',
    relatedLoading: 'Loading related conversations…',
    relatedEmpty: 'No related conversations.',
    relatedTruncated: 'Showing the first 64 related conversations.',
    parentTabOwner: 'Parent tab owner',
    logicalParent: 'Logical parent',
    openedBy: 'Opened by',
    openedByRoot: 'Root',
    containedTab: 'Tab',
    subConversation: 'Sub-conversation',
    sibling: 'Sibling',
    pinned: 'Pinned',
    unread: 'Unread',
    sidePanel: 'Side panel',
    archived: 'Archived',
    batchTitle: 'Batch manage',
    batchIdsLabel: 'Session IDs (one per line or comma-separated)',
    batchPlaceholder: 'session-id-1\nsession-id-2',
    addCurrent: 'Add current',
    addRelated: 'Add related',
    addVisible: 'Add visible',
    visibleCandidates: 'Visible conversations',
    clear: 'Clear',
    batchOp: 'Operation',
    runBatch: 'Apply',
    runningBatch: 'Applying…',
    op_markRead: 'Mark read',
    op_markUnread: 'Mark unread',
    op_pin: 'Pin',
    op_unpin: 'Unpin',
    op_archive: 'Archive',
    op_restore: 'Restore',
    batchEmpty: 'Enter at least one session ID.',
    batchTooMany: `At most ${MAX_BATCH_ITEMS} session IDs per batch.`,
    batchInvalidId: 'One or more session IDs are invalid (max 128 UTF-8 bytes, no NUL).',
    batchCapped: `Added up to ${MAX_BATCH_ITEMS} IDs; remaining entries skipped.`,
    batchTotal: 'Total',
    batchSucceeded: 'OK',
    batchFailed: 'Failed',
    keepFailed: 'Keep failed only',
    err_unauthorized: 'Unauthorized or unavailable',
    err_busy: 'Busy — try again',
    err_stale: 'Changed — refresh and retry',
    err_unconfirmed: 'Unconfirmed — refresh first',
    err_unsupported: 'Unsupported',
    err_invalidRequest: 'Invalid request',
    err_closed: 'Connection closed',
    err_budgetTooSmall: 'Request too large',
    err_gap: 'History gap',
    noSession: 'Select a conversation first.'
  },
  zh: {
    current: '当前会话',
    markRead: '标为已读',
    markUnread: '标为未读',
    pin: '置顶',
    unpin: '取消置顶',
    applied: '已更新。',
    markUnreadNoTimestamp: '该会话暂无可用活动时间戳，无法标为未读。',
    relatedTitle: '相关会话',
    relatedLoading: '正在加载相关会话…',
    relatedEmpty: '暂无相关会话。',
    relatedTruncated: '仅显示前 64 条相关会话。',
    parentTabOwner: '所属主会话',
    logicalParent: '逻辑父会话',
    openedBy: '创建来源',
    openedByRoot: '根会话',
    containedTab: '子标签',
    subConversation: '子会话',
    sibling: '同级会话',
    pinned: '已置顶',
    unread: '未读',
    sidePanel: '侧栏',
    archived: '已归档',
    batchTitle: '批量管理',
    batchIdsLabel: '会话 ID（每行一个或逗号分隔）',
    batchPlaceholder: 'session-id-1\nsession-id-2',
    addCurrent: '加入当前',
    addRelated: '加入相关',
    addVisible: '加入当前页',
    visibleCandidates: '当前可见会话',
    clear: '清空',
    batchOp: '操作',
    runBatch: '执行',
    runningBatch: '执行中…',
    op_markRead: '标为已读',
    op_markUnread: '标为未读',
    op_pin: '置顶',
    op_unpin: '取消置顶',
    op_archive: '归档',
    op_restore: '恢复',
    batchEmpty: '请至少输入一个会话 ID。',
    batchTooMany: `单批最多 ${MAX_BATCH_ITEMS} 个会话 ID。`,
    batchInvalidId: '存在无效会话 ID（最多 128 UTF-8 字节且不含 NUL）。',
    batchCapped: `已达到 ${MAX_BATCH_ITEMS} 个上限，其余条目已跳过。`,
    batchTotal: '总计',
    batchSucceeded: '成功',
    batchFailed: '失败',
    keepFailed: '仅保留失败项',
    err_unauthorized: '无权访问或不可用',
    err_busy: '正忙，请稍后重试',
    err_stale: '内容已变更，请刷新后重试',
    err_unconfirmed: '结果未确认，请先刷新',
    err_unsupported: '当前不支持',
    err_invalidRequest: '请求无效',
    err_closed: '连接已关闭',
    err_budgetTooSmall: '请求过大',
    err_gap: '历史存在缺口',
    noSession: '请先选择会话。'
  }
}

const batchChoices: readonly BatchChoice[] = [
  'markRead',
  'markUnread',
  'pin',
  'unpin',
  'archive',
  'restore'
]

function callOrganize(client: Client): OrganizeCall {
  return (data) => (client as Client & { organize: OrganizeCall }).organize(data)
}

function itemErrorText(code: string | undefined, t: (typeof labels)['en']): string {
  if (code && isKnownErrorCode(code)) {
    return t[`err_${code}`]
  }
  return t.err_unconfirmed
}

function describeActionError(
  error: unknown,
  action: 'markRead' | 'markUnread' | 'pin' | 'unpin',
  t: (typeof labels)['en']
): NonNullable<ToolNotice> {
  const code = error instanceof Error ? error.message : ''
  if (action === 'markUnread') {
    if (code === 'invalidRequest') return { tone: 'error', text: t.markUnreadNoTimestamp }
  }
  return toolError(error)
}

function collectRelatedIds(data: RelatedResponse | null): string[] {
  if (!data) return []
  const ids: string[] = []
  if (data.parentTabOwner) ids.push(data.parentTabOwner.sessionId)
  if (data.logicalParent) ids.push(data.logicalParent.sessionId)
  if (data.openedBy) ids.push(data.openedBy.sessionId)
  for (const item of data.items) ids.push(item.sessionId)
  return ids
}

export interface OrganizePanelProps extends PanelProps {
  candidates?: readonly OrganizeCandidate[]
}

export function OrganizePanel({
  client,
  sessionId,
  copy,
  onClose,
  onChange,
  candidates
}: OrganizePanelProps) {
  const t = labels[detectLocale()]
  const batchIdsId = useId()
  const batchOpId = useId()
  const relatedGen = useRef(0)
  const actionGen = useRef(0)

  const [related, setRelated] = useState<RelatedResponse | null>(null)
  const [relatedLoading, setRelatedLoading] = useState(Boolean(sessionId))
  const [actionBusy, setActionBusy] = useState<
    'markRead' | 'markUnread' | 'pin' | 'unpin' | 'batch' | null
  >(null)
  const [batchRaw, setBatchRaw] = useState('')
  const [batchChoice, setBatchChoice] = useState<BatchChoice>('markRead')
  const [batchResult, setBatchResult] = useState<BatchResponse | null>(null)
  const [notice, setNotice] = useState<ToolNotice>(null)

  useLayoutEffect(
    () => () => {
      relatedGen.current += 1
      actionGen.current += 1
    },
    []
  )

  async function refreshRelated() {
    if (!sessionId) {
      setRelated(null)
      setRelatedLoading(false)
      return
    }
    const id = ++relatedGen.current
    setRelatedLoading(true)
    try {
      const result = await organizeApi(callOrganize(client)).related(sessionId)
      if (relatedGen.current !== id) return
      setRelated(result)
    } catch (error) {
      if (relatedGen.current !== id) return
      setRelated(null)
      setNotice(toolError(error))
    } finally {
      if (relatedGen.current === id) setRelatedLoading(false)
    }
  }

  useEffect(() => {
    void refreshRelated()
  }, [client, sessionId])

  async function runSingle(action: 'markRead' | 'markUnread' | 'pin' | 'unpin') {
    if (!sessionId || actionBusy !== null) return
    const id = ++actionGen.current
    setActionBusy(action)
    setNotice(null)
    try {
      const api = organizeApi(callOrganize(client))
      if (action === 'markRead') {
        await api.markRead(sessionId)
        clearAutoReadSuppression(client, sessionId)
      } else if (action === 'markUnread') {
        suppressAutoRead(client, sessionId)
        await api.markUnread(sessionId)
      } else if (action === 'pin') await api.pin(sessionId, true)
      else await api.pin(sessionId, false)
      if (actionGen.current !== id) return
      setNotice({ tone: 'ok', text: t.applied })
      onChange()
      void refreshRelated()
    } catch (error) {
      if (action === 'markUnread') {
        const code = error instanceof Error ? error.message : ''
        if (code === 'invalidRequest' || code === 'unsupported' || code === 'unauthorized') {
          clearAutoReadSuppression(client, sessionId)
        }
      }
      if (actionGen.current !== id) return
      setNotice(describeActionError(error, action, t))
    } finally {
      if (actionGen.current === id) setActionBusy(null)
    }
  }

  async function runBatch() {
    if (actionBusy !== null) return
    const parsed = parseBatchIds(batchRaw)
    if (!parsed.ok) {
      const text =
        parsed.reason === 'empty'
          ? t.batchEmpty
          : parsed.reason === 'tooMany'
            ? t.batchTooMany
            : t.batchInvalidId
      setNotice({ tone: 'error', text })
      return
    }
    const id = ++actionGen.current
    setActionBusy('batch')
    setNotice(null)
    try {
      if (batchChoice === 'markUnread') {
        for (const sid of parsed.ids) suppressAutoRead(client, sid)
      }
      const result = await organizeApi(callOrganize(client)).batch(
        parsed.ids,
        buildBatchOperation(batchChoice)
      )
      if (batchChoice === 'markUnread') {
        for (const row of result.results) {
          if (!row.ok && row.error !== 'unconfirmed') {
            clearAutoReadSuppression(client, row.sessionId)
          }
        }
      } else if (batchChoice === 'markRead') {
        for (const row of result.results) {
          if (row.ok) clearAutoReadSuppression(client, row.sessionId)
        }
      }
      if (actionGen.current !== id) return
      setBatchResult(result)
      if (result.succeeded > 0) {
        onChange()
        void refreshRelated()
      }
      if (result.failed > 0) {
        setNotice({
          tone: result.succeeded > 0 ? 'warn' : 'error',
          text: `${t.batchSucceeded} ${result.succeeded} · ${t.batchFailed} ${result.failed}`
        })
      } else {
        setNotice({ tone: 'ok', text: `${t.batchSucceeded} ${result.succeeded}/${result.total}` })
      }
    } catch (error) {
      if (batchChoice === 'markUnread') {
        const code = error instanceof Error ? error.message : ''
        if (code === 'invalidRequest' || code === 'unsupported' || code === 'unauthorized') {
          for (const sid of parsed.ids) clearAutoReadSuppression(client, sid)
        }
      }
      if (actionGen.current !== id) return
      setNotice(toolError(error))
    } finally {
      if (actionGen.current === id) setActionBusy(null)
    }
  }

  function renderRelatedRow(item: RelatedItem, extra?: string) {
    const relationLabel: Record<RelationKind, string> = {
      parentTabOwner: t.parentTabOwner,
      logicalParent: t.logicalParent,
      openedBy: t.openedBy,
      containedTab: t.containedTab,
      subConversation: t.subConversation,
      sibling: t.sibling
    }
    return (
      <li
        key={`${item.relation}:${item.sessionId}`}
        className="nxo-row"
        data-testid="next-organize-related-row"
        data-relation={item.relation}
      >
        <div className="nxo-row-main">
          <span className="nxo-badge">{relationLabel[item.relation]}</span>
          <span className="nxo-row-title">{item.title || copy.untitledSession}</span>
          {item.isPinned && <span className="nxo-badge">{t.pinned}</span>}
          {item.unread && (
            <span className="nxo-badge" data-tone="unread">
              {t.unread}
            </span>
          )}
          {item.archived && <span className="nxo-badge">{t.archived}</span>}
          {item.childSessionPlacement === 'side-panel' && (
            <span className="nxo-badge">{t.sidePanel}</span>
          )}
        </div>
        <div className="nxo-row-meta">
          <span>{formatStatusLabel(item.status, copy)}</span>
          <span>{item.projectName || item.projectId || copy.noProject}</span>
          {item.updatedAt > 0 && <span>{formatRelativeTime(item.updatedAt, copy)}</span>}
          <span className="nxo-id">{item.sessionId}</span>
          {extra && <span className="nxo-id">{extra}</span>}
        </div>
      </li>
    )
  }

  const parsedDraft = batchRaw.trim() ? parseBatchIds(batchRaw) : null
  const draftCount = parsedDraft?.ok ? parsedDraft.ids.length : 0
  const hasRelatedRows =
    related !== null &&
    (related.parentTabOwner !== null ||
      related.logicalParent !== null ||
      related.openedBy !== null ||
      related.items.length > 0)
  const failedIds = batchResult ? failedBatchIds(batchResult) : []
  const relatedCandidates = collectRelatedIds(related)
  const visibleCandidates = normalizeOrganizeCandidates(candidates)
  const selectedIds = selectedBatchIdsSet(batchRaw)

  return (
    <ToolPanel
      tool="organize"
      onClose={onClose}
      notice={notice}
      refresh={
        relatedLoading || !sessionId
          ? null
          : () => {
              setNotice(null)
              void refreshRelated()
            }
      }
    >
      <section className="nxo-section" aria-label={t.current}>
        <div className="nxo-section-head">
          <h3>{t.current}</h3>
          {sessionId && <span className="nxo-id">{sessionId}</span>}
        </div>
        {sessionId ? (
          <div className="nx-tool-row">
            <button
              type="button"
              className="nx-btn-ghost nx-focusable"
              data-testid="next-organize-mark-read"
              disabled={actionBusy !== null}
              onClick={() => void runSingle('markRead')}
            >
              {t.markRead}
            </button>
            <button
              type="button"
              className="nx-btn-ghost nx-focusable"
              data-testid="next-organize-mark-unread"
              disabled={actionBusy !== null}
              onClick={() => void runSingle('markUnread')}
            >
              {t.markUnread}
            </button>
            <button
              type="button"
              className="nx-btn-ghost nx-focusable"
              data-testid="next-organize-pin"
              disabled={actionBusy !== null}
              onClick={() => void runSingle('pin')}
            >
              {t.pin}
            </button>
            <button
              type="button"
              className="nx-btn-ghost nx-focusable"
              data-testid="next-organize-unpin"
              disabled={actionBusy !== null}
              onClick={() => void runSingle('unpin')}
            >
              {t.unpin}
            </button>
          </div>
        ) : (
          <span className="nx-tool-muted">{t.noSession}</span>
        )}
      </section>

      <section className="nxo-section" aria-label={t.relatedTitle} aria-busy={relatedLoading}>
        <div className="nxo-section-head">
          <h3>{t.relatedTitle}</h3>
          {related && hasRelatedRows && <span className="nxo-count">{related.items.length}</span>}
        </div>
        {relatedLoading && !related ? (
          <span className="nx-tool-muted">{t.relatedLoading}</span>
        ) : hasRelatedRows && related ? (
          <>
            <ul className="nxo-list" data-testid="next-organize-related-list">
              {related.parentTabOwner && renderRelatedRow(related.parentTabOwner)}
              {related.logicalParent && renderRelatedRow(related.logicalParent)}
              {related.openedBy &&
                renderRelatedRow(
                  related.openedBy,
                  related.openedByRootSessionId
                    ? `${t.openedByRoot}: ${related.openedByRootSessionId}`
                    : undefined
                )}
              {related.items.map((item) => renderRelatedRow(item))}
            </ul>
            {related.truncated && (
              <span className="nx-tool-muted" data-testid="next-organize-related-truncated">
                {t.relatedTruncated}
              </span>
            )}
          </>
        ) : (
          <span className="nx-tool-muted" data-testid="next-organize-related-empty">
            {relatedLoading ? t.relatedLoading : t.relatedEmpty}
          </span>
        )}
      </section>

      <section className="nxo-section" aria-label={t.batchTitle}>
        <div className="nxo-section-head">
          <h3>{t.batchTitle}</h3>
          <span className="nxo-count" data-testid="next-organize-batch-count">
            {draftCount}/{MAX_BATCH_ITEMS}
          </span>
        </div>
        <label htmlFor={batchIdsId} className="nx-tool-muted">
          {t.batchIdsLabel}
        </label>
        {visibleCandidates.length > 0 && (
          <ul
            className="nxo-candidates"
            data-testid="next-organize-candidates"
            aria-label={t.visibleCandidates}
          >
            {visibleCandidates.map((item) => {
              const checked = selectedIds.has(item.id)
              return (
                <li
                  key={item.id}
                  className="nxo-candidate"
                  data-testid="next-organize-candidate"
                  data-session-id={item.id}
                >
                  <label className="nxo-candidate-label">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={actionBusy !== null}
                      onChange={() => {
                        const next = toggleBatchCandidateId(batchRaw, item.id)
                        setBatchRaw(next.value)
                        if (next.capped) setNotice({ tone: 'warn', text: t.batchCapped })
                      }}
                    />
                    <span className="nxo-row-title">{item.title || copy.untitledSession}</span>
                    <span className="nxo-id">{item.id}</span>
                  </label>
                </li>
              )
            })}
          </ul>
        )}
        <textarea
          id={batchIdsId}
          className="nx-new-input nx-focusable"
          data-testid="next-organize-batch-ids"
          rows={3}
          value={batchRaw}
          placeholder={t.batchPlaceholder}
          onChange={(event) => setBatchRaw(event.target.value)}
        />
        <div className="nx-tool-row">
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            data-testid="next-organize-batch-add-current"
            disabled={!sessionId || actionBusy !== null}
            onClick={() => {
              if (!sessionId) return
              const merged = mergeBatchIds(batchRaw, [sessionId])
              setBatchRaw(merged.value)
              if (merged.capped) setNotice({ tone: 'warn', text: t.batchCapped })
            }}
          >
            {t.addCurrent}
          </button>
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            data-testid="next-organize-batch-add-related"
            disabled={relatedCandidates.length === 0 || actionBusy !== null}
            onClick={() => {
              const merged = mergeBatchIds(batchRaw, relatedCandidates)
              setBatchRaw(merged.value)
              if (merged.capped) setNotice({ tone: 'warn', text: t.batchCapped })
            }}
          >
            {t.addRelated}
          </button>
          {visibleCandidates.length > 0 && (
            <button
              type="button"
              className="nx-btn-ghost nx-focusable"
              data-testid="next-organize-batch-add-visible"
              disabled={actionBusy !== null}
              onClick={() => {
                const merged = mergeBatchIds(
                  batchRaw,
                  visibleCandidates.map((item) => item.id)
                )
                setBatchRaw(merged.value)
                if (merged.capped) setNotice({ tone: 'warn', text: t.batchCapped })
              }}
            >
              {t.addVisible}
            </button>
          )}
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            disabled={!batchRaw || actionBusy !== null}
            onClick={() => {
              setBatchRaw('')
              setBatchResult(null)
            }}
          >
            {t.clear}
          </button>
        </div>
        <div className="nx-tool-row">
          <label htmlFor={batchOpId} className="nx-tool-muted">
            {t.batchOp}
          </label>
          <select
            id={batchOpId}
            className="nxo-select nx-focusable"
            data-testid="next-organize-batch-op"
            value={batchChoice}
            disabled={actionBusy !== null}
            onChange={(event) => setBatchChoice(event.target.value as BatchChoice)}
          >
            {batchChoices.map((choice) => (
              <option key={choice} value={choice}>
                {t[`op_${choice}`]}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="nx-send nx-focusable"
            data-testid="next-organize-batch-run"
            disabled={actionBusy !== null}
            onClick={() => void runBatch()}
          >
            {actionBusy === 'batch' ? t.runningBatch : t.runBatch}
          </button>
          {failedIds.length > 0 && (
            <button
              type="button"
              className="nx-btn-ghost nx-focusable"
              data-testid="next-organize-batch-keep-failed"
              disabled={actionBusy !== null}
              onClick={() => setBatchRaw(failedIds.join('\n'))}
            >
              {t.keepFailed}
            </button>
          )}
        </div>
        {batchResult && (
          <>
            <div
              className="nxo-batch-summary"
              data-testid="next-organize-batch-summary"
              data-total={batchResult.total}
              data-succeeded={batchResult.succeeded}
              data-failed={batchResult.failed}
            >
              <span>
                {t.batchTotal} {batchResult.total}
              </span>
              <span>
                {t.batchSucceeded} {batchResult.succeeded}
              </span>
              <span>
                {t.batchFailed} {batchResult.failed}
              </span>
            </div>
            <ul className="nxo-list" data-testid="next-organize-batch-results">
              {batchResult.results.map((item) => (
                <li
                  key={item.sessionId}
                  className="nxo-batch-row"
                  data-testid="next-organize-batch-row"
                  data-ok={String(item.ok)}
                  data-error={item.error ?? ''}
                >
                  <span className="nxo-id">{item.sessionId}</span>
                  <span className="nxo-badge" data-tone={item.ok ? 'ok' : 'error'}>
                    {item.ok ? t.batchSucceeded : itemErrorText(item.error, t)}
                  </span>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
    </ToolPanel>
  )
}
