import { sanitizeQuotesForWire, type Quote } from './quotes'
import type { ComposeMode } from './send-mode'

export const MAX_ATTACHMENTS = 8
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_FILE_BYTES = 100 * 1024 * 1024
export const MAX_TOTAL_ATTACHMENT_BYTES = 100 * 1024 * 1024
export const ATTACHMENT_CHUNK_BYTES = 32768

export type AttachmentKind = 'image' | 'file'
export type AttachmentMode = 'send' | 'queue' | 'interruptAndSend'

/** Safe attachment metadata sent to the host (no filesystem path, no hash/digest). */
export interface AttachmentDescriptor {
  kind: AttachmentKind
  fileName: string
  mimeType: string
  sizeBytes: number
}

export interface AttachmentUploadState {
  received: number[]
  verified: number[]
  ready: boolean
  submitted: boolean
}

export interface AttachmentListItem {
  inputId: string
  recordedAtMs: number
  submitted: boolean
  ready: boolean
}

export interface AttachmentOriginal {
  text: string
  mode: AttachmentMode
  expectedTurnId?: string
  attachments: AttachmentDescriptor[]
  quotes?: Quote[]
  received: number[]
  ready: boolean
  submitted: boolean
}

export interface AttachmentApi {
  begin: (params: {
    sessionId: string
    inputId: string
    text: string
    mode: AttachmentMode
    expectedTurnId?: string
    attachments: AttachmentDescriptor[]
    quotes?: readonly Quote[]
  }) => Promise<AttachmentUploadState>
  chunk: (params: {
    sessionId: string
    inputId: string
    index: number
    offset: number
    base64: string
  }) => Promise<AttachmentUploadState>
  status: (sessionId: string, inputId: string) => Promise<AttachmentUploadState>
  list: (sessionId: string) => Promise<{ items: AttachmentListItem[] }>
  original: (sessionId: string, inputId: string) => Promise<AttachmentOriginal>
  cancel: (sessionId: string, inputId: string) => Promise<boolean>
}

export type HostCall = <T>(action: string, data: unknown) => Promise<T>

/** Client factory matching `client.ts`: `attachments: attachmentsApi(call)`. */
export function attachmentsApi(call: HostCall): AttachmentApi {
  return {
    begin: ({ sessionId, inputId, text, mode, expectedTurnId, attachments, quotes }) => {
      if (mode === 'interruptAndSend' && !expectedTurnId?.trim()) {
        return Promise.reject(new Error('expectedTurnId required for interruptAndSend'))
      }
      const data: Record<string, unknown> = {
        sessionId,
        inputId,
        action: 'begin',
        text,
        mode,
        attachments: attachments.map((a) => ({
          kind: a.kind,
          fileName: a.fileName,
          mimeType: a.mimeType,
          sizeBytes: a.sizeBytes
        }))
      }
      if (mode === 'interruptAndSend') {
        data.expectedTurnId = expectedTurnId!.trim()
      }
      const wireQuotes = sanitizeQuotesForWire(quotes)
      if (wireQuotes) {
        data.quotes = wireQuotes
      }
      return call<AttachmentUploadState>('nextAttachments', data)
    },
    chunk: ({ sessionId, inputId, index, offset, base64 }) =>
      call<AttachmentUploadState>('nextAttachments', {
        sessionId,
        inputId,
        action: 'chunk',
        index,
        offset,
        base64
      }),
    status: (sessionId, inputId) =>
      call<AttachmentUploadState>('nextAttachments', {
        sessionId,
        inputId,
        action: 'status'
      }),
    list: (sessionId) =>
      call<{ items: AttachmentListItem[] }>('nextAttachments', {
        sessionId,
        action: 'list'
      }),
    original: (sessionId, inputId) =>
      call<AttachmentOriginal>('nextAttachments', {
        sessionId,
        inputId,
        action: 'original'
      }),
    cancel: (sessionId, inputId) =>
      call<boolean>('nextAttachments', {
        sessionId,
        inputId,
        action: 'cancel'
      })
  }
}

