import {
  JSONRPC_ERROR_CODES,
  METHOD_DOC_CLOSE,
  METHOD_DOC_EDIT,
  METHOD_DOC_OPEN,
  METHOD_DOC_READ
} from '@lody/shared/app-server-wire'
import type {
  CanonicalDocBinding,
  CanonicalDocChange,
  CanonicalDocCloseParams,
  CanonicalDocEditParams,
  CanonicalDocEditResult,
  CanonicalDocEditState,
  CanonicalDocErrorCode,
  CanonicalDocOpenParams,
  CanonicalDocOpenResult,
  CanonicalDocReadParams,
  CanonicalDocReadResult,
  CanonicalDocRow,
  CanonicalDocRpcErrorOptions,
  CanonicalDocTodo,
  CanonicalDocTransport
} from '@lody/components/providers/canonical-doc-registry'
import {
  BridgePortClosedError,
  BridgeRpcClientError,
  type AppServerBridgeClient
} from './app-server-bridge-client'

// Keep runtime values local because @lody/components/package.json uses .{ts,tsx}
// brace globs that Node ESM cannot resolve during direct strip-types tests.
const DOC_CMD_MAX_ID_BYTES = 256
const DOC_MAX_READ_LIMIT = 40
const DOC_MAX_OPERATION_IDS = 16
const DOC_MAX_TEXT_BYTES = 64 * 1024

export class CanonicalDocRpcError extends Error {
  readonly code: CanonicalDocErrorCode
  readonly rpcCode: number | undefined
  readonly retryable: boolean

  constructor(
    code: CanonicalDocErrorCode,
    message?: string,
    options?: CanonicalDocRpcErrorOptions
  ) {
    super(message ?? code, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'CanonicalDocRpcError'
    this.code = code
    this.rpcCode = options?.rpcCode
    this.retryable = options?.retryable ?? (code === 'busy' || code === 'catchingUp')
  }
}

const textEncoder = new TextEncoder()
// Matches Rust char::is_control for ASCII and Latin-1 control ranges.
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

const CANONICAL_ERROR_CODES: ReadonlySet<CanonicalDocErrorCode> = new Set([
  'unauthorized',
  'unconfirmed',
  'invalidRequest',
  'unsupported',
  'budgetTooSmall',
  'busy',
  'catchingUp',
  'stale',
  'closed',
  'gap',
  'cancelled',
  'notFound'
])

const DOC_BINDINGS: ReadonlySet<CanonicalDocBinding> = new Set(['dailyOutline'])
const DOC_TODOS: ReadonlySet<CanonicalDocTodo> = new Set(['todo', 'done', 'none'])
const DOC_EDIT_STATES: ReadonlySet<CanonicalDocEditState> = new Set([
  'saved',
  'conflict',
  'unknown'
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength
}

function invalidRequest(message: string): CanonicalDocRpcError {
  return new CanonicalDocRpcError('invalidRequest', message, {
    rpcCode: JSONRPC_ERROR_CODES.INVALID_PARAMS,
    retryable: false
  })
}

function unconfirmedReply(message: string): CanonicalDocRpcError {
  return new CanonicalDocRpcError('unconfirmed', message, {
    rpcCode: JSONRPC_ERROR_CODES.UNAVAILABLE,
    retryable: false
  })
}

function assertValidId(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.trim() !== value ||
    utf8ByteLength(value) > DOC_CMD_MAX_ID_BYTES ||
    CONTROL_CHAR_RE.test(value)
  ) {
    throw invalidRequest(`Invalid ${field}`)
  }
  return value
}

function assertOptionalId(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  return assertValidId(value, field)
}

function assertIsoDate(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) {
    throw invalidRequest(`Invalid ${field}`)
  }
  return value
}

function assertDocText(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    utf8ByteLength(value) > DOC_MAX_TEXT_BYTES ||
    value.includes('\0')
  ) {
    throw invalidRequest(`Invalid ${field}`)
  }
  return value
}

function assertNonNegativeSafeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidRequest(`Invalid ${field}`)
  }
  return value
}

function assertEnum<T extends string>(value: unknown, allowed: ReadonlySet<T>, field: string): T {
  if (typeof value !== 'string' || !allowed.has(value as T)) {
    throw invalidRequest(`Invalid ${field}`)
  }
  return value as T
}

