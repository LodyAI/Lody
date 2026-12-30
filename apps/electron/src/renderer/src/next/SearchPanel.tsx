import { useEffect, useRef, useState } from 'react'
import { detectLocale } from './i18n'
import {
  buildSearchPayload,
  mergeUniqueHits,
  splitHighlight,
  validateSearchQuery,
  type SearchHit,
  type SearchQueryError,
  type SearchResponse
} from './search-api'
import {
  ToolPanel,
  toolError,
  useToolGeneration,
  type PanelProps,
  type ToolNotice
} from './WorkspaceTools'
import './search.css'

type SearchPanelProps = PanelProps & {
  onLocate?: (sessionId: string, turnId: string) => void
}

const labels = {
  en: {
    placeholder: 'Search this conversation…',
    submit: 'Search',
    searching: 'Searching…',
    newestFirst: 'Newest first',
    oldestFirst: 'Oldest first',
    empty: 'No matching messages.',
    emptyPage: 'No matches in this scanned range. Continue to scan further.',
    more: 'Load more',
    continueScan: 'Continue scanning',
    partialNote: 'Partial window — more history available.',
    scannedMeta: (windows: number, entries: number) =>
      `Scanned ${windows} window(s), ${entries} entries`,
    queryEmpty: 'Enter a search term.',
    queryTooLong: 'Search term exceeds 256 UTF-8 bytes.',
    queryControl: 'Search term contains an unsupported character.',
    stale: 'Conversation changed while searching. Run the search again.',
    invalid: 'Invalid search request or cursor. Run the search again.',
    jump: 'Jump'
  },
  zh: {
    placeholder: '搜索当前对话…',
    submit: '搜索',
    searching: '搜索中…',
    newestFirst: '从新到旧',
    oldestFirst: '从旧到新',
    empty: '没有匹配的消息。',
    emptyPage: '当前已扫描区间无匹配，可继续扫描更远记录。',
    more: '加载更多',
    continueScan: '继续扫描',
    partialNote: '当前为部分扫描结果，可继续向后查找。',
    scannedMeta: (windows: number, entries: number) => `已扫描 ${windows} 窗口 / ${entries} 条记录`,
    queryEmpty: '请输入搜索关键词。',
    queryTooLong: '搜索关键词超过 256 字节。',
    queryControl: '搜索关键词包含不支持的字符。',
    stale: '搜索期间对话已更新，请重新搜索。',
    invalid: '搜索参数或游标无效，请重新搜索。',
    jump: '跳转'
  }
}

function queryErrorText(err: SearchQueryError, t: (typeof labels)['en']): string {
  if (err === 'empty') return t.queryEmpty
  if (err === 'too_long') return t.queryTooLong
  return t.queryControl
}

function roleLabel(role: string, copy: SearchPanelProps['copy']): string {
  if (role === 'user') return copy.roleUser
  if (role === 'assistant') return copy.roleAssistant
  if (role === 'system') return copy.roleSystem
  return role
}

