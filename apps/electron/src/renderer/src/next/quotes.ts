export const MAX_QUOTES = 8
export const MAX_QUOTE_ID_BYTES = 256
export const MAX_QUOTE_TOTAL_BYTES = 8192

export interface Quote {
  id: string
  text: string
}

export type QuoteValidationError =
  | 'too_many'
  | 'empty_id'
  | 'id_too_long'
  | 'duplicate_id'
  | 'empty_text'
  | 'total_too_large'

const encoder = new TextEncoder()

export function utf8Bytes(raw: string): number {
  return encoder.encode(raw).length
}

export function validateQuotes(quotes: readonly Quote[]): QuoteValidationError | null {
  if (quotes.length > MAX_QUOTES) return 'too_many'
  const seen = new Set<string>()
  let totalBytes = 0
  for (const quote of quotes) {
    const id = quote.id.trim()
    if (!id) return 'empty_id'
    if (utf8Bytes(id) > MAX_QUOTE_ID_BYTES) return 'id_too_long'
    if (seen.has(id)) return 'duplicate_id'
    seen.add(id)
    const text = quote.text.trim()
    if (!text) return 'empty_text'
    totalBytes += utf8Bytes(text)
    if (totalBytes > MAX_QUOTE_TOTAL_BYTES) return 'total_too_large'
  }
  return null
}

export function addQuote(
  existing: readonly Quote[],
  candidate: Quote
): { ok: true; quotes: Quote[] } | { ok: false; error: QuoteValidationError } {
  const normalized: Quote = { id: candidate.id.trim(), text: candidate.text.trim() }
  const next = [...existing, normalized]
  const error = validateQuotes(next)
  if (error) return { ok: false, error }
  return { ok: true, quotes: next }
}

export function removeQuote(existing: readonly Quote[], id: string): Quote[] {
  return existing.filter((q) => q.id !== id)
}

/** Returns a normalized copy only when non-empty so wire payloads omit empty `quotes`. */
export function sanitizeQuotesForWire(quotes?: readonly Quote[]): Quote[] | undefined {
  if (!quotes || quotes.length === 0) return undefined
  return quotes.map((q) => ({ id: q.id.trim(), text: q.text.trim() }))
}

/** Deletes an own key when present, preserving `prev` by reference if already absent. */
export function omitRecordKey<T>(prev: Record<string, T>, key: string): Record<string, T> {
  if (!Object.prototype.hasOwnProperty.call(prev, key)) return prev
  const next = { ...prev }
  delete next[key]
  return next
}

/** Stores non-empty text or quote arrays, or deletes `key` when empty/null/undefined. */
export function setSessionContent<T extends string | Quote[]>(
  prev: Record<string, T>,
  key: string,
  value: T | null | undefined
): Record<string, T> {
  if (!value || value.length === 0) return omitRecordKey(prev, key)
  if (Object.prototype.hasOwnProperty.call(prev, key) && prev[key] === value) return prev
  return { ...prev, [key]: value }
}

/** Restores a sent value only when the session has no newer content in place. */
export function restoreSessionContent<T extends string | Quote[]>(
  prev: Record<string, T>,
  key: string,
  value: T | null | undefined
): Record<string, T> {
  if (Object.prototype.hasOwnProperty.call(prev, key) && prev[key].length > 0) return prev
  return setSessionContent(prev, key, value)
}

/**
 * Uses the user's active selection when both endpoints sit inside `container`;
 * otherwise returns the provided visible message body (never fabricates text).
 */
export function extractQuoteText(container: Element | null, visibleBody: string): string {
  if (container && typeof window !== 'undefined' && typeof window.getSelection === 'function') {
    const selection = window.getSelection()
    if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0)
      if (container.contains(range.startContainer) && container.contains(range.endContainer)) {
        const selected = selection.toString().trim()
        if (selected) return selected
      }
    }
  }
  return visibleBody.trim()
}
