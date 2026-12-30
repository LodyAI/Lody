import { useEffect, useRef, useState } from 'react'
import type { Client } from './client'
import { detectLocale } from './i18n'
import {
  RELATIONS_PAGE_LIMIT,
  isOpenedByNavigable,
  isStaleRelationsError,
  mergeChildrenPage,
  navigableChildId,
  navigableEdgeId,
  navigableTargetId,
  relationsApi,
  type DelegationStateFilter,
  type DelegationsResult,
  type ParentSource,
  type RelationChildren,
  type RelationEdge,
  type RelationsCall,
  type RelationsGetResult
} from './relations-api'
import {
  ToolPanel,
  toolError,
  useToolGeneration,
  type PanelProps,
  type ToolNotice
} from './WorkspaceTools'
import './relations.css'

type RelationsTab = 'lineage' | 'delegations'

const PARENT_SOURCE_LABELS: Record<'en' | 'zh', Record<ParentSource, string>> = {
  en: {
    physical: 'Physical parent',
    explicit: 'Explicit parent',
    detached: 'Detached',
    openedBy: 'Opened by',
    none: 'Root'
  },
  zh: {
    physical: '物理父会话',
    explicit: '显式父会话',
    detached: '已分离',
    openedBy: '发起方',
    none: '根会话'
  }
}

const LABELS = {
  en: {
    lineage: 'Lineage',
    delegations: 'Delegations',
    needSession: 'Select a conversation to view relations.',
    loading: 'Loading…',
    open: 'Open',
    unavailable: 'Unavailable',
    parentSession: 'Parent session',
    parentConversation: 'Parent conversation',
    openedBy: 'Opened by',
    openedByRoot: 'Origin root',
    ancestors: 'Ancestors',
    ancestorsTruncated: 'Truncated',
    cycleDetected: 'Cycle detected',
    noAncestors: 'No upstream ancestors.',
    children: 'Children',
    childrenUnavailable: 'Reverse child lookup is unavailable (no reverse index).',
    noChildren: 'No child sessions.',
    childPhysical: 'Physical',
    childLogical: 'Logical',
    loadMoreChildren: 'Load more',
    childrenStale: 'Children list changed; reload from the first page.',
    reloadFirstPage: 'Reload first page',
    runnable: 'State & capabilities',
    archived: 'Archived',
    tabClosed: 'Tab closed',
    stopped: 'Collaboration stopped',
    effectiveStopped: 'Effectively stopped',
    partialCoverage: 'Partial coverage',
    pendingMeta: 'Pending (metadata only)',
    canSend: 'Send',
    canStop: 'Stop',
    canArchive: 'Archive',
    canRestore: 'Restore',
    canSetParent: 'Reparent',
    filterAll: 'All',
    filterActive: 'Active',
    filterFinished: 'Finished',
    emptyDelegations: 'No delegated operations.',
    targets: 'Targets',
    prev: 'Previous',
    next: 'Next',
    retry: 'Retry'
  },
  zh: {
    lineage: '关系链',
    delegations: '委派记录',
    needSession: '请选择会话后查看关系。',
    loading: '加载中…',
    open: '跳转',
    unavailable: '不可用',
    parentSession: '父会话',
    parentConversation: '父对话',
    openedBy: '发起会话',
    openedByRoot: '来源根会话',
    ancestors: '祖先链',
    ancestorsTruncated: '已截断',
    cycleDetected: '检测到环',
    noAncestors: '无上游祖先。',
    children: '子会话',
    childrenUnavailable: '暂无反向子会话索引，当前不可查询。',
    noChildren: '暂无子会话。',
    childPhysical: '物理',
    childLogical: '逻辑',
    loadMoreChildren: '加载更多',
    childrenStale: '子会话列表已变化，请重新加载第一页。',
    reloadFirstPage: '重新加载第一页',
    runnable: '状态与能力',
    archived: '已归档',
    tabClosed: '标签已关闭',
    stopped: '协作已停止',
    effectiveStopped: '实际已停止',
    partialCoverage: '部分覆盖',
    pendingMeta: '有待处理（仅元数据）',
    canSend: '可发送',
    canStop: '可停止',
    canArchive: '可归档',
    canRestore: '可恢复',
    canSetParent: '可改父级',
    filterAll: '全部',
    filterActive: '进行中',
    filterFinished: '已完成',
    emptyDelegations: '暂无委派记录。',
    targets: '目标',
    prev: '上一页',
    next: '下一页',
    retry: '重试'
  }
}

function getApi(client: Client) {
  const fn = (client as Client & { relations?: RelationsCall }).relations
  return typeof fn === 'function' ? relationsApi(fn) : null
}

