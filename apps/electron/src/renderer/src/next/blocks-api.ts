import { utf8ByteLength } from './helpers'

export const BLOCKS_ACTION = 'nextBlocks'
export const BLOCKS_MAX_ID_BYTES = 256
export const BLOCKS_MAX_CURSOR_BYTES = 64
export const BLOCKS_DEFAULT_LIMIT = 24
export const BLOCKS_MAX_LIMIT = 128
export const BLOCKS_MIN_BYTES = 256
export const BLOCKS_DEFAULT_BYTES = 16 * 1024
export const BLOCKS_MAX_BYTES = 65536 - 2048 // Matches MESSAGE_BYTES - PAGE_ENVELOPE_HEADROOM

export type NextCall = <T>(action: string, data: unknown) => Promise<T>

export interface BlocksRequestOptions {
  cursor?: string
  limit?: number
  bytes?: number
}

export type MessageBlock =
  | { kind: 'markdown'; text: string; truncated: boolean }
  | { kind: 'thought'; text: string; truncated: boolean }
  | {
      kind: 'toolCall'
      id: string
      title: string
      status?: string
      toolKind?: string
      toolName?: string
    }
  | {
      kind: 'permission'
      id: string
      toolCallId?: string
      status?: string
      title?: string
    }
  | { kind: 'media'; mediaKind: string; name?: string }

export interface BlocksPage {
  id: string
  version: number
  items: MessageBlock[]
  nextCursor?: string
}

export type BlocksApi = ReturnType<typeof blocksApi>

const MAX_U32 = 0xffff_ffff

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false
  }
  return true
}

function readOptionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error('invalidResponse')
  return value
}

function validateBlock(raw: unknown): MessageBlock {
  if (!isRecord(raw)) throw new Error('invalidResponse')
  switch (raw.kind) {
    case 'markdown':
    case 'thought': {
      if (typeof raw.text !== 'string' || typeof raw.truncated !== 'boolean') {
        throw new Error('invalidResponse')
      }
      return { kind: raw.kind, text: raw.text, truncated: raw.truncated }
    }
    case 'toolCall': {
      if (typeof raw.id !== 'string' || typeof raw.title !== 'string') {
        throw new Error('invalidResponse')
      }
      const status = readOptionalString(raw, 'status')
      const toolKind = readOptionalString(raw, 'toolKind')
      const toolName = readOptionalString(raw, 'toolName')
      const block: Extract<MessageBlock, { kind: 'toolCall' }> = {
        kind: 'toolCall',
        id: raw.id,
        title: raw.title
      }
      if (status !== undefined) block.status = status
      if (toolKind !== undefined) block.toolKind = toolKind
      if (toolName !== undefined) block.toolName = toolName
      return block
    }
    case 'permission': {
      if (typeof raw.id !== 'string') throw new Error('invalidResponse')
      const toolCallId = readOptionalString(raw, 'toolCallId')
      const status = readOptionalString(raw, 'status')
      const title = readOptionalString(raw, 'title')
      const block: Extract<MessageBlock, { kind: 'permission' }> = {
        kind: 'permission',
        id: raw.id
      }
      if (toolCallId !== undefined) block.toolCallId = toolCallId
      if (status !== undefined) block.status = status
      if (title !== undefined) block.title = title
      return block
    }
    case 'media': {
      if (typeof raw.mediaKind !== 'string') throw new Error('invalidResponse')
      const name = readOptionalString(raw, 'name')
      const block: Extract<MessageBlock, { kind: 'media' }> = {
        kind: 'media',
        mediaKind: raw.mediaKind
      }
      if (name !== undefined) block.name = name
      return block
    }
    default:
      throw new Error('invalidResponse')
  }
}

function validatePage(
  raw: unknown,
  expectedId: string,
  expectedVersion: number,
  maxItems: number,
  maxBytes: number
): BlocksPage {
  if (!isRecord(raw)) throw new Error('invalidResponse')
  if (raw.id !== expectedId || raw.version !== expectedVersion) {
    throw new Error('stale')
  }
  if (!Array.isArray(raw.items) || raw.items.length > maxItems) {
    throw new Error('invalidResponse')
  }
  let nextCursor: string | undefined
  if (raw.nextCursor !== undefined) {
    if (
      typeof raw.nextCursor !== 'string' ||
      raw.nextCursor.length === 0 ||
      utf8ByteLength(raw.nextCursor) > BLOCKS_MAX_CURSOR_BYTES ||
      !isAscii(raw.nextCursor)
    ) {
      throw new Error('invalidResponse')
    }
    nextCursor = raw.nextCursor
  }
  const items = raw.items.map(validateBlock)
  const page: BlocksPage = {
    id: expectedId,
    version: expectedVersion,
    items
  }
  if (nextCursor !== undefined) {
    page.nextCursor = nextCursor
  }
  if (utf8ByteLength(JSON.stringify(page)) > maxBytes) {
    throw new Error('budgetTooSmall')
  }
  return page
}

/**
 * Typed client adapter for the `nextBlocks` app-server action.
 * Validates request bounds before dispatch and fails closed on stale or
 * malformed responses without inspecting opaque cursors.
 */
export function blocksApi(call: NextCall) {
  return async function readBlocks(
    sessionId: string,
    id: string,
    version: number,
    options: BlocksRequestOptions = {}
  ): Promise<BlocksPage> {
    if (
      typeof sessionId !== 'string' ||
      sessionId.trim() !== sessionId ||
      sessionId.length === 0 ||
      utf8ByteLength(sessionId) > BLOCKS_MAX_ID_BYTES
    ) {
      throw new Error('invalidRequest')
    }
    if (
      typeof id !== 'string' ||
      id.trim() !== id ||
      id.length === 0 ||
      utf8ByteLength(id) > BLOCKS_MAX_ID_BYTES
    ) {
      throw new Error('invalidRequest')
    }
    if (!Number.isInteger(version) || version < 0 || version > MAX_U32) {
      throw new Error('invalidRequest')
    }

    const limit = options.limit ?? BLOCKS_DEFAULT_LIMIT
    if (!Number.isInteger(limit) || limit < 1 || limit > BLOCKS_MAX_LIMIT) {
      throw new Error('invalidRequest')
    }
    const bytes = options.bytes ?? BLOCKS_DEFAULT_BYTES
    if (!Number.isInteger(bytes) || bytes < BLOCKS_MIN_BYTES || bytes > BLOCKS_MAX_BYTES) {
      throw new Error('budgetTooSmall')
    }

    const payload: Record<string, unknown> = {
      sessionId,
      id,
      version,
      limit,
      bytes
    }
    if (options.cursor !== undefined) {
      if (
        typeof options.cursor !== 'string' ||
        options.cursor.length === 0 ||
        utf8ByteLength(options.cursor) > BLOCKS_MAX_CURSOR_BYTES ||
        !isAscii(options.cursor)
      ) {
        throw new Error('invalidRequest')
      }
      payload.cursor = options.cursor
    }

    const raw = await call<unknown>(BLOCKS_ACTION, payload)
    return validatePage(raw, id, version, limit, bytes)
  }
}