export function sanitizeFileName(raw: string): string {
  const base = raw.split(/[/\\]/).pop()?.trim() || ''
  return base || 'attachment'
}

export function describeFile(file: {
  name: string
  type: string
  size: number
}): AttachmentDescriptor {
  const mimeType = file.type?.trim() || 'application/octet-stream'
  const kind: AttachmentKind = mimeType.toLowerCase().startsWith('image/') ? 'image' : 'file'
  return {
    kind,
    fileName: sanitizeFileName(file.name),
    mimeType,
    sizeBytes: file.size
  }
}

export function resolveAttachmentMode(
  mode: ComposeMode
):
  | { ok: true; mode: AttachmentMode; expectedTurnId?: string }
  | { ok: false; error: 'steer_forbidden' | 'missing_turn_id' } {
  if (mode.mode === 'steer') {
    return { ok: false, error: 'steer_forbidden' }
  }
  if (mode.mode === 'interruptAndSend') {
    const turnId = mode.expectedTurnId?.trim()
    if (!turnId) return { ok: false, error: 'missing_turn_id' }
    return { ok: true, mode: 'interruptAndSend', expectedTurnId: turnId }
  }
  return { ok: true, mode: mode.mode }
}

export function toComposeMode(mode: AttachmentMode, expectedTurnId?: string): ComposeMode {
  if (mode === 'interruptAndSend') {
    return { mode: 'interruptAndSend', expectedTurnId: expectedTurnId?.trim() || '' }
  }
  return { mode }
}

export type ValidationError =
  | 'too_many'
  | 'empty'
  | 'invalid_size'
  | 'image_too_large'
  | 'file_too_large'
  | 'total_too_large'
  | 'steer_forbidden'
  | 'missing_turn_id'

export function validateAttachments(
  attachments: readonly AttachmentDescriptor[],
  mode: ComposeMode
): ValidationError | null {
  const resolved = resolveAttachmentMode(mode)
  if (!resolved.ok) return resolved.error
  if (attachments.length === 0) return 'empty'
  if (attachments.length > MAX_ATTACHMENTS) return 'too_many'
  let total = 0
  for (const item of attachments) {
    if (
      !Number.isFinite(item.sizeBytes) ||
      item.sizeBytes < 0 ||
      !Number.isInteger(item.sizeBytes)
    ) {
      return 'invalid_size'
    }
    if (item.kind === 'image' && item.sizeBytes > MAX_IMAGE_BYTES) return 'image_too_large'
    if (item.kind === 'file' && item.sizeBytes > MAX_FILE_BYTES) return 'file_too_large'
    total += item.sizeBytes
    if (total > MAX_TOTAL_ATTACHMENT_BYTES) return 'total_too_large'
  }
  return null
}

export function attachmentDraftGuards(
  draft: {
    uploading: boolean
    canceling: boolean
    ready: boolean
    submitted: boolean
  } | null,
  connected: boolean,
  archived: boolean,
  missingFiles: boolean
): {
  canSubmit: boolean
  canResume: boolean
  canReselect: boolean
  canRestore: boolean
} {
  const idle = Boolean(draft && !draft.submitted && !draft.canceling)
  return {
    canSubmit: connected && !archived && idle && Boolean(draft?.ready),
    canResume:
      connected && !archived && idle && !draft?.uploading && !draft?.ready && !missingFiles,
    canReselect: connected && Boolean(draft && !draft.uploading && !draft.canceling),
    canRestore: connected && !draft?.canceling
  }
}

export function matchesDescriptor(
  file: { name: string; type: string; size: number },
  expected: AttachmentDescriptor
): boolean {
  const desc = describeFile(file)
  return (
    desc.kind === expected.kind &&
    desc.fileName === expected.fileName &&
    desc.sizeBytes === expected.sizeBytes
  )
}

