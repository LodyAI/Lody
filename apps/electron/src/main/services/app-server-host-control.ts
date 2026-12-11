import net from 'node:net'
import { randomUUID } from 'node:crypto'
import {
  APP_PROTOCOL_VERSION,
  JSONRPC_VERSION,
  METHOD_DAEMON_START,
  METHOD_DAEMON_STATUS,
  METHOD_DAEMON_STOP,
  METHOD_INITIALIZE,
  METHOD_INITIALIZED,
  METHOD_PROFILE_SWITCH,
  METHOD_UI_MINT_TOKEN,
  WireFrameReassembler,
  WireFrameStreamDecoder,
  createControlWireFrame,
  decodeWireText,
  encodeWireFrame,
  encodeWireText,
  isValidRequestId,
  splitIntoWireChunks,
  type InitializeParams,
  type InitializeResult,
  type InitializedNotification,
  type JsonRpcError,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type WireFrame
} from '../../shared/app-server-wire'
import { assertLocalPipeEndpoint, type BridgeSocket } from '../app-server-bridge'

export interface ProfileSwitchParams {
  serverId: string
  serverOrigin?: string
  discoveryJson?: string
  initialWorkspaceId?: string
  readOnlyOffline?: boolean
}

export interface ProfileSwitchResult {
  serverId: string
  scopedDataDir: string
  activeWorkspaceId?: string
}

export interface DaemonStartParams {
  workspaceId?: string
  readOnlyOffline?: boolean
}

export interface DaemonStopParams {
  drainTimeoutMs?: number
}

export interface DaemonStopResult {
  stopped: boolean
  message?: string
}

export interface DaemonStatusResult {
  running: boolean
  state: string
  connectionEpoch: number
  activeServerId?: string
  activeWorkspaceId?: string
  pid?: number
}

export interface UiMintTokenParams {
  windowLabel?: string
  ttlMs?: number
}

export interface UiMintTokenResult {
  uiToken: string
  role: 'ui_client'
  expiresAtEpochMs?: number
}

export interface HostPreemptedNotification {
  oldEpoch: number
  newEpoch: number
  reason: string
}

export interface AppServerHostControlOptions {
  endpoint: string
  hostSecret: string
  clientInstanceId?: string
  requestTimeoutMs?: number
  createSocket?: (endpoint: string) => BridgeSocket
  onPreempted?: (notice: HostPreemptedNotification) => void
}

interface PendingHostRpc {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class AppServerHostRpcError extends Error {
  readonly code: number
  readonly data?: unknown

  constructor(error: JsonRpcError) {
    super(error.message)
    this.name = 'AppServerHostRpcError'
    this.code = error.code
    this.data = error.data
  }
}

/**
 * Electron Main-only `DesktopHost` control-plane client connected directly to
 * `lody-app-server` over UDS / Windows Named Pipe. Strictly separated from
 * `UiClient` data-plane traffic and never exposed to Renderer MessagePorts.
 */
export class AppServerHostControl {
  private readonly endpoint: string
  private readonly hostSecret: string
  private readonly clientInstanceId: string
  private readonly requestTimeoutMs: number
  private readonly createSocket: (endpoint: string) => BridgeSocket
  private readonly onPreempted?: (notice: HostPreemptedNotification) => void

  private socket: BridgeSocket | null = null
  private decoder = new WireFrameStreamDecoder()
  private reassembler = new WireFrameReassembler()
  private pending = new Map<string, PendingHostRpc>()
  private connectPromise: Promise<InitializeResult> | null = null
  private readyResult: InitializeResult | null = null
  private nextWireSeq = 1
  private nextStreamId = 1
  private nextRpcId = 1
  private lastServerSeq = 0
  private closed = false

