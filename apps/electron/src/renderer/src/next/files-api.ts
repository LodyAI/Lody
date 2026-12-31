/**
 * Typed Desktop Next client adapter for `nextFiles` (local Code Collab v3).
 *
 * Mount in `apps/electron/src/renderer/src/next/client.ts` inside `connect`'s
 * returned object as:
 *   files: filesApi(call),
 */

export type FilesCall = <T>(action: string, data: unknown) => Promise<T>

export type FilesErrorCode =
  | 'stale'
  | 'context_mismatch'
  | 'invalid_request'
  | 'permission_denied'
  | 'busy'
  | 'budget_too_small'
  | 'unavailable'
  | 'turn_unavailable'
  | 'handle_expired'
  | 'file_not_found'
  | 'too_large'
  | 'unsupported_binary'
  | 'invalid_encoding'
  | 'path_conflict'
  | 'digest_mismatch'
  | 'upload_expired'
  | 'missing_blocks'
  | 'intent_mismatch'
  | 'quota_exceeded'
  | 'line_out_of_range'
  | 'range_out_of_bounds'
  | 'unsupported_before_dispatch'

export type FilesCapabilities = {
  codeCollabV3LocalBrowse?: number
  codeCollabV3LocalFiles?: number
  codeCollabV3LocalSave?: number
  codeCollabV3LocalDiffList?: number
  codeCollabV3LocalDiff?: number
}

export type FilesErrorResponse = {
  status: 'error'
  code: FilesErrorCode
  retryable?: boolean
  retryAfterMs?: number
  hostInstance?: string
  capabilityGeneration?: number
  capabilities?: FilesCapabilities
  index?: number
}

export type FilesUnchangedResponse = {
  status: 'unchanged'
  revision?: string
  version?: string
}

export type FilesItemTooLarge = {
  error: 'item_too_large'
  itemId: string
}

export type FilesTextFormat = {
  encoding: string
  bom?: boolean
  eol?: string
}

export type FilesDataBlock = {
  version: string
  offset: number
  rawLength: number
  totalBytes: number
  encoding: 'raw' | 'gzip' | 'zstd'
  encodedLength: number
  blockDigest: string
  data: string
}

export type FilesDescriptor = {
  handle: string
  version: string
  rawBytes: number
  kind: 'text' | 'binary'
  format?: FilesTextFormat
  digest?: string
  blockBytes: number
}

export type FilesDirEntry = {
  name: string
  kind: 'file' | 'dir' | 'symlink' | 'special'
}

export type FilesSearchEntry = {
  path: string
  score: number
}

export type FilesCoverage = 'partial' | 'complete' | 'limited'
export type FilesConsistency = 'live' | 'snapshot'

export type FilesProjectsRequest = { op: 'projects'; after?: string }
export type FilesContextRequest = { op: 'context'; sessionId: string }

type FilesCommonQuery = {
  sessionId: string
  rootId?: string
  hostInstance: string
  capabilityGeneration: number
  limit?: number
  cursor?: string
  ifRevision?: string
}

export type FilesDirRequest = FilesCommonQuery & {
  op: 'dir'
  path: string
}

export type FilesSearchRequest = FilesCommonQuery & {
  op: 'search'
  q: string
}

export type FilesFileRequest = {
  op: 'file'
  sessionId: string
  rootId?: string
  hostInstance: string
  capabilityGeneration: number
  path: string
  knownDigest?: string
  requireDigest?: boolean
  locateLine?: number
  seekCursor?: string
  inlineBudgetBytes?: number
  inlineRange?: { offset: number; length: number }
}

export type FilesReadRequest = {
  op: 'read'
  sessionId: string
  rootId?: string
  hostInstance: string
  capabilityGeneration: number
  handle: string
  offset: number
  length: number
}

export type FilesSaveRequest = {
  op: 'save'
  sessionId: string
  rootId?: string
  hostInstance: string
  capabilityGeneration: number
  saveId: string
  path: string
  expectedVersion: string
  baseDigest: string
  newDigest: string
  rawBytes: number
  format?: FilesTextFormat
  data: string
}

export type FilesSaveBeginRequest = {
  op: 'saveBegin'
  sessionId: string
  rootId?: string
  hostInstance: string
  capabilityGeneration: number
  path: string
  expectedVersion: string
  baseDigest: string
  format?: FilesTextFormat
}

