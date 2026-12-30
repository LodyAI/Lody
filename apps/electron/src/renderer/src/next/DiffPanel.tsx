import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  decodeRawBlocks,
  diffApi,
  isDiffError,
  isDiffItemTooLarge,
  sourceKey,
  type DiffDetail,
  type DiffEntry,
  type DiffItemTooLarge,
  type DiffPatchSegment,
  type DiffSource
} from './diff-api'
import { detectLocale } from './i18n'
import {
  ToolPanel,
  toolError,
  useToolGeneration,
  type PanelProps,
  type ToolNotice
} from './WorkspaceTools'
import './diff.css'

type DiffContext = {
  hostInstance: string
  capabilityGeneration: number
  canDiffList: boolean
  canDiffDetail: boolean
}
type PageFrame = { cursor?: string; revision: string; comparisonId: string }

const MAX_STACK_DEPTH = 64
const READ_BYTES = 24 * 1024

const labels = {
  en: {
    source: 'Diff source',
    branch: 'Current (branch)',
    uncommitted: 'Current (uncommitted)',
    turn: 'Specific turn',
    turnPlaceholder: 'Turn ID',
    load: 'Load',
    empty: 'No changed files for this selection.',
    noSession: 'Select a conversation to view diffs.',
    noCap: 'Diff capability is unavailable for this conversation.',
    loading: 'Loading…',
    prev: 'Previous',
    next: 'Next',
    selectFile: 'Select a file to inspect hunks.',
    loadPatch: 'Load hunk',
    moreHunks: 'More hunks',
    binary: 'Binary file',
    too_large: 'Too large',
    missing: 'Missing',
    not_changed: 'Not changed',
    unavailable: 'Unavailable',
    deferred: 'Deferred',
    available: 'Available',
    partial: 'Partial coverage',
    limited: 'Limited coverage',
    complete: 'Complete',
    turn_unavailable: 'Baseline turn is no longer available.',
    stale: 'Comparison changed. Refreshing list.',
    context_mismatch: 'Host context changed. Refresh to continue.',
    handle_expired: 'Patch handle expired. Re-open the file.',
    permission_denied: 'Permission denied.',
    budget_too_small: 'Response exceeded budget.',
    range_out_of_bounds: 'Requested range is out of bounds.',
    invalid_request: 'Invalid diff request.',
    invalid_encoding: 'Unsupported patch encoding.',
    skippedLines: (n: number) => `${n} skipped lines`,
    continued: 'continued',
    itemTooLarge: 'Entry omitted (too large)',
    seedHint: 'A local Git repo with changes or a recorded turn diff is required.'
  },
  zh: {
    source: 'Diff 来源',
    branch: '当前（分支）',
    uncommitted: '当前（未提交）',
    turn: '指定回合',
    turnPlaceholder: '回合 ID',
    load: '加载',
    empty: '当前范围内没有变更文件。',
    noSession: '请先选择对话再查看变更。',
    noCap: '当前对话未提供 Diff 能力。',
    loading: '加载中…',
    prev: '上一页',
    next: '下一页',
    selectFile: '选择文件查看变更块。',
    loadPatch: '加载变更块',
    moreHunks: '更多变更块',
    binary: '二进制文件',
    too_large: '文件过大',
    missing: '文件缺失',
    not_changed: '无变更',
    unavailable: '不可用',
    deferred: '延迟加载',
    available: '可查看',
    partial: '部分覆盖',
    limited: '覆盖受限',
    complete: '完整',
    turn_unavailable: '基线回合已不再可用。',
    stale: '对比已过期，请刷新列表。',
    context_mismatch: '主机上下文已变化，请刷新重试。',
    handle_expired: '变更句柄已过期，请重新打开文件。',
    permission_denied: '无权限访问此变更。',
    budget_too_small: '响应超出预算限制。',
    range_out_of_bounds: '请求范围越界。',
    invalid_request: '无效的 Diff 请求。',
    invalid_encoding: '不支持的变更块编码。',
    skippedLines: (n: number) => `跳过 ${n} 行`,
    continued: '续接',
    itemTooLarge: '条目过大已省略',
    seedHint: '需要含变更的本地 Git 仓库或已记录的回合 Diff。'
  }
}

