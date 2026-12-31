import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Client } from './client'
import { detectLocale } from './i18n'
import type { ProjectSummary } from './projects-api'

const PAGE_LIMIT = 20
const MAX_CURSOR_HISTORY = 64

const LABELS = {
  en: {
    label: 'Project',
    placeholder: 'Select a project',
    loading: 'Loading projects…',
    empty: 'No registered projects found.',
    first: 'First',
    prev: 'Previous',
    next: 'Next',
    failed: 'Could not load projects.',
    selectedUnavailable: (id: string) => `Selected (${id})`,
    selectedLoading: (id: string) => `Loading (${id})…`
  },
  zh: {
    label: '项目',
    placeholder: '请选择项目',
    loading: '正在加载项目…',
    empty: '暂无已注册项目。',
    first: '第一页',
    prev: '上一页',
    next: '下一页',
    failed: '无法加载项目列表。',
    selectedUnavailable: (id: string) => `已选 (${id})`,
    selectedLoading: (id: string) => `正在加载 (${id})…`
  }
} as const

function shortProjectLabel(projectId: string): string {
  const cleaned = Array.from(projectId.trim()).slice(0, 24).join('')
  return projectId.trim().length > 24 ? `${cleaned}…` : cleaned
}

export interface ProjectPickerProps {
  client: Client
  value: string | null
  onSelect: (projectId: string | null) => void
  disabled?: boolean
  testIdPrefix: string
  placeholder?: string
  ariaLabel?: string
}

/**
 * Bounded paginated registered-project selector reusing `client.projects.list`.
 * Retains only the current page (max 20 items) plus the single active selection,
 * supports first/previous/next navigation, and rejects repeating cursors.
 */
export function ProjectPicker({
  client,
  value,
  onSelect,
  disabled = false,
  testIdPrefix,
  placeholder,
  ariaLabel
}: ProjectPickerProps) {
  const t = LABELS[detectLocale()]
  const genRef = useRef(0)
  const mountedRef = useRef(true)

  const [items, setItems] = useState<ProjectSummary[]>([])
  const [selectedItem, setSelectedItem] = useState<ProjectSummary | null>(null)
  const [cursorStack, setCursorStack] = useState<(string | undefined)[]>([])
  const [currentCursor, setCurrentCursor] = useState<string | undefined>(undefined)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      genRef.current += 1
    }
  }, [])

  useEffect(() => {
    if (value === null) {
      setSelectedItem(null)
    } else if (selectedItem && selectedItem.projectId !== value) {
      setSelectedItem(items.find((item) => item.projectId === value) ?? null)
    }
  }, [items, selectedItem, value])

  const loadPage = useCallback(
    async (after: string | undefined, nextStack: (string | undefined)[]) => {
      const gen = ++genRef.current
      setLoading(true)
      setFailed(false)
      try {
        const res = await client.projects.list(
          after !== undefined ? { after, limit: PAGE_LIMIT } : { limit: PAGE_LIMIT }
        )
        if (!mountedRef.current || genRef.current !== gen) return
        // Deduplicate within this single page and hard-cap to PAGE_LIMIT.
        const seenIds = new Set<string>()
        const pageItems: ProjectSummary[] = []
        for (const item of res.items) {
          if (pageItems.length >= PAGE_LIMIT) break
          if (seenIds.has(item.projectId)) continue
          seenIds.add(item.projectId)
          pageItems.push(item)
        }
        // Reject repeating or cyclic cursors so paging can never loop.
        const candidate = typeof res.next === 'string' && res.next.length > 0 ? res.next : null
        const repeatsCursor =
          candidate !== null &&
          (candidate === after ||
            nextStack.includes(candidate) ||
            nextStack.length >= MAX_CURSOR_HISTORY)
        setItems(pageItems)
        setCurrentCursor(after)
        setCursorStack(nextStack)
        setNextCursor(repeatsCursor ? null : candidate)
      } catch {
        if (!mountedRef.current || genRef.current !== gen) return
        setFailed(true)
      } finally {
        if (mountedRef.current && genRef.current === gen) setLoading(false)
      }
    },
    [client]
  )

  useEffect(() => {
    setItems([])
    setSelectedItem(null)
    setCursorStack([])
    setCurrentCursor(undefined)
    setNextCursor(null)
    void loadPage(undefined, [])
  }, [loadPage])

  // Keep only the current page (<= 20) plus the single active selection if it is on another page.
  const retainedSelected = value !== null && selectedItem?.projectId === value ? selectedItem : null
  const options =
    retainedSelected && !items.some((item) => item.projectId === retainedSelected.projectId)
      ? [retainedSelected, ...items]
      : items
  const selectedInOptions = value !== null && options.some((item) => item.projectId === value)
  const missingSelectedId = value !== null && !selectedInOptions ? value : null
  const canGoBack = cursorStack.length > 0

  return (
    <div
      className="nx-repo-toolbar"
      data-testid={`${testIdPrefix}-picker`}
      data-loading={loading ? 'true' : 'false'}
      data-has-more={nextCursor ? 'true' : 'false'}
    >
      <select
        className="nx-new-input nx-focusable"
        aria-label={ariaLabel ?? t.label}
        data-testid={`${testIdPrefix}-select`}
        disabled={disabled || (loading && value === null && options.length === 0)}
        value={value ?? ''}
        onChange={(event) => {
          const picked = event.target.value
          if (!picked) {
            setSelectedItem(null)
            onSelect(null)
            return
          }
          const match = options.find((item) => item.projectId === picked)
          if (match) {
            setSelectedItem(match)
            onSelect(match.projectId)
          }
        }}
      >
        <option value="">
          {loading && options.length === 0 && value === null
            ? t.loading
            : (placeholder ?? t.placeholder)}
        </option>
        {missingSelectedId !== null && (
          <option value={missingSelectedId}>
            {loading
              ? t.selectedLoading(shortProjectLabel(missingSelectedId))
              : t.selectedUnavailable(shortProjectLabel(missingSelectedId))}
          </option>
        )}
        {options.map((item) => (
          <option key={item.projectId} value={item.projectId}>
            {item.name}
          </option>
        ))}
      </select>
      {canGoBack && (
        <>
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            data-testid={`${testIdPrefix}-first`}
            disabled={disabled || loading}
            onClick={() => void loadPage(undefined, [])}
          >
            {t.first}
          </button>
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            data-testid={`${testIdPrefix}-prev`}
            disabled={disabled || loading}
            onClick={() =>
              void loadPage(cursorStack[cursorStack.length - 1], cursorStack.slice(0, -1))
            }
          >
            {t.prev}
          </button>
        </>
      )}
      {nextCursor && (
        <button
          type="button"
          className="nx-btn-ghost nx-focusable"
          data-testid={`${testIdPrefix}-next`}
          disabled={disabled || loading}
          onClick={() => {
            if (nextCursor === currentCursor || cursorStack.includes(nextCursor)) return
            void loadPage(nextCursor, [...cursorStack, currentCursor])
          }}
        >
          {t.next}
        </button>
      )}
      {!loading && !failed && items.length === 0 && (
        <span className="nx-tool-muted" data-testid={`${testIdPrefix}-empty`}>
          {t.empty}
        </span>
      )}
      {failed && (
        <span className="nx-tool-muted" role="alert" data-testid={`${testIdPrefix}-error`}>
          {t.failed}
        </span>
      )}
    </div>
  )
}
