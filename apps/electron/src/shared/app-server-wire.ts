/**
 * Pure TypeScript 18-byte big-endian hybrid wire frame codec, streaming
 * reassembler, and MessagePort bridge protocol shared across Electron Main,
 * utilityProcess (`app-server-bridge`), Preload, and Renderer.
 *
 * Matches `apps/cli-rs/crates/lody-app-protocol/src/{frame,handshake,jsonrpc}.rs`
 * byte-for-byte with zero Node-specific dependencies.
 */

export const WIRE_FRAME_HEADER_BYTES = 18 as const
export const MAX_WIRE_FRAME_PAYLOAD_BYTES = 64 * 1024
export const MAX_WIRE_FRAME_HEADER_BYTES = 16 * 1024
export const MAX_REASSEMBLED_MESSAGE_BYTES = 16 * 1024 * 1024
export const OUTBOUND_BYTE_BUDGET_BYTES = 16 * 1024 * 1024
export const OUTBOUND_MESSAGE_BUDGET = 4096
export const CAS_BYPASS_THRESHOLD_BYTES = 1024 * 1024
export const MAX_ACTIVE_REASSEMBLY_STREAMS = 256

export const WIRE_FLAG_FIN = 0x01
export const WIRE_FLAG_CONTINUATION = 0x02
export const WIRE_FLAG_CREDIT_ACK = 0x04
export const WIRE_FLAG_COMPRESSED = 0x08
export const WIRE_FLAG_CAS_REF = 0x10
export const WIRE_FLAGS_KNOWN_MASK =
  WIRE_FLAG_FIN |
  WIRE_FLAG_CONTINUATION |
  WIRE_FLAG_CREDIT_ACK |
  WIRE_FLAG_COMPRESSED |
  WIRE_FLAG_CAS_REF

export type WireFrameKind =
  | 'rpc_json'
  | 'doc_open_snapshot'
  | 'doc_local_update'
  | 'doc_remote_update'
  | 'encrypted_attachment_chunk'
  | 'ack'
  | 'ping'
  | 'pong'
  | 'close'

export const WIRE_FRAME_KIND_TAGS: Record<WireFrameKind, number> = {
  rpc_json: 1,
  doc_open_snapshot: 2,
  doc_local_update: 3,
  doc_remote_update: 4,
  encrypted_attachment_chunk: 5,
  ack: 6,
  ping: 7,
  pong: 8,
  close: 9
}

export const WIRE_TAG_TO_FRAME_KIND: Record<number, WireFrameKind> = {
  1: 'rpc_json',
  2: 'doc_open_snapshot',
  3: 'doc_local_update',
  4: 'doc_remote_update',
  5: 'encrypted_attachment_chunk',
  6: 'ack',
  7: 'ping',
  8: 'pong',
  9: 'close'
}

export type WirePriority = 'p0' | 'p1' | 'p2'

export interface CasBlobRef {
  path: string
  sha256: string
  byteLength: number
}

export interface HybridFrameHeader {
  correlationId?: string
  streamKey?: string
  workspaceId?: string
  partIndex?: number
  totalBytes?: number
  chunkIndex?: number
  priority?: WirePriority
  creditBytes?: number
  casRef?: CasBlobRef
  compression?: string
  closeReason?: string
}

export interface WireFrame {
  kind: WireFrameKind
  flags: number
  seqId: number
  ackId: number
  streamId: number
  header?: HybridFrameHeader
  payload: Uint8Array
}

export interface ReassembledWireMessage {
  kind: WireFrameKind
  flags: number
  seqId: number
  ackId: number
  streamId: number
  header?: HybridFrameHeader
  payload: Uint8Array
}

export interface DecodedWireFramePrefix {
  frame: WireFrame
  consumed: number
}

export const APP_PROTOCOL_NAME = 'lody-app-protocol' as const
export const APP_PROTOCOL_VERSION = 1 as const
export const METHOD_INITIALIZE = 'initialize' as const
export const METHOD_INITIALIZED = 'initialized' as const
export const METHOD_INITIALIZED_LEGACY = 'notifications/initialized' as const

export const METHOD_PROFILE_SWITCH = 'profile/switch' as const
export const METHOD_DAEMON_START = 'daemon/start' as const
export const METHOD_DAEMON_STOP = 'daemon/stop' as const
export const METHOD_DAEMON_STATUS = 'daemon/status' as const
export const METHOD_UI_MINT_TOKEN = 'ui/mint-token' as const
export const METHOD_RUNNER_MINT_TOKEN = 'runner/mint-token' as const

