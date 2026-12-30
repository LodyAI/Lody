import { randomUUID } from 'node:crypto'
import { z } from 'zod'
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
  METHOD_SERVER_SHUTDOWN,
  METHOD_UI_MINT_TOKEN,
  type InitializeResult,
  type JsonRpcError
} from '@lody/shared/app-server-wire'
import type { BridgeSocket } from '../app-server-bridge'

export const DESKTOP_NEXT_HOST_CAPABILITY = 'desktop-next-host-v1'
export const METHOD_AGENT_START = 'agent/start'
export const METHOD_AGENT_STOP = 'agent/stop'
export const METHOD_AGENT_RESTART = 'agent/restart'
export const METHOD_AGENT_STATUS = 'agent/status'
export const MAX_AGENT_DRAIN_TIMEOUT_MS = 60_000

interface NextHostBinding {
  readonly serverInstanceId: string
  readonly connectionEpoch: number
}

const NextAgentResponse = z.object({
  serverInstanceId: z.string().min(1),
  connectionEpoch: z.number().int().positive(),
  seq: z.number().int().positive().optional(),
  enabled: z.boolean(),
  state: z.enum(['running', 'stopped']),
  activeAgentTurns: z.number().int().nonnegative(),
  machineId: z.string().min(1).optional(),
  cloudSyncActive: z.boolean(),
  connectedWorkspaces: z.array(z.object({ id: z.string(), name: z.string() })),
  sorbetMirrorActive: z.boolean(),
  e2eeGatewayActive: z.boolean()
})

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
  sorbetMirrorActive?: boolean
  e2eeGatewayActive?: boolean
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
  desktopNextManaged?: boolean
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
  private readonly desktopNextManaged: boolean
  private readonly createSocket?: (endpoint: string) => BridgeSocket
  private readonly onPreempted?: (notice: HostPreemptedNotification) => void
  private readonly onDisconnected?: (reason: string) => void
  private readonly requestHandlers = new Map<string, HostControlRequestHandler>()
  private fallbackRequestHandler: HostControlFallbackRequestHandler | null

  private connection: AppServerPipeConnection | null = null
  private connectPromise: Promise<InitializeResult> | null = null
  private preemptedNotice: HostPreemptedNotification | null = null
  private nextHostBinding: NextHostBinding | null = null
  private lastNextHostBinding: NextHostBinding | null = null
  private agentSeq = 0
  private closed = false

  readonly agentSubsystem = {
    enable: async (
      params: DaemonStartParams = {},
      mayStart?: () => boolean
    ): Promise<DaemonStatusResult> => {
      if (this.desktopNextManaged) return this.nextAgent(METHOD_AGENT_START, params, mayStart)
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
      if (this.desktopNextManaged) {
        const result = await this.nextAgent(METHOD_AGENT_STOP, params)
        return { stopped: !result.running, message: result.state }
      }
      const res = await this.request<{ enabled?: boolean; state?: string }>(
        'agentSubsystem/disable',
        params
      )
      return {
        stopped: res.enabled === false || res.state === 'stopped',
        ...(typeof res.state === 'string' ? { message: res.state } : {})
      }
    },
    restart: (params?: DaemonStopParams, mayStart?: () => boolean) =>
      this.nextAgent(METHOD_AGENT_RESTART, params, mayStart),
    status: async (): Promise<DaemonStatusResult> => {
      if (this.desktopNextManaged) return this.nextAgent(METHOD_AGENT_STATUS)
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
      options?: DaemonStartParams & DaemonStopParams,
      mayStart?: () => boolean
    ): Promise<DaemonStatusResult | DaemonStopResult> =>
      enabled
        ? this.agentSubsystem.enable(
            {
              ...(options?.workspaceId !== undefined ? { workspaceId: options.workspaceId } : {}),
              ...(options?.readOnlyOffline !== undefined
                ? { readOnlyOffline: options.readOnlyOffline }
                : {}),
              ...(options?.accountId !== undefined ? { accountId: options.accountId } : {})
            },
            mayStart
          )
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
    this.desktopNextManaged = options.desktopNextManaged === true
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

  get isNextHostNegotiated(): boolean {
    return this.nextHostBinding !== null && this.isConnected
  }

  get serverInstanceId(): string | null {
    return this.nextHostBinding?.serverInstanceId ?? null
  }

  get connectionEpoch(): number | null {
    return this.nextHostBinding?.connectionEpoch ?? null
  }

  private async nextAgent(
    method:
      | typeof METHOD_AGENT_START
      | typeof METHOD_AGENT_RESTART
      | typeof METHOD_AGENT_STOP
      | typeof METHOD_AGENT_STATUS,
    params?: DaemonStartParams & DaemonStopParams,
    mayStart?: () => boolean
  ): Promise<DaemonStatusResult> {
    const stopOrRestart = method === METHOD_AGENT_STOP || method === METHOD_AGENT_RESTART
    const drainTimeoutMs = stopOrRestart ? params?.drainTimeoutMs : undefined
    if (
      drainTimeoutMs !== undefined &&
      (!Number.isSafeInteger(drainTimeoutMs) ||
        drainTimeoutMs < 0 ||
        drainTimeoutMs > MAX_AGENT_DRAIN_TIMEOUT_MS)
    ) {
      throw new Error('desktop_next_agent_invalid_drain_timeout')
    }
    const binding = this.nextHostBinding
    if (!binding || !this.isConnected) throw new Error('desktop_next_host_capability_missing')
    const seq = method === METHOD_AGENT_STATUS ? undefined : ++this.agentSeq
    const daemon = method === METHOD_AGENT_START ? await this.startDaemon(params) : undefined
    if (daemon && (!daemon.running || daemon.connectionEpoch !== binding.connectionEpoch)) {
      throw new Error('desktop_next_client_not_started')
    }
    // A stop may have arrived during daemon/start. Its newer sequence must win.
    if (binding !== this.nextHostBinding || (seq !== undefined && seq !== this.agentSeq)) {
      throw new Error('desktop_next_host_binding_changed')
    }
    if (
      (method === METHOD_AGENT_START || method === METHOD_AGENT_RESTART) &&
      mayStart &&
      !mayStart()
    ) {
      return this.nextAgent(METHOD_AGENT_STATUS)
    }
    const result = NextAgentResponse.safeParse(
      await this.request(method, {
        ...binding,
        ...(seq !== undefined ? { seq } : {}),
        ...(drainTimeoutMs !== undefined ? { drainTimeoutMs } : {})
      })
    )
    if (
      !result.success ||
      this.nextHostBinding !== binding ||
      !this.isConnected ||
      result.data.serverInstanceId !== binding.serverInstanceId ||
      result.data.connectionEpoch !== binding.connectionEpoch ||
      result.data.seq !== seq ||
      (seq !== undefined && seq !== this.agentSeq) ||
      result.data.enabled !== (result.data.state === 'running') ||
      (method !== METHOD_AGENT_STATUS && result.data.enabled !== (method !== METHOD_AGENT_STOP))
    ) {
      throw new Error('desktop_next_agent_response_unconfirmed')
    }
    const { enabled, ...status } = result.data
    return { ...daemon, ...status, running: enabled }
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
      capabilities: this.desktopNextManaged
        ? ['wire_v1', 'host_control', DESKTOP_NEXT_HOST_CAPABILITY]
        : ['wire_v1', 'host_control'],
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
          if (this.desktopNextManaged && (conn !== this.connection || !this.isNextHostNegotiated)) {
            throw new AppServerRpcError({
              rpcCode: JSONRPC_ERROR_CODES.UNAVAILABLE,
              message: 'Inactive DesktopHost connection'
            })
          }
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
            this.connection === conn &&
            note.method === 'host/preempted' &&
            typeof note.params === 'object' &&
            note.params !== null
          ) {
            const notice = note.params as HostPreemptedNotification
            this.preemptedNotice = notice
            if (this.connection === conn) {
              this.connection = null
              this.connectPromise = null
              this.nextHostBinding = null
            }
            void conn.close('host_preempted').catch(() => {})
            this.onPreempted?.(notice)
          }
        })
        conn.onClose(() => {
          if (this.connection === conn) {
            this.connection = null
            this.connectPromise = null
            this.nextHostBinding = null
            if (!this.closed && !this.preemptedNotice) {
              this.onDisconnected?.('host_control_disconnected')
            }
          }
        })
        this.connection = conn
        const handshake = conn.handshakeResult
        if (
          this.desktopNextManaged &&
          Array.isArray(handshake.capabilities) &&
          handshake.capabilities.includes(DESKTOP_NEXT_HOST_CAPABILITY) &&
          typeof handshake.serverInstanceId === 'string' &&
          handshake.serverInstanceId.trim().length > 0 &&
          handshake.role === 'desktop_host' &&
          Number.isSafeInteger(handshake.connectionEpoch) &&
          handshake.connectionEpoch > 0
        ) {
          const binding: NextHostBinding = {
            serverInstanceId: handshake.serverInstanceId,
            connectionEpoch: handshake.connectionEpoch
          }
          if (
            this.lastNextHostBinding &&
            (this.lastNextHostBinding.serverInstanceId !== binding.serverInstanceId ||
              binding.connectionEpoch <= this.lastNextHostBinding.connectionEpoch)
          ) {
            this.connection = null
            this.nextHostBinding = null
            void conn.close('stale_desktop_host_binding').catch(() => {})
            throw new Error('stale_desktop_host_binding')
          }
          this.agentSeq = 0
          this.lastNextHostBinding = binding
          this.nextHostBinding = binding
        } else {
          this.nextHostBinding = null
        }
        return handshake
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
    if (options?.signal?.aborted) {
      throw options.signal.reason ?? new Error('Request aborted')
    }
    if (this.preemptedNotice) {
      throw new AppServerHostPreemptedError(this.preemptedNotice)
    }
    if (this.desktopNextManaged) {
      // Only coordinated recovery may create a new owner epoch, even for UI tokens.
      if (!this.isNextHostNegotiated) throw new Error('desktop_next_host_capability_missing')
    } else {
      await this.connect()
    }
    if (options?.signal?.aborted) {
      throw options.signal.reason ?? new Error('Request aborted')
    }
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
    this.nextHostBinding = null
    const conn = this.connection
    this.connection = null
    if (conn) {
      void conn.close(reason).catch(() => {})
    }
  }
}
