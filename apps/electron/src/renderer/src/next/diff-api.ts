/**
 * Typed Desktop Next client adapter for `nextDiff` (`diff-contract.txt`).
 *
 * Expects `client.diff<T>(data: unknown): Promise<T>` wired to `action = "nextDiff"`.
 */

export type DiffCall = <T>(data: unknown) => Promise<T>

export const DIFF_DEFAULT_LIMIT = 32
export const DIFF_MAX_LIMIT = 64
export const DIFF_MAX_PATHS = 16
export const DIFF_MAX_READS = 16
export const DIFF_MAX_READ_BYTES = 32 * 1024

export type DiffSource =
  | { kind: 'current'; scope?: 'branch' | 'uncommitted' }
  | { kind: 'turn'; turnId: string }

export type DiffEntryStatus = 'ok' | 'binary' | 'missing' | 'too_large' | 'unavailable'
export type DiffDetailStatus =
  | 'ok'
  | 'binary'
  | 'missing'
  | 'too_large'
  | 'not_changed'
  | 'unavailable'
export type DiffPatchStatus = 'deferred' | 'available' | 'too_large' | 'not_changed' | 'unavailable'
export type DiffCoverage = 'partial' | 'complete' | 'limited'
export type DiffConsistency = 'live' | 'snapshot'

export interface DiffCapabilities {
  codeCollabV3LocalBrowse?: number
  codeCollabV3LocalFiles?: number
  codeCollabV3LocalSave?: number
  codeCollabV3LocalDiffList?: number
  codeCollabV3LocalDiff?: number
}

export interface DiffErrorResponse {
  status: 'error'
  code: string
  retryable?: boolean
  retryAfterMs?: number
  hostInstance?: string
  capabilityGeneration?: number
  capabilities?: DiffCapabilities
}

export interface DiffUnchangedResponse {
  status: 'unchanged'
  revision: string
}

export interface DiffItemTooLarge {
  error: 'item_too_large'
  itemId: string
}

export interface DiffEntry {
  path: string
  previousPath?: string
  status: DiffEntryStatus
  add?: number
  del?: number
  version?: string
}

export interface DiffDataBlock {
  version: string
  offset: number
  rawLength: number
  totalBytes: number
  encoding: 'raw' | 'gzip' | 'zstd'
  encodedLength: number
  blockDigest: string
  data: string
}

export interface DiffBlobDescriptor {
  handle: string
  version: string
  rawBytes: number
  digest: string
  blockBytes: number
  format?: { encoding: string; bom?: boolean; eol?: string }
}

export interface DiffPatchSegment {
  comparisonId: string
  path: string
  segmentIndex: number
  handle: string
  version: string
  rawBytes: number
  digest: string
  blockBytes: number
  oldStartLine: number
  oldLineCount: number
  newStartLine: number
  newLineCount: number
  skippedLines: number
  continued: boolean
}

export interface DiffPatchDescriptor {
  status: DiffPatchStatus
  segments?: DiffPatchSegment[]
  nextCursor?: string
}

export interface DiffDetail {
  path: string
  previousPath?: string
  status: DiffDetailStatus
  base: DiffBlobDescriptor | null
  head: DiffBlobDescriptor | null
  patch?: DiffPatchDescriptor
  inlineBlocks?: { side: 'base' | 'head'; blocks: DiffDataBlock[]; nextOffset: number | null }
  inlinePatch?: { segment: DiffPatchSegment; blocks: DiffDataBlock[] }
}

export type DiffContextResult =
  | {
      status: 'ok'
      hostInstance: string
      capabilityGeneration: number
      capabilities: DiffCapabilities
    }
  | DiffErrorResponse

export type DiffListResult =
  | {
      status: 'ok'
      revision: string
      comparisonId: string
      base?: string
      entries: (DiffEntry | DiffItemTooLarge)[]
      nextCursor: string | null
      coverage: DiffCoverage
      limitedReason?: string
      consistency: DiffConsistency
      focusDetail?: DiffDetail
    }
  | DiffUnchangedResponse
  | DiffErrorResponse

export type DiffDetailsResult =
  | {
      status: 'ok'
      comparisonId: string
      base?: string
      details: DiffDetail[]
      nextCursor: string | null
    }
  | DiffErrorResponse

export type DiffReadItemResult =
  | { index: number; blocks: DiffDataBlock[]; nextOffset: number | null }
  | { index: number; error: { code: string; retryable?: boolean } }

export type DiffReadResult =
  | { status: 'ok'; results: DiffReadItemResult[]; nextIndex: number | null }
  | DiffErrorResponse

export type DiffReadItem = { handle: string; offset: number; length: number }

export function isDiffError(res: { status: string }): res is DiffErrorResponse {
  return res.status === 'error'
}

export function isDiffItemTooLarge(entry: DiffEntry | DiffItemTooLarge): entry is DiffItemTooLarge {
  return 'error' in entry && entry.error === 'item_too_large'
}

export function isSafeRelPath(path: string): boolean {
  if (!path || path.includes('\0') || path.startsWith('/') || path.startsWith('\\')) return false
  if (/^[a-zA-Z]:/.test(path)) return false
  return path.split(/[\\/]/).every((seg) => seg !== '' && seg !== '.' && seg !== '..')
}

export function sourceKey(source: DiffSource): string {
  return source.kind === 'turn' ? `turn:${source.turnId}` : `current:${source.scope ?? 'default'}`
}