export type FilesSaveChunkRequest = {
  op: 'saveChunk'
  sessionId: string
  saveId: string
  index: number
  data: string
}

export type FilesSaveCommitRequest = {
  op: 'saveCommit'
  sessionId: string
  saveId: string
  chunkCount: number
}

export type FilesSaveAbortRequest = {
  op: 'saveAbort'
  sessionId: string
  saveId: string
}

export type FilesSaveStatusRequest = {
  op: 'saveStatus'
  sessionId: string
  rootId?: string
  hostInstance: string
  capabilityGeneration: number
  saveId: string
}

export type FilesRequest =
  | FilesProjectsRequest
  | FilesContextRequest
  | FilesDirRequest
  | FilesSearchRequest
  | FilesFileRequest
  | FilesReadRequest
  | FilesSaveRequest
  | FilesSaveBeginRequest
  | FilesSaveChunkRequest
  | FilesSaveCommitRequest
  | FilesSaveAbortRequest
  | FilesSaveStatusRequest

export type FilesProjectsResult = {
  items: { id: string; name: string }[]
  next: string | null
}

export type FilesContextResult =
  | {
      status: 'ok'
      hostInstance: string
      capabilityGeneration: number
      capabilities: FilesCapabilities
    }
  | FilesErrorResponse

export type FilesDirResult =
  | {
      status: 'ok'
      revision: string
      entries: (FilesDirEntry | FilesItemTooLarge)[]
      nextCursor: string | null
      coverage: FilesCoverage
      limitedReason?: string
      consistency: FilesConsistency
    }
  | FilesUnchangedResponse
  | FilesErrorResponse

export type FilesSearchResult =
  | {
      status: 'ok'
      revision: string
      order: 'discovery' | 'ranked'
      rankProfile: string
      entries: (FilesSearchEntry | FilesItemTooLarge)[]
      nextCursor: string | null
      coverage: FilesCoverage
      limitedReason?: string
      consistency: FilesConsistency
    }
  | FilesUnchangedResponse
  | FilesErrorResponse

export type FilesFileResult =
  | {
      status: 'ok'
      file: FilesDescriptor
      inlineBlocks?: FilesDataBlock[]
      nextOffset?: number | null
    }
  | { status: 'ok'; version: string; line: number; offset: number }
  | { status: 'ok'; version: string; seekCursor: string }
  | FilesUnchangedResponse
  | FilesErrorResponse

export type FilesReadResult =
  | {
      status: 'ok'
      blocks: FilesDataBlock[]
      nextOffset: number | null
    }
  | FilesErrorResponse

export type FilesSaveConflictReason =
  | 'digest_mismatch'
  | 'path_changed'
  | 'file_deleted'
  | 'path_conflict'

export type FilesDiskState =
  | 'readable_text'
  | 'deleted'
  | 'too_large'
  | 'binary'
  | 'invalid_encoding'
  | 'path_conflict'
  | 'not_regular_file'
  | 'unavailable'

export type FilesSaveResult =
  | { status: 'ok'; version: string; digest: string; rawBytes: number }
  | {
      status: 'conflict'
      reason: FilesSaveConflictReason
      baseDigest: string
      diskDigest?: string
      diskState: FilesDiskState
      diskRef?: FilesDescriptor
    }
  | {
      status: 'uploading'
      uploadId: string
      blockBytes: number
      expiresAt: number
      receivedBitmap: string
    }
  | { status: 'committing' }
  | { status: 'aborted'; uploadId: string }
  | { status: 'upload_expired' }
  | { status: 'content_matches'; digest: string; rawBytes: number }
  | { status: 'unknown' }
  | FilesErrorResponse

export type FilesSaveBeginResult = { outcome: 'ready'; saveId: string } | FilesErrorResponse

export type FilesSaveChunkResult =
  | {
      outcome: 'staged'
      saveId: string
      index: number
      receivedBytes: number
      chunkCount: number
    }
  | FilesErrorResponse

export type FilesSaveOutcomeResult =
  | { outcome: 'saved'; version: string; digest: string; rawBytes: number }
  | {
      outcome: 'conflict'
      reason: FilesSaveConflictReason
      baseDigest: string
      diskDigest?: string
      diskState: FilesDiskState
      diskRef?: FilesDescriptor
    }
  | { outcome: 'unknown'; saveId: string }
  | { outcome: 'aborted'; saveId: string }
  | { outcome: 'expired'; saveId: string }
  | FilesErrorResponse

