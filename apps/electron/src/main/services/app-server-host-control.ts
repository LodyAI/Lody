import { randomUUID } from 'node:crypto'
import {
  assertLocalPipeEndpoint,
  parseAppServerEndpoint
} from '@lody/shared/node/app-server-discovery'
import {
  AppServerPipeConnection,
  AppServerRpcError,
  type PipeSocketLike
} from '@lody/shared/node/app-server-pipe'
import {
  JSONRPC_ERROR_CODES,
  METHOD_DAEMON_START,
  METHOD_DAEMON_STATUS,
  METHOD_DAEMON_STOP,
  METHOD_PROFILE_SWITCH,
  METHOD_SERVER_SHUTDOWN,
  METHOD_UI_MINT_TOKEN,
  type InitializeResult,
  type JsonRpcError
} from '../../shared/app-server-wire'
import type { BridgeSocket } from '../app-server-bridge'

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
  accountId?: string
}

export interface DaemonStopParams {
  drainTimeoutMs?: number
}

export interface DaemonStopResult {
  stopped: boolean
  message?: string
}

export interface DaemonConnectedWorkspace {
  id: string
  name: string
}

export interface DaemonStatusResult {
  running: boolean
  state: string
  connectionEpoch: number
  activeAgentTurns?: number
  serverInstanceId?: string
  version?: string
  activeServerId?: string
  activeWorkspaceId?: string
  pid?: number
  machineId?: string
  cloudSyncActive?: boolean
  connectedWorkspaces?: DaemonConnectedWorkspace[]
}

export interface ServerShutdownParams {
  reason: 'upgrade_handoff' | 'user_exit' | 'host_restart'
  drainTimeoutMs?: number
}

export interface ServerShutdownResult {
  accepted: boolean
  shuttingDown: boolean
  message?: string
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

export type HostControlRequestHandler = (params: unknown) => Promise<unknown> | unknown
export type HostControlFallbackRequestHandler = (
  method: string,
  params: unknown
) => Promise<unknown> | unknown

export interface AppServerHostControlOptions {
  endpoint: string
  hostSecret: string
  clientInstanceId?: string
  requestTimeoutMs?: number
  createSocket?: (endpoint: string) => BridgeSocket
  onPreempted?: (notice: HostPreemptedNotification) => void
  onDisconnected?: (reason: string) => void
  onRequest?: HostControlFallbackRequestHandler
  requestHandlers?: Readonly<Record<string, HostControlRequestHandler>>
}

export class AppServerHostPreemptedError extends Error {
  readonly notice: HostPreemptedNotification

  constructor(notice: HostPreemptedNotification) {
    super(
      `DesktopHost control was preempted (epoch ${notice.oldEpoch} -> ${notice.newEpoch}: ${notice.reason})`
    )
    this.name = 'AppServerHostPreemptedError'
    this.notice = notice
  }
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
  private readonly ipcPath: string
  private readonly hostSecret: string
  private readonly clientInstanceId: string
  private readonly requestTimeoutMs: number
  private readonly createSocket?: (endpoint: string) => BridgeSocket
  private readonly onPreempted?: (notice: HostPreemptedNotification) => void
  private readonly onDisconnected?: (reason: string) => void
  private readonly requestHandlers = new Map<string, HostControlRequestHandler>()
  private fallbackRequestHandler: HostControlFallbackRequestHandler | null

  private connection: AppServerPipeConnection | null = null
  private connectPromise: Promise<InitializeResult> | null = null
  private preemptedNotice: HostPreemptedNotification | null = null
  private closed = false