  readonly agentSubsystem = {
    enable: (params: DaemonStartParams = {}): Promise<DaemonStatusResult> =>
      this.request<DaemonStatusResult>(METHOD_DAEMON_START, params),
    disable: (params: DaemonStopParams = {}): Promise<DaemonStopResult> =>
      this.request<DaemonStopResult>(METHOD_DAEMON_STOP, params),
    status: (): Promise<DaemonStatusResult> =>
      this.request<DaemonStatusResult>(METHOD_DAEMON_STATUS, {}),
    setEnabled: (
      enabled: boolean,
      options?: DaemonStartParams & DaemonStopParams
    ): Promise<DaemonStatusResult | DaemonStopResult> =>
      enabled
        ? this.agentSubsystem.enable({
            ...(options?.workspaceId !== undefined ? { workspaceId: options.workspaceId } : {}),
            ...(options?.readOnlyOffline !== undefined
              ? { readOnlyOffline: options.readOnlyOffline }
              : {})
          })
        : this.agentSubsystem.disable({
            ...(options?.drainTimeoutMs !== undefined
              ? { drainTimeoutMs: options.drainTimeoutMs }
              : {})
          })
  }

  constructor(options: AppServerHostControlOptions) {
    assertLocalPipeEndpoint(options.endpoint)
    this.endpoint = options.endpoint
    this.hostSecret = options.hostSecret
    this.clientInstanceId = options.clientInstanceId ?? `desktop-host-${randomUUID()}`
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000
    this.createSocket = options.createSocket ?? ((ep) => net.createConnection(ep))
    this.onPreempted = options.onPreempted
  }

  async connect(): Promise<InitializeResult> {
    if (this.closed) {
      throw new Error('AppServerHostControl is closed')
    }
    if (this.readyResult) {
      return this.readyResult
    }
    if (this.connectPromise) {
      return this.connectPromise
    }

    this.connectPromise = new Promise<InitializeResult>((resolve, reject) => {
      this.decoder = new WireFrameStreamDecoder()
      this.reassembler = new WireFrameReassembler()
      const conn = this.createSocket(this.endpoint)
      this.socket = conn

      let settled = false
      const failConnect = (err: Error): void => {
        if (!settled) {
          settled = true
          this.connectPromise = null
          reject(err)
        }
      }

      conn.on('data', (chunk) => {
        if (this.socket !== conn) return
        try {
          for (const frame of this.decoder.pushChunk(chunk)) {
            this.handleFrame(frame)
          }
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err))
          failConnect(error)
          this.rejectAllPending(error)
          conn.destroy()
        }
      })

      conn.on('error', (err) => {
        if (this.socket !== conn) return
        failConnect(err)
        this.rejectAllPending(err)
      })

      conn.on('close', () => {
        if (this.socket !== conn) return
        this.socket = null
        this.readyResult = null
        const err = new Error('DesktopHost control socket closed')
        failConnect(err)
        this.rejectAllPending(err)
      })

      conn.once('connect', () => {
        if (this.socket !== conn || this.closed) return
        void this.sendRawRequest<InitializeResult>(METHOD_INITIALIZE, {
          protocolVersion: APP_PROTOCOL_VERSION,
          role: 'desktop_host',
          token: this.hostSecret,
          clientInstanceId: this.clientInstanceId,
          capabilities: ['wire_v1', 'host_control']
        } satisfies InitializeParams)
          .then((result) => {
            if (result.protocolVersion !== APP_PROTOCOL_VERSION || result.role !== 'desktop_host') {
              throw new Error('Incompatible DesktopHost handshake response')
            }
            const note: JsonRpcNotification<InitializedNotification> = {
              jsonrpc: JSONRPC_VERSION,
              method: METHOD_INITIALIZED,
              params: {
                protocolVersion: APP_PROTOCOL_VERSION,
                role: 'desktop_host'
              }
            }
            this.writeJsonRpc(note)
            this.readyResult = result
            settled = true
            resolve(result)
          })
          .catch((err) => {
            const error = err instanceof Error ? err : new Error(String(err))
            failConnect(error)
            conn.destroy()
          })
      })
    })