export type FilesResult<R extends FilesRequest = FilesRequest> = R extends FilesProjectsRequest
  ? FilesProjectsResult
  : R extends FilesContextRequest
    ? FilesContextResult
    : R extends FilesDirRequest
      ? FilesDirResult
      : R extends FilesSearchRequest
        ? FilesSearchResult
        : R extends FilesFileRequest
          ? FilesFileResult
          : R extends FilesReadRequest
            ? FilesReadResult
            : R extends FilesSaveBeginRequest
              ? FilesSaveBeginResult
              : R extends FilesSaveChunkRequest
                ? FilesSaveChunkResult
                : R extends FilesSaveCommitRequest | FilesSaveAbortRequest
                  ? FilesSaveOutcomeResult
                  : R extends FilesSaveRequest | FilesSaveStatusRequest
                    ? FilesSaveResult
                    : never

export type FilesApi = <R extends FilesRequest>(req: R) => Promise<FilesResult<R>>

export function filesApi(call: FilesCall): FilesApi {
  return <R extends FilesRequest>(req: R) => call<FilesResult<R>>('nextFiles', req)
}

export const FILES_READ_PAGE_BYTES = 32 * 1024
export const FILES_INLINE_BUDGET_BYTES = 24 * 1024
export const FILES_CHUNK_BYTES = 32 * 1024
export const FILES_MAX_EDIT_BYTES = 10 * 1024 * 1024

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

export type FileBlockErrorCode =
  | 'too_large'
  | 'version_mismatch'
  | 'no_progress'
  | 'block_gap'
  | 'unsupported_encoding'
  | 'invalid_base64'
  | 'invalid_length'
  | 'invalid_encoding'
  | 'mixed_eol'
  | 'format_mismatch'

export type FileEditFormat = {
  hasBom: boolean
  eol: 'lf' | 'crlf' | 'none'
}

export type FileStreamState = {
  version: string
  rawBytes: number
  loadedBytes: number
  maxBytes: number
  text: string
  decoder: TextDecoder
  bomChecked: boolean
  hasBom: boolean
  leadBytes: number[]
  eof: boolean
  error: FileBlockErrorCode | null
}

export type FileFinalizeResult =
  | { ok: true; text: string; format: FileEditFormat }
  | { ok: false; error: FileBlockErrorCode }

function decodeBase64Strict(b64: string): Uint8Array | null {
  if (b64.length === 0) return new Uint8Array(0)
  if (!BASE64_PATTERN.test(b64)) return null
  try {
    const bin = atob(b64)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

export function isDescriptorFormatEditable(format?: FilesTextFormat): FileBlockErrorCode | null {
  if (!format) return null
  const enc = format.encoding.toLowerCase()
  if (enc !== 'utf8' && enc !== 'utf-8') return 'unsupported_encoding'
  if (format.eol === 'mixed') return 'mixed_eol'
  if (
    format.eol !== undefined &&
    format.eol !== 'lf' &&
    format.eol !== 'crlf' &&
    format.eol !== 'unknown'
  ) {
    return 'format_mismatch'
  }
  return null
}

export function createFileStreamState(
  descriptor: Pick<FilesDescriptor, 'version' | 'rawBytes'>,
  maxBytes: number = FILES_MAX_EDIT_BYTES
): FileStreamState {
  const validSize = Number.isSafeInteger(descriptor.rawBytes) && descriptor.rawBytes >= 0
  const validMax = Number.isSafeInteger(maxBytes) && maxBytes >= 0
  let error: FileBlockErrorCode | null = null
  if (!validSize || !validMax) error = 'invalid_length'
  else if (descriptor.rawBytes > maxBytes) error = 'too_large'
  return {
    version: descriptor.version,
    rawBytes: validSize ? descriptor.rawBytes : 0,
    loadedBytes: 0,
    maxBytes: validMax ? maxBytes : 0,
    text: '',
    // `ignoreBOM: true` preserves leading U+FEFF so BOM tracking is explicit and lossless.
    decoder: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }),
    bomChecked: descriptor.rawBytes === 0,
    hasBom: false,
    leadBytes: [],
    eof: error === null && descriptor.rawBytes === 0,
    error
  }
}

