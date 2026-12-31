import { useEffect, useRef, useState } from 'react'
import type { Client } from './client'
import {
  SUGGEST_DEBOUNCE_MS,
  SUGGEST_MAX_RESULTS,
  fileMentionQueryKey,
  filterSafeSearchPaths,
  hasFilesSearchCapability,
  shouldDisableSuggestForError,
  type FileMentionTrigger
} from './composer-suggest'
import type { Copy } from './i18n'
import './composer-suggest.css'

type SuggestContext = {
  hostInstance: string
  capabilityGeneration: number
}

export interface ComposerSuggestProps {
  client: Client | null
  copy: Copy
  sessionId: string | null
  enabled: boolean
  trigger: FileMentionTrigger | null
  activeIndex: number
  onActiveIndexChange: (index: number) => void
  onItemsChange: (items: string[], queryKey: string) => void
  onSelect: (path: string, queryKey: string) => void
}

function errorCode(err: unknown): string {
  return err instanceof Error && err.message.trim() ? err.message.trim() : 'unavailable'
}

/**
 * Lazy, bounded `@` relative-path autocomplete backed solely by `nextFiles`
 * (`op: "context"` + `op: "search"`). Never reads file content, never preloads
 * in the background, clears stale items synchronously on query change, and
 * drops late replies on query/session/client changes.
 */
