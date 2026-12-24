import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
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
      daemonRunFilePath?: string
      fallbackTerminalSocketPath?: string
      localAgentEnabled?: boolean
      accountEpoch: number
      workspaceEpoch: number
    }
  | {
      type: 'bridge:data-plane-control'
      enabled?: boolean
      wake?: boolean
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
  | {
      type: 'bridge:window-ready'
      windowId: number
      portLeaseId: string
      connectionEpoch: number
    }
  | {
      type: 'bridge:window-disconnected'
      windowId: number
      portLeaseId: string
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

export const METHOD_TERMINAL_LIST = 'terminal/list' as const
export const METHOD_TERMINAL_OPEN = 'terminal/open' as const
export const METHOD_TERMINAL_ATTACH = 'terminal/attach' as const
export const METHOD_TERMINAL_INPUT = 'terminal/input' as const
export const METHOD_TERMINAL_RESIZE = 'terminal/resize' as const
export const METHOD_TERMINAL_CLOSE = 'terminal/close' as const
export const METHOD_TERMINAL_CLOSE_SESSION = 'terminal/close-session' as const
export const METHOD_TERMINAL_EVENT = 'terminal/event' as const
export const METHOD_LOCAL_PROJECT_READ = 'local-project/read' as const
export const METHOD_LORO_IS_CONNECTED = 'loro/is-connected' as const
export const METHOD_LORO_SUBSCRIBE = 'loro/subscribe' as const
export const METHOD_LORO_SEND = 'loro/send' as const
export const METHOD_LORO_EVENT = 'loro/event' as const
export const METHOD_LORO_STATUS = 'loro/status' as const

export const ALLOWED_READ_ONLY_PROJECT_CONTROL_TYPES = new Set<string>([
  'local-project/git-state',
  'local-project/list-branches',
  'local-project/list-files',
  'local-project/list-dir',
  'local-project/read-file',
  'local-project/search-files',
  'worktree/list-files',
  'worktree/read-file'
])

const TERMINAL_REQUEST_TIMEOUT_MS = 10_000
const LOCAL_PROJECT_READ_TIMEOUT_MS = 30_000
const LOCAL_PROJECT_LIST_TIMEOUT_MS = 60_000
const LOCAL_IPC_MAX_BODY_BYTES = 16 * 1024 * 1024
const DATA_PLANE_PROTOCOL_VERSION = 7
const DATA_PLANE_MAX_FRAME_BYTES = 32 * 1024 * 1024
const DATA_PLANE_AUTH_TIMEOUT_MS = 5_000
const DATA_PLANE_PING_INTERVAL_MS = 15_000
const DATA_PLANE_IDLE_TIMEOUT_MS = 45_000
const DATA_PLANE_REDIAL_MIN_DELAY_MS = 1_000
const DATA_PLANE_REDIAL_MAX_DELAY_MS = 30_000
const DATA_PLANE_PENDING_WRITES_MAX_BYTES = 64 * 1024 * 1024

const ALLOWED_UI_METHODS = new Set<string>([
  METHOD_CLIENT_EXECUTE,
  METHOD_CLIENT_SUBSCRIBE_EVENTS,
  METHOD_CLIENT_UNSUBSCRIBE_EVENTS,
  METHOD_DOC_BRIDGE_OPEN,
  METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE,
  METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES,
  METHOD_DOC_BRIDGE_CLOSE,
  METHOD_TERMINAL_LIST,
  METHOD_TERMINAL_OPEN,
  METHOD_TERMINAL_ATTACH,
  METHOD_TERMINAL_INPUT,
  METHOD_TERMINAL_RESIZE,
  METHOD_TERMINAL_CLOSE,
  METHOD_TERMINAL_CLOSE_SESSION,
  METHOD_LOCAL_PROJECT_READ,
  METHOD_LORO_IS_CONNECTED,
  METHOD_LORO_SUBSCRIBE,
  METHOD_LORO_SEND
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
  } else if (normalized === METHOD_LOCAL_PROJECT_READ) {
    if (!isPlainObject(params) || !isPlainObject(params.request)) {
      return { ok: false, message: 'local-project/read requires a request object' }
    }
    const reqType = params.request.type
    if (typeof reqType !== 'string' || !ALLOWED_READ_ONLY_PROJECT_CONTROL_TYPES.has(reqType)) {
      return {
        ok: false,
        message: `UiClient is forbidden from local-project control action '${String(reqType)}'`
      }
    }
    if (typeof params.request.workspaceId === 'string') {
      workspaceId = params.request.workspaceId
    }
  } else if (normalized === METHOD_TERMINAL_LIST || normalized === METHOD_TERMINAL_CLOSE_SESSION) {
    if (
      !isPlainObject(params) ||
      typeof params.sessionId !== 'string' ||
      params.sessionId.trim().length === 0
    ) {
      return { ok: false, message: `${normalized} requires a non-empty sessionId` }
    }
  } else if (normalized === METHOD_TERMINAL_OPEN) {
    if (
      !isPlainObject(params) ||
      typeof params.sessionId !== 'string' ||
      params.sessionId.trim().length === 0 ||
      typeof params.cols !== 'number' ||
      typeof params.rows !== 'number' ||
      params.cols <= 0 ||
      params.rows <= 0
    ) {
      return { ok: false, message: 'terminal/open requires sessionId, cols, and rows' }
    }
  } else if (normalized === METHOD_TERMINAL_ATTACH || normalized === METHOD_TERMINAL_RESIZE) {
    if (
      !isPlainObject(params) ||
      typeof params.terminalId !== 'string' ||
      params.terminalId.trim().length === 0 ||
      typeof params.cols !== 'number' ||
      typeof params.rows !== 'number' ||
      params.cols <= 0 ||
      params.rows <= 0
    ) {
      return { ok: false, message: `${normalized} requires terminalId, cols, and rows` }
    }
  } else if (normalized === METHOD_TERMINAL_INPUT) {
    if (
      !isPlainObject(params) ||
      typeof params.terminalId !== 'string' ||
      params.terminalId.trim().length === 0 ||
      typeof params.data !== 'string'
    ) {
      return { ok: false, message: 'terminal/input requires terminalId and data' }
    }
  } else if (normalized === METHOD_TERMINAL_CLOSE) {
    if (
      !isPlainObject(params) ||
      typeof params.terminalId !== 'string' ||
      params.terminalId.trim().length === 0
    ) {
      return { ok: false, message: 'terminal/close requires a non-empty terminalId' }
    }
  } else if (normalized === METHOD_LORO_SEND) {
    if (!isPlainObject(params) || typeof params.type !== 'string' || params.type.length === 0) {
      return { ok: false, message: 'loro/send requires a message object with type' }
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

interface BridgeConfig {
  ipcPath: string
  uiToken: string
  clientInstanceId?: string
  daemonRunFilePath?: string
  fallbackTerminalSocketPath?: string
}

interface DaemonRunInfo {
  socketPath?: string
  controlSocketPath?: string
  terminalSocketPath?: string
  dataPlaneSocketPath?: string
  token?: string
}

function readDaemonRunInfo(runFilePath: string | undefined): DaemonRunInfo | null {
  if (!runFilePath) return null
  try {
    const raw = JSON.parse(fs.readFileSync(runFilePath, 'utf8'))
    if (!isPlainObject(raw)) return null
    return {
      ...(typeof raw.socketPath === 'string' ? { socketPath: raw.socketPath } : {}),
      ...(typeof raw.controlSocketPath === 'string'
        ? { controlSocketPath: raw.controlSocketPath }
        : {}),
      ...(typeof raw.terminalSocketPath === 'string'
        ? { terminalSocketPath: raw.terminalSocketPath }
        : {}),
      ...(typeof raw.dataPlaneSocketPath === 'string'
        ? { dataPlaneSocketPath: raw.dataPlaneSocketPath }
        : {}),
      ...(typeof raw.token === 'string' ? { token: raw.token } : {})
    }
  } catch {
    return null
  }
}

function createNdjsonLineReader(options: {
  onLine: (line: string) => void
  maxBufferBytes?: number
  onOverflow?: () => void
}): (chunk: Uint8Array) => void {
  const decoder = new StringDecoder('utf8')
  let buffer = ''
  let skippingOversized = false

  return (chunk: Uint8Array) => {
    const text = decoder.write(Buffer.from(chunk))
    buffer += text
    let newlineIndex = buffer.indexOf('\n')
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).trim()
      buffer = buffer.slice(newlineIndex + 1)
      if (skippingOversized) {
        skippingOversized = false
      } else if (line) {
        options.onLine(line)
      }
      newlineIndex = buffer.indexOf('\n')
    }
    if (
      options.maxBufferBytes !== undefined &&
      !skippingOversized &&
      Buffer.byteLength(buffer, 'utf8') > options.maxBufferBytes
    ) {
      buffer = ''
      skippingOversized = true
      options.onOverflow?.()
    }
  }
}

function httpJsonOverUds(options: {
  socketPath: string
  method: 'GET' | 'POST'
  path: string
  headers: Record<string, string>
  body?: string
  timeoutMs: number
}): Promise<{ status: number; payload: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: options.socketPath,
        method: options.method,
        path: options.path,
        headers: options.headers
      },
      (res) => {
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer) => {
          total += chunk.byteLength
          if (total > LOCAL_IPC_MAX_BODY_BYTES) {
            req.destroy(new Error('local_ipc_response_too_large'))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let payload: unknown = null
          try {
            payload = text ? JSON.parse(text) : null
          } catch {
            reject(new Error(`invalid_json_response:${res.statusCode ?? 0}`))
            return
          }
          resolve({ status: res.statusCode ?? 0, payload })
        })
        res.on('error', reject)
      }
    )
    req.setTimeout(options.timeoutMs, () => {
      req.destroy(new Error(`local_ipc_timeout:${options.timeoutMs}ms`))
    })
    req.on('error', reject)
    if (options.body !== undefined) {
      req.write(options.body)
    }
    req.end()
  })
}