function validateChange(change: unknown): Record<string, unknown> {
  if (!isPlainRecord(change)) {
    throw invalidRequest('Invalid change')
  }
  switch (change.kind) {
    case 'append':
      return {
        kind: 'append',
        text: assertDocText(change.text, 'change.text')
      }
    case 'replace': {
      const anchor = assertValidId(change.anchor, 'change.anchor')
      const start = assertNonNegativeSafeInt(change.start, 'change.start')
      const end = assertNonNegativeSafeInt(change.end, 'change.end')
      if (start > end) {
        throw invalidRequest('Invalid change range')
      }
      const text = assertDocText(change.text, 'change.text')
      return { kind: 'replace', anchor, start, end, text }
    }
    case 'setTodo':
      return {
        kind: 'setTodo',
        anchor: assertValidId(change.anchor, 'change.anchor'),
        state: assertEnum(change.state, DOC_TODOS, 'change.state')
      }
    default:
      throw invalidRequest('Invalid change.kind')
  }
}

function assertReplyObject(raw: unknown, method: string): Record<string, unknown> {
  if (!isPlainRecord(raw)) {
    throw unconfirmedReply(`Malformed response for '${method}'`)
  }
  return raw
}

function requireReplyString(obj: Record<string, unknown>, field: string, method: string): string {
  const value = obj[field]
  if (typeof value !== 'string' || value.length === 0 || CONTROL_CHAR_RE.test(value)) {
    throw unconfirmedReply(`Invalid '${field}' in response for '${method}'`)
  }
  return value
}

function nullableReplyString(
  obj: Record<string, unknown>,
  field: string,
  method: string
): string | null {
  const value = obj[field]
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.length === 0 || CONTROL_CHAR_RE.test(value)) {
    throw unconfirmedReply(`Invalid '${field}' in response for '${method}'`)
  }
  return value
}

function requireReplyBoolean(obj: Record<string, unknown>, field: string, method: string): boolean {
  const value = obj[field]
  if (typeof value !== 'boolean') {
    throw unconfirmedReply(`Invalid '${field}' in response for '${method}'`)
  }
  return value
}

function requireReplyNonNegInt(
  obj: Record<string, unknown>,
  field: string,
  method: string
): number {
  const value = obj[field]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw unconfirmedReply(`Invalid '${field}' in response for '${method}'`)
  }
  return value
}

function requireReplyEnum<T extends string>(
  obj: Record<string, unknown>,
  field: string,
  allowed: ReadonlySet<T>,
  method: string
): T {
  const value = obj[field]
  if (typeof value !== 'string' || !allowed.has(value as T)) {
    throw unconfirmedReply(`Invalid '${field}' in response for '${method}'`)
  }
  return value as T
}

function parseDocRow(raw: unknown, method: string): CanonicalDocRow {
  if (!isPlainRecord(raw)) {
    throw unconfirmedReply(`Invalid row in response for '${method}'`)
  }
  const text = raw.text
  if (typeof text !== 'string') {
    throw unconfirmedReply(`Invalid 'text' in row for '${method}'`)
  }
  let todo: CanonicalDocTodo | null = null
  if (raw.todo !== undefined && raw.todo !== null) {
    todo = requireReplyEnum(raw, 'todo', DOC_TODOS, method)
  }
  return {
    anchor: requireReplyString(raw, 'anchor', method),
    editable: requireReplyBoolean(raw, 'editable', method),
    depth: requireReplyNonNegInt(raw, 'depth', method),
    text,
    truncated: requireReplyBoolean(raw, 'truncated', method),
    todo,
    collapsed: requireReplyBoolean(raw, 'collapsed', method),
    hasChildren: requireReplyBoolean(raw, 'hasChildren', method)
  }
}

function parseReadResult(reply: Record<string, unknown>): CanonicalDocReadResult {
  const rawItems = reply.items
  if (!Array.isArray(rawItems)) {
    throw unconfirmedReply(`Invalid 'items' in response for '${METHOD_DOC_READ}'`)
  }
  const items: CanonicalDocRow[] = rawItems.map((row) => parseDocRow(row, METHOD_DOC_READ))

  const rawApplied = reply.appliedOperationIds
  let appliedOperationIds: string[] = []
  if (rawApplied !== undefined) {
    if (!Array.isArray(rawApplied)) {
      throw unconfirmedReply(`Invalid 'appliedOperationIds' in response for '${METHOD_DOC_READ}'`)
    }
    appliedOperationIds = rawApplied.map((id) => {
      if (typeof id !== 'string' || id.length === 0 || CONTROL_CHAR_RE.test(id)) {
        throw unconfirmedReply(
          `Invalid 'appliedOperationIds' entry in response for '${METHOD_DOC_READ}'`
        )
      }
      return id
    })
  }

  return {
    version: requireReplyString(reply, 'version', METHOD_DOC_READ),
    items,
    writable: requireReplyBoolean(reply, 'writable', METHOD_DOC_READ),
    appliedOperationIds,
    registered: requireReplyBoolean(reply, 'registered', METHOD_DOC_READ),
    next: nullableReplyString(reply, 'next', METHOD_DOC_READ),
    operationId: nullableReplyString(reply, 'operationId', METHOD_DOC_READ)
  }
}

