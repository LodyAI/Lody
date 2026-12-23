import net from 'node:net'
import { randomUUID } from 'node:crypto'
import { nodeProcessLive } from '@lody/shared/node/process'
import {
  APP_PROTOCOL_VERSION,
  APP_SERVER_PORT_MAX_CHUNK_BYTES,
  APP_SERVER_PORT_MAX_QUEUE_BYTES,
  APP_SERVER_PORT_MAX_QUEUE_MESSAGES,
  APP_SERVER_PORT_REPLENISH_THRESHOLD,
  APP_SERVER_PORT_WINDOW_BYTES,
  CreditChannel,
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
  WireSeqAckWindow,
  assertLocalPipeEndpoint,
  createControlWireFrame,
  decodeWireText,
  encodeWireFrame,
  encodeWireText,
  extractPipeIpcPath,
  isValidRequestId,
  measurePortMessageBytes,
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

export { assertLocalPipeEndpoint }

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
      portLeaseId?: string
      scope: AppServerWindowScope
    }
  | {
      type: 'detach-window'
      windowId: number
      portLeaseId?: string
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
  private readonly outboundChannel: CreditChannel<never>
  private readonly inboundChannel: CreditChannel<never>
  private waitingForDrain = false
  private closed = false

  constructor(
    windowBytes = APP_SERVER_PORT_WINDOW_BYTES,
    replenishThreshold = APP_SERVER_PORT_REPLENISH_THRESHOLD
  ) {
    this.outboundChannel = new CreditChannel<never>({ windowBytes, replenishThreshold })
    this.inboundChannel = new CreditChannel<never>({ windowBytes, replenishThreshold })
  }

  get outboundCredit(): number {
    return this.closed ? 0 : this.outboundChannel.available
  }

  get pendingOutboundCredit(): number {
    return this.closed
      ? 0
      : this.inboundChannel.totalConsumed -
          (this.inboundChannel.hasPendingAck ? 0 : this.inboundChannel.totalConsumed)
  }

  get isDrainPending(): boolean {
    return this.waitingForDrain
  }

  get isClosed(): boolean {
    return this.closed
  }

  isPortOutboundBlocked(): boolean {
    return !this.closed && this.outboundChannel.available <= 0
  }

  consumePortOutbound(bytes: number): boolean {
    if (this.closed) return false
    const outcome = this.outboundChannel.trySendOrEnqueue(undefined as never, bytes)
    return outcome.status !== 'sent' || this.outboundChannel.available <= 0
  }

  addPortOutboundCredit(bytes: number): boolean {
    if (this.closed || bytes <= 0) return false
    this.outboundChannel.applyAck({ bytes })
    return this.outboundChannel.available > 0
  }

  recordSocketWrite(bytes: number, writeOk: boolean): number | null {
    if (this.closed) return null
    if (!writeOk) {
      this.waitingForDrain = true
      if (bytes > 0) this.inboundChannel.recordConsumed(bytes, false)
      return null
    }
    if (bytes > 0) {
      const ack = this.inboundChannel.recordConsumed(bytes, !this.waitingForDrain)
      return ack ? ack.bytes : null
    }
    return null
  }

  onSocketDrain(): number | null {
    if (this.closed) return null
    this.waitingForDrain = false
    const ack = this.inboundChannel.flushPendingAck()
    return ack ? ack.bytes : null
  }

  close(): void {
    this.closed = true
    this.waitingForDrain = false
    this.outboundChannel.close()
    this.inboundChannel.close()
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

// Zero-key desktop E2EE actions whose names contain substrings in
// FORBIDDEN_E2EE_ACTIONS (`sign`, `passkey`). `lody-app-server` enforces
// `UI_CLIENT_ALLOWED_E2EE_ACTIONS` and never returns key material from them.
const ALLOWED_UI_ZERO_KEY_E2EE_ACTIONS = new Set<string>([
  'desktop_sign_permission_response',
  'desktop_sign_schedule_declaration',
  'desktop_sign_fork_claim_resolution',
  'desktop_recovery_passkey_available',
  'desktop_recovery_passkey_default_label',
  'desktop_list_recovery_passkeys',
  'desktop_add_recovery_passkey',
  'desktop_remove_recovery_passkey'
])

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

const SESSION_DOC_PREFIX = 'session-'
const LEGACY_SESSION_COMMENT_PREFIX = 'session-comment-'
const PREVIEW_COMMENT_DOC_PREFIX = 'preview-comment-'

// Keep this UtilityProcess entry free of `@lody/shared/native-workspace-meta-ipc`
// so Rollup does not split shared chunks into Main's pre-ownership entry bundle.
function isSessionScopedDocId(docId: string): boolean {
  return (
    (docId.startsWith(SESSION_DOC_PREFIX) &&
      docId.length > SESSION_DOC_PREFIX.length &&
      !docId.startsWith(LEGACY_SESSION_COMMENT_PREFIX)) ||
    (docId.startsWith(PREVIEW_COMMENT_DOC_PREFIX) &&
      docId.length > PREVIEW_COMMENT_DOC_PREFIX.length)
  )
}

export function isWorkspaceAuthorizedForScope(
  scope: AppServerWindowScope,
  workspaceId: string | undefined
): boolean {
  if (scope.workspaceIds.includes('*')) return true
  if (scope.workspaceIds.length === 0) return false
  if (workspaceId === undefined) return true
  return scope.workspaceIds.includes(workspaceId)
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
        !ALLOWED_UI_ZERO_KEY_E2EE_ACTIONS.has(actionLower) &&
        (FORBIDDEN_E2EE_ACTIONS.some((token) => actionLower.includes(token)) ||
          actionLower.startsWith('local_only') ||
          actionLower.startsWith('local-only'))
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
    if (isSessionScopedDocId(docId)) {
      return {
        ok: false,
        message: `Session-scoped document '${docId}' requires per-session authorization on Main IPC`
      }
    }
    if (typeof params.workspaceId === 'string') {
      workspaceId = params.workspaceId
    }
  }

  if (!isWorkspaceAuthorizedForScope(scope, workspaceId)) {
    return { ok: false, message: `Window scope forbids workspace '${workspaceId ?? '*'}'` }
  }

  return { ok: true, workspaceId, docId }
}

const SCOPED_DOC_SUB_PREFIX = 'ws::'

function toDocSubscriptionKey(workspaceId: string | undefined, docId: string): string {
  const ws = typeof workspaceId === 'string' ? workspaceId.trim() : ''
  return ws.length > 0 ? `${SCOPED_DOC_SUB_PREFIX}${ws}::${docId}` : docId
}

function parseDocSubscriptionKey(key: string): { workspaceId?: string; docId: string } {
  if (key.startsWith(SCOPED_DOC_SUB_PREFIX)) {
    const rest = key.slice(SCOPED_DOC_SUB_PREFIX.length)
    const sep = rest.indexOf('::')
    if (sep > 0) {
      return {
        workspaceId: rest.slice(0, sep),
        docId: rest.slice(sep + 2)
      }
    }
  }
  return { docId: key }
}

interface AttachedWindowEntry {
  windowId: number
  portLeaseId: string
  port: BridgeMessagePort
  scope: AppServerWindowScope
  outboundCredit: CreditChannel<Exclude<AppServerPortServerMessage, { type: 'credit' }>>
  inboundCredit: CreditChannel<never>
  waitingForSocketDrain: boolean
  inboundAckScheduled: boolean
  resubscribeRequired: boolean
  subscribedEvents: boolean
  subscribedDocs: Set<string>
  closed: boolean
}

interface PendingBridgeRpc {
  bridgeId: string
  originalId: RequestId
  windowId: number
  portLeaseId: string
  method: string
  docId?: string
  docSubKey?: string
  accountEpoch: number
  workspaceEpoch: number
}

export interface AppServerBridgeRuntimeOptions {
  parentPort: BridgeParentPort
  createSocket?: (ipcPath: string) => BridgeSocket
  probePid?: (pid: number) => void
  parentPid?: number
  watchdogIntervalMs?: number
  maxWindowQueueBytes?: number
  maxWindowQueueMessages?: number
  exit?: (code: number) => void
}

export interface AppServerBridgeRuntime {
  shutdown(reason?: string): void
}

export function startAppServerBridgeRuntime(
  options: AppServerBridgeRuntimeOptions
): AppServerBridgeRuntime {
  const { parentPort } = options
  const createSocket =
    options.createSocket ?? ((ipcPath: string) => net.createConnection({ path: ipcPath }))
  const probePid = options.probePid ?? ((pid: number) => nodeProcessLive.kill(pid, 0))
  const exit = options.exit ?? ((code: number) => process.exit(code))
  const watchdogIntervalMs = options.watchdogIntervalMs ?? BRIDGE_PARENT_WATCHDOG_INTERVAL_MS
  const maxWindowQueueBytes = options.maxWindowQueueBytes ?? APP_SERVER_PORT_MAX_QUEUE_BYTES
  const maxWindowQueueMessages =
    options.maxWindowQueueMessages ?? APP_SERVER_PORT_MAX_QUEUE_MESSAGES

  const windows = new Map<number, AttachedWindowEntry>()
  const pendingRpcs = new Map<string, PendingBridgeRpc>()
  const correlationWindowMap = new Map<
    string,
    { windowId: number; portLeaseId: string; accountEpoch: number; workspaceEpoch: number }
  >()
  const docSubscribers = new Map<string, Set<string>>()
  const eventSubscribers = new Set<string>()

  let socket: BridgeSocket | null = null
  let decoder = new WireFrameStreamDecoder()
  let reassembler = new WireFrameReassembler()
  let seqAck = new WireSeqAckWindow()
  let nextRpcSeq = 1
  let handshakePhase: 'idle' | 'awaiting-initialize' | 'ready' = 'idle'
  let initializeRpcId: string | null = null
  let connectionEpoch = 0
  let currentAccountEpoch = 0
  let currentWorkspaceEpoch = 0
  let socketDrainArmed = false
  let shuttingDown = false
  let watchdogTimer: ReturnType<typeof setInterval> | null = null

  const allocateSeq = (): number => seqAck.allocateSeqId()
  const allocateStreamId = (): number => seqAck.allocateStreamId()

  const scheduleInboundAckFlush = (entry: AttachedWindowEntry): void => {
    if (entry.closed || entry.inboundAckScheduled || entry.waitingForSocketDrain) return
    entry.inboundAckScheduled = true
    queueMicrotask(() => {
      entry.inboundAckScheduled = false
      if (entry.closed || entry.waitingForSocketDrain || shuttingDown) return
      const ack = entry.inboundCredit.flushPendingAck()
      if (ack) {
        try {
          entry.port.postMessage({ type: 'credit', ...ack })
        } catch {}
      }
    })
  }

  const armSocketDrain = (): void => {
    if (!socket || socketDrainArmed || shuttingDown) return
    socketDrainArmed = true
    socket.once('drain', () => {
      socketDrainArmed = false
      for (const entry of windows.values()) {
        if (entry.closed) continue
        entry.waitingForSocketDrain = false
        const granted = entry.inboundCredit.flushPendingAck()
        if (granted !== null) {
          try {
            entry.port.postMessage({ type: 'credit', ...granted })
          } catch {}
        }
      }
    })
  }

  const writeWireFramesToSocket = (
    frames: WireFrame[],
    entry?: AttachedWindowEntry,
    inboundCost?: number
  ): { wrote: boolean; allOk: boolean } => {
    if (!socket || shuttingDown) return { wrote: false, allOk: false }
    let allOk = true
    for (const frame of frames) {
      const encoded = encodeWireFrame(frame)
      const ok = socket.write(encoded)
      if (!ok) {
        allOk = false
      }
    }
    if (entry && !entry.closed && !allOk) {
      entry.waitingForSocketDrain = true
      armSocketDrain()
    }
    void inboundCost
    return { wrote: true, allOk }
  }

  const sendJsonRpcWire = (payloadObj: JsonRpcRequest | JsonRpcNotification): void => {
    const bytes = encodeWireText(JSON.stringify(payloadObj))
    const frames = splitIntoWireChunks({
      kind: 'rpc_json',
      streamId: bytes.byteLength > 64 * 1024 ? allocateStreamId() : 0,
      ackId: seqAck.lastReceivedSeqId,
      payload: bytes,
      nextSeq: allocateSeq
    })
    writeWireFramesToSocket(frames)
  }

  const addDocSubscriber = (docSubKey: string, entry: AttachedWindowEntry): number => {
    entry.subscribedDocs.add(docSubKey)
    let set = docSubscribers.get(docSubKey)
    if (!set) {
      set = new Set<string>()
      docSubscribers.set(docSubKey, set)
    }
    set.add(entry.portLeaseId)
    return set.size
  }

  const removeDocSubscriber = (
    docSubKey: string,
    entry: AttachedWindowEntry,
    notifyServer: boolean
  ): number => {
    entry.subscribedDocs.delete(docSubKey)
    const set = docSubscribers.get(docSubKey)
    if (!set) return 0
    set.delete(entry.portLeaseId)
    const remaining = set.size
    if (remaining === 0) {
      docSubscribers.delete(docSubKey)
      if (notifyServer && handshakePhase === 'ready' && socket && !shuttingDown) {
        const { workspaceId, docId } = parseDocSubscriptionKey(docSubKey)
        sendJsonRpcWire({
          jsonrpc: JSONRPC_VERSION,
          id: `cleanup:${entry.windowId}:${nextRpcSeq++}`,
          method: METHOD_DOC_BRIDGE_CLOSE,
          params: {
            ...(workspaceId ? { workspaceId } : {}),
            docId
          }
        })
      }
    }
    return remaining
  }

  const addEventSubscriber = (entry: AttachedWindowEntry): number => {
    entry.subscribedEvents = true
    eventSubscribers.add(entry.portLeaseId)
    return eventSubscribers.size
  }

  const removeEventSubscriber = (entry: AttachedWindowEntry, notifyServer: boolean): number => {
    entry.subscribedEvents = false
    const had = eventSubscribers.delete(entry.portLeaseId)
    const remaining = eventSubscribers.size
    if (
      had &&
      remaining === 0 &&
      notifyServer &&
      handshakePhase === 'ready' &&
      socket &&
      !shuttingDown
    ) {
      sendJsonRpcWire({
        jsonrpc: JSONRPC_VERSION,
        id: `cleanup:${entry.windowId}:${nextRpcSeq++}`,
        method: METHOD_CLIENT_UNSUBSCRIBE_EVENTS,
        params: {}
      })
    }
    return remaining
  }

  const unsubscribeSlowWindow = (entry: AttachedWindowEntry): void => {
    if (entry.closed) return
    entry.resubscribeRequired = true
    for (const docId of [...entry.subscribedDocs]) {
      removeDocSubscriber(docId, entry, true)
    }
    if (entry.subscribedEvents) {
      removeEventSubscriber(entry, true)
    }
    for (const [bridgeId, pending] of pendingRpcs.entries()) {
      if (pending.portLeaseId === entry.portLeaseId) {
        pendingRpcs.delete(bridgeId)
      }
    }
    for (const [corrId, info] of correlationWindowMap.entries()) {
      if (info.portLeaseId === entry.portLeaseId) {
        correlationWindowMap.delete(corrId)
      }
    }
    try {
      entry.port.postMessage({
        type: 'error',
        code: 'resubscribe_required',
        message: 'Window outbound queue exceeded; resubscribe required'
      })
    } catch {}
  }

  const postToWindowWithBackpressure = (
    entry: AttachedWindowEntry,
    message: Exclude<AppServerPortServerMessage, { type: 'credit' }>,
    byteCost?: number
  ): void => {
    if (entry.closed) return
    if (entry.resubscribeRequired && message.type !== 'ready' && message.type !== 'fence-updated') {
      return
    }
    const rawCost =
      byteCost !== undefined && byteCost > 0 ? byteCost : measurePortMessageBytes(message)
    const outcome = entry.outboundCredit.trySendOrEnqueue(message, rawCost)
    if (outcome.status === 'sent') {
      entry.port.postMessage({
        ...message,
        creditBytes: outcome.chargeBytes,
        creditEpoch: outcome.connectionEpoch
      })
      return
    }
    if (outcome.status === 'overflow') {
      unsubscribeSlowWindow(entry)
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
    if (entry.closed || entry.resubscribeRequired) return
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
      if (entry.closed || entry.resubscribeRequired) break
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

  const cleanupWindowEntry = (
    windowId: number,
    notifyServer: boolean,
    expectedPortLeaseId?: string
  ): void => {
    const entry = windows.get(windowId)
    if (!entry) return
    if (expectedPortLeaseId !== undefined && entry.portLeaseId !== expectedPortLeaseId) {
      return
    }
    windows.delete(windowId)
    entry.closed = true
    entry.waitingForSocketDrain = false
    entry.outboundCredit.close()
    entry.inboundCredit.close()

    for (const [bridgeId, pending] of pendingRpcs.entries()) {
      if (pending.portLeaseId === entry.portLeaseId) {
        pendingRpcs.delete(bridgeId)
      }
    }
    for (const [corrId, info] of correlationWindowMap.entries()) {
      if (info.portLeaseId === entry.portLeaseId) {
        correlationWindowMap.delete(corrId)
      }
    }

    for (const docId of [...entry.subscribedDocs]) {
      removeDocSubscriber(docId, entry, notifyServer)
    }
    if (entry.subscribedEvents) {
      removeEventSubscriber(entry, notifyServer)
    }

    entry.subscribedDocs.clear()
    try {
      entry.port.close()
    } catch {}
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
    docSubscribers.clear()
    eventSubscribers.clear()
    socketDrainArmed = false
  }

  const handleServerMessage = (raw: WireFrame): void => {
    seqAck.recordIncoming(raw.seqId, raw.ackId)
    if (raw.kind === 'ping') {
      writeWireFramesToSocket([createControlWireFrame('pong', seqAck.lastReceivedSeqId)])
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
          for (const entry of windows.values()) {
            if (!entry.closed) {
              entry.outboundCredit.resetEpoch(connectionEpoch)
              entry.inboundCredit.resetEpoch(connectionEpoch)
            }
          }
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
            assignedConnectionId: result.assignedConnectionId,
            ...(result.serverInstanceId ? { serverInstanceId: result.serverInstanceId } : {})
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
        if (!entry || entry.closed || entry.portLeaseId !== pending.portLeaseId) return
        if (
          entry.scope.accountEpoch !== currentAccountEpoch ||
          entry.scope.workspaceEpoch !== currentWorkspaceEpoch
        ) {
          return
        }

        if (pending.method === METHOD_DOC_BRIDGE_OPEN && pending.docSubKey) {
          if (parsed.error) {
            removeDocSubscriber(pending.docSubKey, entry, false)
          } else {
            addDocSubscriber(pending.docSubKey, entry)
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
          if (!isWorkspaceAuthorizedForScope(entry.scope, wsId)) {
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
          entry.portLeaseId !== target.portLeaseId ||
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
      const scopedDocSubKey = streamKey ? toDocSubscriptionKey(wsId, streamKey) : undefined
      for (const entry of windows.values()) {
        if (entry.closed) continue
        if (
          entry.scope.accountEpoch !== currentAccountEpoch ||
          entry.scope.workspaceEpoch !== currentWorkspaceEpoch
        ) {
          continue
        }
        if (!isWorkspaceAuthorizedForScope(entry.scope, wsId)) {
          continue
        }
        if (
          streamKey &&
          !entry.subscribedDocs.has(scopedDocSubKey!) &&
          !(wsId !== undefined && entry.subscribedDocs.has(streamKey))
        ) {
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
    const ipcPath = extractPipeIpcPath(cfg.endpoint)
    currentAccountEpoch = cfg.accountEpoch
    currentWorkspaceEpoch = cfg.workspaceEpoch
    decoder = new WireFrameStreamDecoder()
    reassembler = new WireFrameReassembler()
    handshakePhase = 'awaiting-initialize'

    if (socket) {
      socket.destroy()
      socket = null
    }

    const conn = createSocket(ipcPath)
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
      const rawCredit =
        isPlainObject(rawData) &&
        typeof rawData.creditBytes === 'number' &&
        Number.isInteger(rawData.creditBytes) &&
        rawData.creditBytes > 0
          ? rawData.creditBytes
          : 64
      try {
        postToWindowWithBackpressure(entry, {
          type: 'error',
          code: 'invalid_message',
          message: 'Rejected malformed Renderer bridge message'
        })
      } finally {
        if (!entry.waitingForSocketDrain) {
          const ack = entry.inboundCredit.recordConsumed(rawCredit, true)
          if (ack) {
            entry.port.postMessage({ type: 'credit', ...ack })
          } else if (entry.inboundCredit.hasPendingAck) {
            scheduleInboundAckFlush(entry)
          }
        } else {
          entry.inboundCredit.recordConsumed(rawCredit, false)
        }
      }
      return
    }

    if (msg.type === 'credit') {
      const drained = entry.outboundCredit.applyAck(msg)
      for (const item of drained) {
        if (entry.closed) break
        entry.port.postMessage({
          ...item.item,
          creditBytes: item.chargeBytes,
          creditEpoch: item.connectionEpoch
        })
      }
      return
    }

    const inboundCost = msg.creditBytes ?? measurePortMessageBytes(msg)
    let wroteToSocket = false
    let writeOk = true

    try {
      const binaryCorrId =
        msg.type === 'binary' &&
        typeof msg.header?.correlationId === 'string' &&
        msg.header.correlationId.length > 0
          ? msg.header.correlationId
          : null

      if (
        entry.scope.accountEpoch !== currentAccountEpoch ||
        entry.scope.workspaceEpoch !== currentWorkspaceEpoch
      ) {
        if (msg.type === 'rpc-request') {
          postToWindowWithBackpressure(entry, {
            type: 'rpc-response',
            id: msg.id,
            error: { code: -32004, message: 'Access fence invalidated' }
          })
        } else if (binaryCorrId) {
          postToWindowWithBackpressure(entry, {
            type: 'rpc-response',
            id: binaryCorrId,
            error: { code: -32004, message: 'Access fence invalidated' }
          })
        }
        return
      }

      if (handshakePhase !== 'ready' || !socket) {
        if (msg.type === 'rpc-request') {
          postToWindowWithBackpressure(entry, {
            type: 'rpc-response',
            id: msg.id,
            error: { code: -32005, message: 'App server bridge is not connected' }
          })
        } else if (binaryCorrId) {
          postToWindowWithBackpressure(entry, {
            type: 'rpc-response',
            id: binaryCorrId,
            error: { code: -32005, message: 'App server bridge is not connected' }
          })
        }
        return
      }

      if (msg.type === 'rpc-request') {
        const authz = authorizeUiClientRpc(msg.method, msg.params, entry.scope)
        if (!authz.ok) {
          postToWindowWithBackpressure(entry, {
            type: 'rpc-response',
            id: msg.id,
            error: { code: -32002, message: authz.message }
          })
          return
        }

        const docSubKey = authz.docId
          ? toDocSubscriptionKey(authz.workspaceId, authz.docId)
          : undefined

        if (msg.method === METHOD_CLIENT_SUBSCRIBE_EVENTS) {
          entry.resubscribeRequired = false
          addEventSubscriber(entry)
        } else if (msg.method === METHOD_CLIENT_UNSUBSCRIBE_EVENTS) {
          const remaining = removeEventSubscriber(entry, false)
          if (remaining > 0) {
            postToWindowWithBackpressure(entry, {
              type: 'rpc-response',
              id: msg.id,
              result: { ok: true, remainingSubscribers: remaining }
            })
            return
          }
        } else if (msg.method === METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES && docSubKey) {
          entry.resubscribeRequired = false
          addDocSubscriber(docSubKey, entry)
        } else if (msg.method === METHOD_DOC_BRIDGE_CLOSE && docSubKey) {
          const remaining = removeDocSubscriber(docSubKey, entry, false)
          if (remaining > 0) {
            postToWindowWithBackpressure(entry, {
              type: 'rpc-response',
              id: msg.id,
              result: {
                ok: true,
                ...(authz.workspaceId ? { workspaceId: authz.workspaceId } : {}),
                docId: authz.docId,
                remainingSubscribers: remaining
              }
            })
            return
          }
        }

        const bridgeId = `w${entry.windowId}:${nextRpcSeq++}`
        if (msg.method === METHOD_DOC_BRIDGE_OPEN) {
          entry.resubscribeRequired = false
          if (docSubKey) {
            addDocSubscriber(docSubKey, entry)
          }
          correlationWindowMap.set(bridgeId, {
            windowId: entry.windowId,
            portLeaseId: entry.portLeaseId,
            accountEpoch: currentAccountEpoch,
            workspaceEpoch: currentWorkspaceEpoch
          })
        }

        pendingRpcs.set(bridgeId, {
          bridgeId,
          originalId: msg.id,
          windowId: entry.windowId,
          portLeaseId: entry.portLeaseId,
          method: msg.method,
          docId: authz.docId,
          docSubKey,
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
          ackId: seqAck.lastReceivedSeqId,
          payload: reqBytes,
          nextSeq: allocateSeq
        })
        const res = writeWireFramesToSocket(frames, entry, inboundCost)
        wroteToSocket = res.wrote
        writeOk = res.allOk
        return
      }

      if (msg.type === 'rpc-notification') {
        const authz = authorizeUiClientRpc(msg.method, msg.params, entry.scope)
        if (!authz.ok) {
          postToWindowWithBackpressure(entry, {
            type: 'error',
            code: 'forbidden',
            message: authz.message
          })
          return
        }
        if (msg.method === METHOD_CLIENT_UNSUBSCRIBE_EVENTS) {
          if (removeEventSubscriber(entry, false) > 0) return
        } else if (msg.method === METHOD_DOC_BRIDGE_CLOSE && authz.docId) {
          const docSubKey = toDocSubscriptionKey(authz.workspaceId, authz.docId)
          if (removeDocSubscriber(docSubKey, entry, false) > 0) return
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
          ackId: seqAck.lastReceivedSeqId,
          payload: noteBytes,
          nextSeq: allocateSeq
        })
        const res = writeWireFramesToSocket(frames, entry, inboundCost)
        wroteToSocket = res.wrote
        writeOk = res.allOk
        return
      }

      if (msg.type === 'binary') {
        const wsId = msg.header?.workspaceId
        if (!isWorkspaceAuthorizedForScope(entry.scope, wsId)) {
          const message = `Window scope forbids workspace '${wsId ?? '*'}'`
          postToWindowWithBackpressure(entry, {
            type: 'error',
            code: 'forbidden',
            message
          })
          if (binaryCorrId) {
            postToWindowWithBackpressure(entry, {
              type: 'rpc-response',
              id: binaryCorrId,
              error: { code: -32002, message }
            })
          }
          return
        }
        if (
          msg.kind === 'doc_local_update' &&
          typeof msg.header?.streamKey === 'string' &&
          isSessionScopedDocId(msg.header.streamKey)
        ) {
          const message = `Session-scoped document '${msg.header.streamKey}' requires per-session authorization on Main IPC`
          postToWindowWithBackpressure(entry, {
            type: 'error',
            code: 'forbidden',
            message
          })
          if (binaryCorrId) {
            postToWindowWithBackpressure(entry, {
              type: 'rpc-response',
              id: binaryCorrId,
              error: { code: -32002, message }
            })
          }
          return
        }
        const payload = new Uint8Array(msg.payload.byteLength)
        payload.set(msg.payload)
        const streamId =
          payload.byteLength > 64 * 1024 ? msg.streamId || allocateStreamId() : (msg.streamId ?? 0)

        let bridgeId: string | null = null
        let wireHeader = msg.header
        if (binaryCorrId) {
          bridgeId = `w${entry.windowId}:${nextRpcSeq++}`
          wireHeader = { ...(msg.header ?? {}), correlationId: bridgeId }
          pendingRpcs.set(bridgeId, {
            bridgeId,
            originalId: binaryCorrId,
            windowId: entry.windowId,
            portLeaseId: entry.portLeaseId,
            method: msg.kind,
            docId: msg.header?.streamKey,
            accountEpoch: currentAccountEpoch,
            workspaceEpoch: currentWorkspaceEpoch
          })
        }

        let frames: WireFrame[]
        try {
          frames = splitIntoWireChunks({
            kind: msg.kind,
            streamId,
            ackId: seqAck.lastReceivedSeqId,
            header: wireHeader,
            payload,
            nextSeq: allocateSeq
          })
        } catch (err) {
          if (bridgeId && binaryCorrId) {
            pendingRpcs.delete(bridgeId)
            postToWindowWithBackpressure(entry, {
              type: 'rpc-response',
              id: binaryCorrId,
              error: {
                code: -32602,
                message: err instanceof Error ? err.message : String(err)
              }
            })
          }
          return
        }

        const res = writeWireFramesToSocket(frames, entry, inboundCost)
        if (!res.wrote && bridgeId && binaryCorrId) {
          pendingRpcs.delete(bridgeId)
          postToWindowWithBackpressure(entry, {
            type: 'rpc-response',
            id: binaryCorrId,
            error: { code: -32005, message: 'App server bridge socket unavailable' }
          })
        }
        wroteToSocket = res.wrote
        writeOk = res.allOk
      }
    } finally {
      if (wroteToSocket && !writeOk) {
        entry.inboundCredit.recordConsumed(inboundCost, false)
      } else if (entry.waitingForSocketDrain) {
        entry.inboundCredit.recordConsumed(inboundCost, false)
      } else {
        const ack = entry.inboundCredit.recordConsumed(inboundCost, true)
        if (ack) {
          try {
            entry.port.postMessage({ type: 'credit', ...ack })
          } catch {}
        } else if (entry.inboundCredit.hasPendingAck) {
          scheduleInboundAckFlush(entry)
        }
      }
    }
  }

  const handleAttachWindow = (
    windowId: number,
    scope: AppServerWindowScope,
    port: BridgeMessagePort | undefined,
    portLeaseId?: string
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
    const leaseId = portLeaseId ?? randomUUID()
    const entry: AttachedWindowEntry = {
      windowId,
      portLeaseId: leaseId,
      port,
      scope: {
        ...scope,
        workspaceIds: [...scope.workspaceIds]
      },
      outboundCredit: new CreditChannel<Exclude<AppServerPortServerMessage, { type: 'credit' }>>({
        connectionEpoch,
        maxQueueBytes: maxWindowQueueBytes,
        maxQueueMessages: maxWindowQueueMessages
      }),
      inboundCredit: new CreditChannel<never>({
        connectionEpoch,
        maxQueueBytes: maxWindowQueueBytes,
        maxQueueMessages: maxWindowQueueMessages
      }),
      waitingForSocketDrain: false,
      inboundAckScheduled: false,
      resubscribeRequired: false,
      subscribedEvents: false,
      subscribedDocs: new Set(),
      closed: false
    }
    windows.set(windowId, entry)

    port.on('message', (event) => {
      handleWindowMessage(entry, event.data)
    })
    port.on('close', () => {
      cleanupWindowEntry(windowId, true, leaseId)
    })
    port.start()

    if (handshakePhase === 'ready') {
      postToWindowWithBackpressure(entry, {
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
      for (const docId of [...entry.subscribedDocs]) {
        removeDocSubscriber(docId, entry, false)
      }
      if (entry.subscribedEvents) {
        removeEventSubscriber(entry, false)
      }
      postToWindowWithBackpressure(entry, {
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
          createControlWireFrame('close', seqAck.lastReceivedSeqId, { closeReason: reason })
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
        handleAttachWindow(msg.windowId, msg.scope, event.ports?.[0], msg.portLeaseId)
        break
      case 'detach-window':
        cleanupWindowEntry(msg.windowId, true, msg.portLeaseId)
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