interface PendingBridgeRpc {
  originalId: RequestId
  method: string
  docSubKey?: string
  accountEpoch: number
  workspaceEpoch: number
}

interface PendingTerminalRpc {
  originalId: RequestId
  method: typeof METHOD_TERMINAL_LIST | typeof METHOD_TERMINAL_OPEN
  timeout: ReturnType<typeof setTimeout>
  accountEpoch: number
  workspaceEpoch: number
}

interface WindowBridgeContext {
  createSocket: (ipcPath: string) => BridgeSocket
  createTerminalSocket: (ipcPath: string) => BridgeSocket
  createDataPlaneSocket: (ipcPath: string) => BridgeSocket
  resolveTerminalSocketPath: () => string | null
  resolveDataPlaneEndpoint: () => { socketPath: string; token: string } | null
  isLocalAgentEnabled: () => boolean
  executeLocalProjectRead: (request: Record<string, unknown>) => Promise<unknown>
  getAccountEpoch: () => number
  getWorkspaceEpoch: () => number
  isShuttingDown: () => boolean
  maxWindowQueueBytes: number
  maxWindowQueueMessages: number
  onWindowReady: (windowId: number, portLeaseId: string, connectionEpoch: number) => void
  onWindowDisconnected: (windowId: number, portLeaseId: string, reason: string) => void
  onServerShutdown: (reason: string) => void
  onFatal: (code: string, message: string) => void
}

class WindowBridgeConnection {
  readonly windowId: number
  readonly portLeaseId: string
  readonly port: BridgeMessagePort
  scope: AppServerWindowScope
  closed = false

  private readonly ctx: WindowBridgeContext
  private readonly outboundCredit: CreditChannel<
    Exclude<AppServerPortServerMessage, { type: 'credit' }>
  >
  private readonly inboundCredit: CreditChannel<never>
  private readonly pendingRpcs = new Map<string, PendingBridgeRpc>()
  private readonly subscribedDocs = new Set<string>()
  private readonly pendingTerminalRpcs = new Map<string, PendingTerminalRpc>()
  private readonly attachedTerminalIds = new Set<string>()
  private readonly pendingTerminalWrites: string[] = []

  private socket: BridgeSocket | null = null
  private terminalSocket: BridgeSocket | null = null
  private terminalConnected = false
  private terminalConnecting = false
  private terminalReqSeq = 0
  private dataPlaneSocket: BridgeSocket | null = null
  private dataPlaneConnected = false
  private dataPlaneConnecting = false
  private dataPlaneSubscribed = false
  private dataPlaneRedialTimer: ReturnType<typeof setTimeout> | null = null
  private dataPlaneRedialAttempt = 0
  private dataPlanePingTimer: ReturnType<typeof setInterval> | null = null
  private dataPlaneLastInboundAt = 0
  private dataPlaneWriteBlocked = false
  private dataPlaneDrainArmed = false
  private readonly pendingDataPlaneWrites: string[] = []
  private pendingDataPlaneBytes = 0
  private decoder = new WireFrameStreamDecoder()
  private reassembler = new WireFrameReassembler()
  private seqAck = new WireSeqAckWindow()
  private nextRpcSeq = 1
  private handshakePhase: 'idle' | 'awaiting-initialize' | 'ready' = 'idle'
  private initializeRpcId: string | null = null
  private connectionEpoch = 0
  private waitingForSocketDrain = false
  private socketDrainArmed = false
  private inboundAckScheduled = false
  private resubscribeRequired = false
  private subscribedEvents = false

  constructor(
    windowId: number,
    portLeaseId: string,
    port: BridgeMessagePort,
    scope: AppServerWindowScope,
    ctx: WindowBridgeContext
  ) {
    this.windowId = windowId
    this.portLeaseId = portLeaseId
    this.port = port
    this.scope = {
      ...scope,
      workspaceIds: [...scope.workspaceIds]
    }
    this.ctx = ctx
    this.outboundCredit = new CreditChannel<
      Exclude<AppServerPortServerMessage, { type: 'credit' }>
    >({
      connectionEpoch: 0,
      maxQueueBytes: ctx.maxWindowQueueBytes,
      maxQueueMessages: ctx.maxWindowQueueMessages
    })
    this.inboundCredit = new CreditChannel<never>({
      connectionEpoch: 0,
      maxQueueBytes: ctx.maxWindowQueueBytes,
      maxQueueMessages: ctx.maxWindowQueueMessages
    })
  }

  get isDisconnected(): boolean {
    return !this.closed && this.socket === null && this.handshakePhase === 'idle'
  }

