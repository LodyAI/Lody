import net from 'node:net'
import { randomUUID } from 'node:crypto'
import { nodeProcessLive } from '@lody/shared/node/process'
import {
  APP_PROTOCOL_VERSION,
  APP_SERVER_PORT_MAX_CHUNK_BYTES,
  APP_SERVER_PORT_REPLENISH_THRESHOLD,
  APP_SERVER_PORT_WINDOW_BYTES,
  JSONRPC_VERSION,
  METHOD_CLIENT_EXECUTE,
  METHOD_CLIENT_SUBSCRIBE_EVENTS,
  METHOD_CLIENT_UNSUBSCRIBE_EVENTS,
  METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE,
  METHOD_DOC_BRIDGE_CLOSE,
  METHOD_DOC_BRIDGE_OPEN,
  METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES,
  METHOD_INITIALIZE,
  METHOD_INITIALIZED,
  WireFrameReassembler,
  WireFrameStreamDecoder,
  createControlWireFrame,
  decodeWireText,
  encodeWireFrame,
  encodeWireText,
  isValidRequestId,
  parsePortClientMessage,
  splitIntoWireChunks,
  type AppServerPortServerMessage,
  type AppServerWindowScope,
  type HybridFrameHeader,
  type InitializeParams,
  type InitializeResult,
  type InitializedNotification,
  type JsonRpcError,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type RequestId,
  type WireFrame
} from '../shared/app-server-wire'

export const BRIDGE_PARENT_WATCHDOG_INTERVAL_MS = 5_000

export interface BridgeMessagePort {
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown
  on(event: 'close', listener: () => void): unknown
  postMessage(message: AppServerPortServerMessage): void
  start(): void
  close(): void
}

export interface BridgeParentPort {
  on(
    event: 'message',
    listener: (event: { data: unknown; ports?: readonly BridgeMessagePort[] }) => void
  ): unknown
  postMessage(message: BridgeToMainMessage): void
}

export interface BridgeSocket {
  writableNeedDrain?: boolean
  write(chunk: Uint8Array): boolean
  pause(): void
  resume(): void
  end(): void
  destroy(error?: Error): void
  on(event: 'data', listener: (chunk: Uint8Array) => void): unknown
  on(event: 'close', listener: (hadError: boolean) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  once(event: 'connect', listener: () => void): unknown
  once(event: 'drain', listener: () => void): unknown
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown
}

export type MainToBridgeMessage =
  | {
      type: 'bridge:configure'
      endpoint: string
      uiToken: string
      clientInstanceId?: string
      accountEpoch: number
      workspaceEpoch: number
    }
  | {
      type: 'attach-window'
      windowId: number
      scope: AppServerWindowScope
    }
  | {
      type: 'detach-window'
      windowId: number
      reason?: string
    }
  | {
      type: 'update-window-scope'
      windowId: number
      scope: AppServerWindowScope
    }
  | {
      type: 'bridge:access-fence'
      accountEpoch: number
      workspaceEpoch: number
      reason?: string
    }
  | {
      type: 'bridge:shutdown'
    }

export type BridgeToMainMessage =
  | {
      type: 'bridge:ipc-ready'
    }
  | {
      type: 'bridge:ready'
      connectionEpoch: number
      assignedConnectionId: string
    }
  | {
      type: 'bridge:fatal'
      code: string
      message: string
    }
  | {
      type: 'bridge:disconnected'
      reason: string
    }

export class PortBackpressureController {
  private portOutboundCredit: number
  private ungrantedOutboundBytes = 0
  private waitingForDrain = false
  private closed = false
  private readonly windowBytes: number
  private readonly replenishThreshold: number

  constructor(
    windowBytes = APP_SERVER_PORT_WINDOW_BYTES,
    replenishThreshold = APP_SERVER_PORT_REPLENISH_THRESHOLD
  ) {
    this.windowBytes = windowBytes
    this.replenishThreshold = replenishThreshold
    this.portOutboundCredit = windowBytes
  }

  get outboundCredit(): number {
    return this.portOutboundCredit
  }

  get pendingOutboundCredit(): number {
    return this.ungrantedOutboundBytes
  }

  get isDrainPending(): boolean {
    return this.waitingForDrain
  }

  get isClosed(): boolean {
    return this.closed
  }

  isPortOutboundBlocked(): boolean {
    return !this.closed && this.portOutboundCredit <= 0
  }

  consumePortOutbound(bytes: number): boolean {
    if (this.closed) return false
    const delta = Math.max(0, bytes)
    this.portOutboundCredit -= delta
    return this.portOutboundCredit <= 0
  }

  addPortOutboundCredit(bytes: number): boolean {
    if (this.closed || bytes <= 0) return false
    this.portOutboundCredit = Math.min(this.windowBytes, this.portOutboundCredit + bytes)
    return this.portOutboundCredit > 0
  }