export const METHOD_CLIENT_EXECUTE = 'client/execute' as const
export const METHOD_CLIENT_SUBSCRIBE_EVENTS = 'client/subscribe-events' as const
export const METHOD_CLIENT_UNSUBSCRIBE_EVENTS = 'client/unsubscribe-events' as const
export const METHOD_CLIENT_EVENT = 'client/event' as const
export const METHOD_DOC_BRIDGE_OPEN = 'doc-bridge/open' as const
export const METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE = 'doc-bridge/apply-local-update' as const
export const METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES = 'doc-bridge/subscribe-updates' as const
export const METHOD_DOC_BRIDGE_CLOSE = 'doc-bridge/close' as const

export type ClientRole = 'desktop_host' | 'ui_client' | 'agent_runner'

export interface RunnerInvocationScope {
  workspaceId: string
  sessionId: string
  turnId?: string
}

export interface InitializeParams {
  protocolVersion: number
  role: ClientRole
  token: string
  clientInstanceId: string
  invocationToken?: string
  capabilities?: string[]
  clientName?: string
  clientVersion?: string
  resumeConnectionId?: string
  lastAckId?: number
}

export interface InitializeResult {
  protocolVersion: number
  serverName: string
  serverVersion: string
  role: ClientRole
  connectionEpoch: number
  assignedConnectionId: string
  capabilities: string[]
  boundScope?: RunnerInvocationScope
  resumed?: boolean
  replayedFrames?: number
}

export interface InitializedNotification {
  protocolVersion?: number
  role?: ClientRole
}

export const JSONRPC_VERSION = '2.0' as const

export const JSONRPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  NOT_INITIALIZED: -32000,
  BUSY: -32001,
  FORBIDDEN: -32002,
  TIMEOUT: -32003,
  CONFLICT: -32004,
  UNAVAILABLE: -32005,
  UNAUTHORIZED: -32006
} as const

export type RequestId = number | string

export interface JsonRpcRequest<P = unknown> {
  jsonrpc: typeof JSONRPC_VERSION
  id: RequestId
  method: string
  params?: P
}

export interface JsonRpcNotification<P = unknown> {
  jsonrpc: typeof JSONRPC_VERSION
  method: string
  params?: P
}

export interface JsonRpcError {
  code: number
  message: string
  data?: unknown
}

export interface JsonRpcResponse<R = unknown> {
  jsonrpc: typeof JSONRPC_VERSION
  id: RequestId
  result?: R
  error?: JsonRpcError
}

export type JsonRpcFrame = JsonRpcRequest | JsonRpcResponse | JsonRpcNotification

export const APP_SERVER_PORT_WINDOW_BYTES = 1024 * 1024
export const APP_SERVER_PORT_REPLENISH_THRESHOLD = 256 * 1024
export const APP_SERVER_PORT_MAX_CHUNK_BYTES = 64 * 1024

export const APP_SERVER_BRIDGE_ACQUIRE_CHANNEL = 'lody:acquire-bridge-port' as const
export const APP_SERVER_BRIDGE_PORT_CHANNEL = 'lody:bridge-port' as const

export type BridgeBinaryOutboundKind = 'doc_local_update' | 'encrypted_attachment_chunk'
export type BridgeBinaryInboundKind =
  | 'doc_open_snapshot'
  | 'doc_remote_update'
  | 'encrypted_attachment_chunk'

export interface AppServerWindowScope {
  accountId: string
  workspaceIds: readonly string[]
  accountEpoch: number
  workspaceEpoch: number
}

export type AppServerPortClientMessage =
  | {
      type: 'rpc-request'
      id: RequestId
      method: string
      params?: unknown
    }
  | {
      type: 'rpc-notification'
      method: string
      params?: unknown
    }
  | {
      type: 'binary'
      kind: BridgeBinaryOutboundKind
      header?: HybridFrameHeader
      payload: Uint8Array
      streamId?: number
    }
  | {
      type: 'credit'
      bytes: number
    }