export function nextFileReadOffset(state: FileStreamState): number | null {
  if (state.error !== null || state.eof) return null
  return state.loadedBytes < state.rawBytes ? state.loadedBytes : null
}

function feedStreamBytes(state: FileStreamState, chunk: Uint8Array): FileBlockErrorCode | null {
  let payload: Uint8Array = chunk
  if (!state.bomChecked) {
    const need = Math.max(0, 3 - state.leadBytes.length)
    const take = Math.min(need, chunk.byteLength)
    for (let i = 0; i < take; i += 1) {
      const byte = chunk[i]
      if (byte !== undefined) state.leadBytes.push(byte)
    }
    const rest = chunk.subarray(take)
    const reachedEof = state.loadedBytes + chunk.byteLength === state.rawBytes
    if (state.leadBytes.length < 3 && !reachedEof) {
      return null
    }
    state.bomChecked = true
    const hasBom =
      state.leadBytes.length >= 3 &&
      state.leadBytes[0] === 0xef &&
      state.leadBytes[1] === 0xbb &&
      state.leadBytes[2] === 0xbf
    state.hasBom = hasBom
    const prefix = hasBom ? new Uint8Array(0) : Uint8Array.from(state.leadBytes)
    state.leadBytes = []
    if (prefix.byteLength === 0) {
      payload = rest
    } else if (rest.byteLength === 0) {
      payload = prefix
    } else {
      const merged = new Uint8Array(prefix.byteLength + rest.byteLength)
      merged.set(prefix, 0)
      merged.set(rest, prefix.byteLength)
      payload = merged
    }
  }
  if (payload.byteLength === 0) return null
  try {
    state.text += state.decoder.decode(payload, { stream: true })
    return null
  } catch {
    return 'invalid_encoding'
  }
}

/**
 * Validates block continuity, byte bounds, encoding, and forward progress.
 * Never treats `nextOffset === null` as EOF; only `loadedBytes === rawBytes` reaches EOF.
 */
export function appendFileBlocks(
  state: FileStreamState,
  blocks: readonly FilesDataBlock[] | undefined,
  opts: { requireProgress: boolean; reportedNextOffset?: number | null }
): FileStreamState {
  if (state.error !== null) return state
  const startLoaded = state.loadedBytes
  const list = blocks ?? []
  if (list.length === 0) {
    if (opts.requireProgress && state.loadedBytes < state.rawBytes) {
      state.error = 'no_progress'
    } else if (
      opts.reportedNextOffset !== undefined &&
      opts.reportedNextOffset !== null &&
      opts.reportedNextOffset !== state.loadedBytes
    ) {
      state.error = 'block_gap'
    }
    return state
  }
  for (const block of list) {
    if (block.version !== state.version) {
      state.error = 'version_mismatch'
      return state
    }
    if (!Number.isSafeInteger(block.totalBytes) || block.totalBytes !== state.rawBytes) {
      state.error = 'version_mismatch'
      return state
    }
    if (block.encoding !== 'raw') {
      state.error = 'unsupported_encoding'
      return state
    }
    if (!Number.isSafeInteger(block.offset) || block.offset !== state.loadedBytes) {
      state.error = 'block_gap'
      return state
    }
    if (!Number.isSafeInteger(block.rawLength) || block.rawLength <= 0) {
      state.error = 'no_progress'
      return state
    }
    const nextLoaded = state.loadedBytes + block.rawLength
    if (nextLoaded > state.rawBytes) {
      state.error = 'invalid_length'
      return state
    }
    if (nextLoaded > state.maxBytes) {
      state.error = 'too_large'
      return state
    }
    const bytes = decodeBase64Strict(block.data)
    if (bytes === null) {
      state.error = 'invalid_base64'
      return state
    }
    if (bytes.byteLength !== block.rawLength) {
      state.error = 'invalid_length'
      return state
    }
    const feedErr = feedStreamBytes(state, bytes)
    if (feedErr !== null) {
      state.error = feedErr
      return state
    }
    state.loadedBytes = nextLoaded
  }
  if (opts.requireProgress && state.loadedBytes <= startLoaded) {
    state.error = 'no_progress'
    return state
  }
  if (
    opts.reportedNextOffset !== undefined &&
    opts.reportedNextOffset !== null &&
    opts.reportedNextOffset !== state.loadedBytes
  ) {
    state.error = 'block_gap'
    return state
  }
  if (state.loadedBytes === state.rawBytes) {
    try {
      state.text += state.decoder.decode()
    } catch {
      state.error = 'invalid_encoding'
      return state
    }
    state.eof = true
  }
  return state
}