  recordSocketWrite(bytes: number, writeOk: boolean): number | null {
    if (this.closed) return null
    if (bytes > 0) {
      this.ungrantedOutboundBytes += bytes
    }
    if (!writeOk) {
      this.waitingForDrain = true
      return null
    }
    if (!this.waitingForDrain && this.ungrantedOutboundBytes >= this.replenishThreshold) {
      const granted = this.ungrantedOutboundBytes
      this.ungrantedOutboundBytes = 0
      return granted
    }
    return null
  }

  onSocketDrain(): number | null {
    if (this.closed) return null
    this.waitingForDrain = false
    if (this.ungrantedOutboundBytes <= 0) {
      return null
    }
    const granted = this.ungrantedOutboundBytes
    this.ungrantedOutboundBytes = 0
    return granted
  }

  close(): void {
    this.closed = true
    this.portOutboundCredit = 0
    this.ungrantedOutboundBytes = 0
    this.waitingForDrain = false
  }
}

const ALLOWED_UI_METHODS = new Set<string>([
  METHOD_CLIENT_EXECUTE,
  METHOD_CLIENT_SUBSCRIBE_EVENTS,
  METHOD_CLIENT_UNSUBSCRIBE_EVENTS,
  METHOD_DOC_BRIDGE_OPEN,
  METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE,
  METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES,
  METHOD_DOC_BRIDGE_CLOSE
])

const FORBIDDEN_E2EE_ACTIONS = [
  'kek',
  'private_key',
  'private-key',
  'secret',
  'custody',
  'credential',
  'unwrap',
  'wrap',
  'passkey',
  'sign'
]

const FORBIDDEN_EXTENDED_NAMESPACES = new Set([
  'e2ee_local_only',
  'custody',
  'host',
  'mcp',
  'runner',
  'daemon',
  'profile'
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function assertLocalPipeEndpoint(endpoint: string): void {
  const trimmed = endpoint.trim()
  if (trimmed.length === 0 || trimmed.includes('\0')) {
    throw new Error('Bridge endpoint must be a non-empty local UDS or Named Pipe path')
  }
  if (
    /^(?:https?|wss?|tcp):\/\//i.test(trimmed) ||
    /^(?:127\.0\.0\.1|localhost|\[::1\]):/i.test(trimmed)
  ) {
    throw new Error('Bridge refuses TCP/loopback URLs; local UDS or Named Pipe required')
  }
}

export function authorizeUiClientRpc(
  method: string,
  params: unknown,
  scope: AppServerWindowScope
): { ok: true; workspaceId?: string; docId?: string } | { ok: false; message: string } {
  const normalized = method.trim()
  if (!ALLOWED_UI_METHODS.has(normalized)) {
    return { ok: false, message: `UiClient is forbidden from invoking '${normalized}'` }
  }

  let workspaceId: string | undefined
  let docId: string | undefined

  if (normalized === METHOD_CLIENT_EXECUTE) {
    if (!isPlainObject(params) || !isPlainObject(params.command)) {
      return { ok: false, message: 'client/execute requires a command object' }
    }
    const cmd = params.command
    if (typeof cmd.domain !== 'string' || typeof cmd.action !== 'string') {
      return { ok: false, message: 'client/execute command requires domain and action' }
    }
    const actionLower = cmd.action.trim().toLowerCase()
    if (cmd.domain === 'e2ee') {
      if (
        FORBIDDEN_E2EE_ACTIONS.some((token) => actionLower.includes(token)) ||
        actionLower.startsWith('local_only') ||
        actionLower.startsWith('local-only')
      ) {
        return {
          ok: false,
          message: `UiClient is zero-key and forbidden from E2eeLocalOnlyMethod action '${cmd.action}'`
        }
      }
    } else if (cmd.domain === 'machine') {
      if (
        actionLower.includes('credential') ||
        actionLower.includes('secret') ||
        actionLower.includes('private_key') ||
        actionLower.includes('kek')
      ) {
        return {
          ok: false,
          message: `UiClient is forbidden from machine credential action '${cmd.action}'`
        }
      }
    } else if (cmd.domain === 'extended') {
      if (
        typeof cmd.namespace !== 'string' ||
        FORBIDDEN_EXTENDED_NAMESPACES.has(cmd.namespace.trim().toLowerCase())
      ) {
        return { ok: false, message: 'UiClient is forbidden from privileged extended namespace' }
      }
    }
    if (typeof cmd.workspace_id === 'string') {
      workspaceId = cmd.workspace_id
    } else if (typeof cmd.workspaceId === 'string') {
      workspaceId = cmd.workspaceId
    }
  } else if (
    normalized === METHOD_DOC_BRIDGE_OPEN ||
    normalized === METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE ||
    normalized === METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES ||
    normalized === METHOD_DOC_BRIDGE_CLOSE
  ) {
    if (!isPlainObject(params) || typeof params.docId !== 'string' || params.docId.length === 0) {
      return { ok: false, message: `${normalized} requires a non-empty docId` }
    }
    docId = params.docId
    if (typeof params.workspaceId === 'string') {
      workspaceId = params.workspaceId
    }
  }

  if (
    workspaceId !== undefined &&
    scope.workspaceIds.length > 0 &&
    !scope.workspaceIds.includes('*') &&
    !scope.workspaceIds.includes(workspaceId)
  ) {
    return { ok: false, message: `Window scope forbids workspace '${workspaceId}'` }
  }

  return { ok: true, workspaceId, docId }
}

interface AttachedWindowEntry {
  windowId: number
  port: BridgeMessagePort
  scope: AppServerWindowScope
  backpressure: PortBackpressureController
  subscribedEvents: boolean
  subscribedDocs: Set<string>
  closed: boolean
}

interface PendingBridgeRpc {
  bridgeId: string
  originalId: RequestId
  windowId: number
  method: string
  docId?: string
  accountEpoch: number
  workspaceEpoch: number
}

export interface AppServerBridgeRuntimeOptions {
  parentPort: BridgeParentPort
  createSocket?: (endpoint: string) => BridgeSocket
  probePid?: (pid: number) => void
  parentPid?: number
  watchdogIntervalMs?: number
  exit?: (code: number) => void
}

export interface AppServerBridgeRuntime {
  shutdown(reason?: string): void
}

export function startAppServerBridgeRuntime(
  options: AppServerBridgeRuntimeOptions
): AppServerBridgeRuntime {
  const { parentPort } = options
  const createSocket = options.createSocket ?? ((endpoint) => net.createConnection(endpoint))
  const probePid = options.probePid ?? ((pid: number) => nodeProcessLive.kill(pid, 0))
  const exit = options.exit ?? ((code: number) => process.exit(code))
  const watchdogIntervalMs = options.watchdogIntervalMs ?? BRIDGE_PARENT_WATCHDOG_INTERVAL_MS

  const windows = new Map<number, AttachedWindowEntry>()
  const pendingRpcs = new Map<string, PendingBridgeRpc>()
  const correlationWindowMap = new Map<
    string,
    { windowId: number; accountEpoch: number; workspaceEpoch: number }
  >()

  let socket: BridgeSocket | null = null
  let decoder = new WireFrameStreamDecoder()
  let reassembler = new WireFrameReassembler()
  let nextWireSeq = 1
  let nextStreamId = 1
  let nextRpcSeq = 1
  let lastServerSeq = 0
  let handshakePhase: 'idle' | 'awaiting-initialize' | 'ready' = 'idle'
  let initializeRpcId: string | null = null
  let connectionEpoch = 0
  let currentAccountEpoch = 0
  let currentWorkspaceEpoch = 0
  let socketPausedByCredit = false
  let socketDrainArmed = false
  let shuttingDown = false
  let watchdogTimer: ReturnType<typeof setInterval> | null = null

  const allocateSeq = (): number => {
    const seq = nextWireSeq
    nextWireSeq = nextWireSeq >= 0xffffffff ? 1 : nextWireSeq + 1
    return seq
  }

  const allocateStreamId = (): number => {
    const id = nextStreamId
    nextStreamId = nextStreamId >= 0xffff ? 1 : nextStreamId + 1
    return id
  }

  const isAnyPortInboundBlocked = (): boolean => {
    for (const entry of windows.values()) {
      if (!entry.closed && entry.backpressure.isPortOutboundBlocked()) {
        return true
      }
    }
    return false
  }

  const syncSocketPauseState = (): void => {
    if (!socket) return
    const shouldPause = isAnyPortInboundBlocked()
    if (shouldPause && !socketPausedByCredit) {
      socketPausedByCredit = true
      socket.pause()
    } else if (!shouldPause && socketPausedByCredit) {
      socketPausedByCredit = false
      socket.resume()
    }
  }

  const armSocketDrain = (): void => {
    if (!socket || socketDrainArmed || shuttingDown) return
    socketDrainArmed = true
    socket.once('drain', () => {
      socketDrainArmed = false
      for (const entry of windows.values()) {
        if (entry.closed) continue
        const granted = entry.backpressure.onSocketDrain()
        if (granted !== null) {
          entry.port.postMessage({ type: 'credit', bytes: granted })
        }
      }
    })
  }

  const writeWireFramesToSocket = (
    frames: WireFrame[],
    entry?: AttachedWindowEntry,
    chargedBytes = 0
  ): void => {
    if (!socket || shuttingDown) return
    let allOk = true
    for (const frame of frames) {
      const encoded = encodeWireFrame(frame)
      const ok = socket.write(encoded)
      if (!ok) {
        allOk = false
      }
    }
    if (entry && !entry.closed) {
      const granted = entry.backpressure.recordSocketWrite(chargedBytes, allOk)
      if (!allOk) {
        armSocketDrain()
      } else if (granted !== null) {
        entry.port.postMessage({ type: 'credit', bytes: granted })
      }
    }
  }

  const sendJsonRpcWire = (
    payloadObj: JsonRpcRequest | JsonRpcNotification,
    entry?: AttachedWindowEntry,
    chargedBytes = 0
  ): void => {
    const bytes = encodeWireText(JSON.stringify(payloadObj))
    const frames = splitIntoWireChunks({
      kind: 'rpc_json',
      streamId: bytes.byteLength > 64 * 1024 ? allocateStreamId() : 0,
      ackId: lastServerSeq,
      payload: bytes,
      nextSeq: allocateSeq
    })
    writeWireFramesToSocket(frames, entry, chargedBytes)
  }

  const postToWindowWithBackpressure = (
    entry: AttachedWindowEntry,
    message: AppServerPortServerMessage,
    byteCost: number
  ): void => {
    if (entry.closed) return
    const blocked = entry.backpressure.consumePortOutbound(byteCost)
    entry.port.postMessage(message)
    if (blocked) {
      syncSocketPauseState()
    }
  }

  const sendBinaryToWindow = (
    entry: AttachedWindowEntry,
    kind: 'doc_open_snapshot' | 'doc_remote_update' | 'encrypted_attachment_chunk',
    header: HybridFrameHeader | undefined,
    payload: Uint8Array,
    streamId: number,
    seqId: number
  ): void => {
    if (entry.closed) return
    if (payload.byteLength <= APP_SERVER_PORT_MAX_CHUNK_BYTES) {
      const view = new Uint8Array(payload.byteLength)
      view.set(payload)
      postToWindowWithBackpressure(
        entry,
        {
          type: 'binary',
          kind,
          ...(header ? { header } : {}),
          payload: view,
          streamId,
          seqId
        },
        Math.max(1, view.byteLength)
      )
      return
    }
    const totalParts = Math.ceil(payload.byteLength / APP_SERVER_PORT_MAX_CHUNK_BYTES)
    for (let idx = 0; idx < totalParts; idx += 1) {
      if (entry.closed) break
      const start = idx * APP_SERVER_PORT_MAX_CHUNK_BYTES
      const end = Math.min(start + APP_SERVER_PORT_MAX_CHUNK_BYTES, payload.byteLength)
      const slice = payload.subarray(start, end)
      const view = new Uint8Array(slice.byteLength)
      view.set(slice)
      postToWindowWithBackpressure(
        entry,
        {
          type: 'binary',
          kind,
          header: {
            ...(header ?? {}),
            partIndex: idx,
            totalBytes: payload.byteLength
          },
          payload: view,
          streamId,
          seqId
        },
        Math.max(1, view.byteLength)
      )
    }
  }

  const cleanupWindowEntry = (windowId: number, notifyServer: boolean): void => {
    const entry = windows.get(windowId)
    if (!entry) return
    windows.delete(windowId)
    entry.closed = true
    entry.backpressure.close()

    for (const [bridgeId, pending] of pendingRpcs.entries()) {
      if (pending.windowId === windowId) {
        pendingRpcs.delete(bridgeId)
      }
    }
    for (const [corrId, info] of correlationWindowMap.entries()) {
      if (info.windowId === windowId) {
        correlationWindowMap.delete(corrId)
      }
    }

    if (notifyServer && handshakePhase === 'ready' && socket && !shuttingDown) {
      for (const docId of entry.subscribedDocs) {
        const stillSubscribed = [...windows.values()].some((w) => w.subscribedDocs.has(docId))
        if (!stillSubscribed) {
          sendJsonRpcWire({
            jsonrpc: JSONRPC_VERSION,
            id: `cleanup:${windowId}:${nextRpcSeq++}`,
            method: METHOD_DOC_BRIDGE_CLOSE,
            params: { docId }
          })
        }
      }
      if (entry.subscribedEvents) {
        const anySubscribed = [...windows.values()].some((w) => w.subscribedEvents)
        if (!anySubscribed) {
          sendJsonRpcWire({
            jsonrpc: JSONRPC_VERSION,
            id: `cleanup:${windowId}:${nextRpcSeq++}`,
            method: METHOD_CLIENT_UNSUBSCRIBE_EVENTS,
            params: {}
          })
        }
      }
    }

    entry.subscribedDocs.clear()
    try {
      entry.port.close()
    } catch {}
    syncSocketPauseState()
  }

  const dropAllWindows = (errorCode?: string, errorMessage?: string): void => {
    for (const windowId of [...windows.keys()]) {
      const entry = windows.get(windowId)
      if (entry && !entry.closed && errorCode && errorMessage) {
        try {
          entry.port.postMessage({ type: 'error', code: errorCode, message: errorMessage })
        } catch {}
      }
      cleanupWindowEntry(windowId, false)
    }
    pendingRpcs.clear()
    correlationWindowMap.clear()
    socketDrainArmed = false
    socketPausedByCredit = false
  }

  const handleServerMessage = (raw: WireFrame): void => {
    if (raw.seqId > lastServerSeq) {
      lastServerSeq = raw.seqId
    }
    if (raw.kind === 'ping') {
      writeWireFramesToSocket([createControlWireFrame('pong', lastServerSeq)])
      return
    }
    if (raw.kind === 'close') {
      dropAllWindows('server_closed', raw.header?.closeReason ?? 'Server closed connection')
      if (socket) {
        socket.end()
        socket = null
      }
      parentPort.postMessage({
        type: 'bridge:disconnected',
        reason: raw.header?.closeReason ?? 'server_closed'
      })
      return
    }
    if (raw.kind === 'ack' || raw.kind === 'pong') {
      return
    }

    const assembled = reassembler.push(raw)
    if (!assembled) return

    if (assembled.kind === 'rpc_json') {
      let parsed: unknown
      try {
        parsed = JSON.parse(decodeWireText(assembled.payload))
      } catch {
        return
      }
      if (!isPlainObject(parsed)) return

      if (isValidRequestId(parsed.id) && ('result' in parsed || 'error' in parsed)) {
        const idStr = String(parsed.id)
        if (handshakePhase === 'awaiting-initialize' && idStr === initializeRpcId) {
          initializeRpcId = null
          if (parsed.error && isPlainObject(parsed.error)) {
            const errCode = Number(parsed.error.code)
            const msg =
              typeof parsed.error.message === 'string' ? parsed.error.message : 'Initialize failed'
            parentPort.postMessage({
              type: 'bridge:fatal',
              code: errCode === -32006 ? 'unauthorized' : 'protocol_mismatch',
              message: msg
            })
            return
          }
          const result = parsed.result as InitializeResult | undefined
          if (
            !result ||
            result.protocolVersion !== APP_PROTOCOL_VERSION ||
            result.role !== 'ui_client'
          ) {
            parentPort.postMessage({
              type: 'bridge:fatal',
              code: 'protocol_mismatch',
              message: 'Incompatible lody-app-server handshake response'
            })
            return
          }
          connectionEpoch = result.connectionEpoch
          const initializedNote: JsonRpcNotification<InitializedNotification> = {
            jsonrpc: JSONRPC_VERSION,
            method: METHOD_INITIALIZED,
            params: {
              protocolVersion: APP_PROTOCOL_VERSION,
              role: 'ui_client'
            }
          }
          sendJsonRpcWire(initializedNote)
          handshakePhase = 'ready'
          parentPort.postMessage({
            type: 'bridge:ready',
            connectionEpoch: result.connectionEpoch,
            assignedConnectionId: result.assignedConnectionId
          })
          return
        }

        const pending = pendingRpcs.get(idStr)
        if (!pending) return
        pendingRpcs.delete(idStr)

        if (
          pending.accountEpoch !== currentAccountEpoch ||
          pending.workspaceEpoch !== currentWorkspaceEpoch
        ) {
          return
        }
        const entry = windows.get(pending.windowId)
        if (!entry || entry.closed) return
        if (
          entry.scope.accountEpoch !== currentAccountEpoch ||
          entry.scope.workspaceEpoch !== currentWorkspaceEpoch
        ) {
          return
        }

        if (pending.method === METHOD_DOC_BRIDGE_OPEN && pending.docId) {
          if (parsed.error) {
            entry.subscribedDocs.delete(pending.docId)
          } else {
            entry.subscribedDocs.add(pending.docId)
          }
        }

        postToWindowWithBackpressure(
          entry,
          {
            type: 'rpc-response',
            id: pending.originalId,
            ...(parsed.result !== undefined ? { result: parsed.result } : {}),
            ...(parsed.error !== undefined ? { error: parsed.error as JsonRpcError } : {})
          },
          assembled.payload.byteLength
        )
        return
      }

      if (typeof parsed.method === 'string' && parsed.method.length > 0) {
        const wsId =
          isPlainObject(parsed.params) && typeof parsed.params.workspaceId === 'string'
            ? parsed.params.workspaceId
            : undefined
        for (const entry of windows.values()) {
          if (entry.closed || !entry.subscribedEvents) continue
          if (
            entry.scope.accountEpoch !== currentAccountEpoch ||
            entry.scope.workspaceEpoch !== currentWorkspaceEpoch
          ) {
            continue
          }
          if (
            wsId !== undefined &&
            entry.scope.workspaceIds.length > 0 &&
            !entry.scope.workspaceIds.includes('*') &&
            !entry.scope.workspaceIds.includes(wsId)
          ) {
            continue
          }
          postToWindowWithBackpressure(
            entry,
            {
              type: 'rpc-notification',
              method: parsed.method,
              ...(parsed.params !== undefined ? { params: parsed.params } : {})
            },
            assembled.payload.byteLength
          )
        }
      }
      return
    }

    if (
      assembled.kind === 'doc_open_snapshot' ||
      assembled.kind === 'doc_remote_update' ||
      assembled.kind === 'encrypted_attachment_chunk'
    ) {
      const header = assembled.header
      const corrId = header?.correlationId
      if (corrId) {
        const target = correlationWindowMap.get(corrId)
        if (!target) return
        if (
          target.accountEpoch !== currentAccountEpoch ||
          target.workspaceEpoch !== currentWorkspaceEpoch
        ) {
          return
        }
        const entry = windows.get(target.windowId)
        if (
          !entry ||
          entry.closed ||
          entry.scope.accountEpoch !== currentAccountEpoch ||
          entry.scope.workspaceEpoch !== currentWorkspaceEpoch
        ) {
          return
        }
        sendBinaryToWindow(
          entry,
          assembled.kind,
          header,
          assembled.payload,
          assembled.streamId,
          assembled.seqId
        )
        return
      }

      const streamKey = header?.streamKey
      const wsId = header?.workspaceId
      for (const entry of windows.values()) {
        if (entry.closed) continue
        if (
          entry.scope.accountEpoch !== currentAccountEpoch ||
          entry.scope.workspaceEpoch !== currentWorkspaceEpoch
        ) {
          continue
        }
        if (
          wsId !== undefined &&
          entry.scope.workspaceIds.length > 0 &&
          !entry.scope.workspaceIds.includes('*') &&
          !entry.scope.workspaceIds.includes(wsId)
        ) {
          continue
        }
        if (streamKey && !entry.subscribedDocs.has(streamKey)) {
          continue
        }
        sendBinaryToWindow(
          entry,
          assembled.kind,
          header,
          assembled.payload,
          assembled.streamId,
          assembled.seqId
        )
      }
    }
  }

  const connectAndHandshake = (
    cfg: Extract<MainToBridgeMessage, { type: 'bridge:configure' }>
  ): void => {
    assertLocalPipeEndpoint(cfg.endpoint)
    currentAccountEpoch = cfg.accountEpoch
    currentWorkspaceEpoch = cfg.workspaceEpoch
    decoder = new WireFrameStreamDecoder()
    reassembler = new WireFrameReassembler()
    handshakePhase = 'awaiting-initialize'

    if (socket) {
      socket.destroy()
      socket = null
    }

    const conn = createSocket(cfg.endpoint)
    socket = conn

    conn.on('data', (chunk) => {
      if (shuttingDown || socket !== conn) return
      try {
        const frames = decoder.pushChunk(chunk)
        for (const frame of frames) {
          handleServerMessage(frame)
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        parentPort.postMessage({ type: 'bridge:fatal', code: 'protocol_mismatch', message })
        dropAllWindows('protocol_error', message)
        conn.destroy()
      }
    })

    conn.on('error', (err: NodeJS.ErrnoException) => {
      if (shuttingDown || socket !== conn) return
      const code = err.code === 'ENOSPC' || err.code === 'EMFILE' ? err.code : 'socket_error'
      if (code === 'ENOSPC' || code === 'EMFILE') {
        parentPort.postMessage({ type: 'bridge:fatal', code, message: err.message })
      } else {
        parentPort.postMessage({ type: 'bridge:disconnected', reason: err.message })
      }
      dropAllWindows('socket_error', err.message)
    })

    conn.on('close', () => {
      if (socket !== conn) return
      socket = null
      const wasReady = handshakePhase === 'ready'
      handshakePhase = 'idle'
      dropAllWindows('socket_closed', 'Bridge socket closed')
      if (!shuttingDown && wasReady) {
        parentPort.postMessage({ type: 'bridge:disconnected', reason: 'socket_closed' })
      }
    })

    conn.once('connect', () => {
      if (shuttingDown || socket !== conn) return
      const reqId = `init:${nextRpcSeq++}`
      initializeRpcId = reqId
      const initReq: JsonRpcRequest<InitializeParams> = {
        jsonrpc: JSONRPC_VERSION,
        id: reqId,
        method: METHOD_INITIALIZE,
        params: {
          protocolVersion: APP_PROTOCOL_VERSION,
          role: 'ui_client',
          token: cfg.uiToken,
          clientInstanceId: cfg.clientInstanceId ?? `bridge-${randomUUID()}`,
          capabilities: ['wire_v1', 'doc_bridge']
        }
      }
      sendJsonRpcWire(initReq)
    })
  }

  const handleWindowMessage = (entry: AttachedWindowEntry, rawData: unknown): void => {
    if (entry.closed || shuttingDown) return
    if (rawData === undefined || rawData === null) return
    if (rawData instanceof Uint8Array && rawData.byteLength === 0) return
    if (rawData instanceof ArrayBuffer && rawData.byteLength === 0) return

    const msg = parsePortClientMessage(rawData)
    if (!msg) {
      entry.port.postMessage({
        type: 'error',
        code: 'invalid_message',
        message: 'Rejected malformed Renderer bridge message'
      })
      return
    }

    if (msg.type === 'credit') {
      entry.backpressure.addPortOutboundCredit(msg.bytes)
      syncSocketPauseState()
      return
    }

    if (
      entry.scope.accountEpoch !== currentAccountEpoch ||
      entry.scope.workspaceEpoch !== currentWorkspaceEpoch
    ) {
      if (msg.type === 'rpc-request') {
        entry.port.postMessage({
          type: 'rpc-response',
          id: msg.id,
          error: { code: -32004, message: 'Access fence invalidated' }
        })
      }
      return
    }

    if (handshakePhase !== 'ready' || !socket) {
      if (msg.type === 'rpc-request') {
        entry.port.postMessage({
          type: 'rpc-response',
          id: msg.id,
          error: { code: -32005, message: 'App server bridge is not connected' }
        })
      }
      return
    }

    if (msg.type === 'rpc-request') {
      const authz = authorizeUiClientRpc(msg.method, msg.params, entry.scope)
      if (!authz.ok) {
        entry.port.postMessage({
          type: 'rpc-response',
          id: msg.id,
          error: { code: -32002, message: authz.message }
        })
        return
      }
      const bridgeId = `w${entry.windowId}:${nextRpcSeq++}`
      if (msg.method === METHOD_CLIENT_SUBSCRIBE_EVENTS) {
        entry.subscribedEvents = true
      } else if (msg.method === METHOD_CLIENT_UNSUBSCRIBE_EVENTS) {
        entry.subscribedEvents = false
      } else if (msg.method === METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES && authz.docId) {
        entry.subscribedDocs.add(authz.docId)
      } else if (msg.method === METHOD_DOC_BRIDGE_CLOSE && authz.docId) {
        entry.subscribedDocs.delete(authz.docId)
      }

      if (msg.method === METHOD_DOC_BRIDGE_OPEN) {
        if (authz.docId) {
          entry.subscribedDocs.add(authz.docId)
        }
        correlationWindowMap.set(bridgeId, {
          windowId: entry.windowId,
          accountEpoch: currentAccountEpoch,
          workspaceEpoch: currentWorkspaceEpoch
        })
      }

      pendingRpcs.set(bridgeId, {
        bridgeId,
        originalId: msg.id,
        windowId: entry.windowId,
        method: msg.method,
        docId: authz.docId,
        accountEpoch: currentAccountEpoch,
        workspaceEpoch: currentWorkspaceEpoch
      })

      const req: JsonRpcRequest = {
        jsonrpc: JSONRPC_VERSION,
        id: bridgeId,
        method: msg.method,
        ...(msg.params !== undefined ? { params: msg.params } : {})
      }
      const reqBytes = encodeWireText(JSON.stringify(req))
      const frames = splitIntoWireChunks({
        kind: 'rpc_json',
        streamId: reqBytes.byteLength > 64 * 1024 ? allocateStreamId() : 0,
        ackId: lastServerSeq,
        payload: reqBytes,
        nextSeq: allocateSeq
      })
      writeWireFramesToSocket(frames, entry, reqBytes.byteLength)
      return
    }

    if (msg.type === 'rpc-notification') {
      const authz = authorizeUiClientRpc(msg.method, msg.params, entry.scope)
      if (!authz.ok) {
        entry.port.postMessage({
          type: 'error',
          code: 'forbidden',
          message: authz.message
        })
        return
      }
      const note: JsonRpcNotification = {
        jsonrpc: JSONRPC_VERSION,
        method: msg.method,
        ...(msg.params !== undefined ? { params: msg.params } : {})
      }
      const noteBytes = encodeWireText(JSON.stringify(note))
      const frames = splitIntoWireChunks({
        kind: 'rpc_json',
        streamId: noteBytes.byteLength > 64 * 1024 ? allocateStreamId() : 0,
        ackId: lastServerSeq,
        payload: noteBytes,
        nextSeq: allocateSeq
      })
      writeWireFramesToSocket(frames, entry, noteBytes.byteLength)
      return
    }

    if (msg.type === 'binary') {
      const wsId = msg.header?.workspaceId
      if (
        wsId !== undefined &&
        entry.scope.workspaceIds.length > 0 &&
        !entry.scope.workspaceIds.includes('*') &&
        !entry.scope.workspaceIds.includes(wsId)
      ) {
        entry.port.postMessage({
          type: 'error',
          code: 'forbidden',
          message: `Window scope forbids workspace '${wsId}'`
        })
        return
      }
      const payload = new Uint8Array(msg.payload.byteLength)
      payload.set(msg.payload)
      const streamId =
        payload.byteLength > 64 * 1024 ? msg.streamId || allocateStreamId() : (msg.streamId ?? 0)
      const frames = splitIntoWireChunks({
        kind: msg.kind,
        streamId,
        ackId: lastServerSeq,
        header: msg.header,
        payload,
        nextSeq: allocateSeq
      })
      writeWireFramesToSocket(frames, entry, payload.byteLength)
    }
  }

  const handleAttachWindow = (
    windowId: number,
    scope: AppServerWindowScope,
    port: BridgeMessagePort | undefined
  ): void => {
    if (!port) return
    if (shuttingDown) {
      try {
        port.close()
      } catch {}
      return
    }
    if (windows.has(windowId)) {
      cleanupWindowEntry(windowId, true)
    }
    const entry: AttachedWindowEntry = {
      windowId,
      port,
      scope: {
        ...scope,
        workspaceIds: [...scope.workspaceIds]
      },
      backpressure: new PortBackpressureController(),
      subscribedEvents: false,
      subscribedDocs: new Set(),
      closed: false
    }
    windows.set(windowId, entry)

    port.on('message', (event) => {
      handleWindowMessage(entry, event.data)
    })
    port.on('close', () => {
      cleanupWindowEntry(windowId, true)
    })
    port.start()

    if (handshakePhase === 'ready') {
      port.postMessage({
        type: 'ready',
        connectionEpoch,
        accountEpoch: currentAccountEpoch,
        workspaceEpoch: currentWorkspaceEpoch
      })
    }
  }

  const handleAccessFence = (
    accountEpoch: number,
    workspaceEpoch: number,
    reason?: string
  ): void => {
    if (accountEpoch < currentAccountEpoch || workspaceEpoch < currentWorkspaceEpoch) {
      return
    }
    if (accountEpoch === currentAccountEpoch && workspaceEpoch === currentWorkspaceEpoch) {
      return
    }
    currentAccountEpoch = accountEpoch
    currentWorkspaceEpoch = workspaceEpoch

    for (const [bridgeId, pending] of pendingRpcs.entries()) {
      if (
        pending.accountEpoch !== currentAccountEpoch ||
        pending.workspaceEpoch !== currentWorkspaceEpoch
      ) {
        pendingRpcs.delete(bridgeId)
      }
    }
    for (const [corrId, info] of correlationWindowMap.entries()) {
      if (
        info.accountEpoch !== currentAccountEpoch ||
        info.workspaceEpoch !== currentWorkspaceEpoch
      ) {
        correlationWindowMap.delete(corrId)
      }
    }

    for (const entry of windows.values()) {
      if (entry.closed) continue
      entry.subscribedEvents = false
      entry.subscribedDocs.clear()
      entry.port.postMessage({
        type: 'fence-updated',
        accountEpoch: currentAccountEpoch,
        workspaceEpoch: currentWorkspaceEpoch,
        ...(reason ? { reason } : {})
      })
    }
  }

  const shutdown = (reason = 'bridge_shutdown'): void => {
    if (shuttingDown) return
    shuttingDown = true
    if (watchdogTimer !== null) {
      clearInterval(watchdogTimer)
      watchdogTimer = null
    }
    dropAllWindows('shutdown', reason)
    if (socket) {
      try {
        const closeFrame = encodeWireFrame(
          createControlWireFrame('close', lastServerSeq, { closeReason: reason })
        )
        socket.write(closeFrame)
        socket.end()
      } catch {
        socket.destroy()
      }
      socket = null
    }
  }

  parentPort.on('message', (event) => {
    const msg = event.data as MainToBridgeMessage | null | undefined
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return
    switch (msg.type) {
      case 'bridge:configure':
        connectAndHandshake(msg)
        break
      case 'attach-window':
        handleAttachWindow(msg.windowId, msg.scope, event.ports?.[0])
        break
      case 'detach-window':
        cleanupWindowEntry(msg.windowId, true)
        break
      case 'update-window-scope': {
        const entry = windows.get(msg.windowId)
        if (entry && !entry.closed) {
          entry.scope = {
            ...msg.scope,
            workspaceIds: [...msg.scope.workspaceIds]
          }
        }
        break
      }
      case 'bridge:access-fence':
        handleAccessFence(msg.accountEpoch, msg.workspaceEpoch, msg.reason)
        break
      case 'bridge:shutdown':
        shutdown('main_shutdown')
        exit(0)
        break
    }
  })

  const parentPid =
    options.parentPid ??
    (process.env.LODY_BRIDGE_PARENT_PID ? Number(process.env.LODY_BRIDGE_PARENT_PID) : undefined)
  if (parentPid !== undefined && Number.isInteger(parentPid) && parentPid > 0) {
    watchdogTimer = setInterval(() => {
      try {
        probePid(parentPid)
      } catch (err) {
        const errno = (err as NodeJS.ErrnoException)?.code
        if (errno === 'ESRCH') {
          shutdown('parent_process_gone')
          exit(0)
        }
      }
    }, watchdogIntervalMs)
    watchdogTimer.unref?.()
  }

  parentPort.postMessage({ type: 'bridge:ipc-ready' })

  return { shutdown }
}

const runtimeParentPort = (process as unknown as { parentPort?: BridgeParentPort }).parentPort
if (runtimeParentPort) {
  startAppServerBridgeRuntime({
    parentPort: runtimeParentPort
  })
}
