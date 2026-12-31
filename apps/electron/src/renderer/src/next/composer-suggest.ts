export const SUGGEST_MAX_RESULTS = 10
export const SUGGEST_MAX_QUERY_BYTES = 128
export const SUGGEST_MAX_PATH_BYTES = 512
export const SUGGEST_DEBOUNCE_MS = 180

const encoder = new TextEncoder()
const DRIVE_PREFIX_RE = /^[A-Za-z]:/

export interface FileMentionTrigger {
  /** Inclusive index of the leading `@` character. */
  start: number
  /** Exclusive end index (caret position). */
  end: number
  /** Text between `@` and the caret. */
  query: string
}

/**
 * Stable identity key tying suggestion results to the exact workspace/session
 * scope and active `@<query>` span so stale items from an earlier query can
 * never be rendered or accepted while a newer request is debouncing or in flight.
 */
export function fileMentionQueryKey(scopeKey: string, trigger: FileMentionTrigger | null): string {
  if (!scopeKey || !trigger) return ''
  return `${scopeKey}\0${trigger.start}\0${trigger.query}`
}

export function isSameFileMentionTrigger(
  a: FileMentionTrigger | null,
  b: FileMentionTrigger | null
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.start === b.start && a.end === b.end && a.query === b.query
}

function utf8Length(raw: string): number {
  return encoder.encode(raw).length
}

function hasControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function isWhitespaceChar(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
}

/**
 * Finds an active `@<query>` project-file trigger immediately before `caret`.
 * Only activates at start-of-input or after whitespace so emails and normal
 * words are never hijacked. Rejects namespaced `@ns:`, absolute prefixes, and
 * oversized or control-char queries.
 */
export function findFileMentionTrigger(value: string, caret: number): FileMentionTrigger | null {
  if (!value) return null
  const clampedCaret = Math.max(0, Math.min(Math.trunc(caret), value.length))
  if (clampedCaret === 0) return null

  const minScan = Math.max(0, clampedCaret - (SUGGEST_MAX_QUERY_BYTES + 1))
  let atIndex = -1
  for (let i = clampedCaret - 1; i >= minScan; i -= 1) {
    const ch = value[i]
    if (!ch || isWhitespaceChar(ch)) return null
    if (ch === '@') {
      atIndex = i
      break
    }
  }
  if (atIndex < 0) return null
  if (atIndex > 0 && !isWhitespaceChar(value[atIndex - 1] ?? '')) return null

  const query = value.slice(atIndex + 1, clampedCaret)
  if (
    utf8Length(query) > SUGGEST_MAX_QUERY_BYTES ||
    hasControlChars(query) ||
    query.includes(':') ||
    query.startsWith('/') ||
    query.startsWith('~') ||
    query.startsWith('\\')
  ) {
    return null
  }
  return { start: atIndex, end: clampedCaret, query }
}

/**
 * Strictly validates that a suggestion candidate is a safe relative path.
 * Never allows absolute paths, drive letters, home shortcuts, traversal
 * segments, backslashes, empty segments, or control characters.
 */
export function isSafeRelativeFilePath(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  if (
    raw.length === 0 ||
    raw.trim() !== raw ||
    hasControlChars(raw) ||
    raw.includes('\\') ||
    utf8Length(raw) > SUGGEST_MAX_PATH_BYTES
  ) {
    return false
  }
  if (raw.startsWith('/') || raw.startsWith('~') || DRIVE_PREFIX_RE.test(raw)) {
    return false
  }
  const parts = raw.split('/')
  for (const part of parts) {
    if (part.length === 0 || part === '.' || part === '..') return false
  }
  return true
}

/**
 * Filters, validates, deduplicates, and caps `nextFiles` `op: "search"` entries.
 */
export function filterSafeSearchPaths(
  entries: readonly unknown[],
  limit = SUGGEST_MAX_RESULTS
): string[] {
  const cap = Math.max(1, Math.min(SUGGEST_MAX_RESULTS, limit))
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of entries) {
    if (out.length >= cap) break
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const rec = entry as Record<string, unknown>
    if ('error' in rec) continue
    const candidate = rec.path
    if (!isSafeRelativeFilePath(candidate) || seen.has(candidate)) continue
    seen.add(candidate)
    out.push(candidate)
  }
  return out
}

/**
 * Replaces the active `@<query>` span with `@<relativePath> ` and returns the
 * updated text and caret position. Returns `null` if the path or span is invalid.
 */
export function applyFileMentionSelection(
  value: string,
  trigger: FileMentionTrigger,
  path: string
): { value: string; caret: number } | null {
  if (!isSafeRelativeFilePath(path)) return null
  if (
    trigger.start < 0 ||
    trigger.end <= trigger.start ||
    trigger.end > value.length ||
    value[trigger.start] !== '@'
  ) {
    return null
  }
  const after = value.slice(trigger.end)
  const needsSpace = after.length === 0 || !isWhitespaceChar(after[0] ?? '')
  const inserted = `@${path}${needsSpace ? ' ' : ''}`
  const nextValue = `${value.slice(0, trigger.start)}${inserted}${after}`
  return {
    value: nextValue,
    caret: trigger.start + inserted.length
  }
}

export function hasFilesSearchCapability(
  caps: { codeCollabV3LocalBrowse?: number } | null | undefined
): boolean {
  return Boolean(
    caps && typeof caps.codeCollabV3LocalBrowse === 'number' && caps.codeCollabV3LocalBrowse > 0
  )
}

export function shouldDisableSuggestForError(code: string): boolean {
  return (
    code === 'permission_denied' ||
    code === 'unauthorized' ||
    code === 'context_mismatch' ||
    code === 'stale' ||
    code === 'turn_unavailable' ||
    code === 'unavailable' ||
    code === 'unsupported_before_dispatch' ||
    code === 'closed'
  )
}