export function finalizeTextFormat(
  state: FileStreamState,
  descriptorFormat?: FilesTextFormat
): FileFinalizeResult {
  if (state.error !== null) return { ok: false, error: state.error }
  if (!state.eof || state.loadedBytes !== state.rawBytes) {
    return { ok: false, error: 'block_gap' }
  }
  const descErr = isDescriptorFormatEditable(descriptorFormat)
  if (descErr !== null) return { ok: false, error: descErr }
  if (descriptorFormat?.bom !== undefined && descriptorFormat.bom !== state.hasBom) {
    return { ok: false, error: 'format_mismatch' }
  }
  const hasCrlf = state.text.includes('\r\n')
  const withoutCrlf = hasCrlf ? state.text.replace(/\r\n/g, '') : state.text
  const hasBareLf = withoutCrlf.includes('\n')
  const hasBareCr = withoutCrlf.includes('\r')
  if (hasBareCr || (hasCrlf && hasBareLf)) {
    return { ok: false, error: 'mixed_eol' }
  }
  const eol: FileEditFormat['eol'] = hasCrlf ? 'crlf' : hasBareLf ? 'lf' : 'none'
  if (
    (descriptorFormat?.eol === 'crlf' && eol !== 'crlf') ||
    (descriptorFormat?.eol === 'lf' && eol !== 'lf') ||
    (descriptorFormat?.eol === 'unknown' && eol !== 'none')
  ) {
    return { ok: false, error: 'format_mismatch' }
  }
  const editorText = eol === 'crlf' ? state.text.replace(/\r\n/g, '\n') : state.text
  return {
    ok: true,
    text: editorText,
    format: { hasBom: state.hasBom, eol }
  }
}

export function encodeTextForSave(text: string, format: FileEditFormat): Uint8Array {
  const normalizedLf = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const formatted = format.eol === 'crlf' ? normalizedLf.replace(/\n/g, '\r\n') : normalizedLf
  const withBom = format.hasBom ? `\uFEFF${formatted}` : formatted
  return new TextEncoder().encode(withBom)
}

export const FILES_LARGE_TEXT_WINDOW_BYTES = FILES_READ_PAGE_BYTES

export type FileWindowRange = {
  offset: number
  length: number
}

export type FileTextWindowResult =
  | { ok: true; startOffset: number; endOffset: number; text: string }
  | { ok: false; error: FileBlockErrorCode }

function isUtf8Continuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80
}

function hasBinaryControlByte(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const b = bytes[i]!
    // Reject NUL and C0 control bytes except TAB (0x09), LF (0x0A), and CR (0x0D).
    if (b <= 0x08 || b === 0x0b || b === 0x0c || (b >= 0x0e && b <= 0x1f)) {
      return true
    }
  }
  return false
}

function utf8LeadLength(byte: number): number {
  if (byte >= 0xc2 && byte <= 0xdf) return 2
  if (byte >= 0xe0 && byte <= 0xef) return 3
  if (byte >= 0xf0 && byte <= 0xf4) return 4
  return 0
}

export function computePrevWindowRange(
  currentStartOffset: number,
  pageBytes: number = FILES_LARGE_TEXT_WINDOW_BYTES
): FileWindowRange | null {
  if (
    !Number.isSafeInteger(currentStartOffset) ||
    currentStartOffset <= 0 ||
    !Number.isSafeInteger(pageBytes) ||
    pageBytes <= 0
  ) {
    return null
  }
  const offset = Math.max(0, currentStartOffset - pageBytes)
  return { offset, length: currentStartOffset - offset }
}

export function computeNextWindowRange(
  currentEndOffset: number,
  rawBytes: number,
  pageBytes: number = FILES_LARGE_TEXT_WINDOW_BYTES
): FileWindowRange | null {
  if (
    !Number.isSafeInteger(currentEndOffset) ||
    !Number.isSafeInteger(rawBytes) ||
    !Number.isSafeInteger(pageBytes) ||
    currentEndOffset < 0 ||
    pageBytes <= 0 ||
    currentEndOffset >= rawBytes
  ) {
    return null
  }
  return { offset: currentEndOffset, length: Math.min(pageBytes, rawBytes - currentEndOffset) }
}