export function SearchPanel({ client, sessionId, copy, onClose, onLocate }: SearchPanelProps) {
  const t = labels[detectLocale()]
  const generation = useToolGeneration()
  const inputRef = useRef<HTMLInputElement | null>(null)

  const [query, setQuery] = useState('')
  const [reverse, setReverse] = useState(true)
  const [activeQuery, setActiveQuery] = useState<string | null>(null)
  const [activeReverse, setActiveReverse] = useState(true)
  const [hits, setHits] = useState<SearchHit[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [partial, setPartial] = useState(false)
  const [emptyPage, setEmptyPage] = useState(false)
  const [scannedWindows, setScannedWindows] = useState(0)
  const [scannedEntries, setScannedEntries] = useState(0)
  const [hasSearched, setHasSearched] = useState(false)
  const [loading, setLoading] = useState(false)
  const [notice, setNotice] = useState<ToolNotice>(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  async function runSearch(searchText: string, dir: boolean, cursor: string | null) {
    if (!sessionId || loading) return
    const qErr = validateSearchQuery(searchText)
    if (qErr) {
      setNotice({ tone: 'error', text: queryErrorText(qErr, t) })
      return
    }
    const id = ++generation.current
    setLoading(true)
    setNotice(null)
    if (!cursor) {
      setActiveQuery(searchText.trim())
      setActiveReverse(dir)
      setHits([])
      setNextCursor(null)
      setHasMore(false)
      setPartial(false)
      setEmptyPage(false)
      setScannedWindows(0)
      setScannedEntries(0)
    }
    try {
      const payload = buildSearchPayload({
        sessionId,
        query: searchText,
        reverse: dir,
        cursor
      })
      const res = await client.search<SearchResponse>(payload)
      if (generation.current !== id) return
      setHits((prev) => (cursor ? mergeUniqueHits(prev, res.hits) : res.hits))
      setNextCursor(res.nextCursor ?? null)
      setHasMore(Boolean(res.hasMore && res.nextCursor))
      setPartial(Boolean(res.partial))
      setEmptyPage(Boolean(res.emptyPage))
      setScannedWindows((prev) => (cursor ? prev + res.scannedWindows : res.scannedWindows))
      setScannedEntries((prev) => (cursor ? prev + res.scannedEntries : res.scannedEntries))
      setHasSearched(true)
    } catch (error) {
      if (generation.current !== id) return
      const code = error instanceof Error ? error.message : ''
      if (code === 'stale') {
        setNextCursor(null)
        setHasMore(false)
        setNotice({ tone: 'warn', text: t.stale })
      } else if (code === 'invalidRequest') {
        setNextCursor(null)
        setHasMore(false)
        setNotice({ tone: 'error', text: t.invalid })
      } else {
        setNotice(toolError(error))
      }
    } finally {
      if (generation.current === id) setLoading(false)
    }
  }

  const handleLocate = (hit: SearchHit) => {
    if (!sessionId) return
    onClose()
    onLocate?.(sessionId, hit.messageId)
  }

  return (
    <ToolPanel
      tool="search"
      onClose={onClose}
      notice={notice}
      refresh={
        sessionId && activeQuery && !loading
          ? () => void runSearch(activeQuery, activeReverse, null)
          : null
      }
    >
      <form
        className="nxs-form"
        onSubmit={(event) => {
          event.preventDefault()
          void runSearch(query, reverse, null)
        }}
      >
        <input
          ref={inputRef}
          type="search"
          className="nx-new-input nx-focusable nxs-input"
          data-testid="next-search-input"
          value={query}
          placeholder={t.placeholder}
          aria-label={t.placeholder}
          disabled={!sessionId}
          onChange={(event) => setQuery(event.target.value)}
        />
        <button
          type="button"
          className="nx-chip-toggle nx-focusable"
          data-testid="next-search-direction"
          aria-pressed={!reverse}
          disabled={loading}
          onClick={() => setReverse((v) => !v)}
        >
          {reverse ? t.newestFirst : t.oldestFirst}
        </button>
        <button
          type="submit"
          className="nx-send nx-focusable"
          data-testid="next-search-submit"
          disabled={!sessionId || loading}
        >
          {loading ? t.searching : t.submit}
        </button>
      </form>

      {hasSearched ? (
        <div className="nxs-meta" data-testid="next-search-meta">
          <span>{t.scannedMeta(scannedWindows, scannedEntries)}</span>
          {partial ? <span className="nxs-partial">{t.partialNote}</span> : null}
        </div>
      ) : null}

      {hits.length > 0 ? (
        <ul className="nxs-list" data-testid="next-search-results">
          {hits.map((hit) => {
            const parts = splitHighlight(hit)
            return (
              <li key={`${hit.anchorKey}:${hit.messageId}:${hit.version}`}>
                <button
                  type="button"
                  className="nxs-hit nx-focusable"
                  data-testid="next-search-hit"
                  data-message-id={hit.messageId}
                  onClick={() => handleLocate(hit)}
                >
                  <span className="nxs-hit-head">
                    <span>{roleLabel(hit.role, copy)}</span>
                    <span className="nxs-hit-jump">{t.jump}</span>
                  </span>
                  <span className="nxs-hit-snippet">
                    {parts.before}
                    {parts.match ? <mark className="nxs-mark">{parts.match}</mark> : null}
                    {parts.after}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      ) : hasSearched && !loading ? (
        emptyPage && hasMore ? (
          <div className="nxs-empty" data-testid="next-search-empty-page">
            {t.emptyPage}
          </div>
        ) : (
          <div className="nxs-empty" data-testid="next-search-empty">
            {t.empty}
          </div>
        )
      ) : null}

      {hasMore && nextCursor && activeQuery ? (
        <div className="nxs-footer">
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            data-testid="next-search-more"
            disabled={loading}
            onClick={() => void runSearch(activeQuery, activeReverse, nextCursor)}
          >
            {loading ? t.searching : emptyPage ? t.continueScan : t.more}
          </button>
        </div>
      ) : null}
    </ToolPanel>
  )
}