function mapRpcCodeToDocCode(rpcCode: number): CanonicalDocErrorCode {
  switch (rpcCode) {
    case JSONRPC_ERROR_CODES.BUSY:
      return 'busy'
    case JSONRPC_ERROR_CODES.FORBIDDEN:
    case JSONRPC_ERROR_CODES.UNAUTHORIZED:
      return 'unauthorized'
    case JSONRPC_ERROR_CODES.TIMEOUT:
      return 'unconfirmed'
    case JSONRPC_ERROR_CODES.UNAVAILABLE:
      return 'unsupported'
    case JSONRPC_ERROR_CODES.CONFLICT:
      return 'stale'
    case JSONRPC_ERROR_CODES.PAYLOAD_TOO_LARGE:
      return 'budgetTooSmall'
    case JSONRPC_ERROR_CODES.NOT_FOUND:
      return 'notFound'
    case JSONRPC_ERROR_CODES.CANCELLED:
      return 'cancelled'
    case JSONRPC_ERROR_CODES.METHOD_NOT_FOUND:
      return 'unsupported'
    case JSONRPC_ERROR_CODES.INVALID_PARAMS:
    case JSONRPC_ERROR_CODES.INVALID_REQUEST:
      return 'invalidRequest'
    default:
      return 'unconfirmed'
  }
}

function toDocRpcError(reason: unknown): CanonicalDocRpcError {
  if (reason instanceof CanonicalDocRpcError) {
    return reason
  }
  if (reason instanceof BridgePortClosedError) {
    return new CanonicalDocRpcError('closed', reason.message, {
      retryable: false,
      cause: reason
    })
  }
  const rpcRecord =
    reason instanceof BridgeRpcClientError
      ? { code: reason.code, message: reason.message, data: reason.data }
      : isPlainRecord(reason) && typeof reason.code === 'number'
        ? { code: reason.code, message: reason.message, data: reason.data }
        : null
  if (rpcRecord !== null) {
    const rpcCode = rpcRecord.code
    const message =
      typeof rpcRecord.message === 'string' && rpcRecord.message.length > 0
        ? rpcRecord.message
        : String(rpcCode)
    const data = isPlainRecord(rpcRecord.data) ? rpcRecord.data : undefined
    const dataCode = data && typeof data.code === 'string' ? data.code : undefined
    const code =
      dataCode !== undefined && CANONICAL_ERROR_CODES.has(dataCode as CanonicalDocErrorCode)
        ? (dataCode as CanonicalDocErrorCode)
        : mapRpcCodeToDocCode(rpcCode)
    const retryable =
      data && typeof data.retryable === 'boolean'
        ? data.retryable
        : code === 'busy' || code === 'catchingUp'
    return new CanonicalDocRpcError(code, message, {
      rpcCode,
      retryable,
      cause: reason
    })
  }
  return new CanonicalDocRpcError(
    'unconfirmed',
    reason instanceof Error ? reason.message : String(reason),
    { retryable: false, cause: reason }
  )
}

export interface CreateCanonicalDocTransportOptions {
  readonly bridge: Pick<AppServerBridgeClient, 'request'>
  readonly isDisposed?: () => boolean
}

/**
 * Creates a strict renderer transport for the 4 canonical `doc/*` methods over
 * `AppServerBridgeClient`, routing `doc/close` strictly on the P0 control lane.
 */