export function decodeRawBlocks(blocks: readonly DiffDataBlock[]): string {
  const decoder = new TextDecoder('utf-8', { fatal: false })
  let out = ''
  for (const block of blocks) {
    if (block.encoding !== 'raw') {
      throw new Error('invalid_encoding')
    }
    const bin = atob(block.data)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i)
    }
    out += decoder.decode(bytes, { stream: true })
  }
  out += decoder.decode()
  return out
}

function cleanSource(source: DiffSource): DiffSource {
  if (source.kind === 'turn') {
    const turnId = source.turnId.trim()
    if (!turnId) throw new Error('invalid_request')
    return { kind: 'turn', turnId }
  }
  return source.scope ? { kind: 'current', scope: source.scope } : { kind: 'current' }
}

function requireToken(value: string, field: string): string {
  if (!value || !value.trim()) throw new Error(`invalid_${field}`)
  return value
}

export function diffApi(call: DiffCall) {
  return {
    context: (sessionId: string) =>
      call<DiffContextResult>({ op: 'context', sessionId: requireToken(sessionId, 'sessionId') }),

    list: (params: {
      sessionId: string
      hostInstance: string
      capabilityGeneration: number
      source: DiffSource
      limit?: number
      cursor?: string
      ifRevision?: string
    }) => {
      const limit = params.limit ?? DIFF_DEFAULT_LIMIT
      if (!Number.isInteger(limit) || limit < 1 || limit > DIFF_MAX_LIMIT) {
        throw new Error('invalid_limit')
      }
      if (params.ifRevision !== undefined && params.cursor !== undefined) {
        throw new Error('invalid_request')
      }
      const payload: Record<string, unknown> = {
        op: 'list',
        sessionId: requireToken(params.sessionId, 'sessionId'),
        hostInstance: requireToken(params.hostInstance, 'hostInstance'),
        capabilityGeneration: params.capabilityGeneration,
        source: cleanSource(params.source),
        limit
      }
      if (params.cursor !== undefined) payload.cursor = requireToken(params.cursor, 'cursor')
      if (params.ifRevision !== undefined) {
        payload.ifRevision = requireToken(params.ifRevision, 'ifRevision')
      }
      return call<DiffListResult>(payload)
    },

    detail: (params: {
      sessionId: string
      hostInstance: string
      capabilityGeneration: number
      source: DiffSource
      comparisonId: string
      path: string
      cursor?: string
      inlineBudgetBytes?: number
    }) => {
      if (!isSafeRelPath(params.path)) throw new Error('invalid_path')
      if (params.cursor !== undefined && params.inlineBudgetBytes !== undefined) {
        throw new Error('invalid_request')
      }
      if (
        params.inlineBudgetBytes !== undefined &&
        (!Number.isInteger(params.inlineBudgetBytes) ||
          params.inlineBudgetBytes < 0 ||
          params.inlineBudgetBytes > DIFF_MAX_READ_BYTES)
      ) {
        throw new Error('invalid_budget')
      }
      const payload: Record<string, unknown> = {
        op: 'detail',
        sessionId: requireToken(params.sessionId, 'sessionId'),
        hostInstance: requireToken(params.hostInstance, 'hostInstance'),
        capabilityGeneration: params.capabilityGeneration,
        source: cleanSource(params.source),
        comparisonId: requireToken(params.comparisonId, 'comparisonId'),
        path: params.path
      }
      if (params.cursor !== undefined) payload.cursor = requireToken(params.cursor, 'cursor')
      if (params.inlineBudgetBytes !== undefined) {
        payload.inlineBudgetBytes = params.inlineBudgetBytes
      }
      return call<DiffDetailsResult>(payload)
    },

    batch: (params: {
      sessionId: string
      hostInstance: string
      capabilityGeneration: number
      source: DiffSource
      comparisonId: string
      paths: string[]
    }) => {
      if (
        params.paths.length === 0 ||
        params.paths.length > DIFF_MAX_PATHS ||
        !params.paths.every(isSafeRelPath)
      ) {
        throw new Error('invalid_path')
      }
      return call<DiffDetailsResult>({
        op: 'batch',
        sessionId: requireToken(params.sessionId, 'sessionId'),
        hostInstance: requireToken(params.hostInstance, 'hostInstance'),
        capabilityGeneration: params.capabilityGeneration,
        source: cleanSource(params.source),
        comparisonId: requireToken(params.comparisonId, 'comparisonId'),
        paths: params.paths
      })
    },

    read: (params: {
      sessionId: string
      hostInstance: string
      capabilityGeneration: number
      comparisonId: string
      reads: DiffReadItem[]
    }) => {
      if (params.reads.length === 0 || params.reads.length > DIFF_MAX_READS) {
        throw new Error('invalid_reads')
      }
      let total = 0
      for (const item of params.reads) {
        if (
          !item.handle ||
          !Number.isInteger(item.offset) ||
          item.offset < 0 ||
          !Number.isInteger(item.length) ||
          item.length < 1
        ) {
          throw new Error('invalid_reads')
        }
        total += item.length
        if (total > DIFF_MAX_READ_BYTES) throw new Error('budget_too_small')
      }
      return call<DiffReadResult>({
        op: 'read',
        sessionId: requireToken(params.sessionId, 'sessionId'),
        hostInstance: requireToken(params.hostInstance, 'hostInstance'),
        capabilityGeneration: params.capabilityGeneration,
        comparisonId: requireToken(params.comparisonId, 'comparisonId'),
        reads: params.reads
      })
    }
  }
}

export type DiffApi = ReturnType<typeof diffApi>