export function RelationsPanel({ client, sessionId, onClose, onLocate }: PanelProps) {
  const locale = detectLocale()
  const t = LABELS[locale]
  const srcLabels = PARENT_SOURCE_LABELS[locale]
  const generation = useToolGeneration()
  const childGenRef = useRef(0)
  const delGenRef = useRef(0)
  const api = getApi(client)

  const [tab, setTab] = useState<RelationsTab>('lineage')
  const [data, setData] = useState<RelationsGetResult | null>(null)
  const [childrenState, setChildrenState] = useState<
    (RelationChildren & { revision: number }) | null
  >(null)
  const [childrenLoading, setChildrenLoading] = useState(false)
  const [childrenStale, setChildrenStale] = useState(false)
  const [loading, setLoading] = useState(false)
  const [notice, setNotice] = useState<ToolNotice>(null)

  const [stateFilter, setStateFilter] = useState<DelegationStateFilter | undefined>(undefined)
  const [delResult, setDelResult] = useState<DelegationsResult | null>(null)
  const [delCursor, setDelCursor] = useState<string | undefined>(undefined)
  const [delStack, setDelStack] = useState<(string | undefined)[]>([])
  const [delLoading, setDelLoading] = useState(false)

  const loadLineage = async (sid: string, gen: number) => {
    if (!api) return
    childGenRef.current += 1
    setLoading(true)
    setChildrenStale(false)
    setNotice(null)
    try {
      const res = await api.get(sid)
      if (generation.current !== gen) return
      setData(res)
      setChildrenState({ ...res.children, revision: res.revision })
    } catch (error) {
      if (generation.current !== gen) return
      setNotice(toolError(error))
    } finally {
      if (generation.current === gen) setLoading(false)
    }
  }

  const loadMoreChildren = async () => {
    if (!api || !sessionId || !childrenState?.nextCursor || childrenLoading) return
    const gen = generation.current
    const cGen = ++childGenRef.current
    const cursor = childrenState.nextCursor
    const snapshot = childrenState
    setChildrenLoading(true)
    setChildrenStale(false)
    setNotice(null)
    try {
      const page = await api.children(sessionId, { limit: RELATIONS_PAGE_LIMIT, cursor })
      if (generation.current !== gen || childGenRef.current !== cGen) return
      if (page.sessionId !== sessionId) return
      const merged = mergeChildrenPage(snapshot, page)
      if (!merged.ok) {
        // Drop the obsolete cursor rather than splicing pages from different revisions.
        setChildrenState((prev) => (prev ? { ...prev, nextCursor: undefined } : prev))
        setChildrenStale(true)
        return
      }
      setChildrenState({
        revision: merged.revision,
        coverage: merged.coverage,
        items: merged.items,
        ...(merged.nextCursor !== undefined ? { nextCursor: merged.nextCursor } : {})
      })
    } catch (error) {
      if (generation.current !== gen || childGenRef.current !== cGen) return
      if (isStaleRelationsError(error)) {
        setChildrenState((prev) => (prev ? { ...prev, nextCursor: undefined } : prev))
        setChildrenStale(true)
      } else {
        setNotice(toolError(error))
      }
    } finally {
      if (generation.current === gen && childGenRef.current === cGen) setChildrenLoading(false)
    }
  }

  const loadDelegations = async (
    sid: string,
    filter: DelegationStateFilter | undefined,
    cursor: string | undefined,
    stack: (string | undefined)[],
    gen: number
  ) => {
    if (!api) return
    const dGen = ++delGenRef.current
    setDelLoading(true)
    setNotice(null)
    try {
      const res = await api.delegations(sid, {
        limit: RELATIONS_PAGE_LIMIT,
        ...(filter !== undefined ? { state: filter } : {}),
        ...(cursor !== undefined ? { cursor } : {})
      })
      if (generation.current !== gen || delGenRef.current !== dGen) return
      setDelResult(res)
      setStateFilter(filter)
      setDelCursor(cursor)
      setDelStack(stack)
    } catch (error) {
      if (generation.current !== gen || delGenRef.current !== dGen) return
      setNotice(toolError(error))
    } finally {
      if (generation.current === gen && delGenRef.current === dGen) setDelLoading(false)
    }
  }

  useEffect(() => {
    if (!api) {
      setNotice(toolError(new Error('unsupported')))
      return
    }
    if (!sessionId) return
    void loadLineage(sessionId, generation.current)
  }, [client, sessionId])

  const handleRefresh = () => {
    if (!api || !sessionId) return
    const gen = generation.current
    if (tab === 'lineage') void loadLineage(sessionId, gen)
    else void loadDelegations(sessionId, stateFilter, delCursor, delStack, gen)
  }

  const selectTab = (next: RelationsTab) => {
    setTab(next)
    setNotice(null)
    if (next === 'delegations' && delResult === null && api && sessionId) {
      void loadDelegations(sessionId, stateFilter, undefined, [], generation.current)
    }
  }

  const renderEdge = (
    label: string,
    edge: RelationEdge | undefined,
    allowNav = true,
    testId?: string
  ) => {
    if (!edge) return null
    const navId = navigableEdgeId(edge, allowNav)
    return (
      <div className="nx-rel-row" data-testid={testId} data-status={edge.status}>
        <div className="nx-rel-row-main">
          <span className="nx-rel-row-title">
            {edge.status === 'available' ? edge.title : t.unavailable}
          </span>
          <span className="nx-rel-row-sub">
            {label}
            {edge.status === 'available' ? ` · ${edge.sessionState}` : ''}
            {edge.status === 'available' && edge.archived ? ` · ${t.archived}` : ''}
          </span>
        </div>
        {navId && onLocate ? (
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            data-testid={testId ? `${testId}-open` : undefined}
            onClick={() => {
              onClose()
              onLocate(navId)
            }}
          >
            {t.open}
          </button>
        ) : (
          <span className="nx-rel-badge">
            {edge.status === 'available' ? edge.sessionState : t.unavailable}
          </span>
        )}
      </div>
    )
  }

  const openedByCanNav = data ? isOpenedByNavigable(data) : false

  const activeChildren =
    childrenState ?? (data ? { ...data.children, revision: data.revision } : null)

  return (
    <ToolPanel
      tool="relations"
      onClose={onClose}
      notice={notice}
      refresh={
        api && sessionId && !loading && !childrenLoading && !delLoading ? handleRefresh : null
      }
    >
      {!sessionId ? (
        <div className="nx-rel-empty">{t.needSession}</div>
      ) : (
        <>
          <div className="nx-rel-tabs" role="tablist">
            {(['lineage', 'delegations'] as const).map((key) => (
              <button
                key={key}
                type="button"
                role="tab"
                data-testid={`next-relations-tab-${key}`}
                aria-selected={tab === key}
                className="nx-rel-tab nx-focusable"
                onClick={() => selectTab(key)}
              >
                {t[key]}
              </button>
            ))}
          </div>

          {tab === 'lineage' &&
            (loading && !data ? (
              <div className="nx-rel-empty">{t.loading}</div>
            ) : data ? (
              <>
                <div className="nx-rel-section" data-testid="next-relations-summary">
                  <div className="nx-rel-section-title">
                    <span>{data.session.title}</span>
                    <span className="nx-rel-badge">{srcLabels[data.parentSource]}</span>
                  </div>
                  <div className="nx-rel-badges">
                    <span className="nx-rel-badge">{data.session.status}</span>
                    {data.runnable.archived && (
                      <span className="nx-rel-badge" data-tone="warn">
                        {t.archived}
                      </span>
                    )}
                    {data.runnable.isTabClosed && (
                      <span className="nx-rel-badge">{t.tabClosed}</span>
                    )}
                    {data.runnable.collaborationStopped && (
                      <span className="nx-rel-badge" data-tone="warn">
                        {t.stopped}
                      </span>
                    )}
                    {data.runnable.effectiveCollaborationStopped &&
                      !data.runnable.collaborationStopped && (
                        <span className="nx-rel-badge" data-tone="warn">
                          {t.effectiveStopped}
                        </span>
                      )}
                    {data.runnable.collaborationStoppedCoverage === 'partial' && (
                      <span className="nx-rel-badge" data-tone="warn">
                        {t.partialCoverage}
                      </span>
                    )}
                    {data.runnable.hasPendingWork && (
                      <span className="nx-rel-badge" data-tone="warn">
                        {t.pendingMeta}
                      </span>
                    )}
                  </div>
                  <div className="nx-rel-badges" aria-label={t.runnable}>
                    {data.runnable.canSend && (
                      <span className="nx-rel-badge" data-tone="ok">
                        {t.canSend}
                      </span>
                    )}
                    {data.runnable.canStop && (
                      <span className="nx-rel-badge" data-tone="ok">
                        {t.canStop}
                      </span>
                    )}
                    {data.runnable.canArchive && (
                      <span className="nx-rel-badge">{t.canArchive}</span>
                    )}
                    {data.runnable.canRestore && (
                      <span className="nx-rel-badge">{t.canRestore}</span>
                    )}
                    {data.runnable.canSetParent && (
                      <span className="nx-rel-badge">{t.canSetParent}</span>
                    )}
                  </div>
                </div>

                {(data.parentSession ||
                  data.parentConversation ||
                  data.openedBy ||
                  data.openedByRoot) && (
                  <div className="nx-rel-section">
                    {renderEdge(t.parentSession, data.parentSession, true, 'next-relations-parent')}
                    {renderEdge(
                      t.parentConversation,
                      data.parentConversation,
                      true,
                      'next-relations-parent-conv'
                    )}
                    {renderEdge(
                      t.openedBy,
                      data.openedBy,
                      openedByCanNav,
                      'next-relations-opened-by'
                    )}
                    {renderEdge(
                      t.openedByRoot,
                      data.openedByRoot,
                      true,
                      'next-relations-opened-root'
                    )}
                  </div>
                )}

                <div className="nx-rel-section" data-testid="next-relations-ancestors">
                  <div className="nx-rel-section-title">
                    <span>
                      {t.ancestors} ({data.ancestors.length})
                    </span>
                    <div className="nx-rel-badges">
                      {data.ancestorsTruncated && (
                        <span className="nx-rel-badge" data-tone="warn">
                          {t.ancestorsTruncated}
                        </span>
                      )}
                      {data.cycleDetected && (
                        <span className="nx-rel-badge" data-tone="danger">
                          {t.cycleDetected}
                        </span>
                      )}
                    </div>
                  </div>
                  {data.ancestors.length === 0 ? (
                    <div className="nx-rel-empty">{t.noAncestors}</div>
                  ) : (
                    <div className="nx-rel-list">
                      {data.ancestors.map((edge, idx) => (
                        <div key={edge.status === 'available' ? edge.id : `redacted-${idx}`}>
                          {renderEdge(`#${idx + 1}`, edge)}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="nx-rel-section" data-testid="next-relations-children">
                  <div className="nx-rel-section-title">
                    <span>
                      {t.children}
                      {activeChildren && activeChildren.coverage !== 'unavailable'
                        ? ` (${activeChildren.items.length}${activeChildren.nextCursor ? '+' : ''})`
                        : ''}
                    </span>
                    {activeChildren && activeChildren.coverage !== 'complete' && (
                      <span className="nx-rel-badge" data-tone="warn">
                        {activeChildren.coverage}
                      </span>
                    )}
                  </div>
                  {!activeChildren || activeChildren.coverage === 'unavailable' ? (
                    <div className="nx-rel-empty" data-testid="next-relations-children-unavailable">
                      {t.childrenUnavailable}
                    </div>
                  ) : activeChildren.items.length === 0 ? (
                    <div className="nx-rel-empty" data-testid="next-relations-children-empty">
                      {t.noChildren}
                    </div>
                  ) : (
                    <>
                      <div className="nx-rel-list" data-testid="next-relations-children-list">
                        {activeChildren.items.map((child) => {
                          const navId = navigableChildId(child)
                          return (
                            <div
                              key={child.id}
                              className="nx-rel-row"
                              data-testid="next-relations-child-row"
                              data-kind={child.kind}
                            >
                              <div className="nx-rel-row-main">
                                <span className="nx-rel-row-title">{child.title}</span>
                                <span className="nx-rel-row-sub">
                                  {child.kind === 'physical' ? t.childPhysical : t.childLogical}
                                  {` · ${child.sessionState}`}
                                  {child.archived ? ` · ${t.archived}` : ''}
                                  {child.collaborationStopped ? ` · ${t.stopped}` : ''}
                                </span>
                              </div>
                              {navId && onLocate ? (
                                <button
                                  type="button"
                                  className="nx-btn-ghost nx-focusable"
                                  data-testid="next-relations-child-open"
                                  onClick={() => {
                                    onClose()
                                    onLocate(navId)
                                  }}
                                >
                                  {t.open}
                                </button>
                              ) : (
                                <span className="nx-rel-badge">{child.sessionState}</span>
                              )}
                            </div>
                          )
                        })}
                      </div>
                      {activeChildren.nextCursor && !childrenStale && (
                        <div className="nx-rel-pager">
                          <button
                            type="button"
                            className="nx-btn-ghost nx-focusable"
                            data-testid="next-relations-children-more"
                            disabled={childrenLoading}
                            onClick={() => void loadMoreChildren()}
                          >
                            {childrenLoading ? t.loading : t.loadMoreChildren}
                          </button>
                        </div>
                      )}
                    </>
                  )}
                  {childrenStale && (
                    <div className="nx-rel-card" data-testid="next-relations-children-stale">
                      <span className="nx-rel-row-sub">{t.childrenStale}</span>
                      <div className="nx-rel-pager">
                        <button
                          type="button"
                          className="nx-btn-ghost nx-focusable"
                          data-testid="next-relations-children-reload"
                          disabled={loading}
                          onClick={() => void loadLineage(sessionId, generation.current)}
                        >
                          {t.reloadFirstPage}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </>
            ) : null)}

          {tab === 'delegations' && (
            <>
              <div className="nx-rel-filter">
                {(
                  [
                    [undefined, t.filterAll],
                    ['active', t.filterActive],
                    ['finished', t.filterFinished]
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={label}
                    type="button"
                    className="nx-chip-toggle nx-focusable"
                    aria-pressed={stateFilter === value}
                    disabled={delLoading}
                    onClick={() =>
                      void loadDelegations(sessionId, value, undefined, [], generation.current)
                    }
                  >
                    {label}
                  </button>
                ))}
              </div>

              {delLoading && !delResult ? (
                <div className="nx-rel-empty">{t.loading}</div>
              ) : delResult && !delResult.ok ? (
                <div className="nx-rel-card" data-testid="next-relations-delegations-error">
                  <span className="nx-rel-row-title">{delResult.error}</span>
                  <span className="nx-rel-row-sub nx-rel-mono">{delResult.errorCode}</span>
                  {delResult.retryable && (
                    <div className="nx-rel-pager">
                      <button
                        type="button"
                        className="nx-btn-ghost nx-focusable"
                        disabled={delLoading}
                        onClick={() =>
                          void loadDelegations(
                            sessionId,
                            stateFilter,
                            delCursor,
                            delStack,
                            generation.current
                          )
                        }
                      >
                        {t.retry}
                      </button>
                    </div>
                  )}
                </div>
              ) : delResult && delResult.ok && delResult.delegations.length === 0 ? (
                <div className="nx-rel-empty" data-testid="next-relations-delegations-empty">
                  {t.emptyDelegations}
                </div>
              ) : delResult && delResult.ok ? (
                <>
                  <div className="nx-rel-list" data-testid="next-relations-delegations-list">
                    {delResult.delegations.map((item) => (
                      <div
                        key={item.operationId}
                        className="nx-rel-card"
                        data-testid="next-relations-delegation-row"
                      >
                        <div className="nx-rel-section-title">
                          <span className="nx-rel-mono">{item.kind}</span>
                          <span className="nx-rel-badge">{item.state}</span>
                        </div>
                        <span className="nx-rel-row-sub nx-rel-mono">{item.operationId}</span>
                        {item.targets.length > 0 && (
                          <div className="nx-rel-list">
                            {item.targets.map((target, idx) => {
                              const navId = navigableTargetId(target)
                              return (
                                <div key={navId ?? `target-${idx}`} className="nx-rel-row">
                                  <div className="nx-rel-row-main">
                                    <span className="nx-rel-row-title">
                                      {target.accessible ? target.title : t.unavailable}
                                    </span>
                                    <span className="nx-rel-row-sub">
                                      {t.targets} · {target.status}
                                    </span>
                                  </div>
                                  {navId && onLocate ? (
                                    <button
                                      type="button"
                                      className="nx-btn-ghost nx-focusable"
                                      onClick={() => {
                                        onClose()
                                        onLocate(navId)
                                      }}
                                    >
                                      {t.open}
                                    </button>
                                  ) : (
                                    <span className="nx-rel-badge">
                                      {target.accessible ? target.sessionState : t.unavailable}
                                    </span>
                                  )}
                                </div>
                              )
                            })}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                  {(delStack.length > 0 || delResult.nextCursor) && (
                    <div className="nx-rel-pager">
                      {delStack.length > 0 && (
                        <button
                          type="button"
                          className="nx-btn-ghost nx-focusable"
                          disabled={delLoading}
                          onClick={() =>
                            void loadDelegations(
                              sessionId,
                              stateFilter,
                              delStack[delStack.length - 1],
                              delStack.slice(0, -1),
                              generation.current
                            )
                          }
                        >
                          {t.prev}
                        </button>
                      )}
                      {delResult.nextCursor && (
                        <button
                          type="button"
                          className="nx-btn-ghost nx-focusable"
                          disabled={delLoading}
                          onClick={() =>
                            void loadDelegations(
                              sessionId,
                              stateFilter,
                              delResult.nextCursor,
                              [...delStack, delCursor],
                              generation.current
                            )
                          }
                        >
                          {t.next}
                        </button>
                      )}
                    </div>
                  )}
                </>
              ) : null}
            </>
          )}
        </>
      )}
    </ToolPanel>
  )
}
