import type { Page, Row } from './client'
import type { Copy } from './i18n'
import { formatStatusLabel } from './i18n'

export type SessionSort = 'updated' | 'created' | 'title'
export type SessionGroup = 'none' | 'project' | 'status'

export interface SessionRowDetail {
  kind: 'session'
  machineId: string
  projectId?: string | null
  projectName?: string | null
  updatedAt: number
  createdAt: number
  status: string
  archived: boolean
  isPinned?: boolean
  unread?: boolean
  failedUserMsgId?: string | null
  activeTurnId?: string | null
  readOnly?: boolean
}

export interface MessageRowDetail {
  kind: 'message'
  role: string
  turnId?: string | null
  truncated: boolean
}

export function asSessionDetail(row: Row): SessionRowDetail | null {
  const detail = row.detail
  if (!detail || detail.kind !== 'session') return null
  return detail
}

export function isReadOnlySession(row: Row | null | undefined): boolean {
  const detail = row ? asSessionDetail(row) : null
  return detail?.readOnly === true
}

/** True only when the target session matches the selection, its header is confirmed as a session, and it is not read-only. */
export function canMutateSession(
  selectedSessionId: string | null,
  sessionHeader: Row | null | undefined,
  targetSessionId: string | null = selectedSessionId
): boolean {
  if (!targetSessionId || selectedSessionId !== targetSessionId) return false
  if (!sessionHeader || sessionHeader.id !== targetSessionId) return false
  const detail = asSessionDetail(sessionHeader)
  return Boolean(detail && detail.readOnly !== true)
}

export function asMessageDetail(row: Row): MessageRowDetail | null {
  const detail = row.detail
  if (!detail || detail.kind !== 'message') return null
  return detail
}

export const MAX_EXPANDED_BODY_BYTES = 256 * 1024

const utf8Encoder = new TextEncoder()

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength
}

export function statusTone(status: string | undefined): 'running' | 'error' | 'waiting' | 'idle' {
  if (!status) return 'idle'
  const lower = status.toLowerCase()
  if (lower === 'error' || lower === 'failed') return 'error'
  if (lower === 'waiting' || lower === 'waiting_permission' || lower === 'requestpermission') {
    return 'waiting'
  }
  if (lower === 'running' || lower === 'busy' || lower === 'initializing' || lower === 'settling') {
    return 'running'
  }
  return 'idle'
}

export interface SessionGroupSection {
  key: string
  label: string
  rows: Row[]
}

export function groupSessionRows(
  rows: readonly Row[],
  group: SessionGroup,
  copy: Copy
): SessionGroupSection[] {
  if (group === 'none') {
    return [{ key: 'all', label: '', rows: [...rows] }]
  }
  const buckets = new Map<string, SessionGroupSection>()
  for (const row of rows) {
    const detail = asSessionDetail(row)
    let key: string
    let label: string
    if (group === 'project') {
      const name = detail?.projectName?.trim()
      const projectId = detail?.projectId?.trim()
      key = projectId || name || '__none__'
      label = name || projectId || copy.noProject
    } else {
      const status = detail?.status || 'idle'
      key = status.toLowerCase()
      label = formatStatusLabel(status, copy)
    }
    const existing = buckets.get(key)
    if (existing) {
      existing.rows.push(row)
    } else {
      buckets.set(key, { key, label, rows: [row] })
    }
  }
  return [...buckets.values()]
}

/**
 * Flatten ordered history pages (oldest -> newest) while deduplicating rows
 * by id so overlapping boundaries never duplicate messages; the newer row wins.
 */
export function flattenHistoryPages(pages: readonly Page[]): Row[] {
  const byId = new Map<string, number>()
  const result: Row[] = []
  for (const page of pages) {
    for (const item of page.items) {
      const existingIndex = byId.get(item.id)
      if (existingIndex !== undefined) {
        const current = result[existingIndex]
        if (!current || item.version >= current.version) {
          result[existingIndex] = item
        }
      } else {
        byId.set(item.id, result.length)
        result.push(item)
      }
    }
  }
  return result
}

export function isAcceptedReceipt(receipt: string): boolean {
  return receipt === 'accepted' || receipt === 'savedInOrder' || receipt === 'taken'
}

export function createInputId(): string {
  return crypto.randomUUID()
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message
  if (typeof err === 'string' && err.trim()) return err
  return 'Unknown error'
}