  connect(cfg: BridgeConfig): void {
    if (this.closed || this.ctx.isShuttingDown()) return
    if (this.socket) {
      const old = this.socket
      this.socket = null
      old.destroy()
    }
    this.decoder = new WireFrameStreamDecoder()
    this.reassembler = new WireFrameReassembler()
    this.seqAck = new WireSeqAckWindow()
    this.handshakePhase = 'awaiting-initialize'
    this.initializeRpcId = null
    this.waitingForSocketDrain = false
    this.socketDrainArmed = false

    const conn = this.ctx.createSocket(cfg.ipcPath)
    this.socket = conn

    conn.on('data', (chunk) => {
      if (this.closed || this.ctx.isShuttingDown() || this.socket !== conn) return
      try {
        const frames = this.decoder.pushChunk(chunk)
        for (const frame of frames) {
          this.handleServerMessage(frame)
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        this.ctx.onFatal('protocol_mismatch', message)
        conn.destroy()
      }
    })

    conn.on('error', (err: NodeJS.ErrnoException) => {
      if (this.closed || this.ctx.isShuttingDown() || this.socket !== conn) return
      if (err.code === 'ENOSPC' || err.code === 'EMFILE') {
        this.ctx.onFatal(err.code, err.message)
        return
      }
      this.handleSocketDrop('socket_error', err.message)
    })

    conn.on('close', () => {
      if (this.socket !== conn) return
      this.socket = null
      const wasActive = this.handshakePhase !== 'idle'
      this.handshakePhase = 'idle'
      this.waitingForSocketDrain = false
      this.socketDrainArmed = false
      if (!this.closed && !this.ctx.isShuttingDown() && wasActive) {
        this.handleSocketDrop('socket_closed', 'Bridge socket closed')
      }
    })

    conn.once('connect', () => {
      if (this.closed || this.ctx.isShuttingDown() || this.socket !== conn) return
      const reqId = `init:${this.nextRpcSeq++}`
      this.initializeRpcId = reqId
      const initReq: JsonRpcRequest<InitializeParams> = {
        jsonrpc: JSONRPC_VERSION,
        id: reqId,
        method: METHOD_INITIALIZE,
        params: {
          protocolVersion: APP_PROTOCOL_VERSION,
          role: 'ui_client',
          token: cfg.uiToken,
          clientInstanceId: `${cfg.clientInstanceId ?? 'bridge'}-w${this.windowId}-${this.portLeaseId}`,
          capabilities: ['wire_v1', 'doc_bridge']
        }
      }
      this.sendJsonRpcWire(initReq)
    })
  }

  private allocateSeq(): number {
    return this.seqAck.allocateSeqId()
  }

  private allocateStreamId(): number {
    return this.seqAck.allocateStreamId()
  }

  private scheduleInboundAckFlush(): void {
    if (this.closed || this.inboundAckScheduled || this.waitingForSocketDrain) return
    this.inboundAckScheduled = true
    queueMicrotask(() => {
      this.inboundAckScheduled = false
      if (this.closed || this.waitingForSocketDrain || this.ctx.isShuttingDown()) return
      const ack = this.inboundCredit.flushPendingAck()
      if (ack) {
        try {
          this.port.postMessage({ type: 'credit', ...ack })
        } catch {}
      }
    })
  }

  private armSocketDrain(): void {
    const sock = this.socket
    if (!sock || this.socketDrainArmed || this.closed || this.ctx.isShuttingDown()) return
    this.socketDrainArmed = true
    sock.once('drain', () => {
      if (this.socket !== sock) return
      this.socketDrainArmed = false
      if (this.closed) return
      this.waitingForSocketDrain = false
      const granted = this.inboundCredit.flushPendingAck()
      if (granted !== null) {
        try {
          this.port.postMessage({ type: 'credit', ...granted })
        } catch {}
      }
    })
  }

  private writeWireFramesToSocket(
    frames: WireFrame[],
    trackDrain = false
  ): { wrote: boolean; allOk: boolean } {
    if (!this.socket || this.closed || this.ctx.isShuttingDown()) {
      return { wrote: false, allOk: false }
    }
    let allOk = true
    for (const frame of frames) {
      const encoded = encodeWireFrame(frame)
      if (!this.socket.write(encoded)) {
        allOk = false
      }
    }
    if (trackDrain && !allOk) {
      this.waitingForSocketDrain = true
      this.armSocketDrain()
    }
    return { wrote: true, allOk }
  }

  private sendJsonRpcWire(
    payloadObj: JsonRpcRequest | JsonRpcNotification,
    targetSocket?: BridgeSocket
  ): void {
    const sock = targetSocket ?? this.socket
    if (!sock) return
    const bytes = encodeWireText(JSON.stringify(payloadObj))
    const frames = splitIntoWireChunks({
      kind: 'rpc_json',
      streamId: bytes.byteLength > 64 * 1024 ? this.allocateStreamId() : 0,
      ackId: this.seqAck.lastReceivedSeqId,
      payload: bytes,
      nextSeq: () => this.allocateSeq()
    })
    for (const frame of frames) {
      sock.write(encodeWireFrame(frame))
    }
  }

  private unsubscribeSlowWindow(): void {
    if (this.closed) return
    this.resubscribeRequired = true
    if (this.handshakePhase === 'ready' && this.socket && !this.ctx.isShuttingDown()) {
      for (const docSubKey of this.subscribedDocs) {
        const { workspaceId, docId } = parseDocSubscriptionKey(docSubKey)
        this.sendJsonRpcWire({
          jsonrpc: JSONRPC_VERSION,
          id: `cleanup:${this.windowId}:${this.nextRpcSeq++}`,
          method: METHOD_DOC_BRIDGE_CLOSE,
          params: {
            ...(workspaceId ? { workspaceId } : {}),
            docId
          }
        })
      }
      if (this.subscribedEvents) {
        this.sendJsonRpcWire({
          jsonrpc: JSONRPC_VERSION,
          id: `cleanup:${this.windowId}:${this.nextRpcSeq++}`,
          method: METHOD_CLIENT_UNSUBSCRIBE_EVENTS,
          params: {}
        })
      }
    }
    this.subscribedDocs.clear()
    this.subscribedEvents = false
    this.pendingRpcs.clear()
    try {
      this.port.postMessage({
        type: 'error',
        code: 'resubscribe_required',
        message: 'Window outbound queue exceeded; resubscribe required'
      })
    } catch {}
  }

  private postToWindowWithBackpressure(
    message: Exclude<AppServerPortServerMessage, { type: 'credit' }>,
    byteCost?: number
  ): void {
    if (this.closed) return
    if (this.resubscribeRequired && message.type !== 'ready' && message.type !== 'fence-updated') {
      return
    }
    const rawCost =
      byteCost !== undefined && byteCost > 0 ? byteCost : measurePortMessageBytes(message)
    const outcome = this.outboundCredit.trySendOrEnqueue(message, rawCost)
    if (outcome.status === 'sent') {
      this.port.postMessage({
        ...message,
        creditBytes: outcome.chargeBytes,
        creditEpoch: outcome.connectionEpoch
      })
      return
    }
    if (outcome.status === 'overflow') {
      this.unsubscribeSlowWindow()
    }
  }

  private sendBinaryToWindow(
    kind: 'doc_open_snapshot' | 'doc_remote_update' | 'encrypted_attachment_chunk',
    header: HybridFrameHeader | undefined,
    payload: Uint8Array,
    streamId: number,
    seqId: number
  ): void {
    if (this.closed || this.resubscribeRequired) return
    if (payload.byteLength <= APP_SERVER_PORT_MAX_CHUNK_BYTES) {
      const view = new Uint8Array(payload.byteLength)
      view.set(payload)
      this.postToWindowWithBackpressure(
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
      if (this.closed || this.resubscribeRequired) break
      const start = idx * APP_SERVER_PORT_MAX_CHUNK_BYTES
      const end = Math.min(start + APP_SERVER_PORT_MAX_CHUNK_BYTES, payload.byteLength)
      const slice = payload.subarray(start, end)
      const view = new Uint8Array(slice.byteLength)
      view.set(slice)
      this.postToWindowWithBackpressure(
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

  private handleSocketDrop(code: string, reason: string): void {
    const sock = this.socket
    this.socket = null
    this.handshakePhase = 'idle'
    this.initializeRpcId = null
    this.waitingForSocketDrain = false
    this.socketDrainArmed = false
    if (sock) {
      try {
        sock.destroy()
      } catch {}
    }

    const pendingList = [...this.pendingRpcs.values()]
    this.pendingRpcs.clear()
    this.subscribedDocs.clear()
    this.subscribedEvents = false

    for (const pending of pendingList) {
      this.postToWindowWithBackpressure({
        type: 'rpc-response',
        id: pending.originalId,
        error: { code: -32005, message: reason }
      })
    }
    try {
      this.port.postMessage({ type: 'error', code, message: reason })
    } catch {}
    this.ctx.onWindowDisconnected(this.windowId, this.portLeaseId, reason)
  }

  private handleServerMessage(raw: WireFrame): void {
    this.seqAck.recordIncoming(raw.seqId, raw.ackId)
    if (raw.kind === 'ping') {
      this.writeWireFramesToSocket([createControlWireFrame('pong', this.seqAck.lastReceivedSeqId)])
      return
    }
    if (raw.kind === 'close') {
      this.ctx.onServerShutdown(raw.header?.closeReason ?? 'server_closed')
      return
    }
    if (raw.kind === 'ack' || raw.kind === 'pong') {
      return
    }

    const assembled = this.reassembler.push(raw)
    if (!assembled) return

    const currentAccountEpoch = this.ctx.getAccountEpoch()
    const currentWorkspaceEpoch = this.ctx.getWorkspaceEpoch()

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
        if (this.handshakePhase === 'awaiting-initialize' && idStr === this.initializeRpcId) {
          this.initializeRpcId = null
          if (parsed.error && isPlainObject(parsed.error)) {
            const errCode = Number(parsed.error.code)
            const msg =
              typeof parsed.error.message === 'string' ? parsed.error.message : 'Initialize failed'
            this.ctx.onFatal(errCode === -32006 ? 'unauthorized' : 'protocol_mismatch', msg)
            return
          }
          const result = parsed.result as InitializeResult | undefined
          if (
            !result ||
            result.protocolVersion !== APP_PROTOCOL_VERSION ||
            result.role !== 'ui_client'
          ) {
            this.ctx.onFatal('protocol_mismatch', 'Incompatible lody-app-server handshake response')
            return
          }
          this.connectionEpoch = result.connectionEpoch
          this.outboundCredit.resetEpoch(this.connectionEpoch)
          this.inboundCredit.resetEpoch(this.connectionEpoch)
          const initializedNote: JsonRpcNotification<InitializedNotification> = {
            jsonrpc: JSONRPC_VERSION,
            method: METHOD_INITIALIZED,
            params: {
              protocolVersion: APP_PROTOCOL_VERSION,
              role: 'ui_client'
            }
          }
          this.sendJsonRpcWire(initializedNote)
          this.handshakePhase = 'ready'
          this.postToWindowWithBackpressure({
            type: 'ready',
            connectionEpoch: this.connectionEpoch,
            accountEpoch: currentAccountEpoch,
            workspaceEpoch: currentWorkspaceEpoch
          })
          this.ctx.onWindowReady(this.windowId, this.portLeaseId, this.connectionEpoch)
          return
        }

        const pending = this.pendingRpcs.get(idStr)
        if (!pending) return
        this.pendingRpcs.delete(idStr)

        if (
          pending.accountEpoch !== currentAccountEpoch ||
          pending.workspaceEpoch !== currentWorkspaceEpoch ||
          this.scope.accountEpoch !== currentAccountEpoch ||
          this.scope.workspaceEpoch !== currentWorkspaceEpoch
        ) {
          return
        }

        if (pending.method === METHOD_DOC_BRIDGE_OPEN && pending.docSubKey) {
          if (parsed.error) {
            this.subscribedDocs.delete(pending.docSubKey)
          } else {
            this.subscribedDocs.add(pending.docSubKey)
          }
        }

        this.postToWindowWithBackpressure(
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
        if (
          this.scope.accountEpoch !== currentAccountEpoch ||
          this.scope.workspaceEpoch !== currentWorkspaceEpoch
        ) {
          return
        }
        const wsId =
          isPlainObject(parsed.params) && typeof parsed.params.workspaceId === 'string'
            ? parsed.params.workspaceId
            : undefined
        if (!isWorkspaceAuthorizedForScope(this.scope, wsId)) {
          return
        }
        this.postToWindowWithBackpressure(
          {
            type: 'rpc-notification',
            method: parsed.method,
            ...(parsed.params !== undefined ? { params: parsed.params } : {})
          },
          assembled.payload.byteLength
        )
      }
      return
    }

    if (
      assembled.kind === 'doc_open_snapshot' ||
      assembled.kind === 'doc_remote_update' ||
      assembled.kind === 'encrypted_attachment_chunk'
    ) {
      if (
        this.scope.accountEpoch !== currentAccountEpoch ||
        this.scope.workspaceEpoch !== currentWorkspaceEpoch
      ) {
        return
      }
      const header = assembled.header
      const wsId = header?.workspaceId
      if (!isWorkspaceAuthorizedForScope(this.scope, wsId)) {
        return
      }
      const streamKey = header?.streamKey
      if (!header?.correlationId && streamKey) {
        const scopedDocSubKey = toDocSubscriptionKey(wsId, streamKey)
        if (
          !this.subscribedDocs.has(scopedDocSubKey) &&
          !(wsId !== undefined && this.subscribedDocs.has(streamKey))
        ) {
          return
        }
      }
      this.sendBinaryToWindow(
        assembled.kind,
        header,
        assembled.payload,
        assembled.streamId,
        assembled.seqId
      )
    }
  }

  handleWindowMessage(rawData: unknown): void {
    if (this.closed || this.ctx.isShuttingDown()) return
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
        this.postToWindowWithBackpressure({
          type: 'error',
          code: 'invalid_message',
          message: 'Rejected malformed Renderer bridge message'
        })
      } finally {
        if (!this.waitingForSocketDrain) {
          const ack = this.inboundCredit.recordConsumed(rawCredit, true)
          if (ack) {
            this.port.postMessage({ type: 'credit', ...ack })
          } else if (this.inboundCredit.hasPendingAck) {
            this.scheduleInboundAckFlush()
          }
        } else {
          this.inboundCredit.recordConsumed(rawCredit, false)
        }
      }
      return
    }

    if (msg.type === 'credit') {
      const drained = this.outboundCredit.applyAck(msg)
      for (const item of drained) {
        if (this.closed) break
        this.port.postMessage({
          ...item.item,
          creditBytes: item.chargeBytes,
          creditEpoch: item.connectionEpoch
        })
      }
      if (this.terminalSocket && this.outboundCredit.available > 0) {
        this.terminalSocket.resume()
      }
      if (this.dataPlaneSocket && this.outboundCredit.available > 0) {
        this.dataPlaneSocket.resume()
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

      const currentAccountEpoch = this.ctx.getAccountEpoch()
      const currentWorkspaceEpoch = this.ctx.getWorkspaceEpoch()

      if (
        this.scope.accountEpoch !== currentAccountEpoch ||
        this.scope.workspaceEpoch !== currentWorkspaceEpoch
      ) {
        if (msg.type === 'rpc-request') {
          this.postToWindowWithBackpressure({
            type: 'rpc-response',
            id: msg.id,
            error: { code: -32004, message: 'Access fence invalidated' }
          })
        } else if (binaryCorrId) {
          this.postToWindowWithBackpressure({
            type: 'rpc-response',
            id: binaryCorrId,
            error: { code: -32004, message: 'Access fence invalidated' }
          })
        }
        return
      }

      if (
        msg.type === 'rpc-request' &&
        (msg.method === METHOD_TERMINAL_LIST ||
          msg.method === METHOD_TERMINAL_OPEN ||
          msg.method === METHOD_LOCAL_PROJECT_READ ||
          msg.method === METHOD_LORO_IS_CONNECTED)
      ) {
        const authz = authorizeUiClientRpc(msg.method, msg.params, this.scope)
        if (!authz.ok) {
          this.postToWindowWithBackpressure({
            type: 'rpc-response',
            id: msg.id,
            error: { code: -32002, message: authz.message }
          })
          return
        }
        if (msg.method === METHOD_LORO_IS_CONNECTED) {
          this.postToWindowWithBackpressure({
            type: 'rpc-response',
            id: msg.id,
            result: this.dataPlaneConnected
          })
          return
        }
        if (msg.method === METHOD_LOCAL_PROJECT_READ) {
          const reqObj = (msg.params as { request: Record<string, unknown> }).request
          const reqAccountEpoch = currentAccountEpoch
          const reqWorkspaceEpoch = currentWorkspaceEpoch
          void this.ctx
            .executeLocalProjectRead(reqObj)
            .then((result) => {
              if (
                this.closed ||
                this.ctx.getAccountEpoch() !== reqAccountEpoch ||
                this.ctx.getWorkspaceEpoch() !== reqWorkspaceEpoch ||
                this.scope.accountEpoch !== reqAccountEpoch ||
                this.scope.workspaceEpoch !== reqWorkspaceEpoch
              ) {
                return
              }
              this.postToWindowWithBackpressure({
                type: 'rpc-response',
                id: msg.id,
                result
              })
            })
            .catch((err) => {
              if (this.closed) return
              this.postToWindowWithBackpressure({
                type: 'rpc-response',
                id: msg.id,
                error: {
                  code: -32005,
                  message: err instanceof Error ? err.message : String(err)
                }
              })
            })
          return
        }
        this.handleTerminalRequest(
          msg.id,
          msg.method,
          msg.params as Record<string, unknown>,
          currentAccountEpoch,
          currentWorkspaceEpoch
        )
        return
      }

      if (
        msg.type === 'rpc-notification' &&
        (msg.method === METHOD_TERMINAL_ATTACH ||
          msg.method === METHOD_TERMINAL_INPUT ||
          msg.method === METHOD_TERMINAL_RESIZE ||
          msg.method === METHOD_TERMINAL_CLOSE ||
          msg.method === METHOD_TERMINAL_CLOSE_SESSION)
      ) {
        const authz = authorizeUiClientRpc(msg.method, msg.params, this.scope)
        if (!authz.ok) {
          this.postToWindowWithBackpressure({
            type: 'error',
            code: 'forbidden',
            message: authz.message
          })
          return
        }
        this.handleTerminalNotification(msg.method, msg.params as Record<string, unknown>)
        return
      }

      if (
        msg.type === 'rpc-notification' &&
        (msg.method === METHOD_LORO_SUBSCRIBE || msg.method === METHOD_LORO_SEND)
      ) {
        const authz = authorizeUiClientRpc(msg.method, msg.params, this.scope)
        if (!authz.ok) {
          this.postToWindowWithBackpressure({
            type: 'error',
            code: 'forbidden',
            message: authz.message
          })
          return
        }
        if (msg.method === METHOD_LORO_SUBSCRIBE) {
          this.subscribeDataPlane()
        } else {
          this.sendDataPlaneMessage(msg.params as Record<string, unknown>)
        }
        return
      }

      if (this.handshakePhase !== 'ready' || !this.socket) {
        if (msg.type === 'rpc-request') {
          this.postToWindowWithBackpressure({
            type: 'rpc-response',
            id: msg.id,
            error: { code: -32005, message: 'App server bridge is not connected' }
          })
        } else if (binaryCorrId) {
          this.postToWindowWithBackpressure({
            type: 'rpc-response',
            id: binaryCorrId,
            error: { code: -32005, message: 'App server bridge is not connected' }
          })
        }
        return
      }

      if (msg.type === 'rpc-request') {
        const authz = authorizeUiClientRpc(msg.method, msg.params, this.scope)
        if (!authz.ok) {
          this.postToWindowWithBackpressure({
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
          this.resubscribeRequired = false
          this.subscribedEvents = true
        } else if (msg.method === METHOD_CLIENT_UNSUBSCRIBE_EVENTS) {
          this.subscribedEvents = false
        } else if (msg.method === METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES && docSubKey) {
          this.resubscribeRequired = false
          this.subscribedDocs.add(docSubKey)
        } else if (msg.method === METHOD_DOC_BRIDGE_CLOSE && docSubKey) {
          this.subscribedDocs.delete(docSubKey)
        } else if (msg.method === METHOD_DOC_BRIDGE_OPEN) {
          this.resubscribeRequired = false
          if (docSubKey) {
            this.subscribedDocs.add(docSubKey)
          }
        }

        const bridgeId = `w${this.windowId}:${this.nextRpcSeq++}`
        this.pendingRpcs.set(bridgeId, {
          originalId: msg.id,
          method: msg.method,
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
          streamId: reqBytes.byteLength > 64 * 1024 ? this.allocateStreamId() : 0,
          ackId: this.seqAck.lastReceivedSeqId,
          payload: reqBytes,
          nextSeq: () => this.allocateSeq()
        })
        const res = this.writeWireFramesToSocket(frames, true)
        wroteToSocket = res.wrote
        writeOk = res.allOk
        return
      }

      if (msg.type === 'rpc-notification') {
        const authz = authorizeUiClientRpc(msg.method, msg.params, this.scope)
        if (!authz.ok) {
          this.postToWindowWithBackpressure({
            type: 'error',
            code: 'forbidden',
            message: authz.message
          })
          return
        }
        if (msg.method === METHOD_CLIENT_UNSUBSCRIBE_EVENTS) {
          this.subscribedEvents = false
        } else if (msg.method === METHOD_DOC_BRIDGE_CLOSE && authz.docId) {
          this.subscribedDocs.delete(toDocSubscriptionKey(authz.workspaceId, authz.docId))
        }
        const note: JsonRpcNotification = {
          jsonrpc: JSONRPC_VERSION,
          method: msg.method,
          ...(msg.params !== undefined ? { params: msg.params } : {})
        }
        const noteBytes = encodeWireText(JSON.stringify(note))
        const frames = splitIntoWireChunks({
          kind: 'rpc_json',
          streamId: noteBytes.byteLength > 64 * 1024 ? this.allocateStreamId() : 0,
          ackId: this.seqAck.lastReceivedSeqId,
          payload: noteBytes,
          nextSeq: () => this.allocateSeq()
        })
        const res = this.writeWireFramesToSocket(frames, true)
        wroteToSocket = res.wrote
        writeOk = res.allOk
        return
      }

      if (msg.type === 'binary') {
        const wsId = msg.header?.workspaceId
        if (!isWorkspaceAuthorizedForScope(this.scope, wsId)) {
          const message = `Window scope forbids workspace '${wsId ?? '*'}'`
          this.postToWindowWithBackpressure({
            type: 'error',
            code: 'forbidden',
            message
          })
          if (binaryCorrId) {
            this.postToWindowWithBackpressure({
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
          this.postToWindowWithBackpressure({
            type: 'error',
            code: 'forbidden',
            message
          })
          if (binaryCorrId) {
            this.postToWindowWithBackpressure({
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
          payload.byteLength > 64 * 1024
            ? msg.streamId || this.allocateStreamId()
            : (msg.streamId ?? 0)

        let bridgeId: string | null = null
        let wireHeader = msg.header
        if (binaryCorrId) {
          bridgeId = `w${this.windowId}:${this.nextRpcSeq++}`
          wireHeader = { ...(msg.header ?? {}), correlationId: bridgeId }
          this.pendingRpcs.set(bridgeId, {
            originalId: binaryCorrId,
            method: msg.kind,
            accountEpoch: currentAccountEpoch,
            workspaceEpoch: currentWorkspaceEpoch
          })
        }

        let frames: WireFrame[]
        try {
          frames = splitIntoWireChunks({
            kind: msg.kind,
            streamId,
            ackId: this.seqAck.lastReceivedSeqId,
            header: wireHeader,
            payload,
            nextSeq: () => this.allocateSeq()
          })
        } catch (err) {
          if (bridgeId && binaryCorrId) {
            this.pendingRpcs.delete(bridgeId)
            this.postToWindowWithBackpressure({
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

        const res = this.writeWireFramesToSocket(frames, true)
        if (!res.wrote && bridgeId && binaryCorrId) {
          this.pendingRpcs.delete(bridgeId)
          this.postToWindowWithBackpressure({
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
        this.inboundCredit.recordConsumed(inboundCost, false)
      } else if (this.waitingForSocketDrain) {
        this.inboundCredit.recordConsumed(inboundCost, false)
      } else {
        const ack = this.inboundCredit.recordConsumed(inboundCost, true)
        if (ack) {
          try {
            this.port.postMessage({ type: 'credit', ...ack })
          } catch {}
        } else if (this.inboundCredit.hasPendingAck) {
          this.scheduleInboundAckFlush()
        }
      }
    }
  }

  private teardownTerminal(reason: string): void {
    const sock = this.terminalSocket
    this.terminalSocket = null
    this.terminalConnected = false
    this.terminalConnecting = false
    this.pendingTerminalWrites.length = 0
    this.attachedTerminalIds.clear()
    if (sock) {
      try {
        sock.destroy()
      } catch {}
    }
    this.rejectPendingTerminalRpcs(reason)
  }

  private rejectPendingTerminalRpcs(reason: string): void {
    for (const [reqId, pending] of this.pendingTerminalRpcs.entries()) {
      this.pendingTerminalRpcs.delete(reqId)
      clearTimeout(pending.timeout)
      if (!this.closed) {
        this.postToWindowWithBackpressure({
          type: 'rpc-response',
          id: pending.originalId,
          error: { code: -32005, message: reason }
        })
      }
    }
  }

  private ensureTerminalSocket(): boolean {
    if (this.closed || this.ctx.isShuttingDown()) return false
    if (this.terminalSocket) return true
    const sockPath = this.ctx.resolveTerminalSocketPath()
    if (!sockPath) return false

    const conn = this.ctx.createTerminalSocket(sockPath)
    this.terminalSocket = conn
    this.terminalConnected = false
    this.terminalConnecting = true
    const feedTerminalLines = createNdjsonLineReader({
      onLine: (line) => {
        if (this.terminalSocket !== conn || this.closed) return
        let event: unknown
        try {
          event = JSON.parse(line)
        } catch {
          this.teardownTerminal('invalid_terminal_server_event')
          return
        }
        if (!isPlainObject(event) || typeof event.type !== 'string') {
          this.teardownTerminal('invalid_terminal_server_event')
          return
        }
        this.handleTerminalEvent(event)
      }
    })

    conn.once('connect', () => {
      if (this.terminalSocket !== conn || this.closed) return
      this.terminalConnected = true
      this.terminalConnecting = false
      while (this.pendingTerminalWrites.length > 0 && this.terminalSocket === conn) {
        const line = this.pendingTerminalWrites.shift()!
        conn.write(encodeWireText(line))
      }
    })

    conn.on('data', (chunk) => {
      if (this.terminalSocket !== conn || this.closed) return
      feedTerminalLines(chunk)
    })

    conn.on('error', (err) => {
      if (this.terminalSocket !== conn) return
      const msg = err instanceof Error ? err.message : String(err)
      const reason = msg.startsWith('daemon_unavailable:') ? msg : `daemon_unavailable:${msg}`
      this.terminalSocket = null
      this.terminalConnected = false
      this.terminalConnecting = false
      this.pendingTerminalWrites.length = 0
      this.rejectPendingTerminalRpcs(reason)
      if (!this.closed) {
        this.postToWindowWithBackpressure({
          type: 'rpc-notification',
          method: METHOD_TERMINAL_EVENT,
          params: { type: 'error', code: 'daemon_unavailable', message: msg }
        })
      }
    })

    conn.on('close', () => {
      if (this.terminalSocket !== conn) return
      this.terminalSocket = null
      this.terminalConnected = false
      this.terminalConnecting = false
      this.pendingTerminalWrites.length = 0
      this.rejectPendingTerminalRpcs('terminal_socket_closed')
    })

    return true
  }

  private writeTerminalMessage(message: Record<string, unknown>): boolean {
    if (!this.ensureTerminalSocket()) return false
    const line = `${JSON.stringify(message)}\n`
    if (this.terminalConnected && this.terminalSocket && !this.terminalConnecting) {
      this.terminalSocket.write(encodeWireText(line))
    } else {
      this.pendingTerminalWrites.push(line)
    }
    return true
  }

  private handleTerminalRequest(
    originalId: RequestId,
    method: typeof METHOD_TERMINAL_LIST | typeof METHOD_TERMINAL_OPEN,
    params: Record<string, unknown>,
    accountEpoch: number,
    workspaceEpoch: number
  ): void {
    const requestId = `t${this.windowId}:${++this.terminalReqSeq}`
    const wireMsg =
      method === METHOD_TERMINAL_LIST
        ? { type: 'list', sessionId: params.sessionId, requestId }
        : {
            type: 'open',
            sessionId: params.sessionId,
            cols: params.cols,
            rows: params.rows,
            requestId
          }

    const timeout = setTimeout(() => {
      const pending = this.pendingTerminalRpcs.get(requestId)
      if (!pending) return
      this.pendingTerminalRpcs.delete(requestId)
      if (!this.closed) {
        this.postToWindowWithBackpressure({
          type: 'rpc-response',
          id: pending.originalId,
          error: { code: -32003, message: 'terminal_request_timeout' }
        })
      }
    }, TERMINAL_REQUEST_TIMEOUT_MS)

    this.pendingTerminalRpcs.set(requestId, {
      originalId,
      method,
      timeout,
      accountEpoch,
      workspaceEpoch
    })

    if (!this.writeTerminalMessage(wireMsg)) {
      this.pendingTerminalRpcs.delete(requestId)
      clearTimeout(timeout)
      this.postToWindowWithBackpressure({
        type: 'rpc-response',
        id: originalId,
        error: { code: -32005, message: 'daemon_unavailable:terminal_socket_unavailable' }
      })
    }
  }

  private handleTerminalNotification(
    method:
      | typeof METHOD_TERMINAL_ATTACH
      | typeof METHOD_TERMINAL_INPUT
      | typeof METHOD_TERMINAL_RESIZE
      | typeof METHOD_TERMINAL_CLOSE
      | typeof METHOD_TERMINAL_CLOSE_SESSION,
    params: Record<string, unknown>
  ): void {
    let wireMsg: Record<string, unknown>
    if (method === METHOD_TERMINAL_ATTACH) {
      this.attachedTerminalIds.add(params.terminalId as string)
      wireMsg = {
        type: 'attach',
        terminalId: params.terminalId,
        cols: params.cols,
        rows: params.rows
      }
    } else if (method === METHOD_TERMINAL_INPUT) {
      wireMsg = { type: 'input', terminalId: params.terminalId, data: params.data }
    } else if (method === METHOD_TERMINAL_RESIZE) {
      wireMsg = {
        type: 'resize',
        terminalId: params.terminalId,
        cols: params.cols,
        rows: params.rows
      }
    } else if (method === METHOD_TERMINAL_CLOSE) {
      wireMsg = { type: 'close', terminalId: params.terminalId }
    } else {
      wireMsg = { type: 'close_session', sessionId: params.sessionId }
    }

    if (!this.writeTerminalMessage(wireMsg)) {
      this.postToWindowWithBackpressure({
        type: 'rpc-notification',
        method: METHOD_TERMINAL_EVENT,
        params: {
          type: 'error',
          ...(typeof params.terminalId === 'string' ? { terminalId: params.terminalId } : {}),
          code: 'daemon_unavailable',
          message: 'terminal_socket_unavailable'
        }
      })
    }
  }

  private handleTerminalEvent(event: Record<string, unknown>): void {
    const currentAccountEpoch = this.ctx.getAccountEpoch()
    const currentWorkspaceEpoch = this.ctx.getWorkspaceEpoch()
    const reqId = typeof event.requestId === 'string' ? event.requestId : null

    if (
      reqId &&
      (event.type === 'terminals' || event.type === 'opened' || event.type === 'error')
    ) {
      const pending = this.pendingTerminalRpcs.get(reqId)
      if (pending) {
        this.pendingTerminalRpcs.delete(reqId)
        clearTimeout(pending.timeout)
        if (
          pending.accountEpoch !== currentAccountEpoch ||
          pending.workspaceEpoch !== currentWorkspaceEpoch ||
          this.scope.accountEpoch !== currentAccountEpoch ||
          this.scope.workspaceEpoch !== currentWorkspaceEpoch
        ) {
          return
        }
        if (event.type === 'error') {
          const code = typeof event.code === 'string' ? event.code : 'terminal_error'
          const message = typeof event.message === 'string' ? event.message : 'Terminal error'
          const prefix = `${code}:`
          this.postToWindowWithBackpressure({
            type: 'rpc-response',
            id: pending.originalId,
            error: {
              code: -32005,
              message: message.startsWith(prefix) ? message : `${prefix}${message}`
            }
          })
          return
        }
        if (pending.method === METHOD_TERMINAL_LIST && event.type === 'terminals') {
          this.postToWindowWithBackpressure({
            type: 'rpc-response',
            id: pending.originalId,
            result: event.terminals
          })
          return
        }
        if (pending.method === METHOD_TERMINAL_OPEN && event.type === 'opened') {
          const terminalId = event.terminalId as string
          this.attachedTerminalIds.add(terminalId)
          this.postToWindowWithBackpressure({
            type: 'rpc-response',
            id: pending.originalId,
            result: {
              terminalId,
              ...(typeof event.cwd === 'string' && event.cwd ? { cwd: event.cwd } : {})
            }
          })
          return
        }
        this.postToWindowWithBackpressure({
          type: 'rpc-response',
          id: pending.originalId,
          error: { code: -32603, message: `unexpected_terminal_response:${event.type}` }
        })
        return
      }
    }

    if (
      this.scope.accountEpoch !== currentAccountEpoch ||
      this.scope.workspaceEpoch !== currentWorkspaceEpoch
    ) {
      return
    }
    const terminalId = typeof event.terminalId === 'string' ? event.terminalId : null
    if (terminalId && !this.attachedTerminalIds.has(terminalId)) {
      return
    }
    this.postToWindowWithBackpressure({
      type: 'rpc-notification',
      method: METHOD_TERMINAL_EVENT,
      params: event
    })
    if (this.terminalSocket && this.outboundCredit.available <= 0) {
      this.terminalSocket.pause()
    }
    if (event.type === 'exit' && terminalId) {
      this.attachedTerminalIds.delete(terminalId)
    }
  }

  setLocalAgentEnabled(enabled: boolean): void {
    if (this.closed) return
    if (enabled) {
      if (this.dataPlaneSubscribed) {
        this.ensureDataPlaneConnected()
      }
      return
    }
    this.clearDataPlaneRedialTimer()
    this.dropDataPlaneSocket(new Error('loro_data_plane_relay_disabled'))
  }

  wakeDataPlane(): void {
    if (
      this.closed ||
      !this.dataPlaneSubscribed ||
      !this.ctx.isLocalAgentEnabled() ||
      this.dataPlaneConnected
    ) {
      return
    }
    this.clearDataPlaneRedialTimer()
    this.dataPlaneRedialAttempt = 0
    this.ensureDataPlaneConnected()
  }

  private subscribeDataPlane(): void {
    const wasSubscribed = this.dataPlaneSubscribed
    this.dataPlaneSubscribed = true
    if (!wasSubscribed) {
      this.postToWindowWithBackpressure({
        type: 'rpc-notification',
        method: METHOD_LORO_STATUS,
        params: this.dataPlaneConnected
      })
    }
    if (this.ctx.isLocalAgentEnabled()) {
      this.ensureDataPlaneConnected()
    }
  }

  private sendDataPlaneMessage(message: Record<string, unknown>): void {
    if (!this.dataPlaneSubscribed) {
      this.subscribeDataPlane()
    }
    if (!this.ctx.isLocalAgentEnabled()) return
    if (!this.dataPlaneConnected || !this.dataPlaneSocket) {
      this.ensureDataPlaneConnected()
      return
    }
    const line = `${JSON.stringify(message)}\n`
    if (this.dataPlaneWriteBlocked || this.pendingDataPlaneWrites.length > 0) {
      if (this.pendingDataPlaneBytes + line.length > DATA_PLANE_PENDING_WRITES_MAX_BYTES) {
        this.dropDataPlaneSocket(new Error('loro_data_plane_socket_backpressure'))
        this.scheduleDataPlaneRedial()
        return
      }
      this.pendingDataPlaneWrites.push(line)
      this.pendingDataPlaneBytes += line.length
      return
    }
    if (!this.dataPlaneSocket.write(encodeWireText(line))) {
      this.dataPlaneWriteBlocked = true
      this.armDataPlaneDrain(this.dataPlaneSocket)
    }
  }

  private armDataPlaneDrain(sock: BridgeSocket): void {
    if (this.dataPlaneDrainArmed || this.dataPlaneSocket !== sock) return
    this.dataPlaneDrainArmed = true
    sock.once('drain', () => {
      if (this.dataPlaneSocket !== sock) return
      this.dataPlaneDrainArmed = false
      this.dataPlaneWriteBlocked = false
      while (this.pendingDataPlaneWrites.length > 0 && this.dataPlaneSocket === sock) {
        const nextLine = this.pendingDataPlaneWrites.shift()!
        this.pendingDataPlaneBytes -= nextLine.length
        if (!sock.write(encodeWireText(nextLine))) {
          this.dataPlaneWriteBlocked = true
          this.armDataPlaneDrain(sock)
          return
        }
      }
    })
  }

  private ensureDataPlaneConnected(): void {
    if (this.closed || this.ctx.isShuttingDown() || !this.ctx.isLocalAgentEnabled()) return
    if (this.dataPlaneConnected && this.dataPlaneSocket) return
    if (this.dataPlaneConnecting) return

    const endpoint = this.ctx.resolveDataPlaneEndpoint()
    if (!endpoint) {
      this.scheduleDataPlaneRedial()
      return
    }

    const conn = this.ctx.createDataPlaneSocket(endpoint.socketPath)
    this.dataPlaneSocket = conn
    this.dataPlaneConnecting = true
    let authenticated = false

    const authTimeout = setTimeout(() => {
      if (this.dataPlaneSocket === conn && !authenticated) {
        conn.destroy(new Error('local_ipc_auth_timeout'))
      }
    }, DATA_PLANE_AUTH_TIMEOUT_MS)
    authTimeout.unref?.()

    const feedDataPlaneLines = createNdjsonLineReader({
      maxBufferBytes: DATA_PLANE_MAX_FRAME_BYTES,
      onLine: (line) => {
        if (this.dataPlaneSocket !== conn || this.closed) return
        if (!authenticated) {
          let hello: unknown
          try {
            hello = JSON.parse(line)
          } catch {
            conn.destroy()
            return
          }
          if (!isPlainObject(hello) || hello.type !== 'authenticated') {
            conn.destroy()
            return
          }
          authenticated = true
          clearTimeout(authTimeout)
          this.dataPlaneConnecting = false
          this.dataPlaneRedialAttempt = 0
          this.dataPlaneLastInboundAt = Date.now()
          this.startDataPlanePingLoop(conn)
          this.setDataPlaneConnected(true)
          return
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          conn.destroy()
          return
        }
        if (!isPlainObject(parsed) || typeof parsed.type !== 'string') return
        if (parsed.type === 'pong') return
        const currentAccountEpoch = this.ctx.getAccountEpoch()
        const currentWorkspaceEpoch = this.ctx.getWorkspaceEpoch()
        if (
          this.scope.accountEpoch !== currentAccountEpoch ||
          this.scope.workspaceEpoch !== currentWorkspaceEpoch
        ) {
          return
        }
        const wsId = typeof parsed.workspaceId === 'string' ? parsed.workspaceId : undefined
        if (!isWorkspaceAuthorizedForScope(this.scope, wsId)) return
        this.postToWindowWithBackpressure({
          type: 'rpc-notification',
          method: METHOD_LORO_EVENT,
          params: parsed
        })
        if (this.dataPlaneSocket === conn && this.outboundCredit.available <= 0) {
          conn.pause()
        }
      }
    })

    conn.once('connect', () => {
      if (this.dataPlaneSocket !== conn || this.closed) return
      conn.write(
        encodeWireText(`${JSON.stringify({ type: 'authenticate', token: endpoint.token })}\n`)
      )
    })

    conn.on('data', (chunk) => {
      if (this.dataPlaneSocket !== conn || this.closed) return
      this.dataPlaneLastInboundAt = Date.now()
      feedDataPlaneLines(chunk)
    })

    conn.on('error', () => {
      clearTimeout(authTimeout)
      if (this.dataPlaneSocket !== conn) return
      this.dataPlaneConnecting = false
    })

    conn.on('close', () => {
      clearTimeout(authTimeout)
      if (this.dataPlaneSocket !== conn) return
      this.dropDataPlaneSocket()
      this.scheduleDataPlaneRedial()
    })
  }

  private setDataPlaneConnected(next: boolean): void {
    if (this.dataPlaneConnected === next) return
    this.dataPlaneConnected = next
    if (!this.closed && this.dataPlaneSubscribed) {
      this.postToWindowWithBackpressure({
        type: 'rpc-notification',
        method: METHOD_LORO_STATUS,
        params: next
      })
    }
  }

  private dropDataPlaneSocket(error?: Error): void {
    const sock = this.dataPlaneSocket
    this.dataPlaneSocket = null
    this.dataPlaneConnecting = false
    this.dataPlaneWriteBlocked = false
    this.dataPlaneDrainArmed = false
    this.pendingDataPlaneWrites.length = 0
    this.pendingDataPlaneBytes = 0
    this.stopDataPlanePingLoop()
    this.setDataPlaneConnected(false)
    if (sock) {
      try {
        sock.destroy(error)
      } catch {}
    }
  }

  private scheduleDataPlaneRedial(): void {
    if (
      this.closed ||
      this.ctx.isShuttingDown() ||
      !this.ctx.isLocalAgentEnabled() ||
      !this.dataPlaneSubscribed ||
      this.dataPlaneRedialTimer !== null ||
      this.dataPlaneSocket !== null
    ) {
      return
    }
    const delay = Math.min(
      DATA_PLANE_REDIAL_MAX_DELAY_MS,
      DATA_PLANE_REDIAL_MIN_DELAY_MS * 2 ** Math.min(this.dataPlaneRedialAttempt, 30)
    )
    this.dataPlaneRedialAttempt += 1
    this.dataPlaneRedialTimer = setTimeout(() => {
      this.dataPlaneRedialTimer = null
      this.ensureDataPlaneConnected()
    }, delay)
    this.dataPlaneRedialTimer.unref?.()
  }

  private clearDataPlaneRedialTimer(): void {
    if (this.dataPlaneRedialTimer !== null) {
      clearTimeout(this.dataPlaneRedialTimer)
      this.dataPlaneRedialTimer = null
    }
  }

  private startDataPlanePingLoop(sock: BridgeSocket): void {
    this.stopDataPlanePingLoop()
    this.dataPlanePingTimer = setInterval(() => {
      if (this.dataPlaneSocket !== sock || this.closed) {
        this.stopDataPlanePingLoop()
        return
      }
      if (Date.now() - this.dataPlaneLastInboundAt > DATA_PLANE_IDLE_TIMEOUT_MS) {
        sock.destroy()
        return
      }
      try {
        sock.write(
          encodeWireText(
            `${JSON.stringify({ type: 'ping', protocolVersion: DATA_PLANE_PROTOCOL_VERSION })}\n`
          )
        )
      } catch {
        sock.destroy()
      }
    }, DATA_PLANE_PING_INTERVAL_MS)
    this.dataPlanePingTimer.unref?.()
  }

  private stopDataPlanePingLoop(): void {
    if (this.dataPlanePingTimer !== null) {
      clearInterval(this.dataPlanePingTimer)
      this.dataPlanePingTimer = null
    }
  }

  private teardownDataPlane(): void {
    this.clearDataPlaneRedialTimer()
    this.dataPlaneSubscribed = false
    this.dropDataPlaneSocket()
  }

  applyAccessFence(accountEpoch: number, workspaceEpoch: number, reason?: string): void {
    if (this.closed) return
    for (const [bridgeId, pending] of this.pendingRpcs.entries()) {
      if (pending.accountEpoch !== accountEpoch || pending.workspaceEpoch !== workspaceEpoch) {
        this.pendingRpcs.delete(bridgeId)
      }
    }
    this.teardownTerminal('access_fence_invalidated')
    this.teardownDataPlane()
    this.subscribedDocs.clear()
    this.subscribedEvents = false
    this.postToWindowWithBackpressure({
      type: 'fence-updated',
      accountEpoch,
      workspaceEpoch,
      ...(reason ? { reason } : {})
    })
  }

  close(
    notifyServer: boolean,
    closeReason = 'window_closed',
    error?: { code: string; message: string }
  ): void {
    if (this.closed) return
    this.closed = true
    if (error) {
      try {
        this.port.postMessage({ type: 'error', code: error.code, message: error.message })
      } catch {}
    }
    this.waitingForSocketDrain = false
    this.socketDrainArmed = false
    this.outboundCredit.close()
    this.inboundCredit.close()
    this.pendingRpcs.clear()
    this.teardownTerminal(closeReason)
    this.teardownDataPlane()

    const sock = this.socket
    this.socket = null
    const wasReady = this.handshakePhase === 'ready'
    this.handshakePhase = 'idle'

    if (sock) {
      try {
        if (notifyServer && wasReady) {
          for (const docSubKey of this.subscribedDocs) {
            const { workspaceId, docId } = parseDocSubscriptionKey(docSubKey)
            this.sendJsonRpcWire(
              {
                jsonrpc: JSONRPC_VERSION,
                id: `cleanup:${this.windowId}:${this.nextRpcSeq++}`,
                method: METHOD_DOC_BRIDGE_CLOSE,
                params: {
                  ...(workspaceId ? { workspaceId } : {}),
                  docId
                }
              },
              sock
            )
          }
          if (this.subscribedEvents) {
            this.sendJsonRpcWire(
              {
                jsonrpc: JSONRPC_VERSION,
                id: `cleanup:${this.windowId}:${this.nextRpcSeq++}`,
                method: METHOD_CLIENT_UNSUBSCRIBE_EVENTS,
                params: {}
              },
              sock
            )
          }
          const closeFrame = encodeWireFrame(
            createControlWireFrame('close', this.seqAck.lastReceivedSeqId, {
              closeReason
            })
          )
          sock.write(closeFrame)
          sock.end()
        } else {
          sock.destroy()
        }
      } catch {
        try {
          sock.destroy()
        } catch {}
      }
    }

    this.subscribedDocs.clear()
    this.subscribedEvents = false
    try {
      this.port.close()
    } catch {}
  }
}

export interface AppServerBridgeRuntimeOptions {
  parentPort: BridgeParentPort
  createSocket?: (ipcPath: string) => BridgeSocket
  createTerminalSocket?: (ipcPath: string) => BridgeSocket
  createDataPlaneSocket?: (ipcPath: string) => BridgeSocket
  executeLocalProjectRead?: (request: Record<string, unknown>) => Promise<unknown>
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
  const createTerminalSocket =
    options.createTerminalSocket ?? ((ipcPath: string) => net.createConnection({ path: ipcPath }))
  const createDataPlaneSocket =
    options.createDataPlaneSocket ?? ((ipcPath: string) => net.createConnection({ path: ipcPath }))
  const probePid = options.probePid ?? ((pid: number) => nodeProcessLive.kill(pid, 0))
  const exit = options.exit ?? ((code: number) => process.exit(code))
  const watchdogIntervalMs = options.watchdogIntervalMs ?? BRIDGE_PARENT_WATCHDOG_INTERVAL_MS
  const maxWindowQueueBytes = options.maxWindowQueueBytes ?? APP_SERVER_PORT_MAX_QUEUE_BYTES
  const maxWindowQueueMessages =
    options.maxWindowQueueMessages ?? APP_SERVER_PORT_MAX_QUEUE_MESSAGES

  const windows = new Map<number, WindowBridgeConnection>()

  let bridgeConfig: BridgeConfig | null = null
  let localAgentEnabled = true
  let cachedMachineId: { token: string; machineId: string } | null = null
  let currentAccountEpoch = 0
  let currentWorkspaceEpoch = 0
  let serverShutdownReported = false
  let shuttingDown = false
  let watchdogTimer: ReturnType<typeof setInterval> | null = null

  const resolveTerminalSocketPath = (): string | null => {
    const runInfo = readDaemonRunInfo(bridgeConfig?.daemonRunFilePath)
    const published = runInfo?.terminalSocketPath?.trim()
    if (published) return published
    const fallback = bridgeConfig?.fallbackTerminalSocketPath?.trim()
    return fallback || null
  }

  const resolveDataPlaneEndpoint = (): { socketPath: string; token: string } | null => {
    const runInfo = readDaemonRunInfo(bridgeConfig?.daemonRunFilePath)
    if (!runInfo?.dataPlaneSocketPath || !runInfo.token) return null
    return { socketPath: runInfo.dataPlaneSocketPath, token: runInfo.token }
  }

  const probeMachineId = async (runInfo: DaemonRunInfo): Promise<string | null> => {
    if (!runInfo.socketPath || !runInfo.token) return null
    if (cachedMachineId && cachedMachineId.token === runInfo.token) {
      return cachedMachineId.machineId
    }
    try {
      const res = await httpJsonOverUds({
        socketPath: runInfo.socketPath,
        method: 'GET',
        path: '/healthz',
        headers: { 'x-lody-local-token': runInfo.token },
        timeoutMs: 2_000
      })
      if (
        res.status >= 200 &&
        res.status < 300 &&
        isPlainObject(res.payload) &&
        res.payload.ok === true &&
        typeof res.payload.machineId === 'string' &&
        res.payload.machineId.length > 0
      ) {
        cachedMachineId = { token: runInfo.token, machineId: res.payload.machineId }
        return res.payload.machineId
      }
    } catch {}
    return null
  }

  const defaultExecuteLocalProjectRead = async (
    request: Record<string, unknown>
  ): Promise<unknown> => {
    const reqType = String(request.type ?? '')
    const runInfo = readDaemonRunInfo(bridgeConfig?.daemonRunFilePath)
    if (!runInfo?.controlSocketPath || !runInfo.token) {
      return {
        ok: false,
        type: reqType,
        error: 'daemon_unavailable',
        message: 'The local agent is not running yet. Try again in a moment.'
      }
    }
    const timeoutMs =
      reqType === 'local-project/list-files' ||
      reqType === 'local-project/search-files' ||
      reqType === 'worktree/list-files'
        ? LOCAL_PROJECT_LIST_TIMEOUT_MS
        : LOCAL_PROJECT_READ_TIMEOUT_MS

    const sendOnce = async (machineId: string): Promise<unknown> => {
      const body = JSON.stringify({ ...request, machineId })
      const res = await httpJsonOverUds({
        socketPath: runInfo.controlSocketPath!,
        method: 'POST',
        path: '/project-control',
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body, 'utf8')),
          'x-lody-local-control': '1',
          'x-lody-local-token': runInfo.token!
        },
        body,
        timeoutMs
      })
      return res.payload
    }

    const explicitMachineId =
      typeof request.machineId === 'string' && request.machineId.trim().length > 0
        ? request.machineId.trim()
        : null
    const machineId = explicitMachineId ?? (await probeMachineId(runInfo))
    if (!machineId) {
      return {
        ok: false,
        type: reqType,
        error: 'daemon_unavailable',
        message: 'The local agent is not running yet. Try again in a moment.'
      }
    }

    try {
      const first = await sendOnce(machineId)
      if (isPlainObject(first) && first.ok === false && first.error === 'machine_mismatch') {
        cachedMachineId = null
        const refreshed = await probeMachineId(runInfo)
        if (refreshed && refreshed !== machineId) {
          return await sendOnce(refreshed)
        }
      }
      return first
    } catch (error) {
      return {
        ok: false,
        type: reqType,
        error: 'daemon_unavailable',
        message: error instanceof Error ? error.message : String(error)
      }
    }
  }

  const executeLocalProjectRead = options.executeLocalProjectRead ?? defaultExecuteLocalProjectRead

  const cleanupWindowEntry = (
    windowId: number,
    notifyServer: boolean,
    expectedPortLeaseId?: string,
    closeReason = 'window_closed'
  ): void => {
    const entry = windows.get(windowId)
    if (!entry) return
    if (expectedPortLeaseId !== undefined && entry.portLeaseId !== expectedPortLeaseId) {
      return
    }
    windows.delete(windowId)
    entry.close(notifyServer, closeReason)
  }

  const dropAllWindows = (
    errorCode?: string,
    errorMessage?: string,
    notifyServer = false,
    closeReason = 'bridge_shutdown'
  ): void => {
    for (const windowId of [...windows.keys()]) {
      const entry = windows.get(windowId)
      windows.delete(windowId)
      if (!entry) continue
      entry.close(
        notifyServer,
        closeReason,
        errorCode && errorMessage ? { code: errorCode, message: errorMessage } : undefined
      )
    }
  }

  const windowContext: WindowBridgeContext = {
    createSocket,
    createTerminalSocket,
    createDataPlaneSocket,
    resolveTerminalSocketPath,
    resolveDataPlaneEndpoint,
    isLocalAgentEnabled: () => localAgentEnabled,
    executeLocalProjectRead,
    getAccountEpoch: () => currentAccountEpoch,
    getWorkspaceEpoch: () => currentWorkspaceEpoch,
    isShuttingDown: () => shuttingDown,
    maxWindowQueueBytes,
    maxWindowQueueMessages,
    onWindowReady: (windowId, portLeaseId, connectionEpoch) => {
      if (shuttingDown) return
      parentPort.postMessage({
        type: 'bridge:window-ready',
        windowId,
        portLeaseId,
        connectionEpoch
      })
    },
    onWindowDisconnected: (windowId, portLeaseId, reason) => {
      if (shuttingDown) return
      parentPort.postMessage({
        type: 'bridge:window-disconnected',
        windowId,
        portLeaseId,
        reason
      })
    },
    onServerShutdown: (reason) => {
      if (serverShutdownReported) return
      serverShutdownReported = true
      dropAllWindows('server_closed', reason)
      if (!shuttingDown) {
        parentPort.postMessage({ type: 'bridge:disconnected', reason })
      }
    },
    onFatal: (code, message) => {
      if (shuttingDown) return
      parentPort.postMessage({ type: 'bridge:fatal', code, message })
      dropAllWindows(code === 'protocol_mismatch' ? 'protocol_error' : code, message)
    }
  }

  const configureBridge = (
    cfg: Extract<MainToBridgeMessage, { type: 'bridge:configure' }>
  ): void => {
    const ipcPath = extractPipeIpcPath(cfg.endpoint)
    currentAccountEpoch = cfg.accountEpoch
    currentWorkspaceEpoch = cfg.workspaceEpoch
    serverShutdownReported = false
    if (typeof cfg.localAgentEnabled === 'boolean') {
      localAgentEnabled = cfg.localAgentEnabled
    }
    bridgeConfig = {
      ipcPath,
      uiToken: cfg.uiToken,
      ...(cfg.clientInstanceId ? { clientInstanceId: cfg.clientInstanceId } : {}),
      ...(cfg.daemonRunFilePath ? { daemonRunFilePath: cfg.daemonRunFilePath } : {}),
      ...(cfg.fallbackTerminalSocketPath
        ? { fallbackTerminalSocketPath: cfg.fallbackTerminalSocketPath }
        : {})
    }
    cachedMachineId = null
    for (const entry of windows.values()) {
      if (entry.isDisconnected) {
        entry.connect(bridgeConfig)
      }
    }
    parentPort.postMessage({
      type: 'bridge:ready',
      connectionEpoch: 0,
      assignedConnectionId: cfg.clientInstanceId ?? 'app-server-bridge'
    })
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
    const entry = new WindowBridgeConnection(windowId, leaseId, port, scope, windowContext)
    windows.set(windowId, entry)

    port.on('message', (event) => {
      entry.handleWindowMessage(event.data)
    })
    port.on('close', () => {
      cleanupWindowEntry(windowId, true, leaseId)
    })
    port.start()

    if (bridgeConfig) {
      entry.connect(bridgeConfig)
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

    for (const entry of windows.values()) {
      entry.applyAccessFence(currentAccountEpoch, currentWorkspaceEpoch, reason)
    }
  }

  const shutdown = (reason = 'bridge_shutdown'): void => {
    if (shuttingDown) return
    shuttingDown = true
    if (watchdogTimer !== null) {
      clearInterval(watchdogTimer)
      watchdogTimer = null
    }
    dropAllWindows('shutdown', reason, true, reason)
  }

  parentPort.on('message', (event) => {
    const msg = event.data as MainToBridgeMessage | null | undefined
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return
    switch (msg.type) {
      case 'bridge:configure':
        configureBridge(msg)
        break
      case 'bridge:data-plane-control':
        if (typeof msg.enabled === 'boolean') {
          localAgentEnabled = msg.enabled
          for (const entry of windows.values()) {
            entry.setLocalAgentEnabled(localAgentEnabled)
          }
        }
        if (msg.wake) {
          for (const entry of windows.values()) {
            entry.wakeDataPlane()
          }
        }
        break
      case 'attach-window':
        handleAttachWindow(msg.windowId, msg.scope, event.ports?.[0], msg.portLeaseId)
        break
      case 'detach-window':
        cleanupWindowEntry(msg.windowId, true, msg.portLeaseId, msg.reason ?? 'window_detached')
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