export function createCanonicalDocTransport(
  options: CreateCanonicalDocTransportOptions
): CanonicalDocTransport {
  const { bridge, isDisposed } = options

  const assertOpen = (method: string): void => {
    if (isDisposed?.()) {
      throw new CanonicalDocRpcError('closed', `Canonical doc transport disposed (${method})`, {
        retryable: false
      })
    }
  }

  const call = async <TResult>(
    method: string,
    payload: Record<string, unknown>,
    control: boolean,
    parse: (raw: unknown) => TResult
  ): Promise<TResult> => {
    assertOpen(method)
    let raw: unknown
    try {
      raw = await bridge.request(method, payload, { control })
    } catch (reason) {
      assertOpen(method)
      throw toDocRpcError(reason)
    }
    assertOpen(method)
    return parse(raw)
  }

  return {
    open(params: CanonicalDocOpenParams): Promise<CanonicalDocOpenResult> {
      if (!isPlainRecord(params)) {
        return Promise.reject(invalidRequest('Invalid doc/open params'))
      }
      let payload: Record<string, unknown>
      try {
        payload = {
          workspaceId: assertValidId(params.workspaceId, 'workspaceId'),
          binding: assertEnum(params.binding, DOC_BINDINGS, 'binding'),
          date: assertIsoDate(params.date, 'date')
        }
      } catch (err) {
        return Promise.reject(toDocRpcError(err))
      }
      return call(METHOD_DOC_OPEN, payload, false, (raw) => {
        const reply = assertReplyObject(raw, METHOD_DOC_OPEN)
        return {
          handle: requireReplyString(reply, 'handle', METHOD_DOC_OPEN)
        }
      })
    },

    read(params: CanonicalDocReadParams): Promise<CanonicalDocReadResult> {
      if (!isPlainRecord(params)) {
        return Promise.reject(invalidRequest('Invalid doc/read params'))
      }
      let payload: Record<string, unknown>
      try {
        const workspaceId = assertValidId(params.workspaceId, 'workspaceId')
        const handle = assertValidId(params.handle, 'handle')
        const after = assertOptionalId(params.after, 'after')
        const anchor = assertOptionalId(params.anchor, 'anchor')
        const version = assertOptionalId(params.version, 'version')
        if (after !== undefined && version === undefined) {
          throw invalidRequest('doc/read after requires version')
        }
        if (after !== undefined && anchor !== undefined) {
          throw invalidRequest('doc/read cannot combine after and anchor')
        }
        let limit: number | undefined
        if (params.limit !== undefined) {
          if (
            typeof params.limit !== 'number' ||
            !Number.isSafeInteger(params.limit) ||
            params.limit < 1 ||
            params.limit > DOC_MAX_READ_LIMIT
          ) {
            throw invalidRequest('Invalid limit')
          }
          limit = params.limit
        }
        let operationIds: string[] | undefined
        if (params.operationIds !== undefined) {
          if (
            !Array.isArray(params.operationIds) ||
            params.operationIds.length > DOC_MAX_OPERATION_IDS
          ) {
            throw invalidRequest('Invalid operationIds')
          }
          operationIds = params.operationIds.map((opId, idx) =>
            assertValidId(opId, `operationIds[${idx}]`)
          )
        }
        payload = {
          workspaceId,
          handle,
          ...(after !== undefined ? { after } : {}),
          ...(anchor !== undefined ? { anchor } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(version !== undefined ? { version } : {}),
          ...(operationIds !== undefined && operationIds.length > 0 ? { operationIds } : {})
        }
      } catch (err) {
        return Promise.reject(toDocRpcError(err))
      }
      return call(METHOD_DOC_READ, payload, false, (raw) =>
        parseReadResult(assertReplyObject(raw, METHOD_DOC_READ))
      )
    },

    edit(params: CanonicalDocEditParams): Promise<CanonicalDocEditResult> {
      if (!isPlainRecord(params)) {
        return Promise.reject(invalidRequest('Invalid doc/edit params'))
      }
      let payload: Record<string, unknown>
      try {
        payload = {
          workspaceId: assertValidId(params.workspaceId, 'workspaceId'),
          handle: assertValidId(params.handle, 'handle'),
          version: assertValidId(params.version, 'version'),
          operationId: assertValidId(params.operationId, 'operationId'),
          change: validateChange(params.change as CanonicalDocChange)
        }
      } catch (err) {
        return Promise.reject(toDocRpcError(err))
      }
      return call(METHOD_DOC_EDIT, payload, false, (raw) => {
        const reply = assertReplyObject(raw, METHOD_DOC_EDIT)
        return {
          operationId: requireReplyString(reply, 'operationId', METHOD_DOC_EDIT),
          state: requireReplyEnum(reply, 'state', DOC_EDIT_STATES, METHOD_DOC_EDIT),
          anchor: nullableReplyString(reply, 'anchor', METHOD_DOC_EDIT)
        }
      })
    },

    close(params: CanonicalDocCloseParams): Promise<void> {
      if (!isPlainRecord(params)) {
        return Promise.reject(invalidRequest('Invalid doc/close params'))
      }
      let payload: Record<string, unknown>
      try {
        payload = {
          workspaceId: assertValidId(params.workspaceId, 'workspaceId'),
          handle: assertValidId(params.handle, 'handle')
        }
      } catch (err) {
        return Promise.reject(toDocRpcError(err))
      }
      return call(METHOD_DOC_CLOSE, payload, true, (raw) => {
        if (raw !== null && raw !== undefined) {
          throw unconfirmedReply(`Malformed response for '${METHOD_DOC_CLOSE}'`)
        }
      })
    }
  }
}
