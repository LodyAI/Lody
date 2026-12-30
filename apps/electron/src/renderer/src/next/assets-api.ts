const utf8Encoder = new TextEncoder()

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength
}

export const ASSETS_ACTION = 'nextAssets'
export const MAX_ASSETS_PER_MESSAGE = 64
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_TEXT_BYTES = 1024 * 1024
export const MAX_CHUNK_BYTES = 32 * 1024
export const MAX_BASE64_CHARS = 43_692
export const MAX_ASSET_NAME_BYTES = 128
export const MAX_ID_BYTES = 256
/** Cap decoded RGBA footprint (~64 MiB max) to stay inside the 128 MB renderer budget. */
export const MAX_IMAGE_PIXELS = 4096 * 4096

const ASSET_ID_RE = /^a1:[0-9a-f]{16}$/
const MAX_U32 = 0xffff_ffff

const ALLOWED_IMAGE_MIMES = new Set<string>(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

const UNREADABLE_REASONS = new Set<string>([
  'unsupported_remote',
  'cross_session',
  'unauthorized_source',
  'symlink_rejected',
  'missing',
  'too_large',
  'unsupported_type',
  'invalid_metadata'
])

export type AssetsCall = <T>(data: unknown) => Promise<T>
export type AssetKind = 'image' | 'text' | 'file'
export type AssetPreviewKind = 'image' | 'text'
export type AssetUnreadableReason =
  | 'unsupported_remote'
  | 'cross_session'
  | 'unauthorized_source'
  | 'symlink_rejected'
  | 'missing'
  | 'too_large'
  | 'unsupported_type'
  | 'invalid_metadata'

export interface AssetItem {
  assetId: string
  index: number
  kind: AssetKind
  name: string | null
  mimeType: string | null
  sizeBytes: number | null
  readable: boolean
  reason: AssetUnreadableReason | null
}

export interface AssetListResponse {
  id: string
  version: number
  items: AssetItem[]
}

export interface AssetChunkResponse {
  id: string
  version: number
  assetId: string
  index: number
  kind: AssetPreviewKind
  mimeType: string
  offset: number
  length: number
  totalBytes: number
  base64: string
  more: boolean
}

export interface LoadedAsset {
  kind: AssetPreviewKind
  mimeType: string
  bytes: Uint8Array
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegativeInt(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max
}

export function validAssetId(assetId: string): boolean {
  return typeof assetId === 'string' && ASSET_ID_RE.test(assetId)
}

function validId(raw: string): boolean {
  return (
    typeof raw === 'string' &&
    raw.length > 0 &&
    raw === raw.trim() &&
    !raw.includes('\0') &&
    utf8ByteLength(raw) <= MAX_ID_BYTES
  )
}

function validMimeForKind(kind: AssetPreviewKind, mimeType: string): boolean {
  const normalized = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (kind === 'image') return ALLOWED_IMAGE_MIMES.has(normalized)
  if (!normalized || /(html|xml|svg|xsl)/i.test(normalized)) return false
  return normalized.startsWith('text/') || normalized.startsWith('application/')
}

function maxBytesForKind(kind: AssetPreviewKind): number {
  return kind === 'image' ? MAX_IMAGE_BYTES : MAX_TEXT_BYTES
}

function sanitizeOptionalName(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'string') throw new Error('unconfirmed')
  if (utf8ByteLength(raw) > MAX_ASSET_NAME_BYTES) throw new Error('unconfirmed')
  return raw
}

function validateAssetItem(raw: unknown): AssetItem {
  if (!isObject(raw)) throw new Error('unconfirmed')
  if (typeof raw.assetId !== 'string' || !validAssetId(raw.assetId)) {
    throw new Error('unconfirmed')
  }
  if (!isNonNegativeInt(raw.index, MAX_ASSETS_PER_MESSAGE - 1)) {
    throw new Error('unconfirmed')
  }
  if (raw.kind !== 'image' && raw.kind !== 'text' && raw.kind !== 'file') {
    throw new Error('unconfirmed')
  }
  if (typeof raw.readable !== 'boolean') throw new Error('unconfirmed')
  const name = sanitizeOptionalName(raw.name)
  const mimeType = raw.mimeType === null || raw.mimeType === undefined ? null : raw.mimeType
  if (mimeType !== null && typeof mimeType !== 'string') throw new Error('unconfirmed')
  const sizeBytes = raw.sizeBytes === null || raw.sizeBytes === undefined ? null : raw.sizeBytes
  if (sizeBytes !== null && !isNonNegativeInt(sizeBytes, MAX_IMAGE_BYTES)) {
    throw new Error('unconfirmed')
  }
  const reason = raw.reason === null || raw.reason === undefined ? null : raw.reason
  if (reason !== null && (typeof reason !== 'string' || !UNREADABLE_REASONS.has(reason))) {
    throw new Error('unconfirmed')
  }
  if (raw.readable) {
    if (reason !== null || mimeType === null || sizeBytes === null) {
      throw new Error('unconfirmed')
    }
    if (raw.kind === 'file' || !validMimeForKind(raw.kind, mimeType)) {
      throw new Error('unconfirmed')
    }
    const maxBytes = maxBytesForKind(raw.kind)
    if (sizeBytes > maxBytes || (raw.kind === 'image' && sizeBytes === 0)) {
      throw new Error('unconfirmed')
    }
  }
  return {
    assetId: raw.assetId,
    index: raw.index,
    kind: raw.kind,
    name,
    mimeType,
    sizeBytes,
    readable: raw.readable,
    reason: reason as AssetUnreadableReason | null
  }
}

function validateListResponse(
  raw: unknown,
  expectedId: string,
  expectedVersion: number
): AssetListResponse {
  if (!isObject(raw)) throw new Error('unconfirmed')
  if (raw.id !== expectedId || raw.version !== expectedVersion) throw new Error('stale')
  if (!Array.isArray(raw.items) || raw.items.length > MAX_ASSETS_PER_MESSAGE) {
    throw new Error('unconfirmed')
  }
  return {
    id: expectedId,
    version: expectedVersion,
    items: raw.items.map(validateAssetItem)
  }
}

function validateChunkResponse(
  raw: unknown,
  expected: {
    id: string
    version: number
    assetId: string
    index: number
    offset: number
  }
): AssetChunkResponse {
  if (!isObject(raw)) throw new Error('unconfirmed')
  if (
    raw.id !== expected.id ||
    raw.version !== expected.version ||
    raw.assetId !== expected.assetId ||
    raw.index !== expected.index
  ) {
    throw new Error('stale')
  }
  if (raw.kind !== 'image' && raw.kind !== 'text') throw new Error('unconfirmed')
  if (typeof raw.mimeType !== 'string' || !validMimeForKind(raw.kind, raw.mimeType)) {
    throw new Error('unsupported_type')
  }
  if (raw.offset !== expected.offset) throw new Error('unconfirmed')
  if (!isNonNegativeInt(raw.length, MAX_CHUNK_BYTES)) throw new Error('unconfirmed')
  const maxBytes = maxBytesForKind(raw.kind)
  if (!isNonNegativeInt(raw.totalBytes, maxBytes)) throw new Error('too_large')
  if (raw.kind === 'image' && raw.totalBytes === 0) throw new Error('too_large')
  if (raw.offset + raw.length > raw.totalBytes) throw new Error('unconfirmed')
  if (typeof raw.base64 !== 'string' || raw.base64.length > MAX_BASE64_CHARS) {
    throw new Error('unconfirmed')
  }
  if (typeof raw.more !== 'boolean') throw new Error('unconfirmed')
  return {
    id: raw.id,
    version: raw.version,
    assetId: raw.assetId,
    index: raw.index,
    kind: raw.kind,
    mimeType: raw.mimeType,
    offset: raw.offset,
    length: raw.length,
    totalBytes: raw.totalBytes,
    base64: raw.base64,
    more: raw.more
  }
}

export function decodeBase64Strict(base64: string, expectedLength: number): Uint8Array {
  if (expectedLength === 0) {
    if (base64.length !== 0) throw new Error('unconfirmed')
    return new Uint8Array(0)
  }
  if (base64.length > MAX_BASE64_CHARS) throw new Error('unconfirmed')
  let binary: string
  try {
    binary = atob(base64)
  } catch {
    throw new Error('unconfirmed')
  }
  if (binary.length !== expectedLength) throw new Error('unconfirmed')
  const bytes = new Uint8Array(expectedLength)
  for (let i = 0; i < expectedLength; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

export function decodeVerifiedUtf8(bytes: Uint8Array): string {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const text = decoder.decode(bytes)
  if (text.includes('\0')) throw new Error('unsupported_type')
  return text
}

export function isImagePixelBudgetSafe(width: number, height: number): boolean {
  return (
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0 &&
    width * height <= MAX_IMAGE_PIXELS
  )
}

export function formatAssetSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function assetsApi(call: AssetsCall) {
  function requireMessageCoords(sessionId: string, id: string, version: number) {
    if (!validId(sessionId) || !validId(id) || !isNonNegativeInt(version, MAX_U32)) {
      throw new Error('invalidRequest')
    }
  }

  return {
    async list(sessionId: string, id: string, version: number): Promise<AssetListResponse> {
      requireMessageCoords(sessionId, id, version)
      const raw = await call<unknown>({ action: 'list', sessionId, id, version })
      return validateListResponse(raw, id, version)
    },
    async chunk(params: {
      sessionId: string
      id: string
      version: number
      assetId: string
      index: number
      offset: number
      length?: number
    }): Promise<AssetChunkResponse> {
      requireMessageCoords(params.sessionId, params.id, params.version)
      if (!validAssetId(params.assetId)) throw new Error('invalidRequest')
      if (!isNonNegativeInt(params.index, MAX_ASSETS_PER_MESSAGE - 1)) {
        throw new Error('invalidRequest')
      }
      if (!isNonNegativeInt(params.offset, MAX_IMAGE_BYTES)) throw new Error('invalidRequest')
      const length = params.length ?? MAX_CHUNK_BYTES
      if (!Number.isInteger(length) || length < 1 || length > MAX_CHUNK_BYTES) {
        throw new Error('invalidRequest')
      }
      const raw = await call<unknown>({
        action: 'chunk',
        sessionId: params.sessionId,
        id: params.id,
        version: params.version,
        assetId: params.assetId,
        index: params.index,
        offset: params.offset,
        length
      })
      return validateChunkResponse(raw, {
        id: params.id,
        version: params.version,
        assetId: params.assetId,
        index: params.index,
        offset: params.offset
      })
    }
  }
}

export type AssetsApi = ReturnType<typeof assetsApi>

/**
 * Streams a single verified asset into one bounded `Uint8Array`.
 * Fails closed without retries on cancellation, version drift, or short/non-advancing chunks.
 */
export async function loadAssetBytes(
  api: AssetsApi,
  req: {
    sessionId: string
    id: string
    version: number
    assetId: string
    index: number
    expectedKind: AssetPreviewKind
  },
  options: {
    isCancelled?: () => boolean
    onProgress?: (loadedBytes: number, totalBytes: number) => void
  } = {}
): Promise<LoadedAsset | null> {
  const { isCancelled, onProgress } = options
  let offset = 0
  let buffer: Uint8Array | null = null
  let totalBytes = 0
  let mimeType = ''

  while (true) {
    if (isCancelled?.()) {
      buffer = null
      return null
    }
    const chunk = await api.chunk({
      sessionId: req.sessionId,
      id: req.id,
      version: req.version,
      assetId: req.assetId,
      index: req.index,
      offset,
      length: MAX_CHUNK_BYTES
    })
    if (isCancelled?.()) {
      buffer = null
      return null
    }
    if (chunk.kind !== req.expectedKind) throw new Error('unconfirmed')
    if (buffer === null) {
      totalBytes = chunk.totalBytes
      mimeType = chunk.mimeType
      buffer = new Uint8Array(totalBytes)
    } else if (chunk.totalBytes !== totalBytes || chunk.mimeType !== mimeType) {
      buffer = null
      throw new Error('stale')
    }
    const part = decodeBase64Strict(chunk.base64, chunk.length)
    buffer.set(part, offset)
    offset += chunk.length
    onProgress?.(offset, totalBytes)
    if (!chunk.more) {
      if (offset !== totalBytes) {
        buffer = null
        throw new Error('unconfirmed')
      }
      return { kind: chunk.kind, mimeType, bytes: buffer }
    }
    if (chunk.length === 0) {
      buffer = null
      throw new Error('unconfirmed')
    }
  }
}