export function ComposerSuggest({
  client,
  copy,
  sessionId,
  enabled,
  trigger,
  activeIndex,
  onActiveIndexChange,
  onItemsChange,
  onSelect
}: ComposerSuggestProps) {
  const [result, setResult] = useState<{ key: string; items: string[] }>({ key: '', items: [] })
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [statusKey, setStatusKey] = useState('')

  const mountedRef = useRef(true)
  const reqGenRef = useRef(0)
  const scopeRef = useRef<{ key: string; ctx: SuggestContext | null; disabled: boolean }>({
    key: '',
    ctx: null,
    disabled: false
  })
  const activeScopeKey =
    enabled && client && typeof client.files === 'function' && sessionId
      ? `${client.workspaceId}\0${sessionId}`
      : ''
  const queryKey = fileMentionQueryKey(activeScopeKey, trigger)
  const clientRef = useRef<Client | null>(client)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      reqGenRef.current += 1
    }
  }, [])

  // Reset cached context and clear suggestions whenever client, session, or availability changes.
  useEffect(() => {
    if (scopeRef.current.key !== activeScopeKey || clientRef.current !== client) {
      clientRef.current = client
      scopeRef.current = { key: activeScopeKey, ctx: null, disabled: false }
      reqGenRef.current += 1
      setResult({ key: '', items: [] })
      setStatus('idle')
      setStatusKey('')
      onItemsChange([], '')
    }
  }, [activeScopeKey, client, onItemsChange])

  useEffect(() => {
    if (
      !trigger ||
      !activeScopeKey ||
      !queryKey ||
      !client ||
      typeof client.files !== 'function' ||
      !sessionId
    ) {
      reqGenRef.current += 1
      setResult({ key: '', items: [] })
      setStatus('idle')
      setStatusKey('')
      onItemsChange([], '')
      return
    }
    if (scopeRef.current.disabled) {
      setResult({ key: '', items: [] })
      setStatus('error')
      setStatusKey(queryKey)
      onItemsChange([], queryKey)
      return
    }

    const gen = ++reqGenRef.current
    const expectedScope = activeScopeKey
    const expectedQueryKey = queryKey
    const expectedClient = client
    const query = trigger.query

    const isCurrent = () =>
      mountedRef.current &&
      reqGenRef.current === gen &&
      scopeRef.current.key === expectedScope &&
      clientRef.current === expectedClient

    // Drop previous query's candidates immediately before debounce/RPC starts.
    setResult({ key: '', items: [] })
    setStatus('loading')
    setStatusKey(expectedQueryKey)
    onActiveIndexChange(0)
    onItemsChange([], expectedQueryKey)

    const timer = setTimeout(() => {
      void (async () => {
        try {
          let ctx = scopeRef.current.ctx
          if (!ctx) {
            const ctxRes = await expectedClient.files({ op: 'context', sessionId })
            if (!isCurrent()) return
            if (ctxRes.status !== 'ok' || !hasFilesSearchCapability(ctxRes.capabilities)) {
              scopeRef.current.ctx = null
              scopeRef.current.disabled = true
              setResult({ key: '', items: [] })
              setStatus('error')
              setStatusKey(expectedQueryKey)
              onItemsChange([], expectedQueryKey)
              return
            }
            ctx = {
              hostInstance: ctxRes.hostInstance,
              capabilityGeneration: ctxRes.capabilityGeneration
            }
            scopeRef.current.ctx = ctx
          }

          const res = await expectedClient.files({
            op: 'search',
            sessionId,
            hostInstance: ctx.hostInstance,
            capabilityGeneration: ctx.capabilityGeneration,
            q: query,
            limit: SUGGEST_MAX_RESULTS
          })
          if (!isCurrent()) return
          if (res.status === 'error') {
            if (shouldDisableSuggestForError(res.code)) {
              scopeRef.current.ctx = null
              scopeRef.current.disabled = true
            }
            setResult({ key: '', items: [] })
            setStatus('error')
            setStatusKey(expectedQueryKey)
            onItemsChange([], expectedQueryKey)
            return
          }
          if (res.status === 'unchanged') {
            setResult({ key: '', items: [] })
            setStatus('error')
            setStatusKey(expectedQueryKey)
            onItemsChange([], expectedQueryKey)
            return
          }
          const paths = filterSafeSearchPaths(res.entries, SUGGEST_MAX_RESULTS)
          setResult({ key: expectedQueryKey, items: paths })
          setStatus('ready')
          setStatusKey(expectedQueryKey)
          onActiveIndexChange(0)
          onItemsChange(paths, expectedQueryKey)
        } catch (err) {
          if (!isCurrent()) return
          if (shouldDisableSuggestForError(errorCode(err))) {
            scopeRef.current.ctx = null
            scopeRef.current.disabled = true
          }
          setResult({ key: '', items: [] })
          setStatus('error')
          setStatusKey(expectedQueryKey)
          onItemsChange([], expectedQueryKey)
        }
      })()
    }, SUGGEST_DEBOUNCE_MS)

    return () => {
      clearTimeout(timer)
      if (reqGenRef.current === gen) {
        reqGenRef.current += 1
      }
    }
  }, [activeScopeKey, client, onActiveIndexChange, onItemsChange, queryKey, sessionId, trigger])

  if (!trigger || !activeScopeKey || !queryKey) return null

  const effectiveStatus = statusKey === queryKey ? status : 'loading'
  const visibleItems = effectiveStatus === 'ready' && result.key === queryKey ? result.items : []
  const clampedActive =
    visibleItems.length > 0 ? Math.min(Math.max(activeIndex, 0), visibleItems.length - 1) : 0

  return (
    <div
      className="nx-suggest"
      data-testid="next-file-suggest"
      role="region"
      aria-label={copy.fileSuggestLabel}
      onMouseDown={(event) => {
        // Keep focus on the textarea when interacting with scrollbar or padding.
        event.preventDefault()
      }}
    >
      {effectiveStatus === 'loading' ? (
        <p className="nx-suggest-status" role="status" data-testid="next-file-suggest-loading">
          {copy.fileSuggestSearching}
        </p>
      ) : effectiveStatus === 'error' ? (
        <p className="nx-suggest-status" role="status" data-testid="next-file-suggest-error">
          {copy.fileSuggestFailed}
        </p>
      ) : visibleItems.length === 0 ? (
        <p className="nx-suggest-status" role="status" data-testid="next-file-suggest-empty">
          {copy.fileSuggestEmpty}
        </p>
      ) : (
        <ul className="nx-suggest-list" role="listbox" aria-label={copy.fileSuggestLabel}>
          {visibleItems.map((path, index) => (
            <li key={path} role="presentation">
              <button
                type="button"
                role="option"
                data-testid="next-file-suggest-item"
                className="nx-suggest-item nx-focusable"
                aria-selected={index === clampedActive}
                onMouseEnter={() => onActiveIndexChange(index)}
                onMouseDown={(event) => {
                  event.preventDefault()
                  if (event.button === 0) onSelect(path, queryKey)
                }}
              >
                <span className="nx-suggest-path">{path}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