export function DiffPanel({ client, sessionId, onClose }: PanelProps) {
  const t = labels[detectLocale()]
  const generation = useToolGeneration()
  const api = useMemo(() => diffApi((data) => client.diff(data)), [client])

  const [ctx, setCtx] = useState<DiffContext | null>(null)
  const [sourceKind, setSourceKind] = useState<'branch' | 'uncommitted' | 'turn'>('uncommitted')
  const [turnDraft, setTurnDraft] = useState('')
  const [activeSource, setActiveSource] = useState<DiffSource>({
    kind: 'current',
    scope: 'uncommitted'
  })

  const [entries, setEntries] = useState<(DiffEntry | DiffItemTooLarge)[]>([])
  const [revision, setRevision] = useState<string | null>(null)
  const [comparisonId, setComparisonId] = useState<string | null>(null)
  const [coverage, setCoverage] = useState<'partial' | 'complete' | 'limited'>('complete')
  const [limitedReason, setLimitedReason] = useState<string | undefined>(undefined)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [stack, setStack] = useState<PageFrame[]>([])
  const [curCursor, setCurCursor] = useState<string | undefined>(undefined)

  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [detail, setDetail] = useState<DiffDetail | null>(null)
  const [detailCursor, setDetailCursor] = useState<string | null>(null)
  const [patches, setPatches] = useState<
    Record<string, { text: string; nextOffset: number | null }>
  >({})
  const [loading, setLoading] = useState(false)
  const [detailLoading, setDetailLoading] = useState(false)
  const [busyHandle, setBusyHandle] = useState<string | null>(null)
  const [notice, setNotice] = useState<ToolNotice>(null)
  const scopeKeyRef = useRef('')

  const statusText = (code: string): string => {
    const map: Record<string, string> = {
      binary: t.binary,
      too_large: t.too_large,
      missing: t.missing,
      not_changed: t.not_changed,
      unavailable: t.unavailable,
      deferred: t.deferred,
      available: t.available,
      turn_unavailable: t.turn_unavailable,
      stale: t.stale,
      context_mismatch: t.context_mismatch,
      handle_expired: t.handle_expired,
      permission_denied: t.permission_denied,
      budget_too_small: t.budget_too_small,
      range_out_of_bounds: t.range_out_of_bounds,
      invalid_request: t.invalid_request,
      invalid_encoding: t.invalid_encoding
    }
    return map[code] ?? code
  }

  const clearSelection = useCallback(() => {
    setSelectedPath(null)
    setDetail(null)
    setDetailCursor(null)
    setPatches({})
  }, [])

  const loadList = useCallback(
    async (
      activeCtx: DiffContext,
      sid: string,
      source: DiffSource,
      gen: number,
      opts?: { cursor?: string; pushFrame?: PageFrame; nextStack?: PageFrame[] }
    ) => {
      setLoading(true)
      setNotice(null)
      try {
        const res = await api.list({
          sessionId: sid,
          hostInstance: activeCtx.hostInstance,
          capabilityGeneration: activeCtx.capabilityGeneration,
          source,
          ...(opts?.cursor ? { cursor: opts.cursor } : {})
        })
        if (generation.current !== gen) return
        if (isDiffError(res)) {
          setEntries([])
          setNextCursor(null)
          setComparisonId(null)
          setRevision(null)
          setStack([])
          clearSelection()
          setNotice({ tone: 'error', text: statusText(res.code) })
          return
        }
        if (res.status === 'unchanged') return
        const nextKey = `${sid}|${activeCtx.hostInstance}|${activeCtx.capabilityGeneration}|${sourceKey(source)}`
        const changedComparison =
          opts?.cursor !== undefined &&
          (scopeKeyRef.current !== nextKey || (comparisonId && res.comparisonId !== comparisonId))
        scopeKeyRef.current = nextKey
        if (changedComparison) {
          setStack([])
          setCurCursor(undefined)
        } else if (opts?.nextStack !== undefined) {
          setStack(opts.nextStack)
          setCurCursor(opts.cursor)
        } else if (opts?.pushFrame) {
          setStack((prev) => [...prev, opts.pushFrame!].slice(-MAX_STACK_DEPTH))
          setCurCursor(opts.cursor)
        } else {
          setStack([])
          setCurCursor(undefined)
        }
        setEntries(res.entries)
        setRevision(res.revision)
        setComparisonId(res.comparisonId)
        setCoverage(res.coverage)
        setLimitedReason(res.limitedReason)
        setNextCursor(res.nextCursor)
        clearSelection()
      } catch (err) {
        if (generation.current !== gen) return
        setNotice(toolError(err))
      } finally {
        if (generation.current === gen) setLoading(false)
      }
    },
    [api, clearSelection, comparisonId, generation]
  )

  const refreshContextAndList = useCallback(
    async (source: DiffSource) => {
      if (!sessionId) return
      const gen = ++generation.current
      setLoading(true)
      setNotice(null)
      setCtx(null)
      setEntries([])
      setRevision(null)
      setComparisonId(null)
      setNextCursor(null)
      setStack([])
      setCurCursor(undefined)
      clearSelection()
      try {
        const res = await api.context(sessionId)
        if (generation.current !== gen) return
        if (isDiffError(res)) {
          setNotice({ tone: 'error', text: statusText(res.code) })
          return
        }
        const nextCtx: DiffContext = {
          hostInstance: res.hostInstance,
          capabilityGeneration: res.capabilityGeneration,
          canDiffList: res.capabilities.codeCollabV3LocalDiffList === 1,
          canDiffDetail: res.capabilities.codeCollabV3LocalDiff === 1
        }
        setCtx(nextCtx)
        if (!nextCtx.canDiffList) {
          setNotice({ tone: 'error', text: t.noCap })
          return
        }
        await loadList(nextCtx, sessionId, source, gen)
      } catch (err) {
        if (generation.current !== gen) return
        setNotice(toolError(err))
      } finally {
        if (generation.current === gen) setLoading(false)
      }
    },
    [api, clearSelection, generation, loadList, sessionId, t.noCap]
  )

  useEffect(() => {
    void refreshContextAndList(activeSource)
  }, [client, sessionId])

  const openDetail = async (path: string, moreCursor?: string) => {
    if (!ctx || !sessionId || !comparisonId || !ctx.canDiffDetail) return
    const gen = generation.current
    setSelectedPath(path)
    setDetailLoading(true)
    setNotice(null)
    if (!moreCursor) {
      setDetail(null)
      setDetailCursor(null)
      setPatches({})
    }
    try {
      const res = await api.detail({
        sessionId,
        hostInstance: ctx.hostInstance,
        capabilityGeneration: ctx.capabilityGeneration,
        source: activeSource,
        comparisonId,
        path,
        ...(moreCursor ? { cursor: moreCursor } : {})
      })
      if (generation.current !== gen) return
      if (isDiffError(res)) {
        setNotice({ tone: 'error', text: statusText(res.code) })
        if (
          res.code === 'stale' ||
          res.code === 'context_mismatch' ||
          res.code === 'turn_unavailable'
        ) {
          clearSelection()
        }
        return
      }
      if (res.comparisonId !== comparisonId) {
        setNotice({ tone: 'error', text: t.stale })
        clearSelection()
        return
      }
      const next = res.details[0] ?? null
      if (!next) {
        setDetail(null)
        setDetailCursor(null)
        return
      }
      if (moreCursor && detail && detail.path === path) {
        const merged = [...(detail.patch?.segments ?? []), ...(next.patch?.segments ?? [])]
        setDetail({
          ...next,
          patch: next.patch ? { ...next.patch, segments: merged } : detail.patch
        })
      } else {
        setDetail(next)
        if (next.inlinePatch?.blocks.length) {
          try {
            const decoded = decodeRawBlocks(next.inlinePatch.blocks)
            const seg = next.inlinePatch.segment
            const loadedBytes = next.inlinePatch.blocks.reduce((sum, b) => sum + b.rawLength, 0)
            setPatches({
              [seg.handle]: {
                text: decoded,
                nextOffset: loadedBytes < seg.rawBytes ? loadedBytes : null
              }
            })
          } catch {
            setNotice({ tone: 'error', text: t.invalid_encoding })
          }
        }
      }
      setDetailCursor(next.patch?.nextCursor ?? res.nextCursor)
    } catch (err) {
      if (generation.current !== gen) return
      setNotice(toolError(err))
    } finally {
      if (generation.current === gen) setDetailLoading(false)
    }
  }

  const readSegment = async (seg: DiffPatchSegment, offset: number) => {
    if (!ctx || !sessionId || !comparisonId) return
    const gen = generation.current
    setBusyHandle(seg.handle)
    setNotice(null)
    try {
      const res = await api.read({
        sessionId,
        hostInstance: ctx.hostInstance,
        capabilityGeneration: ctx.capabilityGeneration,
        comparisonId,
        reads: [{ handle: seg.handle, offset, length: READ_BYTES }]
      })
      if (generation.current !== gen) return
      if (isDiffError(res)) {
        setNotice({ tone: 'error', text: statusText(res.code) })
        return
      }
      const first = res.results[0]
      if (!first || 'error' in first) {
        setNotice({ tone: 'error', text: statusText(first?.error.code ?? 'unavailable') })
        return
      }
      const chunk = decodeRawBlocks(first.blocks)
      setPatches((prev) => ({
        ...prev,
        [seg.handle]: {
          text: offset > 0 ? (prev[seg.handle]?.text ?? '') + chunk : chunk,
          nextOffset: first.nextOffset
        }
      }))
    } catch (err) {
      if (generation.current !== gen) return
      setNotice({
        tone: 'error',
        text: err instanceof Error ? statusText(err.message) : t.unavailable
      })
    } finally {
      if (generation.current === gen) setBusyHandle(null)
    }
  }

  const handleSourceApply = (event: FormEvent) => {
    event.preventDefault()
    if (sourceKind === 'turn') {
      const id = turnDraft.trim()
      if (!id) {
        setNotice({ tone: 'error', text: t.invalid_request })
        return
      }
      const next: DiffSource = { kind: 'turn', turnId: id }
      setActiveSource(next)
      void refreshContextAndList(next)
      return
    }
    const next: DiffSource = { kind: 'current', scope: sourceKind }
    setActiveSource(next)
    void refreshContextAndList(next)
  }

  const handleNextPage = () => {
    if (!ctx || !sessionId || !nextCursor || !revision || !comparisonId) return
    const gen = ++generation.current
    void loadList(ctx, sessionId, activeSource, gen, {
      cursor: nextCursor,
      pushFrame: { cursor: curCursor, revision, comparisonId }
    })
  }

  const handlePrevPage = () => {
    if (!ctx || !sessionId || stack.length === 0) return
    const prevFrame = stack[stack.length - 1]
    const nextStack = stack.slice(0, -1)
    const gen = ++generation.current
    void loadList(ctx, sessionId, activeSource, gen, {
      cursor: prevFrame?.cursor,
      nextStack
    })
  }

  return (
    <ToolPanel
      tool="diff"
      onClose={onClose}
      notice={notice}
      refresh={loading || !sessionId ? null : () => void refreshContextAndList(activeSource)}
    >
      {!sessionId ? (
        <div className="nxd-empty" data-testid="next-diff-empty">
          {t.noSession}
        </div>
      ) : (
        <>
          <form className="nxd-controls" onSubmit={handleSourceApply}>
            <select
              className="nx-select nx-focusable"
              data-testid="next-diff-source"
              aria-label={t.source}
              value={sourceKind}
              onChange={(e) => {
                const kind = e.target.value as 'branch' | 'uncommitted' | 'turn'
                setSourceKind(kind)
                if (kind !== 'turn') {
                  const next: DiffSource = { kind: 'current', scope: kind }
                  setActiveSource(next)
                  void refreshContextAndList(next)
                }
              }}
            >
              <option value="uncommitted">{t.uncommitted}</option>
              <option value="branch">{t.branch}</option>
              <option value="turn">{t.turn}</option>
            </select>
            {sourceKind === 'turn' ? (
              <>
                <input
                  className="nx-new-input nx-focusable nxd-turn-input"
                  data-testid="next-diff-turn-input"
                  aria-label={t.turnPlaceholder}
                  placeholder={t.turnPlaceholder}
                  value={turnDraft}
                  onChange={(e) => setTurnDraft(e.target.value)}
                />
                <button
                  type="submit"
                  className="nx-btn-ghost nx-focusable"
                  data-testid="next-diff-load-turn"
                >
                  {t.load}
                </button>
              </>
            ) : null}
          </form>

          {revision ? (
            <div className="nxd-meta">
              <span>{t[coverage]}</span>
              {limitedReason ? <span>({limitedReason})</span> : null}
              <span>rev: {revision}</span>
            </div>
          ) : null}

          <div className="nxd-layout">
            <div className="nxd-list-col" data-testid="next-diff-list">
              {entries.length === 0 ? (
                <div className="nxd-empty" data-testid="next-diff-empty">
                  {loading ? t.loading : `${t.empty} ${t.seedHint}`}
                </div>
              ) : (
                <ul className="nxd-list">
                  {entries.map((entry, idx) => {
                    if (isDiffItemTooLarge(entry)) {
                      return (
                        <li key={`tl-${idx}`} className="nxd-entry" aria-disabled="true">
                          <span className="nxd-path">{t.itemTooLarge}</span>
                          <span className="nxd-badge" data-status="too_large">
                            {t.too_large}
                          </span>
                        </li>
                      )
                    }
                    return (
                      <li key={entry.path}>
                        <button
                          type="button"
                          className="nxd-entry nx-focusable"
                          data-testid="next-diff-entry"
                          aria-current={selectedPath === entry.path ? 'true' : undefined}
                          disabled={!ctx?.canDiffDetail}
                          onClick={() => void openDetail(entry.path)}
                        >
                          <span className="nxd-path" title={entry.path}>
                            {entry.previousPath
                              ? `${entry.previousPath} → ${entry.path}`
                              : entry.path}
                          </span>
                          {entry.status === 'ok' ? (
                            <span className="nxd-counts">
                              {entry.add !== undefined ? (
                                <span className="nxd-add">+{entry.add}</span>
                              ) : null}
                              {entry.del !== undefined ? (
                                <span className="nxd-del">-{entry.del}</span>
                              ) : null}
                            </span>
                          ) : (
                            <span className="nxd-badge" data-status={entry.status}>
                              {statusText(entry.status)}
                            </span>
                          )}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
              {stack.length > 0 || nextCursor ? (
                <div className="nxd-pager">
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    data-testid="next-diff-prev"
                    disabled={loading || stack.length === 0}
                    onClick={handlePrevPage}
                  >
                    {t.prev}
                  </button>
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    data-testid="next-diff-next"
                    disabled={loading || !nextCursor}
                    onClick={handleNextPage}
                  >
                    {t.next}
                  </button>
                </div>
              ) : null}
            </div>

            <div className="nxd-detail-col" data-testid="next-diff-detail">
              {detailLoading && !detail ? (
                <div className="nxd-empty">{t.loading}</div>
              ) : !detail ? (
                <div className="nxd-empty">{t.selectFile}</div>
              ) : (
                <>
                  <div className="nxd-meta">
                    <strong className="nxd-path">{detail.path}</strong>
                    <span className="nxd-badge" data-status={detail.status}>
                      {statusText(detail.status)}
                    </span>
                    {detail.patch ? (
                      <span className="nxd-badge" data-status={detail.patch.status}>
                        {statusText(detail.patch.status)}
                      </span>
                    ) : null}
                  </div>
                  {(detail.patch?.segments ?? []).map((seg) => {
                    const loaded = patches[seg.handle]
                    return (
                      <div key={`${seg.handle}:${seg.segmentIndex}`} className="nxd-segment">
                        <div className="nxd-segment-head">
                          <span>
                            @@ -{seg.oldStartLine},{seg.oldLineCount} +{seg.newStartLine},
                            {seg.newLineCount} @@
                            {seg.skippedLines > 0 ? ` · ${t.skippedLines(seg.skippedLines)}` : ''}
                            {seg.continued ? ` · ${t.continued}` : ''}
                          </span>
                          {!loaded ? (
                            <button
                              type="button"
                              className="nx-btn-ghost nx-focusable"
                              disabled={busyHandle === seg.handle}
                              onClick={() => void readSegment(seg, 0)}
                            >
                              {busyHandle === seg.handle ? t.loading : t.loadPatch}
                            </button>
                          ) : loaded.nextOffset !== null ? (
                            <button
                              type="button"
                              className="nx-btn-ghost nx-focusable"
                              disabled={busyHandle === seg.handle}
                              onClick={() => void readSegment(seg, loaded.nextOffset!)}
                            >
                              {busyHandle === seg.handle ? t.loading : t.moreHunks}
                            </button>
                          ) : null}
                        </div>
                        {loaded ? <pre className="nxd-patch">{loaded.text}</pre> : null}
                      </div>
                    )
                  })}
                  {detailCursor && selectedPath ? (
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      disabled={detailLoading}
                      onClick={() => void openDetail(selectedPath, detailCursor)}
                    >
                      {detailLoading ? t.loading : t.moreHunks}
                    </button>
                  ) : null}
                </>
              )}
            </div>
          </div>
        </>
      )}
    </ToolPanel>
  )
}