export interface SliceableFile {
  size: number
  slice: (start: number, end: number) => { arrayBuffer: () => Promise<ArrayBuffer> }
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return ''
  let binary = ''
  const step = 0x4000
  for (let i = 0; i < bytes.byteLength; i += step) {
    const sub = bytes.subarray(i, Math.min(i + step, bytes.byteLength))
    for (let j = 0; j < sub.length; j++) {
      binary += String.fromCharCode(sub[j]!)
    }
  }
  return btoa(binary)
}

/**
 * Serial chunked upload starting from the server-verified byte offset for each file.
 * Reads at most 32 KiB per `File.slice` call and never blindly retries failed chunks.
 */
export async function uploadAttachmentChunks(params: {
  api: Pick<AttachmentApi, 'chunk'>
  sessionId: string
  inputId: string
  descriptors: readonly AttachmentDescriptor[]
  files: ReadonlyArray<SliceableFile | null>
  initialState: AttachmentUploadState
  isCancelled: () => boolean
  onProgress?: (state: AttachmentUploadState) => void
}): Promise<AttachmentUploadState | null> {
  const { api, sessionId, inputId, descriptors, files, isCancelled, onProgress } = params
  let state = params.initialState

  for (let index = 0; index < descriptors.length; index++) {
    if (isCancelled()) return null
    if (state.ready || state.submitted) return state
    const expectedSize = descriptors[index]!.sizeBytes
    let offset = state.verified[index] ?? 0
    if (!Number.isInteger(offset) || offset < 0 || offset > expectedSize) {
      throw new Error(`Invalid verified offset for attachment ${index}`)
    }
    if (offset >= expectedSize) continue

    const file = files[index]
    if (!file) {
      throw new Error(`Missing file for attachment ${index}`)
    }
    if (file.size !== expectedSize) {
      throw new Error(`File size mismatch for attachment ${index}`)
    }

    while (offset < expectedSize) {
      if (isCancelled()) return null
      const end = Math.min(offset + ATTACHMENT_CHUNK_BYTES, expectedSize)
      const sliceBuffer = await file.slice(offset, end).arrayBuffer()
      if (isCancelled()) return null
      const bytes = new Uint8Array(sliceBuffer)
      if (bytes.byteLength !== end - offset || bytes.byteLength > ATTACHMENT_CHUNK_BYTES) {
        throw new Error(`Unexpected chunk length for attachment ${index}`)
      }
      const next = await api.chunk({
        sessionId,
        inputId,
        index,
        offset,
        base64: bytesToBase64(bytes)
      })
      if (isCancelled()) return null
      const nextOffset = next.verified[index] ?? next.received[index] ?? offset
      if (nextOffset <= offset && !next.ready && !next.submitted) {
        throw new Error(`Upload stalled for attachment ${index}`)
      }
      state = next
      offset = nextOffset
      onProgress?.(state)
      if (state.ready || state.submitted) return state
    }
  }
  return state
}

/** Extracts pasted `File` entries from a clipboard event without reading contents. */
export function extractPastedFiles(
  dataTransfer: {
    files?: ArrayLike<File> | null
    items?: ArrayLike<{ kind: string; getAsFile: () => File | null }> | null
  } | null
): File[] {
  if (!dataTransfer) return []
  const out: File[] = []
  if (dataTransfer.files && dataTransfer.files.length > 0) {
    for (let i = 0; i < dataTransfer.files.length; i++) {
      const f = dataTransfer.files[i]
      if (f) out.push(f)
    }
    return out
  }
  if (dataTransfer.items) {
    for (let i = 0; i < dataTransfer.items.length; i++) {
      const item = dataTransfer.items[i]
      if (item && item.kind === 'file') {
        const f = item.getAsFile()
        if (f) out.push(f)
      }
    }
  }
  return out
}
