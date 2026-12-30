export const MAX_SEARCH_QUERY_BYTES = 256
export const DEFAULT_SEARCH_LIMIT = 20
export const MAX_SEARCH_LIMIT = 50
export const DEFAULT_MAX_WINDOWS = 4
export const MAX_WINDOWS = 8
export const DEFAULT_BYTE_BUDGET = 32 * 1024
export const MIN_BYTE_BUDGET = 256
export const MAX_BYTE_BUDGET = 32 * 1024

export interface SearchHit {
  messageId: string
  role: string
  turnId: string | null
  anchorKey: string
  version: number
  snippet: string
  matchStart: number
  matchEnd: number
}

export interface SearchResponse {
  hits: SearchHit[]
  revision: number
  nextCursor: string | null
  hasMore: boolean
  partial: boolean
  scannedWindows: number
  scannedEntries: number
  emptyPage: boolean
}

export interface SearchParams {
  sessionId: string
  query: string
  reverse?: boolean
  limit?: number
  cursor?: string | null
  maxWindows?: number
  byteBudget?: number
}

export type SearchQueryError = 'empty' | 'too_long' | 'control'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: false })

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength
}

export function validateSearchQuery(raw: string): SearchQueryError | null {
  const trimmed = raw.trim()
  if (!trimmed) return 'empty'
  if (trimmed.includes('\0')) return 'control'
  if (utf8ByteLength(trimmed) > MAX_SEARCH_QUERY_BYTES) return 'too_long'
  return null
}

export function buildSearchPayload(params: SearchParams): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    sessionId: params.sessionId,
    query: params.query.trim(),
    reverse: params.reverse ?? true,
    limit: params.limit ?? DEFAULT_SEARCH_LIMIT,
    maxWindows: params.maxWindows ?? DEFAULT_MAX_WINDOWS,
    byteBudget: params.byteBudget ?? DEFAULT_BYTE_BUDGET
  }
  if (params.cursor) {
    payload.cursor = params.cursor
  }
  return payload
}

/**
 * Splits a search hit snippet using Rust's UTF-8 byte offsets (`matchStart`, `matchEnd`).
 * Falls back safely to unhighlighted text if offsets are out of bounds.
 */
export function splitHighlight(hit: Pick<SearchHit, 'snippet' | 'matchStart' | 'matchEnd'>): {
  before: string
  match: string
  after: string
} {
  const { snippet, matchStart, matchEnd } = hit
  if (!snippet) return { before: '', match: '', after: '' }
  const bytes = encoder.encode(snippet)
  if (
    !Number.isInteger(matchStart) ||
    !Number.isInteger(matchEnd) ||
    matchStart < 0 ||
    matchEnd <= matchStart ||
    matchEnd > bytes.byteLength
  ) {
    return { before: snippet, match: '', after: '' }
  }
  return {
    before: decoder.decode(bytes.subarray(0, matchStart)),
    match: decoder.decode(bytes.subarray(matchStart, matchEnd)),
    after: decoder.decode(bytes.subarray(matchEnd))
  }
}

export function mergeUniqueHits(
  existing: readonly SearchHit[],
  incoming: readonly SearchHit[]
): SearchHit[] {
  const seen = new Set<string>()
  const out: SearchHit[] = []
  for (const hit of existing) {
    const key = `${hit.anchorKey}\0${hit.messageId}\0${hit.version}`
    if (!seen.has(key)) {
      seen.add(key)
      out.push(hit)
    }
  }
  for (const hit of incoming) {
    const key = `${hit.anchorKey}\0${hit.messageId}\0${hit.version}`
    if (!seen.has(key)) {
      seen.add(key)
      out.push(hit)
    }
  }
  return out
}