  readonly agentSubsystem = {
    enable: async (params: DaemonStartParams = {}): Promise<DaemonStatusResult> => {
      const daemon = await this.request<DaemonStatusResult>(METHOD_DAEMON_START, params)
      const agentParams = {
        ...(params.workspaceId !== undefined ? { workspaceId: params.workspaceId } : {}),
        ...(params.readOnlyOffline !== undefined ? { readOnlyOffline: params.readOnlyOffline } : {})
      }
      const agent = await this.request<{
        enabled: boolean
        machineId?: string
        state?: string
        cloudSyncActive?: boolean
        connectedWorkspaces?: DaemonConnectedWorkspace[]
      }>('agentSubsystem/enable', agentParams)
      if (!agent.enabled) throw new Error('app_server_agent_subsystem_disabled')
      return {
        ...daemon,
        ...(typeof agent.machineId === 'string' && agent.machineId.length > 0
          ? { machineId: agent.machineId }
          : {}),
        ...(typeof agent.cloudSyncActive === 'boolean'
          ? { cloudSyncActive: agent.cloudSyncActive }
          : {}),
        ...(Array.isArray(agent.connectedWorkspaces)
          ? { connectedWorkspaces: agent.connectedWorkspaces }
          : {})
      }
    },
    disable: async (params: DaemonStopParams = {}): Promise<DaemonStopResult> => {
      const res = await this.request<{ enabled?: boolean; state?: string }>(
        'agentSubsystem/disable',
        params
      )
      return {
        stopped: res.enabled === false || res.state === 'stopped',
        ...(typeof res.state === 'string' ? { message: res.state } : {})
      }
    },
    status: async (): Promise<DaemonStatusResult> => {
      const daemon = await this.request<DaemonStatusResult>(METHOD_DAEMON_STATUS, {})
      const agent = await this.request<{
        enabled: boolean
        state?: string
        machineId?: string
        cloudSyncActive?: boolean
        connectedWorkspaces?: DaemonConnectedWorkspace[]
      }>('agentSubsystem/status', {})
      const agentRunning = agent.enabled === true
      return {
        ...daemon,
        running: agentRunning,
        state:
          typeof agent.state === 'string' && agent.state.length > 0
            ? agent.state
            : agentRunning
              ? 'running'
              : 'stopped',
        ...(typeof agent.machineId === 'string' && agent.machineId.length > 0
          ? { machineId: agent.machineId }
          : {}),
        cloudSyncActive: agent.cloudSyncActive === true,
        ...(Array.isArray(agent.connectedWorkspaces)
          ? { connectedWorkspaces: agent.connectedWorkspaces }
          : {})
      }
    },
    setEnabled: (
      enabled: boolean,
      options?: DaemonStartParams & DaemonStopParams
    ): Promise<DaemonStatusResult | DaemonStopResult> =>
      enabled
        ? this.agentSubsystem.enable({
            ...(options?.workspaceId !== undefined ? { workspaceId: options.workspaceId } : {}),
            ...(options?.readOnlyOffline !== undefined
              ? { readOnlyOffline: options.readOnlyOffline }
              : {}),
            ...(options?.accountId !== undefined ? { accountId: options.accountId } : {})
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
    this.ipcPath = parseAppServerEndpoint(options.endpoint, { allowBarePath: true }).ipcPath
    this.hostSecret = options.hostSecret
    this.clientInstanceId = options.clientInstanceId ?? `desktop-host-${randomUUID()}`
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000
    this.createSocket = options.createSocket
    this.onPreempted = options.onPreempted
    this.onDisconnected = options.onDisconnected
    this.fallbackRequestHandler = options.onRequest ?? null
    if (options.requestHandlers) {
      for (const [method, handler] of Object.entries(options.requestHandlers)) {
        this.requestHandlers.set(method, handler)
      }
    }
  }

  get isPreempted(): boolean {
    return this.preemptedNotice !== null
  }

  get isConnected(): boolean {
    return Boolean(
      this.connection && !this.connection.closed && !this.closed && !this.preemptedNotice
    )
  }

  get preemptedInfo(): HostPreemptedNotification | null {
    return this.preemptedNotice
  }

  registerRequestHandler(method: string, handler: HostControlRequestHandler): () => void {
    this.requestHandlers.set(method, handler)
    return () => {
      if (this.requestHandlers.get(method) === handler) {
        this.requestHandlers.delete(method)
      }
    }
  }

  setRequestHandler(handler: HostControlFallbackRequestHandler | null): void {
    this.fallbackRequestHandler = handler
  }

  async connect(): Promise<InitializeResult> {
    if (this.closed) {
      throw new Error('AppServerHostControl is closed')
    }
    if (this.preemptedNotice) {
      throw new AppServerHostPreemptedError(this.preemptedNotice)
    }
    if (this.connection && !this.connection.closed) {
      return this.connection.handshakeResult
    }
    if (this.connectPromise) {
      return this.connectPromise
    }

    const customCreate = this.createSocket
    this.connectPromise = AppServerPipeConnection.connect({
      ipcPath: this.ipcPath,
      endpoint: this.endpoint,
      role: 'desktop_host',
      token: this.hostSecret,
      clientInstanceId: this.clientInstanceId,
      capabilities: ['wire_v1', 'host_control'],
      requestTimeoutMs: this.requestTimeoutMs,
      ...(customCreate ? { createSocket: () => customCreate(this.endpoint) as PipeSocketLike } : {})
    })
      .then((conn) => {
        if (this.closed) {
          void conn.close('host_control_closed').catch(() => {})
          throw new Error('AppServerHostControl is closed')
        }
        if (this.preemptedNotice) {
          void conn.close('host_preempted').catch(() => {})
          throw new AppServerHostPreemptedError(this.preemptedNotice)
        }
        conn.onRequest(async (req) => {
          const direct = this.requestHandlers.get(req.method)
          if (direct) {
            return await direct(req.params)
          }
          if (this.fallbackRequestHandler) {
            return await this.fallbackRequestHandler(req.method, req.params)
          }
          throw new AppServerRpcError({
            rpcCode: JSONRPC_ERROR_CODES.METHOD_NOT_FOUND,
            message: `DesktopHost has no handler for '${req.method}'`
          })
        })
        conn.onNotification((note) => {
          if (
            note.method === 'host/preempted' &&
            typeof note.params === 'object' &&
            note.params !== null
          ) {
            const notice = note.params as HostPreemptedNotification
            this.preemptedNotice = notice
            if (this.connection === conn) {
              this.connection = null
              this.connectPromise = null
            }
            void conn.close('host_preempted').catch(() => {})
            this.onPreempted?.(notice)
          }
        })
        conn.onClose(() => {
          if (this.connection === conn) {
            this.connection = null
            this.connectPromise = null
            if (!this.closed && !this.preemptedNotice) {
              this.onDisconnected?.('host_control_disconnected')
            }
          }
        })
        this.connection = conn
        return conn.handshakeResult
      })
      .catch((error) => {
        this.connectPromise = null
        throw error
      })

    return this.connectPromise
  }

  async mintUiToken(params: UiMintTokenParams = {}): Promise<UiMintTokenResult> {
    return this.request<UiMintTokenResult>(METHOD_UI_MINT_TOKEN, params)
  }

  async switchProfile(params: ProfileSwitchParams): Promise<ProfileSwitchResult> {
    return this.request<ProfileSwitchResult>(METHOD_PROFILE_SWITCH, params)
  }

  async startDaemon(params: DaemonStartParams = {}): Promise<DaemonStatusResult> {
    return this.request<DaemonStatusResult>(METHOD_DAEMON_START, params)
  }

  async stopDaemon(params: DaemonStopParams = {}): Promise<DaemonStopResult> {
    return this.request<DaemonStopResult>(METHOD_DAEMON_STOP, params)
  }

  async shutdownServer(params: ServerShutdownParams): Promise<ServerShutdownResult> {
    return this.request<ServerShutdownResult>(METHOD_SERVER_SHUTDOWN, params)
  }

  async request<TResult>(
    method: string,
    params?: unknown,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<TResult> {
    if (this.preemptedNotice) {
      throw new AppServerHostPreemptedError(this.preemptedNotice)
    }
    await this.connect()
    if (this.preemptedNotice) {
      throw new AppServerHostPreemptedError(this.preemptedNotice)
    }
    const conn = this.connection
    if (!conn || conn.closed) {
      throw new Error('DesktopHost control socket is not connected')
    }
    try {
      return await conn.request<TResult>(method, params, options)
    } catch (error) {
      if (error instanceof AppServerRpcError) {
        throw new AppServerHostRpcError({
          code: error.rpcCode,
          message: error.message,
          data: error.data
        })
      }
      throw error
    }
  }

  close(reason = 'host_control_closed'): void {
    if (this.closed) return
    this.closed = true
    this.connectPromise = null
    const conn = this.connection
    this.connection = null
    if (conn) {
      void conn.close(reason).catch(() => {})
    }
  }
}