    return this.connectPromise
  }

  async mintUiToken(params: UiMintTokenParams = {}): Promise<UiMintTokenResult> {
    return this.request<UiMintTokenResult>(METHOD_UI_MINT_TOKEN, params)
  }

  async switchProfile(params: ProfileSwitchParams): Promise<ProfileSwitchResult> {
    return this.request<ProfileSwitchResult>(METHOD_PROFILE_SWITCH, params)
  }

  async request<TResult>(method: string, params?: unknown): Promise<TResult> {
    await this.connect()
    return this.sendRawRequest<TResult>(method, params)
  }

  close(reason = 'host_control_closed'): void {
    if (this.closed) return
    this.closed = true
    this.readyResult = null
    this.connectPromise = null
    this.rejectAllPending(new Error(reason))
    if (this.socket) {
      try {
        this.socket.write(
          encodeWireFrame(
            createControlWireFrame('close', this.lastServerSeq, { closeReason: reason })
          )
        )
        this.socket.end()
      } catch {
        this.socket.destroy()
      }
      this.socket = null
    }
  }

  private allocateSeq(): number {
    const seq = this.nextWireSeq
    this.nextWireSeq = this.nextWireSeq >= 0xffffffff ? 1 : this.nextWireSeq + 1
    return seq
  }

  private allocateStreamId(): number {
    const id = this.nextStreamId
    this.nextStreamId = this.nextStreamId >= 0xffff ? 1 : this.nextStreamId + 1
    return id
  }

  private writeJsonRpc(msg: JsonRpcRequest | JsonRpcNotification): void {
    if (!this.socket || this.closed) {
      throw new Error('DesktopHost control socket is not connected')
    }
    const payload = encodeWireText(JSON.stringify(msg))
    const frames = splitIntoWireChunks({
      kind: 'rpc_json',
      streamId: payload.byteLength > 64 * 1024 ? this.allocateStreamId() : 0,
      ackId: this.lastServerSeq,
      payload,
      nextSeq: () => this.allocateSeq()
    })
    for (const frame of frames) {
      this.socket.write(encodeWireFrame(frame))
    }
  }

  private sendRawRequest<TResult>(method: string, params?: unknown): Promise<TResult> {
    const id = `host:${this.nextRpcId++}`
    return new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`DesktopHost RPC '${method}' timed out after ${this.requestTimeoutMs}ms`))
      }, this.requestTimeoutMs)
      timer.unref?.()

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer
      })
      try {
        this.writeJsonRpc({
          jsonrpc: JSONRPC_VERSION,
          id,
          method,
          ...(params !== undefined ? { params } : {})
        })
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private handleFrame(frame: WireFrame): void {
    if (frame.seqId > this.lastServerSeq) {
      this.lastServerSeq = frame.seqId
    }
    if (frame.kind === 'ping') {
      if (this.socket && !this.closed) {
        this.socket.write(encodeWireFrame(createControlWireFrame('pong', this.lastServerSeq)))
      }
      return
    }
    if (frame.kind === 'close') {
      this.rejectAllPending(new Error(frame.header?.closeReason ?? 'Server closed control pipe'))
      this.socket?.end()
      this.socket = null
      this.readyResult = null
      return
    }
    if (frame.kind === 'ack' || frame.kind === 'pong') {
      return
    }
    const assembled = this.reassembler.push(frame)
    if (!assembled || assembled.kind !== 'rpc_json') return

    let parsed: unknown
    try {
      parsed = JSON.parse(decodeWireText(assembled.payload))
    } catch {
      return
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
    const record = parsed as Record<string, unknown>

    if (isValidRequestId(record.id) && ('result' in record || 'error' in record)) {
      const key = String(record.id)
      const entry = this.pending.get(key)
      if (!entry) return
      this.pending.delete(key)
      clearTimeout(entry.timer)
      if (record.error && typeof record.error === 'object') {
        entry.reject(new AppServerHostRpcError(record.error as JsonRpcError))
      } else {
        entry.resolve(record.result)
      }
      return
    }

    if (
      record.method === 'host/preempted' &&
      typeof record.params === 'object' &&
      record.params !== null
    ) {
      this.onPreempted?.(record.params as HostPreemptedNotification)
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.reject(error)
    }
  }
}