export type AppServerPortServerMessage =
  | {
      type: 'ready'
      connectionEpoch: number
      accountEpoch: number
      workspaceEpoch: number
    }
  | {
      type: 'rpc-response'
      id: RequestId
      result?: unknown
      error?: JsonRpcError
    }
  | {
      type: 'rpc-notification'
      method: string
      params?: unknown
    }
  | {
      type: 'binary'
      kind: BridgeBinaryInboundKind
      header?: HybridFrameHeader
      payload: Uint8Array
      streamId: number
      seqId: number
    }
  | {
      type: 'credit'
      bytes: number
    }
  | {
      type: 'fence-updated'
      accountEpoch: number
      workspaceEpoch: number
      reason?: string
    }
  | {
      type: 'error'
      code: string
      message: string
    }

const wireTextEncoder = new TextEncoder()
const wireTextDecoder = new TextDecoder('utf-8', { fatal: true })

export function isControlWireFrameKind(kind: WireFrameKind): boolean {
  return kind === 'ack' || kind === 'ping' || kind === 'pong' || kind === 'close'
}

export function encodeWireText(text: string): Uint8Array {
  return wireTextEncoder.encode(text)
}

export function decodeWireText(bytes: Uint8Array): string {
  return wireTextDecoder.decode(bytes)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidCasBlobRef(value: unknown): value is CasBlobRef {
  if (!isPlainRecord(value)) return false
  return (
    typeof value.path === 'string' &&
    value.path.length > 0 &&
    typeof value.sha256 === 'string' &&
    value.sha256.length > 0 &&
    typeof value.byteLength === 'number' &&
    Number.isInteger(value.byteLength) &&
    value.byteLength >= 0
  )
}

function isHybridHeaderEmpty(header?: HybridFrameHeader): boolean {
  if (!header) return true
  return (
    header.correlationId === undefined &&
    header.streamKey === undefined &&
    header.workspaceId === undefined &&
    header.partIndex === undefined &&
    header.totalBytes === undefined &&
    header.chunkIndex === undefined &&
    header.priority === undefined &&
    header.creditBytes === undefined &&
    header.casRef === undefined &&
    header.compression === undefined &&
    header.closeReason === undefined
  )
}

function assertValidWireFlags(flags: number): void {
  if (
    !Number.isInteger(flags) ||
    flags < 0 ||
    flags > 0xff ||
    (flags & ~WIRE_FLAGS_KNOWN_MASK) !== 0
  ) {
    throw new Error(`unknown wire frame flags: 0x${flags.toString(16)}`)
  }
}

function assertCasRefInvariant(
  flags: number,
  header: HybridFrameHeader | undefined,
  payloadLen: number
): void {
  if ((flags & WIRE_FLAG_CAS_REF) !== 0) {
    if (!header?.casRef || !isValidCasBlobRef(header.casRef) || payloadLen !== 0) {
      throw new Error('WIRE_FLAG_CAS_REF requires valid header.casRef and empty inline payload')
    }
  }
}

export function createControlWireFrame(
  kind: Extract<WireFrameKind, 'ack' | 'ping' | 'pong' | 'close'>,
  ackId = 0,
  header?: HybridFrameHeader
): WireFrame {
  let flags = WIRE_FLAG_FIN
  if (kind === 'ack' || ackId > 0) {
    flags |= WIRE_FLAG_CREDIT_ACK
  }
  return {
    kind,
    flags,
    seqId: 0,
    ackId,
    streamId: 0,
    header,
    payload: new Uint8Array(0)
  }
}

export function encodeWireFrame(frame: WireFrame): Uint8Array {
  const kindTag = WIRE_FRAME_KIND_TAGS[frame.kind]
  if (kindTag === undefined) {
    throw new Error(`unknown wire frame kind: ${String(frame.kind)}`)
  }
  assertValidWireFlags(frame.flags)
  if (
    isControlWireFrameKind(frame.kind) &&
    ((frame.flags & WIRE_FLAG_CONTINUATION) !== 0 || (frame.flags & WIRE_FLAG_FIN) === 0)
  ) {
    throw new Error('control frames must set FIN and must not set CONTINUATION')
  }
  assertCasRefInvariant(frame.flags, frame.header, frame.payload.byteLength)
  if (frame.payload.byteLength > MAX_WIRE_FRAME_PAYLOAD_BYTES) {
    throw new Error(
      `wire frame payload ${frame.payload.byteLength} exceeds 64 KiB ceiling (${MAX_WIRE_FRAME_PAYLOAD_BYTES})`
    )
  }
  if (!Number.isInteger(frame.seqId) || frame.seqId < 0 || frame.seqId > 0xffffffff) {
    throw new Error(`invalid seqId: ${frame.seqId}`)
  }
  if (!Number.isInteger(frame.ackId) || frame.ackId < 0 || frame.ackId > 0xffffffff) {
    throw new Error(`invalid ackId: ${frame.ackId}`)
  }
  if (!Number.isInteger(frame.streamId) || frame.streamId < 0 || frame.streamId > 0xffff) {
    throw new Error(`invalid streamId: ${frame.streamId}`)
  }

  const headerBytes = isHybridHeaderEmpty(frame.header)
    ? new Uint8Array(0)
    : wireTextEncoder.encode(JSON.stringify(frame.header))
  if (headerBytes.byteLength > MAX_WIRE_FRAME_HEADER_BYTES) {
    throw new Error(
      `wire frame header ${headerBytes.byteLength} exceeds ceiling (${MAX_WIRE_FRAME_HEADER_BYTES})`
    )
  }

  const totalBytes = WIRE_FRAME_HEADER_BYTES + headerBytes.byteLength + frame.payload.byteLength
  const out = new Uint8Array(totalBytes)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  view.setUint8(0, kindTag)
  view.setUint8(1, frame.flags & 0xff)
  view.setUint32(2, frame.seqId >>> 0, false)
  view.setUint32(6, frame.ackId >>> 0, false)
  view.setUint16(10, frame.streamId & 0xffff, false)
  view.setUint16(12, headerBytes.byteLength & 0xffff, false)
  view.setUint32(14, frame.payload.byteLength >>> 0, false)
  out.set(headerBytes, WIRE_FRAME_HEADER_BYTES)
  out.set(frame.payload, WIRE_FRAME_HEADER_BYTES + headerBytes.byteLength)
  return out
}

export function tryDecodeWireFramePrefix(raw: Uint8Array): DecodedWireFramePrefix | null {
  if (raw.byteLength < WIRE_FRAME_HEADER_BYTES) {
    return null
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  const kindTag = view.getUint8(0)
  const kind = WIRE_TAG_TO_FRAME_KIND[kindTag]
  if (!kind) {
    throw new Error(`unknown wire frame kind tag: ${kindTag}`)
  }
  const flags = view.getUint8(1)
  if ((flags & ~WIRE_FLAGS_KNOWN_MASK) !== 0) {
    throw new Error(`unknown wire frame flags: 0x${flags.toString(16)}`)
  }
  if (
    isControlWireFrameKind(kind) &&
    ((flags & WIRE_FLAG_CONTINUATION) !== 0 || (flags & WIRE_FLAG_FIN) === 0)
  ) {
    throw new Error('control frame cannot be fragmented')
  }

  const seqId = view.getUint32(2, false)
  const ackId = view.getUint32(6, false)
  const streamId = view.getUint16(10, false)
  const headerLen = view.getUint16(12, false)
  const payloadLen = view.getUint32(14, false)

  if (headerLen > MAX_WIRE_FRAME_HEADER_BYTES) {
    throw new Error(
      `wire frame header_len ${headerLen} exceeds limit ${MAX_WIRE_FRAME_HEADER_BYTES}`
    )
  }
  if (payloadLen > MAX_WIRE_FRAME_PAYLOAD_BYTES) {
    throw new Error(
      `wire frame payload_len ${payloadLen} exceeds 64 KiB limit ${MAX_WIRE_FRAME_PAYLOAD_BYTES}`
    )
  }

  const totalLen = WIRE_FRAME_HEADER_BYTES + headerLen + payloadLen
  if (raw.byteLength < totalLen) {
    return null
  }

  let header: HybridFrameHeader | undefined
  if (headerLen > 0) {
    const hdrSlice = raw.subarray(WIRE_FRAME_HEADER_BYTES, WIRE_FRAME_HEADER_BYTES + headerLen)
    const hdrJson = wireTextDecoder.decode(hdrSlice)
    const parsed: unknown = JSON.parse(hdrJson)
    if (!isPlainRecord(parsed)) {
      throw new Error('wire frame JSON header must be an object')
    }
    header = parsed as HybridFrameHeader
  }

  const payloadStart = WIRE_FRAME_HEADER_BYTES + headerLen
  const payload = raw.slice(payloadStart, payloadStart + payloadLen)
  assertCasRefInvariant(flags, header, payload.byteLength)

  return {
    frame: { kind, flags, seqId, ackId, streamId, header, payload },
    consumed: totalLen
  }
}

export function decodeWireFrame(raw: Uint8Array): WireFrame {
  const decoded = tryDecodeWireFramePrefix(raw)
  if (!decoded) {
    throw new Error(`wire frame truncated: got ${raw.byteLength} bytes`)
  }
  if (decoded.consumed !== raw.byteLength) {
    throw new Error(
      `wire frame trailing bytes: consumed ${decoded.consumed} of ${raw.byteLength} bytes`
    )
  }
  return decoded.frame
}

export function splitIntoWireChunks(opts: {
  kind: WireFrameKind
  baseFlags?: number
  streamId: number
  ackId: number
  header?: HybridFrameHeader
  payload: Uint8Array
  nextSeq: () => number
}): WireFrame[] {
  const baseFlags = opts.baseFlags ?? 0
  assertValidWireFlags(baseFlags)
  if (opts.payload.byteLength > MAX_REASSEMBLED_MESSAGE_BYTES) {
    throw new Error(
      `logical payload ${opts.payload.byteLength} exceeds max message size (${MAX_REASSEMBLED_MESSAGE_BYTES})`
    )
  }
  if (isControlWireFrameKind(opts.kind) && opts.payload.byteLength > MAX_WIRE_FRAME_PAYLOAD_BYTES) {
    throw new Error('control frame cannot exceed single-frame limit')
  }

  const cleanBase = baseFlags & ~(WIRE_FLAG_FIN | WIRE_FLAG_CONTINUATION)
  if (opts.payload.byteLength <= MAX_WIRE_FRAME_PAYLOAD_BYTES) {
    const seqId = isControlWireFrameKind(opts.kind) ? 0 : opts.nextSeq()
    return [
      {
        kind: opts.kind,
        flags: cleanBase | WIRE_FLAG_FIN,
        seqId,
        ackId: opts.ackId,
        streamId: opts.streamId,
        header: opts.header,
        payload: opts.payload
      }
    ]
  }

  if (opts.streamId === 0) {
    throw new Error('multi-chunk wire message requires non-zero streamId')
  }

  const totalChunks = Math.ceil(opts.payload.byteLength / MAX_WIRE_FRAME_PAYLOAD_BYTES)
  const frames: WireFrame[] = []
  for (let idx = 0; idx < totalChunks; idx += 1) {
    const start = idx * MAX_WIRE_FRAME_PAYLOAD_BYTES
    const end = Math.min(start + MAX_WIRE_FRAME_PAYLOAD_BYTES, opts.payload.byteLength)
    let flags = cleanBase
    if (idx > 0) {
      flags |= WIRE_FLAG_CONTINUATION
    }
    if (idx + 1 === totalChunks) {
      flags |= WIRE_FLAG_FIN
    }
    frames.push({
      kind: opts.kind,
      flags,
      seqId: opts.nextSeq(),
      ackId: opts.ackId,
      streamId: opts.streamId,
      header: idx === 0 ? opts.header : undefined,
      payload: opts.payload.subarray(start, end)
    })
  }
  return frames
}

interface PartialStreamAssembly {
  kind: WireFrameKind
  baseFlags: number
  firstSeqId: number
  header?: HybridFrameHeader
  chunks: Uint8Array[]
  totalLen: number
}

/**
 * Bounded per-connection reassembler merging `<= 64 KiB` multi-chunk streams
 * back into complete logical messages (`<= 16 MiB`, max 256 active streams).
 */
export class WireFrameReassembler {
  private readonly streams = new Map<number, PartialStreamAssembly>()
  private totalBufferedBytes = 0

  get bufferedBytes(): number {
    return this.totalBufferedBytes
  }

  get activeStreamCount(): number {
    return this.streams.size
  }

  reset(): void {
    this.streams.clear()
    this.totalBufferedBytes = 0
  }

  push(frame: WireFrame): ReassembledWireMessage | null {
    const isFin = (frame.flags & WIRE_FLAG_FIN) !== 0
    const isCont = (frame.flags & WIRE_FLAG_CONTINUATION) !== 0

    if (isControlWireFrameKind(frame.kind)) {
      if (!isFin || isCont) {
        throw new Error('control frame must be single-frame FIN without CONTINUATION')
      }
      return {
        kind: frame.kind,
        flags: frame.flags,
        seqId: frame.seqId,
        ackId: frame.ackId,
        streamId: frame.streamId,
        header: frame.header,
        payload: frame.payload
      }
    }

    if (isFin && !isCont) {
      if (frame.streamId !== 0 && this.streams.has(frame.streamId)) {
        throw new Error(
          `stream_id ${frame.streamId} received single-frame FIN while fragmented assembly is active`
        )
      }
      return {
        kind: frame.kind,
        flags: frame.flags,
        seqId: frame.seqId,
        ackId: frame.ackId,
        streamId: frame.streamId,
        header: frame.header,
        payload: frame.payload
      }
    }

    if (!isFin && !isCont) {
      if (frame.streamId === 0) {
        throw new Error('fragmented message start must use non-zero streamId')
      }
      if (this.streams.has(frame.streamId)) {
        throw new Error(`duplicate start frame for active streamId ${frame.streamId}`)
      }
      if (this.streams.size >= MAX_ACTIVE_REASSEMBLY_STREAMS) {
        throw new Error('exceeded maximum concurrent reassembly streams')
      }
      const nextTotal = this.totalBufferedBytes + frame.payload.byteLength
      if (nextTotal > MAX_REASSEMBLED_MESSAGE_BYTES) {
        throw new Error('reassembly buffer exceeds 16 MiB cap')
      }
      this.totalBufferedBytes = nextTotal
      this.streams.set(frame.streamId, {
        kind: frame.kind,
        baseFlags: frame.flags,
        firstSeqId: frame.seqId,
        header: frame.header,
        chunks: [frame.payload],
        totalLen: frame.payload.byteLength
      })
      return null
    }

    if (!isHybridHeaderEmpty(frame.header)) {
      throw new Error('continuation chunk must not carry a non-empty JSON header')
    }
    const entry = this.streams.get(frame.streamId)
    if (!entry) {
      throw new Error(`continuation chunk for unknown streamId ${frame.streamId}`)
    }
    if (entry.kind !== frame.kind) {
      throw new Error('continuation chunk WireFrameKind mismatch')
    }
    const newStreamLen = entry.totalLen + frame.payload.byteLength
    const nextTotal = this.totalBufferedBytes + frame.payload.byteLength
    if (newStreamLen > MAX_REASSEMBLED_MESSAGE_BYTES || nextTotal > MAX_REASSEMBLED_MESSAGE_BYTES) {
      throw new Error('reassembled message exceeds 16 MiB cap')
    }

    entry.chunks.push(frame.payload)
    entry.totalLen = newStreamLen
    this.totalBufferedBytes = nextTotal

    if (!isFin) {
      return null
    }

    this.streams.delete(frame.streamId)
    this.totalBufferedBytes -= entry.totalLen
    const merged = new Uint8Array(entry.totalLen)
    let offset = 0
    for (const chunk of entry.chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    return {
      kind: entry.kind,
      flags: entry.baseFlags | WIRE_FLAG_FIN,
      seqId: Math.max(frame.seqId, entry.firstSeqId),
      ackId: frame.ackId,
      streamId: frame.streamId,
      header: entry.header,
      payload: merged
    }
  }
}

/**
 * Incremental byte-stream decoder handling arbitrary TCP/UDS chunk splitting
 * and coalescing without O(N^2) copying.
 */
export class WireFrameStreamDecoder {
  private buffer = new Uint8Array(0)
  private readOffset = 0
  private writeOffset = 0

  get bufferedBytes(): number {
    return this.writeOffset - this.readOffset
  }

  reset(): void {
    this.buffer = new Uint8Array(0)
    this.readOffset = 0
    this.writeOffset = 0
  }

  pushChunk(chunk: Uint8Array): WireFrame[] {
    if (chunk.byteLength > 0) {
      this.append(chunk)
    }
    const frames: WireFrame[] = []
    while (this.writeOffset > this.readOffset) {
      const view = this.buffer.subarray(this.readOffset, this.writeOffset)
      const decoded = tryDecodeWireFramePrefix(view)
      if (!decoded) {
        break
      }
      this.readOffset += decoded.consumed
      frames.push(decoded.frame)
    }
    this.compactIfNeeded()
    return frames
  }

  private append(chunk: Uint8Array): void {
    const unread = this.writeOffset - this.readOffset
    if (this.buffer.byteLength - this.writeOffset >= chunk.byteLength) {
      this.buffer.set(chunk, this.writeOffset)
      this.writeOffset += chunk.byteLength
      return
    }
    if (this.buffer.byteLength - unread >= chunk.byteLength) {
      if (unread > 0) {
        this.buffer.copyWithin(0, this.readOffset, this.writeOffset)
      }
      this.readOffset = 0
      this.writeOffset = unread
      this.buffer.set(chunk, this.writeOffset)
      this.writeOffset += chunk.byteLength
      return
    }
    const required = unread + chunk.byteLength
    let nextCap = Math.max(256, this.buffer.byteLength * 2)
    while (nextCap < required) {
      nextCap *= 2
    }
    const next = new Uint8Array(nextCap)
    if (unread > 0) {
      next.set(this.buffer.subarray(this.readOffset, this.writeOffset), 0)
    }
    next.set(chunk, unread)
    this.buffer = next
    this.readOffset = 0
    this.writeOffset = required
  }

  private compactIfNeeded(): void {
    if (this.readOffset === this.writeOffset) {
      this.readOffset = 0
      this.writeOffset = 0
      return
    }
    if (this.readOffset >= 64 * 1024) {
      const unread = this.writeOffset - this.readOffset
      this.buffer.copyWithin(0, this.readOffset, this.writeOffset)
      this.readOffset = 0
      this.writeOffset = unread
    }
  }
}

export function isValidRequestId(value: unknown): value is RequestId {
  return (
    (typeof value === 'string' && value.length > 0) ||
    (typeof value === 'number' && Number.isInteger(value))
  )
}

function isValidHybridHeaderShape(value: unknown): value is HybridFrameHeader | undefined {
  if (value === undefined) return true
  if (!isPlainRecord(value)) return false
  if (value.correlationId !== undefined && typeof value.correlationId !== 'string') return false
  if (value.streamKey !== undefined && typeof value.streamKey !== 'string') return false
  if (value.workspaceId !== undefined && typeof value.workspaceId !== 'string') return false
  if (value.partIndex !== undefined && typeof value.partIndex !== 'number') return false
  if (value.totalBytes !== undefined && typeof value.totalBytes !== 'number') return false
  if (value.chunkIndex !== undefined && typeof value.chunkIndex !== 'number') return false
  if (
    value.priority !== undefined &&
    value.priority !== 'p0' &&
    value.priority !== 'p1' &&
    value.priority !== 'p2'
  ) {
    return false
  }
  if (value.creditBytes !== undefined && typeof value.creditBytes !== 'number') return false
  if (value.casRef !== undefined && !isValidCasBlobRef(value.casRef)) return false
  if (value.compression !== undefined && typeof value.compression !== 'string') return false
  if (value.closeReason !== undefined && typeof value.closeReason !== 'string') return false
  return true
}

function toUint8ArrayView(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) {
    return value
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  return null
}

/**
 * Validates an untrusted message arriving from a Renderer `MessagePortMain`.
 * Fails closed (`null`) on empty frames, unknown shapes, or invalid fields.
 */
export function parsePortClientMessage(raw: unknown): AppServerPortClientMessage | null {
  if (!isPlainRecord(raw) || typeof raw.type !== 'string') {
    return null
  }
  switch (raw.type) {
    case 'rpc-request': {
      if (
        !isValidRequestId(raw.id) ||
        typeof raw.method !== 'string' ||
        raw.method.trim().length === 0
      ) {
        return null
      }
      return {
        type: 'rpc-request',
        id: raw.id,
        method: raw.method,
        ...(raw.params !== undefined ? { params: raw.params } : {})
      }
    }
    case 'rpc-notification': {
      if (typeof raw.method !== 'string' || raw.method.trim().length === 0) {
        return null
      }
      return {
        type: 'rpc-notification',
        method: raw.method,
        ...(raw.params !== undefined ? { params: raw.params } : {})
      }
    }
    case 'binary': {
      if (raw.kind !== 'doc_local_update' && raw.kind !== 'encrypted_attachment_chunk') {
        return null
      }
      if (!isValidHybridHeaderShape(raw.header)) {
        return null
      }
      if (
        raw.streamId !== undefined &&
        (typeof raw.streamId !== 'number' ||
          !Number.isInteger(raw.streamId) ||
          raw.streamId < 0 ||
          raw.streamId > 0xffff)
      ) {
        return null
      }
      const payload = toUint8ArrayView(raw.payload)
      if (!payload || payload.byteLength > MAX_REASSEMBLED_MESSAGE_BYTES) {
        return null
      }
      return {
        type: 'binary',
        kind: raw.kind,
        ...(raw.header !== undefined ? { header: raw.header } : {}),
        payload,
        ...(raw.streamId !== undefined ? { streamId: raw.streamId } : {})
      }
    }
    case 'credit': {
      if (
        typeof raw.bytes !== 'number' ||
        !Number.isInteger(raw.bytes) ||
        raw.bytes <= 0 ||
        raw.bytes > APP_SERVER_PORT_WINDOW_BYTES * 4
      ) {
        return null
      }
      return {
        type: 'credit',
        bytes: raw.bytes
      }
    }
    default:
      return null
  }
}

export function parsePortServerMessage(raw: unknown): AppServerPortServerMessage | null {
  if (!isPlainRecord(raw) || typeof raw.type !== 'string') {
    return null
  }
  switch (raw.type) {
    case 'ready': {
      if (
        typeof raw.connectionEpoch !== 'number' ||
        typeof raw.accountEpoch !== 'number' ||
        typeof raw.workspaceEpoch !== 'number'
      ) {
        return null
      }
      return {
        type: 'ready',
        connectionEpoch: raw.connectionEpoch,
        accountEpoch: raw.accountEpoch,
        workspaceEpoch: raw.workspaceEpoch
      }
    }
    case 'rpc-response': {
      if (!isValidRequestId(raw.id)) {
        return null
      }
      if (raw.error !== undefined) {
        if (
          !isPlainRecord(raw.error) ||
          typeof raw.error.code !== 'number' ||
          typeof raw.error.message !== 'string'
        ) {
          return null
        }
      }
      return {
        type: 'rpc-response',
        id: raw.id,
        ...(raw.result !== undefined ? { result: raw.result } : {}),
        ...(raw.error !== undefined ? { error: raw.error as unknown as JsonRpcError } : {})
      }
    }
    case 'rpc-notification': {
      if (typeof raw.method !== 'string' || raw.method.length === 0) {
        return null
      }
      return {
        type: 'rpc-notification',
        method: raw.method,
        ...(raw.params !== undefined ? { params: raw.params } : {})
      }
    }
    case 'binary': {
      if (
        raw.kind !== 'doc_open_snapshot' &&
        raw.kind !== 'doc_remote_update' &&
        raw.kind !== 'encrypted_attachment_chunk'
      ) {
        return null
      }
      if (
        typeof raw.streamId !== 'number' ||
        typeof raw.seqId !== 'number' ||
        !isValidHybridHeaderShape(raw.header)
      ) {
        return null
      }
      const payload = toUint8ArrayView(raw.payload)
      if (!payload) {
        return null
      }
      return {
        type: 'binary',
        kind: raw.kind,
        ...(raw.header !== undefined ? { header: raw.header } : {}),
        payload,
        streamId: raw.streamId,
        seqId: raw.seqId
      }
    }
    case 'credit': {
      if (typeof raw.bytes !== 'number' || !Number.isInteger(raw.bytes) || raw.bytes <= 0) {
        return null
      }
      return { type: 'credit', bytes: raw.bytes }
    }
    case 'fence-updated': {
      if (typeof raw.accountEpoch !== 'number' || typeof raw.workspaceEpoch !== 'number') {
        return null
      }
      return {
        type: 'fence-updated',
        accountEpoch: raw.accountEpoch,
        workspaceEpoch: raw.workspaceEpoch,
        ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {})
      }
    }
    case 'error': {
      if (typeof raw.code !== 'string' || typeof raw.message !== 'string') {
        return null
      }
      return { type: 'error', code: raw.code, message: raw.message }
    }
    default:
      return null
  }
}

export function estimatePortServerMessageBytes(msg: AppServerPortServerMessage): number {
  switch (msg.type) {
    case 'binary':
      return msg.payload.byteLength
    case 'rpc-response':
      return 128 + (msg.result !== undefined ? 256 : 64)
    case 'rpc-notification':
      return 128
    case 'ready':
    case 'credit':
    case 'fence-updated':
    case 'error':
      return 64
  }
}