/**
 * Validates and decodes a single bounded (<= 32 KiB) read-only UTF-8 window pinned
 * to one `(version, rawBytes)` snapshot. Trims at most 3 leading continuation bytes
 * when `alignStart` is set and at most 3 trailing incomplete bytes when `alignEnd` is set.
 * Never caches prior pages and rejects NUL bytes or corrupt UTF-8 strictly.
 */
export function decodeFileWindow(
  descriptor: Pick<FilesDescriptor, 'version' | 'rawBytes'>,
  requestOffset: number,
  maxBytes: number,
  blocks: readonly FilesDataBlock[] | undefined,
  opts: { alignStart?: boolean; alignEnd?: boolean } = {}
): FileTextWindowResult {
  const validSize = Number.isSafeInteger(descriptor.rawBytes) && descriptor.rawBytes >= 0
  const validOffset = Number.isSafeInteger(requestOffset) && requestOffset >= 0
  const validMax =
    Number.isSafeInteger(maxBytes) && maxBytes > 0 && maxBytes <= FILES_LARGE_TEXT_WINDOW_BYTES
  if (!validSize || !validOffset || !validMax) return { ok: false, error: 'invalid_length' }
  if (requestOffset >= descriptor.rawBytes) return { ok: false, error: 'block_gap' }

  const list = blocks ?? []
  if (list.length === 0) return { ok: false, error: 'no_progress' }

  const parts: Uint8Array[] = []
  let cursor = requestOffset
  let totalRead = 0
  for (const block of list) {
    if (block.version !== descriptor.version) return { ok: false, error: 'version_mismatch' }
    if (!Number.isSafeInteger(block.totalBytes) || block.totalBytes !== descriptor.rawBytes) {
      return { ok: false, error: 'version_mismatch' }
    }
    if (block.encoding !== 'raw') return { ok: false, error: 'unsupported_encoding' }
    if (!Number.isSafeInteger(block.offset) || block.offset !== cursor) {
      return { ok: false, error: 'block_gap' }
    }
    if (!Number.isSafeInteger(block.rawLength) || block.rawLength <= 0) {
      return { ok: false, error: 'no_progress' }
    }
    const nextTotal = totalRead + block.rawLength
    if (nextTotal > maxBytes) return { ok: false, error: 'too_large' }
    if (cursor + block.rawLength > descriptor.rawBytes) {
      return { ok: false, error: 'invalid_length' }
    }
    const bytes = decodeBase64Strict(block.data)
    if (bytes === null) return { ok: false, error: 'invalid_base64' }
    if (bytes.byteLength !== block.rawLength) return { ok: false, error: 'invalid_length' }
    parts.push(bytes)
    cursor += block.rawLength
    totalRead = nextTotal
  }

  let merged: Uint8Array
  if (parts.length === 1) {
    merged = parts[0]!
  } else {
    merged = new Uint8Array(totalRead)
    let pos = 0
    for (const part of parts) {
      merged.set(part, pos)
      pos += part.byteLength
    }
  }

  if (hasBinaryControlByte(merged)) return { ok: false, error: 'unsupported_encoding' }

  let startTrim = 0
  if (opts.alignStart && requestOffset > 0) {
    while (
      startTrim < 3 &&
      startTrim < merged.byteLength &&
      isUtf8Continuation(merged[startTrim]!)
    ) {
      startTrim += 1
    }
  }

  let sliceEnd = merged.byteLength
  if (cursor < descriptor.rawBytes && (opts.alignEnd || cursor < requestOffset + maxBytes)) {
    let k = sliceEnd - 1
    let steps = 0
    while (k >= startTrim && steps < 3 && isUtf8Continuation(merged[k]!)) {
      k -= 1
      steps += 1
    }
    if (k >= startTrim) {
      const expected = utf8LeadLength(merged[k]!)
      if (expected > 0 && sliceEnd - k < expected) {
        sliceEnd = k
      }
    }
  }

  if (sliceEnd <= startTrim) return { ok: false, error: 'invalid_encoding' }
  const slice = merged.subarray(startTrim, sliceEnd)
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(slice)
    return {
      ok: true,
      startOffset: requestOffset + startTrim,
      endOffset: requestOffset + sliceEnd,
      text
    }
  } catch {
    return { ok: false, error: 'invalid_encoding' }
  }
}
