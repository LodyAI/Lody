import type { Page, Row } from './client'

// Only cache byte counts for immutable rows that actually streamed.
// Weak keys keep closed or replaced pages out of the live set.
const byteLengths = new WeakMap<Row, number>()

export type PageAppendRow = {
  id: string
  version: number
  offset: number
  text: string
}

export type PageAppend = {
  base: number
  revision: number
  info: {
    before: string | null
    after: string | null
    coverage: 'partial' | 'complete'
  }
  rows: PageAppendRow[]
}

/** Zero-allocation UTF-8 byte length matching `TextEncoder` (including lone surrogates). */
export function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code <= 0x7f) {
      bytes += 1
    } else if (code <= 0x7ff) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i += 1
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

/**
 * Applies a Rust-validated `Delivery::Append` delta onto the view's latest
 * `Page`. Throws `Error('gap')` on base/revision, row ID, version, or UTF-8
 * byte offset mismatch so the caller closes the affected watch cleanly.
 */
export function applyPageAppend(current: Page | undefined, append: PageAppend): Page {
  if (
    !current ||
    append.base !== current.revision ||
    append.revision === append.base ||
    append.rows.length === 0 ||
    append.rows.length > current.items.length
  ) {
    throw new Error('gap')
  }

  const patches = new Map<string, PageAppendRow>()
  for (const row of append.rows) {
    if (!row.id || patches.has(row.id)) throw new Error('gap')
    patches.set(row.id, row)
  }

  const seenIds = new Set<string>()
  let applied = 0
  const items = current.items.map((row) => {
    if (seenIds.has(row.id)) throw new Error('gap')
    seenIds.add(row.id)
    const patch = patches.get(row.id)
    if (!patch) return row
    if (
      patch.version === row.version ||
      patch.offset !== (byteLengths.get(row) ?? utf8ByteLength(row.body))
    ) {
      throw new Error('gap')
    }
    applied += 1
    const next = {
      ...row,
      version: patch.version,
      body: row.body + patch.text
    }
    byteLengths.set(next, patch.offset + utf8ByteLength(patch.text))
    return next
  })

  if (applied !== patches.size) throw new Error('gap')

  return {
    ...current,
    revision: append.revision,
    before: append.info.before,
    after: append.info.after,
    coverage: append.info.coverage,
    items
  }
}

/**
 * Only reset a live watch's failure budget after a confirmed incremental frame
 * (`nextReady` after `refresh`, or `nextAck` after `page`/`append`) advances
 * the page revision. Never reset on initial open or unconfirmed frames.
 */
export function hasStableWatchProgress(
  prevRevision: number | undefined,
  nextRevision: number | undefined,
  confirmed: boolean
): boolean {
  return (
    confirmed &&
    prevRevision !== undefined &&
    nextRevision !== undefined &&
    nextRevision !== prevRevision
  )
}
