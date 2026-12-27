import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { app, safeStorage, type IpcMainEvent } from 'electron'
import type { CliOutputEvent, CliRuntimeState, ElectronCliState } from '@lody/shared'
import type { LocalE2eeResetRequest } from '@lody/shared/e2ee-local-pairing'
import {
  nodeProcessLive,
  runCommandTextLegacy,
  startProcessLegacy
} from '@lody/shared/node/process'
import {
  probeAppServerEndpoint,
  type AppServerEndpointProbeResult
} from '@lody/shared/node/app-server-pipe'
import {
  extractIncompatibleE2eeWorkspaces,
  type IncompatibleE2eeWorkspace
} from '../../shared/rust-e2ee-incompatibility'
import {
  LOCAL_WORKSPACES_SCOPE,
  type AppServerWindowScope,
  type InitializeResult
} from '@lody/shared/app-server-wire'
import {
  initAppServerCutoverSwitch,
  localWorkspacesAvailable,
  type AppServerCutoverSwitch
} from '../app-server-cutover-switch'
import { desktopInstallationProfile, isLocalPlatform, readLocalPlatformSnapshot } from '../platform'
import { productWindows } from '../window-state'
import {
  AppServerBridgeManager,
  BridgeCrashTracker,
  registerBridgePortBroker,
  type AppServerBridgeConfig,
  type AppServerBridgeManagerOptions,
  type BridgeRecoveryEvent,
  type BridgeSenderLike
} from './app-server-bridge-manager'
import {
  discoverAppServerForDesktop,
  getAppServerMetadataPath,
  type AppServerDesktopDiscoveryResult
} from './app-server-discovery'
import {
  AppServerHostControl,
  type AppServerHostControlOptions,
  type DaemonStartParams,
  type DaemonStatusResult,
  type DaemonStopParams,
  type DaemonStopResult,
  type HostControlFallbackRequestHandler,
  type HostControlRequestHandler,
  type ServerShutdownParams,
  type ServerShutdownResult
} from './app-server-host-control'
import { resolveBundledAppServerBinary } from './app-server-binary'
import {
  createDesktopDaemonCredentialStore,
  createHostRequestHandlers,
  revokeDesktopDaemonCredential,
  revokeEphemeralDesktopDaemonCredentials
} from './app-server-host-handlers'
import { onNativeBridgeEpochEvent } from './native-encrypted-workspaces'

export type AppServerOwnership = 'none' | 'spawned' | 'attached'
export type AppServerUpgradeState = 'idle' | 'upgraded' | 'pending_active_turns' | 'preempted'

export interface SpawnedAppServerExit {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
}

export interface SpawnedAppServerHandle {
  readonly hostSecret?: string
  readonly pid?: number
  readonly exited?: Promise<SpawnedAppServerExit>
  stop(): Promise<void>
}

export interface AppServerBridgeStatus {
  readonly cutoverEnabled: boolean
  readonly active: boolean
  readonly bridgeReady: boolean
  readonly hostControlActive: boolean
  readonly accountEpoch: number
  readonly workspaceEpoch: number
  readonly source: AppServerCutoverSwitch['source']
  readonly ownership: AppServerOwnership
  readonly serverInstanceId: string | null
  readonly connectionEpoch: number | null
  readonly upgradeState: AppServerUpgradeState
  readonly upgradeMessage: string | null
  readonly daemonPid: number | null
  readonly activeAgentTurns: number | null
  readonly runningServerVersion: string | null
  readonly targetServerVersion: string | null
  readonly recovery: BridgeRecoveryEvent | null
}

export interface BridgeManagerLike {
  readonly isReady: boolean
  start(): Promise<void>
  reconfigure?(): Promise<void>
  retryRecovery?(): Promise<void>
  updateAccessFence(
    accountEpoch: number,
    workspaceEpoch: number,
    reason?: string,
    workspaceId?: string
  ): void
  setDataPlaneEnabled?(enabled: boolean): void
  wakeDataPlane?(): void
  reissueActiveWindowPorts?(
    resolveScopeForSender?: (
      sender: BridgeSenderLike
    ) => AppServerWindowScope | Promise<AppServerWindowScope>
  ): Promise<number>
  shutdown(graceMs?: number): Promise<void>
  createShutdownResource(): { name: string; close: () => Promise<void> }
}

export interface HostControlLike {
  readonly isPreempted?: boolean
  readonly isConnected?: boolean
  readonly agentSubsystem: {
    setEnabled(
      enabled: boolean,
      options?: DaemonStartParams & DaemonStopParams
    ): Promise<DaemonStatusResult | DaemonStopResult>
    status(): Promise<DaemonStatusResult>
  }
  connect?(): Promise<InitializeResult>
  startDaemon?(params?: DaemonStartParams): Promise<DaemonStatusResult>
  stopDaemon?(params?: DaemonStopParams): Promise<DaemonStopResult>
  shutdownServer?(params: ServerShutdownParams): Promise<ServerShutdownResult>
  mintUiToken(params?: { windowLabel?: string; ttlMs?: number }): Promise<{ uiToken: string }>
  request?<TResult = unknown>(
    method: string,
    params?: unknown,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<TResult>
  close(reason?: string): void
}

export interface AuthIdentitySource {
  getCachedSessionIdentity(): { userId: string | null; generation: number }
  getVerifiedSessionAccountId?(): string | null
  subscribeCachedSessionIdentity?(listener: () => void): () => void
  getSessionToken?(options?: unknown, signal?: AbortSignal): Promise<string | null>
  getBootstrapSession?(
    signal?: AbortSignal
  ): Promise<{ token: string; userId: string | null } | null>
}

export interface AppServerRuntimeOptions {
  readonly getCutoverSwitch?: () => AppServerCutoverSwitch
  readonly discoverEndpoint?: () => AppServerDesktopDiscoveryResult
  readonly resolveAppServerBinary?: () => string | null
  readonly queryBinaryVersion?: (binaryPath: string) => Promise<string | null>
  readonly spawnAppServer?: (options: {
    binaryPath: string
    dataDir?: string
    onOutput?: (event: CliOutputEvent) => void
    onExit?: (info: { code: number | null; signal: NodeJS.Signals | string | null }) => void
  }) => Promise<SpawnedAppServerHandle>
  readonly probeDaemonState?: () => Promise<CliRuntimeState | null>
  readonly resetDaemonE2eeIdentity?: (message: LocalE2eeResetRequest) => Promise<unknown>
  readonly isPidAlive?: (pid: number) => boolean
  readonly probeEndpoint?: (ipcPath: string) => Promise<AppServerEndpointProbeResult>
  readonly waitForServerExit?: (pid: number | undefined, timeoutMs: number) => Promise<boolean>
  readonly waitForServerReady?: (
    timeoutMs: number,
    expectedPid?: number
  ) => Promise<AppServerDesktopDiscoveryResult>
  readonly shutdownHandoffTimeoutMs?: number
  readonly spawnReadyTimeoutMs?: number
  readonly recoveryBackoffMs?: readonly number[]
  readonly recoveryNow?: () => number
  readonly selfhostOrigin?: string
  readonly authSiteOrigin?: string
  readonly controlApiOrigin?: string
  readonly fetchFn?: typeof fetch
  /** The user's login-shell and proxy environment, for agents and tools app-server starts. */
  readonly resolveUserProcessEnv?: () => Promise<NodeJS.ProcessEnv>
  readonly spawnEnvOverrides?: NodeJS.ProcessEnv
  readonly getLocalAgentAutoStartEnabled?: () => boolean
  readonly authService?: AuthIdentitySource
  readonly isLocalPlatform?: () => boolean
  readonly readLocalAccountScope?: () => Promise<{ accountId: string; workspaceIds: string[] }>
  readonly createBridgeManager?: (options: AppServerBridgeManagerOptions) => BridgeManagerLike
  readonly createHostControl?: (options: AppServerHostControlOptions) => HostControlLike
  readonly onHostRequest?: HostControlFallbackRequestHandler
  readonly hostRequestHandlers?: Readonly<Record<string, HostControlRequestHandler>>
  readonly registerPortBroker?: (
    manager: BridgeManagerLike,
    resolveScope: (event: IpcMainEvent) => Promise<AppServerWindowScope> | AppServerWindowScope
  ) => () => void
  readonly subscribeNativeEpoch?: (
    listener: (event: {
      kind: 'account' | 'workspace'
      workspaceId?: string
      accountId?: string
      reason: string
    }) => void
  ) => () => void
  readonly devRendererUrl?: string
  readonly daemonRunFilePath?: string
  readonly fallbackTerminalSocketPath?: string
  readonly onRecoveryRequired?: (event: BridgeRecoveryEvent) => void
  readonly onRecoveryStateChanged?: (event: BridgeRecoveryEvent | null) => void
  readonly onAgentSubsystemStateChanged?: () => void
  readonly logWarn?: (message: string, detail?: unknown) => void
  readonly logInfo?: (message: string, detail?: unknown) => void
}

function parseVersionOutput(raw: string): string | null {
  const match = raw.trim().match(/v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)
  return match?.[1] ?? (raw.trim() || null)
}

function isRunningVersionOlder(running: string, target: string): boolean {
  const parseParts = (v: string): [number, number, number, string] | null => {
    const match = v.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/)
    if (!match) return null
    return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? '']
  }
  const left = parseParts(running)
  const right = parseParts(target)
  if (!left || !right) {
    return running.trim() !== target.trim()
  }
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return (left[i] as number) < (right[i] as number)
  }
  if (left[3] === right[3]) return false
  if (left[3] !== '' && right[3] === '') return true
  if (left[3] === '' && right[3] !== '') return false
  const leftIds = left[3].split('.')
  const rightIds = right[3].split('.')
  const len = Math.min(leftIds.length, rightIds.length)
  for (let i = 0; i < len; i += 1) {
    const a = leftIds[i]!
    const b = rightIds[i]!
    if (a === b) continue
    const aNum = /^\d+$/.test(a)
    const bNum = /^\d+$/.test(b)
    if (aNum && bNum) return Number(a) < Number(b)
    if (aNum !== bNum) return aNum
    return a < b
  }
  return leftIds.length < rightIds.length
}

async function defaultQueryBinaryVersion(binaryPath: string): Promise<string | null> {
  try {
    const sidecar = await readFile(join(dirname(binaryPath), 'lody-app-server.version'), 'utf8')
    const parsed = parseVersionOutput(sidecar)
    if (parsed) return parsed
  } catch {}
  try {
    const result = await runCommandTextLegacy({
      command: binaryPath,
      args: ['--version'],
      timeout: 3_000,
      check: 'exit-0'
    })
    return parseVersionOutput(`${result.stdout}\n${result.stderr}`)
  } catch {
    return null
  }
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    nodeProcessLive.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ESRCH'
  }
}

export class AppServerRuntime {
  private readonly getCutoverSwitch: () => AppServerCutoverSwitch
  private readonly discoverEndpoint: () => AppServerDesktopDiscoveryResult
  private readonly resolveAppServerBinary: () => string | null
  private readonly queryBinaryVersion: (binaryPath: string) => Promise<string | null>
  private readonly spawnAppServer: (options: {
    binaryPath: string
    dataDir?: string
    onOutput?: (event: CliOutputEvent) => void
    onExit?: (info: { code: number | null; signal: NodeJS.Signals | string | null }) => void
  }) => Promise<SpawnedAppServerHandle>
  private readonly probeDaemonState?: () => Promise<CliRuntimeState | null>
  private readonly resetDaemonE2eeIdentity?: (message: LocalE2eeResetRequest) => Promise<unknown>
  private readonly outputBuffer: CliOutputEvent[] = []
  private agentSubsystemE2eeState: Record<string, unknown> | undefined
  private agentSubsystemIssues: CliRuntimeState['issues'] = []
  private readonly isPidAlive: (pid: number) => boolean
  private readonly probeEndpoint: (ipcPath: string) => Promise<AppServerEndpointProbeResult>
  private readonly waitForServerExitFn?: (
    pid: number | undefined,
    timeoutMs: number
  ) => Promise<boolean>
  private readonly waitForServerReadyFn?: (
    timeoutMs: number,
    expectedPid?: number
  ) => Promise<AppServerDesktopDiscoveryResult>
  private readonly shutdownHandoffTimeoutMs: number
  private readonly spawnReadyTimeoutMs: number
  private readonly selfhostOrigin?: string
  private readonly authSiteOrigin?: string
  private readonly controlApiOrigin?: string
  private readonly fetchFn?: typeof fetch
  private readonly spawnEnvOverrides?: NodeJS.ProcessEnv
  private readonly getLocalAgentAutoStartEnabled: () => boolean
  private readonly authService?: AuthIdentitySource
  private readonly checkLocalPlatform: () => boolean
  private readonly readLocalAccountScope: () => Promise<{
    accountId: string
    workspaceIds: string[]
  }>
  private readonly createBridgeManager: (
    options: AppServerBridgeManagerOptions
  ) => BridgeManagerLike
  private readonly createHostControl: (options: AppServerHostControlOptions) => HostControlLike
  private readonly onHostRequest?: HostControlFallbackRequestHandler
  private readonly hostRequestHandlers?: Readonly<Record<string, HostControlRequestHandler>>
  private readonly registerPortBroker: (
    manager: BridgeManagerLike,
    resolveScope: (event: IpcMainEvent) => Promise<AppServerWindowScope> | AppServerWindowScope
  ) => () => void
  private readonly subscribeNativeEpoch: (
    listener: (event: {
      kind: 'account' | 'workspace'
      workspaceId?: string
      accountId?: string
      reason: string
    }) => void
  ) => () => void
  private readonly devRendererUrl?: string
  private readonly daemonRunFilePath?: string
  private readonly fallbackTerminalSocketPath?: string
  private readonly onRecoveryRequired?: (event: BridgeRecoveryEvent) => void
  private readonly onRecoveryStateChanged?: (event: BridgeRecoveryEvent | null) => void
  private readonly onAgentSubsystemStateChanged?: () => void
  private readonly logWarn: (message: string, detail?: unknown) => void
  private readonly logInfo: (message: string, detail?: unknown) => void

  private manager: BridgeManagerLike | null = null
  private hostControl: HostControlLike | null = null
  private spawnedServer: SpawnedAppServerHandle | null = null
  private unregisterBroker: (() => void) | null = null
  private unsubscribers: Array<() => void> = []
  private accountEpoch = 1
  private workspaceEpoch = 1
  private active = false
  private started = false
  private startPromise: Promise<boolean> | null = null
  private startGeneration = 0
  private ownership: AppServerOwnership = 'none'
  private serverInstanceId: string | null = null
  private connectionEpoch: number | null = null
  private upgradeState: AppServerUpgradeState = 'idle'
  private upgradeMessage: string | null = null
  private daemonPid: number | null = null
  private agentSubsystemPhase: ElectronCliState['phase'] = 'stopped'
  private agentSubsystemMachineId: string | null = null
  private agentSubsystemCloudSyncActive = false
  private agentSubsystemConnectedWorkspaces: Array<{ id: string; name: string }> | undefined =
    undefined
  private agentSubsystemMessage: string | undefined = undefined
  private agentSubsystemUpdatedAtMs = Date.now()
  private agentControlQueue: Promise<void> = Promise.resolve()
  private readonly daemonCredentialStore = createDesktopDaemonCredentialStore()
  private activeDataDir: string | null = null
  private activeAgentTurns: number | null = null
  private runningServerVersion: string | null = null
  private targetServerVersion: string | null = null
  private hostPreempted = false
  private shuttingDown = false
  private spawnedServerExited = false
  private activeDiscovery: Extract<AppServerDesktopDiscoveryResult, { status: 'ready' }> | null =
    null
  private lastReadAutoStart: (() => boolean) | null = null
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null
  private recoveryPromise: Promise<boolean> | null = null
  private pendingRecoveryReason: string | null = null
  private bridgeNeedsReconfigure = false
  private workspaceClientNeedsRestore = false
  private bridgeRestartedCount = 0
  private readonly serverCrashTracker: BridgeCrashTracker
  private recoveryRequired: BridgeRecoveryEvent | null = null
  /**
   * Live workspace client/agent session state: `null` when stopped or not yet started,
   * `{ accountId: null }` when started unauthenticated (local-only or pre-session-resolution),
   * or `{ accountId }` when started for an authenticated account.
   */
  private workspaceClientSession: { readonly accountId: string | null } | null = null

  constructor(options: AppServerRuntimeOptions = {}) {
    this.getCutoverSwitch = options.getCutoverSwitch ?? (() => initAppServerCutoverSwitch())
    this.discoverEndpoint = options.discoverEndpoint ?? (() => discoverAppServerForDesktop())
    this.resolveAppServerBinary =
      options.resolveAppServerBinary ?? (() => resolveBundledAppServerBinary())
    this.queryBinaryVersion = options.queryBinaryVersion ?? defaultQueryBinaryVersion
    this.probeDaemonState = options.probeDaemonState
    this.resetDaemonE2eeIdentity = options.resetDaemonE2eeIdentity
    this.spawnAppServer =
      options.spawnAppServer ??
      (async ({ binaryPath, dataDir, onOutput, onExit }) => {
        const hostSecret = randomBytes(32).toString('hex')
        const runId = randomUUID()
        const spawnEnv = (await options.resolveUserProcessEnv?.()) ?? { ...process.env }
        // Strip inherited platform/endpoint overrides so untrusted shell vars cannot
        // redirect lody-app-server away from Electron's logged-in target.
        for (const key of [
          'LODY_PLATFORM',
          'LODY_AUTH_URL',
          'LODY_AUTH_SITE_URL',
          'LODY_SERVER_URL',
          'SITE_URL',
          'LODY_LORO_STREAMS_BASE_URL',
          'LODY_DESKTOP_SELFHOST_ORIGIN'
        ]) {
          delete spawnEnv[key]
        }
        if (this.spawnEnvOverrides) {
          for (const [key, value] of Object.entries(this.spawnEnvOverrides)) {
            if (value !== undefined) {
              spawnEnv[key] = value
            }
          }
        }
        if (!spawnEnv.LODY_PLATFORM) {
          spawnEnv.LODY_PLATFORM = this.checkLocalPlatform() ? 'local' : 'cloud'
        }
        if (spawnEnv.LODY_CA_BUNDLE) {
          // The engine's cloud sync reads extra roots from this variable only.
          spawnEnv.LORO_STREAMS_EXTRA_CA_CERTS ??= spawnEnv.LODY_CA_BUNDLE
        }
        const args = [
          'serve',
          '--host-secret-stdin',
          '--defer-agent-subsystem',
          ...(dataDir ? ['--data-dir', dataDir] : [])
        ]
        onOutput?.({ runId, stream: 'meta', chunk: `$ ${binaryPath} ${args.join(' ')}\n` })
        const handle = startProcessLegacy({
          command: binaryPath,
          args,
          options: {
            env: spawnEnv,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true
          },
          processGroup: true
        })
        handle.child.stdout?.on('data', (chunk) => {
          onOutput?.({ runId, stream: 'stdout', chunk: String(chunk) })
        })
        handle.child.stderr?.on('data', (chunk) => {
          onOutput?.({ runId, stream: 'stderr', chunk: String(chunk) })
        })
        let resolveExited!: (info: SpawnedAppServerExit) => void
        const exited = new Promise<SpawnedAppServerExit>((resolve) => {
          resolveExited = resolve
        })
        const spawnedHandle: SpawnedAppServerHandle = {
          hostSecret,
          pid: handle.child.pid,
          exited,
          stop: async () => {
            await handle
              .terminate({ gracefulSignal: 'SIGTERM', graceMs: 3_000, killWaitMs: 2_000 })
              .catch(() => {})
          }
        }
        handle.child.once('exit', (code, signal) => {
          resolveExited({ code, signal })
          onOutput?.({
            runId,
            stream: 'meta',
            chunk: `[app-server exited code=${code ?? 'null'} signal=${signal ?? 'null'}]\n`
          })
          onExit?.({ code, signal })
        })
        // A competing owner may close stdin before discovery completes.
        handle.child.stdin!.on('error', () => {})
        handle.child.stdin!.end(hostSecret + '\n')
        return spawnedHandle
      })
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive
    this.probeEndpoint = options.probeEndpoint ?? ((ipcPath) => probeAppServerEndpoint(ipcPath))
    this.waitForServerExitFn = options.waitForServerExit
    this.waitForServerReadyFn = options.waitForServerReady
    this.shutdownHandoffTimeoutMs = options.shutdownHandoffTimeoutMs ?? 5_000
    this.spawnReadyTimeoutMs = options.spawnReadyTimeoutMs ?? 10_000
    this.selfhostOrigin = options.selfhostOrigin
    this.authSiteOrigin = options.authSiteOrigin
    this.controlApiOrigin = options.controlApiOrigin
    this.fetchFn = options.fetchFn
    this.spawnEnvOverrides = options.spawnEnvOverrides
    this.getLocalAgentAutoStartEnabled = options.getLocalAgentAutoStartEnabled ?? (() => true)
    this.authService = options.authService
    this.checkLocalPlatform = options.isLocalPlatform ?? isLocalPlatform
    this.readLocalAccountScope =
      options.readLocalAccountScope ??
      (async () => {
        const snapshot = await readLocalPlatformSnapshot().catch(() => null)
        return {
          accountId: snapshot?.userId ?? 'local:unknown',
          workspaceIds: snapshot?.workspace?.workspaceId ? [snapshot.workspace.workspaceId] : []
        }
      })
    this.createBridgeManager =
      options.createBridgeManager ?? ((mgrOptions) => new AppServerBridgeManager(mgrOptions))
    this.createHostControl =
      options.createHostControl ?? ((hostOptions) => new AppServerHostControl(hostOptions))
    this.onHostRequest = options.onHostRequest
    this.hostRequestHandlers = options.hostRequestHandlers
    this.registerPortBroker =
      options.registerPortBroker ??
      ((mgr, resolveScope) => registerBridgePortBroker(mgr as AppServerBridgeManager, resolveScope))
    this.subscribeNativeEpoch = options.subscribeNativeEpoch ?? onNativeBridgeEpochEvent
    this.devRendererUrl = options.devRendererUrl ?? process.env['ELECTRON_RENDERER_URL']
    this.daemonRunFilePath = options.daemonRunFilePath
    this.fallbackTerminalSocketPath = options.fallbackTerminalSocketPath
    this.onRecoveryRequired = options.onRecoveryRequired
    this.onRecoveryStateChanged = options.onRecoveryStateChanged
    this.onAgentSubsystemStateChanged = options.onAgentSubsystemStateChanged
    this.serverCrashTracker = new BridgeCrashTracker({
      ...(options.recoveryNow ? { now: options.recoveryNow } : {}),
      ...(options.recoveryBackoffMs ? { backoffMs: options.recoveryBackoffMs } : {})
    })
    this.logWarn = options.logWarn ?? ((msg, detail) => console.warn(msg, detail ?? ''))
    this.logInfo = options.logInfo ?? ((msg, detail) => console.info(msg, detail ?? ''))
  }

  get isActive(): boolean {
    return this.active
  }

  get isBridgeReady(): boolean {
    return Boolean(this.active && this.manager?.isReady)
  }

  get isHostControlActive(): boolean {
    return Boolean(
      this.active && this.hostControl && !this.hostPreempted && !this.hostControl.isPreempted
    )
  }

  private get isRecovering(): boolean {
    return this.recoveryTimer !== null || this.recoveryPromise !== null
  }

  /**
   * True once `lody-app-server` owns desktop E2EE custody (cutover enabled and
   * runtime started/active or recovering). Stays fenced through transient
   * disconnects, respawns, and preemption so calls never fall back to legacy
   * Main `e2ee-account-runtime`.
   */
  isE2eeCutoverActive(): boolean {
    const cutover = this.getCutoverSwitch()
    return cutover.enabled && (this.started || this.active || this.isRecovering)
  }

  /**
   * Counts-only diagnostics matching `NativeEngineDiagnosticsSchema` for Bug Reports.
   * Queries `daemon/debug-snapshot` on the already-active `lody-app-server` and never
   * starts a host or exposes paths, messages, or identifiers.
   */
  async collectDiagnostics(_workspaceId: string) {
    if (!this.isHostControlActive || !this.hostControl) return null
    const cutover = this.getCutoverSwitch()
    const snapshot = this.hostControl.request
      ? await this.hostControl
          .request<{ readonly version?: string }>('daemon/debug-snapshot', {}, { timeoutMs: 5_000 })
          .catch(() => null)
      : null
    const rawVersion =
      typeof snapshot?.version === 'string'
        ? snapshot.version
        : typeof this.runningServerVersion === 'string'
          ? this.runningServerVersion
          : undefined
    const version =
      rawVersion && /^[A-Za-z0-9._:/-]{1,64}$/.test(rawVersion) ? rawVersion : undefined
    const source =
      cutover.source === 'environment' ||
      cutover.source === 'setting' ||
      cutover.source === 'default'
        ? cutover.source
        : 'default'
    return {
      version: 1 as const,
      switch: {
        workspaceMeta: cutover.enabled,
        encrypted: cutover.enabled,
        source: source as 'environment' | 'setting' | 'default'
      },
      ...(version ? { engine: { version, build: 'app-server', protocolVersion: 1 } } : {}),
      connection: (snapshot ? 'connected' : 'reconnecting') as 'connected' | 'reconnecting',
      events: {},
      workspace: {
        attached: Boolean(snapshot),
        remotes: []
      },
      hostLog: []
    }
  }

  getStatus(): AppServerBridgeStatus {
    const cutover = this.getCutoverSwitch()
    return {
      cutoverEnabled: cutover.enabled,
      active: this.active,
      bridgeReady: this.isBridgeReady,
      hostControlActive: this.isHostControlActive,
      accountEpoch: this.accountEpoch,
      workspaceEpoch: this.workspaceEpoch,
      source: cutover.source,
      ownership: this.ownership,
      serverInstanceId: this.serverInstanceId,
      connectionEpoch: this.connectionEpoch,
      upgradeState: this.upgradeState,
      upgradeMessage: this.upgradeMessage,
      daemonPid: this.daemonPid,
      activeAgentTurns: this.activeAgentTurns,
      runningServerVersion: this.runningServerVersion,
      targetServerVersion: this.targetServerVersion,
      recovery: this.recoveryRequired
    }
  }

  private setRecoveryRequired(event: BridgeRecoveryEvent | null): void {
    const unchanged =
      this.recoveryRequired === event ||
      (this.recoveryRequired !== null &&
        event !== null &&
        this.recoveryRequired.reason === event.reason &&
        this.recoveryRequired.fatal === event.fatal &&
        this.recoveryRequired.crashCount === event.crashCount &&
        this.recoveryRequired.detail === event.detail)
    this.recoveryRequired = event
    if (!unchanged) {
      this.onRecoveryStateChanged?.(event)
    }
  }

  private clearRecoveryTimer(): void {
    if (this.recoveryTimer !== null) {
      clearTimeout(this.recoveryTimer)
      this.recoveryTimer = null
    }
  }

  private async spawnManagedServer(
    binaryPath: string,
    dataDir: string | undefined,
    gen: number
  ): Promise<SpawnedAppServerHandle> {
    let spawnedRef: SpawnedAppServerHandle | null = null
    const spawned = await this.spawnAppServer({
      binaryPath,
      dataDir,
      onOutput: (event) => this.recordOutput(event),
      onExit: ({ code, signal }) => {
        this.handleSpawnedServerExit(gen, spawnedRef, code, signal)
      }
    })
    spawnedRef = spawned
    return spawned
  }

  private handleSpawnedServerExit(
    gen: number,
    spawnedHandle: SpawnedAppServerHandle | null,
    code: number | null,
    signal: NodeJS.Signals | string | null
  ): void {
    if (this.startGeneration !== gen || this.shuttingDown || !this.active) return
    if (spawnedHandle && this.spawnedServer !== spawnedHandle) return
    const reason = `app_server_exited:${signal ?? code ?? 'unknown'}`
    this.spawnedServerExited = true
    this.markAgentSubsystemOffline(reason)
    if (this.hostPreempted || this.hostControl?.isPreempted) return
    this.scheduleServerRecovery(reason)
  }

  private scheduleServerRecovery(reason: string): void {
    if (this.shuttingDown || !this.active || this.hostPreempted || this.hostControl?.isPreempted) {
      return
    }
    if (this.recoveryPromise) {
      if (!this.pendingRecoveryReason || reason.startsWith('app_server_exited:')) {
        this.pendingRecoveryReason = reason
      }
      return
    }
    if (this.recoveryTimer !== null) {
      return
    }
    const decision = this.serverCrashTracker.recordCrash(reason)
    if (decision.action === 'stop') {
      const event: BridgeRecoveryEvent = {
        reason: decision.reason,
        fatal: decision.fatal,
        crashCount: decision.crashCount,
        detail: reason
      }
      this.logWarn('[app-server-runtime] app-server recovery circuit breaker opened', event)
      this.setRecoveryRequired(event)
      this.onRecoveryRequired?.(event)
      return
    }
    const gen = this.startGeneration
    this.logWarn('[app-server-runtime] scheduling app-server recovery', {
      reason,
      delayMs: decision.delayMs,
      crashCount: decision.crashCount
    })
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null
      if (
        this.startGeneration !== gen ||
        this.shuttingDown ||
        !this.active ||
        this.hostPreempted ||
        this.hostControl?.isPreempted
      ) {
        return
      }
      void this.triggerServerRecovery(gen, reason, true).catch((error) => {
        this.logWarn('[app-server-runtime] app-server recovery failed', error)
      })
    }, decision.delayMs)
    this.recoveryTimer.unref?.()
  }

  private async isCurrentServerReachable(): Promise<boolean> {
    if (this.spawnedServerExited) return false
    const pid = this.spawnedServer?.pid ?? this.activeDiscovery?.metadata?.pid
    if (pid !== undefined && !this.isPidAlive(pid)) {
      return false
    }
    const ipcPath = this.activeDiscovery?.ipcPath
    if (ipcPath) {
      const probe = await this.probeEndpoint(ipcPath)
      if (probe.status === 'not_listening') {
        return false
      }
    }
    return true
  }

  private async restoreWorkspaceAndAgentAfterRecovery(
    gen: number
  ): Promise<{ ok: boolean; retryReason?: string }> {
    if (
      this.startGeneration !== gen ||
      this.shuttingDown ||
      this.hostPreempted ||
      !this.isHostControlActive
    ) {
      return { ok: false }
    }
    const readAutoStart = this.lastReadAutoStart ?? this.getLocalAgentAutoStartEnabled
    const owner = this.hostControl
    if (!owner) {
      return { ok: false, retryReason: 'host_control_disconnected' }
    }
    if (owner.startDaemon) {
      const started = await this.enqueueAgentControl(async () => {
        if (
          this.startGeneration !== gen ||
          this.shuttingDown ||
          this.hostPreempted ||
          !this.isHostControlActive ||
          owner !== this.hostControl ||
          !owner.startDaemon
        ) {
          return false
        }
        const accountId = this.resolveVerifiedAccountId()
        const params: DaemonStartParams = accountId ? { accountId } : {}
        await owner.startDaemon(params)
        return true
      }).catch((error) => {
        this.logWarn('[app-server-runtime] failed to restore workspace client runtime', error)
        return false
      })
      if (!started) {
        this.workspaceClientNeedsRestore = true
        return { ok: false, retryReason: 'workspace_client_restore_failed' }
      }
    }
    this.workspaceClientNeedsRestore = false

    if (readAutoStart()) {
      try {
        await this.setAgentSubsystemEnabled(true)
      } catch (error) {
        this.logWarn('[app-server-runtime] failed to restore agent after recovery', error)
      }
    }
    return { ok: true }
  }

  private async triggerServerRecovery(
    gen: number,
    triggerReason: string,
    rescheduleOnFailure: boolean
  ): Promise<boolean> {
    if (this.recoveryPromise) {
      return await this.recoveryPromise
    }
    let retryReason: string | null = null
    const promise = this.runServerRecovery(gen, triggerReason)
      .then((result) => {
        if (!result.ok && rescheduleOnFailure && result.retryReason) {
          retryReason = result.retryReason
        }
        return result.ok
      })
      .catch((error) => {
        this.logWarn('[app-server-runtime] unexpected error during server recovery', error)
        if (rescheduleOnFailure) {
          retryReason = 'app_server_recovery_error'
        }
        return false
      })
      .finally(() => {
        if (this.recoveryPromise === promise) {
          this.recoveryPromise = null
        }
      })
    this.recoveryPromise = promise
    const ok = await promise
    const queuedReason = this.pendingRecoveryReason
    this.pendingRecoveryReason = null
    const nextReason = retryReason ?? queuedReason
    if (nextReason && this.startGeneration === gen) {
      if (rescheduleOnFailure || queuedReason) {
        this.scheduleServerRecovery(nextReason)
      }
    }
    return ok && !queuedReason
  }

  private async reconfigureBridgeAfterRecovery(
    isCancelled: () => boolean
  ): Promise<{ ok: boolean; retryReason?: string }> {
    const manager = this.manager
    if (!manager) {
      this.bridgeNeedsReconfigure = false
      return { ok: true }
    }
    const restartedBefore = this.bridgeRestartedCount
    try {
      if (typeof manager.reconfigure === 'function') {
        await manager.reconfigure()
        if (isCancelled()) return { ok: false }
        if (this.bridgeRestartedCount === restartedBefore) {
          await manager.reissueActiveWindowPorts?.(() => this.resolveWindowScope())
        }
      } else {
        await manager.reissueActiveWindowPorts?.(() => this.resolveWindowScope())
      }
    } catch (err) {
      if (isCancelled()) return { ok: false }
      this.logWarn('[app-server-runtime] failed to reconfigure bridge after respawn', err)
      return { ok: false, retryReason: 'bridge_reconfigure_failed' }
    }
    if (!manager.isReady) {
      return { ok: false, retryReason: 'bridge_not_ready' }
    }
    this.bridgeNeedsReconfigure = false
    return { ok: true }
  }

  private checkPostRecoveryState(): { ok: boolean; retryReason?: string } {
    const serverDead =
      this.spawnedServerExited ||
      (this.spawnedServer?.pid !== undefined && !this.isPidAlive(this.spawnedServer.pid))
    if (serverDead) {
      return {
        ok: false,
        retryReason: this.pendingRecoveryReason ?? 'app_server_exited:during_recovery'
      }
    }
    if (!this.hostControl || this.hostControl.isConnected === false) {
      return {
        ok: false,
        retryReason: this.pendingRecoveryReason ?? 'host_control_disconnected'
      }
    }
    if (this.bridgeNeedsReconfigure || (this.manager && !this.manager.isReady)) {
      return {
        ok: false,
        retryReason: this.pendingRecoveryReason ?? 'bridge_reconfigure_incomplete'
      }
    }
    if (this.workspaceClientNeedsRestore) {
      return {
        ok: false,
        retryReason: this.pendingRecoveryReason ?? 'workspace_client_restore_failed'
      }
    }
    if (this.pendingRecoveryReason) {
      return { ok: false, retryReason: this.pendingRecoveryReason }
    }
    return { ok: true }
  }

  private async runServerRecovery(
    gen: number,
    triggerReason: string
  ): Promise<{ ok: boolean; retryReason?: string }> {
    const isCancelled = (): boolean =>
      this.startGeneration !== gen ||
      this.shuttingDown ||
      !this.active ||
      this.hostPreempted ||
      Boolean(this.hostControl?.isPreempted)

    if (isCancelled()) return { ok: false }

    const serverExited = triggerReason.startsWith('app_server_exited:') || this.spawnedServerExited

    if (!serverExited) {
      const reachable = await this.isCurrentServerReachable()
      if (isCancelled()) return { ok: false }
      if (reachable && this.hostControl) {
        let hostReady = this.hostControl.isConnected === true
        if (!hostReady && this.hostControl.connect) {
          try {
            const initRes = await this.hostControl.connect()
            if (isCancelled()) return { ok: false }
            this.serverInstanceId = initRes.serverInstanceId ?? initRes.assignedConnectionId
            this.connectionEpoch = initRes.connectionEpoch
            hostReady = true
          } catch (err) {
            if (isCancelled()) return { ok: false }
            this.logWarn('[app-server-runtime] DesktopHost reconnect failed', err)
            const stillReachable = await this.isCurrentServerReachable()
            if (isCancelled()) return { ok: false }
            if (stillReachable) {
              return { ok: false, retryReason: 'host_reconnect_failed' }
            }
          }
        }
        if (hostReady) {
          if (this.bridgeNeedsReconfigure || (this.manager && !this.manager.isReady)) {
            const bridgeRes = await this.reconfigureBridgeAfterRecovery(isCancelled)
            if (!bridgeRes.ok) {
              return bridgeRes
            }
          }
          const restoreRes = await this.restoreWorkspaceAndAgentAfterRecovery(gen)
          if (isCancelled()) return { ok: false }
          const postState = this.checkPostRecoveryState()
          if (!restoreRes.ok) {
            return !postState.ok && postState.retryReason?.startsWith('app_server_exited:')
              ? postState
              : restoreRes
          }
          if (!postState.ok) {
            return postState
          }
          this.setRecoveryRequired(null)
          return { ok: true }
        }
      }
    }

    // Full coordinated respawn/reattach of lody-app-server + DesktopHost + bridge.
    this.bridgeNeedsReconfigure = true
    this.workspaceClientNeedsRestore = true
    this.pendingRecoveryReason = null
    const previousHost = this.hostControl
    this.hostControl = null
    if (previousHost) {
      try {
        previousHost.close('server_recovery_replace')
      } catch {}
    }

    const previousSpawned = this.spawnedServer
    this.spawnedServer = null
    const previousSpawnedExited = this.spawnedServerExited
    this.spawnedServerExited = false
    this.ownership = 'none'
    this.serverInstanceId = null
    this.connectionEpoch = null
    if (previousSpawned && !previousSpawnedExited) {
      await previousSpawned.stop().catch(() => {})
    }
    if (isCancelled()) return { ok: false }

    let discovery = this.discoverEndpoint()
    if (discovery.status === 'ready' && discovery.source === 'metadata') {
      const pid = discovery.metadata?.pid
      const pidAlive = pid === undefined ? true : this.isPidAlive(pid)
      if (!pidAlive) {
        discovery = {
          status: 'absent',
          dataDir: discovery.dataDir,
          metadataPath: discovery.metadataPath ?? getAppServerMetadataPath(discovery.dataDir)
        }
      } else {
        const probe = await this.probeEndpoint(discovery.ipcPath)
        if (isCancelled()) return { ok: false }
        if (probe.status === 'not_listening') {
          discovery = {
            status: 'absent',
            dataDir: discovery.dataDir,
            metadataPath: discovery.metadataPath ?? getAppServerMetadataPath(discovery.dataDir)
          }
        }
      }
    }

    if (discovery.status === 'absent') {
      const binaryPath = this.resolveAppServerBinary()
      if (!binaryPath) {
        return { ok: false, retryReason: 'app_server_binary_missing' }
      }
      let spawned: SpawnedAppServerHandle
      try {
        spawned = await this.spawnManagedServer(binaryPath, discovery.dataDir, gen)
      } catch (err) {
        this.logWarn('[app-server-runtime] failed to respawn lody-app-server', err)
        return { ok: false, retryReason: 'app_server_respawn_failed' }
      }
      if (isCancelled()) {
        await spawned.stop().catch(() => {})
        return { ok: false }
      }
      const readyDiscovery = await this.waitForSpawnedServerReady(
        this.spawnReadyTimeoutMs,
        spawned.pid,
        gen,
        spawned.exited
      )
      if (isCancelled()) {
        await spawned.stop().catch(() => {})
        return { ok: false }
      }
      if (
        readyDiscovery.status !== 'ready' ||
        (spawned.pid && readyDiscovery.metadata?.pid !== spawned.pid)
      ) {
        this.logWarn(
          '[app-server-runtime] respawned lody-app-server did not become ready',
          readyDiscovery
        )
        await spawned.stop().catch(() => {})
        return { ok: false, retryReason: 'app_server_respawn_timeout' }
      }
      if (spawned.hostSecret) {
        if (!spawned.pid || readyDiscovery.metadata?.pid !== spawned.pid) {
          await spawned.stop().catch(() => {})
          return { ok: false, retryReason: 'spawn_pid_mismatch' }
        }
        discovery = { ...readyDiscovery, hostSecret: spawned.hostSecret }
      } else {
        discovery = readyDiscovery
      }
      this.spawnedServer = spawned
      this.ownership = 'spawned'
      this.runningServerVersion =
        this.targetServerVersion ?? readyDiscovery.metadata?.version ?? null
    } else if (discovery.status === 'ready') {
      this.ownership = 'attached'
      this.runningServerVersion = discovery.metadata?.version ?? null
    } else {
      return { ok: false, retryReason: 'app_server_endpoint_unavailable' }
    }

    if (discovery.status !== 'ready' || (!discovery.hostSecret && !discovery.uiToken)) {
      return { ok: false, retryReason: 'app_server_credentials_unavailable' }
    }

    this.activeDiscovery = discovery
    const hostControl = this.buildHostControlInstance(discovery)
    this.hostControl = hostControl

    if (hostControl?.connect) {
      try {
        const initRes = await hostControl.connect()
        if (isCancelled()) {
          hostControl.close('recovery_cancelled')
          return { ok: false }
        }
        this.serverInstanceId = initRes.serverInstanceId ?? initRes.assignedConnectionId
        this.connectionEpoch = initRes.connectionEpoch
      } catch (err) {
        if (isCancelled()) {
          hostControl.close('recovery_cancelled')
          return { ok: false }
        }
        this.logWarn('[app-server-runtime] HostControl reconnect after respawn failed', err)
        return { ok: false, retryReason: 'host_reconnect_failed' }
      }
    }

    const bridgeRes = await this.reconfigureBridgeAfterRecovery(isCancelled)
    if (!bridgeRes.ok) {
      return bridgeRes
    }

    const restoreRes = await this.restoreWorkspaceAndAgentAfterRecovery(gen)
    if (isCancelled()) return { ok: false }
    const postState = this.checkPostRecoveryState()
    if (!restoreRes.ok) {
      return !postState.ok && postState.retryReason?.startsWith('app_server_exited:')
        ? postState
        : restoreRes
    }
    if (!postState.ok) {
      return postState
    }
    this.setRecoveryRequired(null)
    return { ok: true }
  }

  /**
   * Attempts to recover the utility bridge and/or `lody-app-server` after a
   * circuit-breaker trip or unexpected stop. Clears recovery state once
   * recovered.
   */
  async retryBridgeRecovery(): Promise<{ ok: boolean; error?: string }> {
    if (!this.getCutoverSwitch().enabled) {
      return { ok: false, error: 'cutover_disabled' }
    }
    if (this.hostPreempted || this.hostControl?.isPreempted) {
      return { ok: false, error: 'host_preempted' }
    }
    this.clearRecoveryTimer()
    this.serverCrashTracker.reset()
    try {
      const serverDead =
        this.spawnedServerExited ||
        (this.spawnedServer?.pid !== undefined && !this.isPidAlive(this.spawnedServer.pid))
      const hostDisconnected = !this.hostControl || this.hostControl.isConnected === false
      if (
        this.active &&
        (serverDead ||
          hostDisconnected ||
          this.bridgeNeedsReconfigure ||
          this.workspaceClientNeedsRestore)
      ) {
        const recovered = await this.triggerServerRecovery(
          this.startGeneration,
          'manual_retry',
          false
        )
        if (recovered) {
          this.setRecoveryRequired(null)
          return { ok: true }
        }
        return { ok: false, error: 'app_server_unavailable' }
      }
      if (this.manager && this.active && this.manager.retryRecovery) {
        await this.manager.retryRecovery()
        this.setRecoveryRequired(null)
        return { ok: true }
      }
      const started = await this.start()
      if (started) {
        this.setRecoveryRequired(null)
        return { ok: true }
      }
      return { ok: false, error: 'app_server_unavailable' }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.logWarn('[app-server-runtime] manual bridge recovery failed', error)
      return { ok: false, error: message }
    }
  }

  /**
   * Starts `AppServerHostControl` and `AppServerBridgeManager` only when the
   * D4-A cutover switch is enabled AND an `app-server` endpoint is available
   * (or spawnable). Coalesces concurrent `start()` calls and runs R4 2A
   * graceful hot-handoff when an older `lody-app-server` is already running.
   * When disabled (default Stable), performs zero work and spawns zero processes.
   */
  async start(): Promise<boolean> {
    if (this.started && this.active) return true
    if (this.startPromise) {
      return await this.startPromise
    }
    const gen = ++this.startGeneration
    this.startPromise = this.startInternal(gen).finally(() => {
      if (this.startGeneration === gen) {
        this.startPromise = null
      }
    })
    return await this.startPromise
  }

  /**
   * Join pending discovery. An active host follows the latest auto-start setting:
   * refreshes auth if running, starts if stopped, or keeps the workspace client
   * running with the local agent off.
   */
  async onAuthenticated(cli: {
    restartAutoStart(): Promise<unknown>
    getCliAutoStartEnabled?(): boolean
  }): Promise<void> {
    if (this.getCutoverSwitch().enabled) {
      const generation = this.startGeneration
      if (this.startPromise) await this.startPromise.catch(() => false)
      if (generation !== this.startGeneration) return
      if (this.isHostControlActive) {
        const readAutoStart = () =>
          cli.getCliAutoStartEnabled
            ? cli.getCliAutoStartEnabled()
            : this.getLocalAgentAutoStartEnabled()
        await this.enqueueAgentControl(async () => {
          if (generation !== this.startGeneration || !this.isHostControlActive) return
          const owner = this.hostControl
          if (!owner) return
          if (!readAutoStart()) {
            await this.startWorkspaceClientLocked(owner)
            return
          }
          if (this.agentSubsystemPhase === 'running' || this.agentSubsystemPhase === 'starting') {
            await this.runAgentSubsystemToggle(false).catch((error) => {
              this.logWarn('[app-server-runtime] failed to stop embedded agent on auth', error)
            })
          }
          if (generation !== this.startGeneration || !this.isHostControlActive) return
          if (!readAutoStart()) {
            await this.startWorkspaceClientLocked(owner)
            return
          }
          await this.runAgentSubsystemToggle(true).catch((error) => {
            this.logWarn('[app-server-runtime] failed to start embedded agent on auth', error)
          })
        })
        return
      }
    }
    await cli.restartAutoStart()
  }

  /**
   * Revokes any safeStorage-sealed daemon CLI credential for the active account
   * (while the session token is still valid) and stops the embedded agent
   * subsystem so the signed-out account's cloud sync halts immediately.
   */
  async prepareSignOut(): Promise<void> {
    const dataDir = this.activeDataDir ?? this.discoverEndpoint().dataDir
    if (dataDir && !this.checkLocalPlatform() && this.authService) {
      await revokeDesktopDaemonCredential({
        dataDir,
        packaged: app.isPackaged,
        devCustody: process.env.LODY_E2E === '1' && process.env.LODY_E2EE_DEV_CUSTODY === '1',
        safeStorage,
        authService: this.authService,
        selfhostOrigin: this.selfhostOrigin,
        authSiteOrigin: this.authSiteOrigin,
        controlApiOrigin: this.controlApiOrigin,
        credentialStore: this.daemonCredentialStore,
        ...(this.fetchFn ? { fetchFn: this.fetchFn } : {})
      }).catch((error) => {
        this.logWarn('[app-server-runtime] failed to revoke daemon credential on sign-out', error)
      })
    }
    if (this.isHostControlActive) {
      await this.enqueueAgentControl(async () => {
        const owner = this.hostControl
        if (!this.isHostControlActive || !owner) return
        await this.runAgentSubsystemToggle(false).catch((error) => {
          this.logWarn('[app-server-runtime] failed to stop embedded agent on sign-out', error)
        })
        if (owner === this.hostControl && owner.stopDaemon) {
          await owner.stopDaemon({}).catch((error) => {
            this.logWarn(
              '[app-server-runtime] failed to stop lody-client daemon on sign-out',
              error
            )
          })
        }
        if (owner === this.hostControl) {
          this.workspaceClientSession = null
        }
      })
    }
  }

  private async resumeWorkspaceClientLocked(
    owner: HostControlLike,
    nextUserId: string | null
  ): Promise<void> {
    const confirmedUserId = this.authService?.getCachedSessionIdentity().userId ?? null
    // Without an account the Agent goes on in the local workspaces.
    if (confirmedUserId !== nextUserId) return
    if (this.getLocalAgentAutoStartEnabled()) {
      await this.runAgentSubsystemToggle(true).catch((error) => {
        this.logWarn(
          '[app-server-runtime] failed to resume embedded agent for current account',
          error
        )
      })
    } else {
      await this.startWorkspaceClientLocked(owner, nextUserId ?? undefined)
    }
  }

  /**
   * Ensures local-workspace services are running again after sign-out completes,
   * even when the account identity already transitioned to `null` before
   * `prepareSignOut()` ran (for example after automatic session expiry).
   */
  async finishSignOut(): Promise<void> {
    if (!this.isHostControlActive || !localWorkspacesAvailable()) return
    await this.enqueueAgentControl(async () => {
      const owner = this.hostControl
      if (!this.isHostControlActive || !owner) return
      if (this.workspaceClientSession !== null) return
      await this.resumeWorkspaceClientLocked(owner, null)
    })
  }

  private async handleAccountIdentityChange(nextUserId: string | null): Promise<void> {
    if (!this.isHostControlActive) return
    await this.enqueueAgentControl(async () => {
      const owner = this.hostControl
      if (!this.isHostControlActive || !owner) return
      if (this.workspaceClientSession?.accountId === nextUserId) return
      await owner.agentSubsystem.setEnabled(false).catch((error) => {
        this.logWarn('[app-server-runtime] failed to stop embedded agent on account change', error)
      })
      if (owner === this.hostControl && owner.stopDaemon) {
        await owner.stopDaemon({}).catch((error) => {
          this.logWarn(
            '[app-server-runtime] failed to stop lody-client daemon on account change',
            error
          )
        })
      }
      if (owner !== this.hostControl) return
      this.workspaceClientSession = null
      this.daemonPid = null
      this.agentSubsystemMachineId = null
      this.agentSubsystemCloudSyncActive = false
      this.agentSubsystemConnectedWorkspaces = undefined
      this.agentSubsystemPhase = 'stopped'
      this.agentSubsystemMessage = undefined
      this.agentSubsystemUpdatedAtMs = Date.now()
      this.onAgentSubsystemStateChanged?.()

      await this.resumeWorkspaceClientLocked(owner, nextUserId)
    })
  }

  private markAgentSubsystemOffline(reason: string): void {
    this.agentSubsystemPhase = 'offline'
    this.agentSubsystemCloudSyncActive = false
    this.agentSubsystemConnectedWorkspaces = undefined
    this.agentSubsystemMachineId = null
    this.daemonPid = null
    this.agentSubsystemMessage = reason
    this.agentSubsystemUpdatedAtMs = Date.now()
    this.onAgentSubsystemStateChanged?.()
  }

  private enqueueAgentControl<T>(task: () => Promise<T>): Promise<T> {
    const next = this.agentControlQueue.then(task, task)
    this.agentControlQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private buildHostControlInstance(
    discovery: Extract<AppServerDesktopDiscoveryResult, { status: 'ready' }>
  ): HostControlLike | null {
    if (!discovery.hostSecret) return null
    const hostOptions = {
      dataDir: discovery.dataDir,
      packaged: app.isPackaged,
      devCustody: process.env.LODY_E2E === '1' && process.env.LODY_E2EE_DEV_CUSTODY === '1',
      safeStorage,
      authService: this.checkLocalPlatform() ? undefined : this.authService,
      selfhostOrigin: this.selfhostOrigin,
      authSiteOrigin: this.authSiteOrigin,
      controlApiOrigin: this.controlApiOrigin,
      credentialStore: this.daemonCredentialStore,
      ...(this.fetchFn ? { fetchFn: this.fetchFn } : {})
    }
    let createdHost: HostControlLike | null = null
    createdHost = this.createHostControl({
      endpoint: discovery.ipcPath,
      hostSecret: discovery.hostSecret,
      ...(this.onHostRequest ? { onRequest: this.onHostRequest } : {}),
      requestHandlers: {
        ...createHostRequestHandlers(hostOptions),
        ...this.hostRequestHandlers
      },
      onDisconnected: (reason) => {
        if (this.hostControl !== createdHost || !this.active) return
        this.logWarn('[app-server-runtime] DesktopHost disconnected', { reason })
        this.markAgentSubsystemOffline(reason)
        if (this.hostPreempted || createdHost?.isPreempted || this.shuttingDown) return
        this.scheduleServerRecovery(reason)
      },
      onPreempted: (notice) => {
        this.hostPreempted = true
        this.clearRecoveryTimer()
        this.upgradeState = 'preempted'
        this.upgradeMessage = `DesktopHost preempted: ${notice.reason}`
        this.agentSubsystemPhase = 'stopped'
        this.agentSubsystemCloudSyncActive = false
        this.agentSubsystemMachineId = null
        this.agentSubsystemMessage = this.upgradeMessage
        this.agentSubsystemUpdatedAtMs = Date.now()
        this.daemonPid = null
        this.onAgentSubsystemStateChanged?.()
        this.logWarn('[app-server-runtime] DesktopHost preempted', notice)
        this.bumpAccessFence('account', `host_preempted:${notice.reason}`)
      }
    })
    return createdHost
  }

  private async waitForOldServerExit(
    pid: number | undefined,
    timeoutMs: number,
    gen?: number
  ): Promise<boolean> {
    if (this.waitForServerExitFn) {
      return await this.waitForServerExitFn(pid, timeoutMs)
    }
    const deadline = Date.now() + timeoutMs
    while (Date.now() <= deadline) {
      if (gen !== undefined && this.startGeneration !== gen) {
        return false
      }
      if (pid !== undefined) {
        if (!this.isPidAlive(pid)) {
          return true
        }
      } else if (this.discoverEndpoint().status === 'absent') {
        return true
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    if (gen !== undefined && this.startGeneration !== gen) {
      return false
    }
    if (pid !== undefined) {
      return !this.isPidAlive(pid)
    }
    return this.discoverEndpoint().status === 'absent'
  }

  private async waitForSpawnedServerReady(
    timeoutMs: number,
    expectedPid?: number,
    gen?: number,
    exited?: Promise<SpawnedAppServerExit>
  ): Promise<AppServerDesktopDiscoveryResult> {
    if (this.waitForServerReadyFn) {
      return await this.waitForServerReadyFn(timeoutMs, expectedPid)
    }
    const isMatchingReady = (result: AppServerDesktopDiscoveryResult): boolean =>
      result.status === 'ready' && (!expectedPid || result.metadata?.pid === expectedPid)
    let childExited = false
    let wakeOnExit: (() => void) | null = null
    if (exited) {
      void exited.then(
        () => {
          childExited = true
          wakeOnExit?.()
        },
        () => {
          childExited = true
          wakeOnExit?.()
        }
      )
    }
    const deadline = Date.now() + timeoutMs
    let latest = this.discoverEndpoint()
    while (
      !isMatchingReady(latest) &&
      !childExited &&
      Date.now() < deadline &&
      (gen === undefined || this.startGeneration === gen)
    ) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          wakeOnExit = null
          resolve()
        }, 25)
        wakeOnExit = () => {
          clearTimeout(timer)
          wakeOnExit = null
          resolve()
        }
      })
      if (gen !== undefined && this.startGeneration !== gen) {
        break
      }
      latest = this.discoverEndpoint()
    }
    return latest
  }

  private async startInternal(gen: number): Promise<boolean> {
    const cutover = this.getCutoverSwitch()
    if (!cutover.enabled) {
      return false
    }

    let discovery = this.discoverEndpoint()
    const binaryPath = this.resolveAppServerBinary()
    const targetVersion = binaryPath ? await this.queryBinaryVersion(binaryPath) : null
    if (this.startGeneration !== gen) return false

    let nextOwnership: AppServerOwnership = 'none'
    let nextSpawned: SpawnedAppServerHandle | null = null
    let nextServerInstanceId: string | null = null
    let nextConnectionEpoch: number | null = null
    let nextUpgradeState: AppServerUpgradeState = 'idle'
    let nextUpgradeMessage: string | null = null
    let nextActiveAgentTurns: number | null = null
    let nextRunningServerVersion: string | null = null
    const nextTargetServerVersion = targetVersion

    if (discovery.status === 'ready' && discovery.source === 'metadata') {
      const pid = discovery.metadata?.pid
      const pidAlive = pid === undefined ? true : this.isPidAlive(pid)
      if (!pidAlive) {
        this.logInfo('[app-server-runtime] ignoring stale app-server metadata', {
          pid: pid ?? null,
          pidAlive: false,
          endpoint: discovery.endpoint
        })
        // Do not unlink app-server.json (avoids lstat/read/unlink TOCTOU); the new
        // lody-app-server atomically renames over it and waitForSpawnedServerReady
        // matches spawned.pid.
        discovery = {
          status: 'absent',
          dataDir: discovery.dataDir,
          metadataPath: discovery.metadataPath ?? getAppServerMetadataPath(discovery.dataDir)
        }
      } else {
        const probe = await this.probeEndpoint(discovery.ipcPath)
        if (this.startGeneration !== gen) return false
        if (probe.status === 'not_listening') {
          this.logInfo('[app-server-runtime] ignoring stale app-server metadata', {
            pid: pid ?? null,
            pidAlive: true,
            code: probe.code,
            endpoint: discovery.endpoint
          })
          // Keep app-server.json when the PID is live so a misclassified live server
          // remains discoverable; waitForSpawnedServerReady matches spawned.pid and
          // the new server replaces the file via atomic rename.
          discovery = {
            status: 'absent',
            dataDir: discovery.dataDir,
            metadataPath: discovery.metadataPath ?? getAppServerMetadataPath(discovery.dataDir)
          }
        } else if (probe.status === 'inconclusive') {
          this.logWarn('[app-server-runtime] endpoint probe inconclusive; keeping attach path', {
            pid: pid ?? null,
            reason: probe.reason,
            endpoint: discovery.endpoint
          })
        }
      }
    }

    let existingHost: HostControlLike | null = null

    if (discovery.status === 'absent') {
      if (!binaryPath) {
        return false
      }
      let spawned: SpawnedAppServerHandle
      try {
        spawned = await this.spawnManagedServer(binaryPath, discovery.dataDir, gen)
      } catch (err) {
        this.logWarn('[app-server-runtime] failed to spawn lody-app-server', err)
        return false
      }
      if (this.startGeneration !== gen) {
        await spawned.stop().catch(() => {})
        return false
      }
      const readyDiscovery = await this.waitForSpawnedServerReady(
        this.spawnReadyTimeoutMs,
        spawned.pid,
        gen,
        spawned.exited
      )
      if (this.startGeneration !== gen) {
        await spawned.stop().catch(() => {})
        return false
      }
      if (
        readyDiscovery.status !== 'ready' ||
        (spawned.pid && readyDiscovery.metadata?.pid !== spawned.pid)
      ) {
        this.logWarn(
          '[app-server-runtime] spawned lody-app-server did not become ready',
          readyDiscovery
        )
        await spawned.stop().catch(() => {})
        return false
      }
      discovery = readyDiscovery
      nextSpawned = spawned
      nextOwnership = 'spawned'
      nextRunningServerVersion = targetVersion ?? discovery.metadata?.version ?? null
    } else if (discovery.status === 'ready') {
      nextOwnership = 'attached'
      nextRunningServerVersion = discovery.metadata?.version ?? null

      if (
        binaryPath &&
        targetVersion &&
        discovery.hostSecret &&
        (!nextRunningServerVersion ||
          isRunningVersionOlder(nextRunningServerVersion, targetVersion))
      ) {
        existingHost = this.buildHostControlInstance(discovery)
        if (existingHost) {
          try {
            const initRes = existingHost.connect ? await existingHost.connect() : null
            if (initRes) {
              nextServerInstanceId = initRes.serverInstanceId ?? initRes.assignedConnectionId
              nextConnectionEpoch = initRes.connectionEpoch
            }
            const status = await existingHost.agentSubsystem.status()
            if (this.startGeneration !== gen) {
              existingHost.close('start_cancelled')
              return false
            }
            const effectiveRunningVersion = status.version ?? nextRunningServerVersion
            nextRunningServerVersion = effectiveRunningVersion
            if (status.serverInstanceId) nextServerInstanceId = status.serverInstanceId
            nextConnectionEpoch = status.connectionEpoch

            const needsUpgrade =
              effectiveRunningVersion !== null &&
              isRunningVersionOlder(effectiveRunningVersion, targetVersion)

            if (needsUpgrade) {
              const activeTurns =
                typeof status.activeAgentTurns === 'number' ? status.activeAgentTurns : 0
              nextActiveAgentTurns = activeTurns

              if (activeTurns === 0 && existingHost.shutdownServer) {
                await existingHost.shutdownServer({ reason: 'upgrade_handoff' })
                existingHost.close('hot_handoff_replaced')
                existingHost = null

                const exited = await this.waitForOldServerExit(
                  status.pid ?? discovery.metadata?.pid,
                  this.shutdownHandoffTimeoutMs,
                  gen
                )
                if (this.startGeneration !== gen) return false
                if (!exited) {
                  this.logWarn(
                    '[app-server-runtime] timed out waiting for old lody-app-server exit during 2A handoff'
                  )
                  return false
                }

                let spawned: SpawnedAppServerHandle
                try {
                  spawned = await this.spawnManagedServer(binaryPath, discovery.dataDir, gen)
                } catch (err) {
                  this.logWarn('[app-server-runtime] failed to spawn new lody-app-server', err)
                  return false
                }
                if (this.startGeneration !== gen) {
                  await spawned.stop().catch(() => {})
                  return false
                }
                const nextDiscovery = await this.waitForSpawnedServerReady(
                  this.spawnReadyTimeoutMs,
                  spawned.pid,
                  gen,
                  spawned.exited
                )
                if (this.startGeneration !== gen) {
                  await spawned.stop().catch(() => {})
                  return false
                }
                if (
                  nextDiscovery.status !== 'ready' ||
                  (spawned.pid && nextDiscovery.metadata?.pid !== spawned.pid)
                ) {
                  this.logWarn(
                    '[app-server-runtime] spawned replacement lody-app-server did not become ready',
                    nextDiscovery
                  )
                  await spawned.stop().catch(() => {})
                  return false
                }
                discovery = nextDiscovery
                nextSpawned = spawned
                nextOwnership = 'spawned'
                nextUpgradeState = 'upgraded'
                nextRunningServerVersion = targetVersion
                nextUpgradeMessage = null
                nextServerInstanceId = null
                nextConnectionEpoch = null
              } else if (activeTurns > 0) {
                nextUpgradeState = 'pending_active_turns'
                nextUpgradeMessage = `lody-app-server v${effectiveRunningVersion} has ${activeTurns} active agent turn(s); waiting until idle before upgrading to v${targetVersion}`
              }
            }
          } catch (err) {
            this.logWarn('[app-server-runtime] 2A version/status check failed; attaching', err)
          }
        }
      }
    } else {
      this.logWarn('[app-server-runtime] endpoint unavailable', {
        status: discovery.status,
        reason: discovery.reason
      })
      return false
    }

    if (discovery.status !== 'ready') {
      existingHost?.close('discovery_unavailable')
      await nextSpawned?.stop().catch(() => {})
      return false
    }

    // Never send our credential to a different winner of the profile lock.
    if (nextSpawned?.hostSecret) {
      if (!nextSpawned.pid || discovery.metadata?.pid !== nextSpawned.pid) {
        existingHost?.close('spawn_pid_mismatch')
        await nextSpawned.stop().catch(() => {})
        return false
      }
      discovery = { ...discovery, hostSecret: nextSpawned.hostSecret }
    }

    if (!discovery.hostSecret && !discovery.uiToken) {
      this.logWarn('[app-server-runtime] missing hostSecret/uiToken; bridge remains inactive')
      existingHost?.close('missing_credentials')
      await nextSpawned?.stop().catch(() => {})
      return false
    }

    const hostControl = existingHost ?? this.buildHostControlInstance(discovery)

    if (hostControl?.connect && nextServerInstanceId === null) {
      try {
        const initRes = await hostControl.connect()
        if (this.startGeneration !== gen) {
          hostControl.close('start_cancelled')
          await nextSpawned?.stop().catch(() => {})
          return false
        }
        nextServerInstanceId = initRes.serverInstanceId ?? initRes.assignedConnectionId
        nextConnectionEpoch = initRes.connectionEpoch
      } catch (err) {
        this.logWarn('[app-server-runtime] HostControl connect failed', err)
      }
    }

    if (this.startGeneration !== gen) {
      hostControl?.close('start_cancelled')
      await nextSpawned?.stop().catch(() => {})
      return false
    }

    this.shuttingDown = false
    this.hostPreempted = false
    this.spawnedServerExited = false
    this.pendingRecoveryReason = null
    this.bridgeNeedsReconfigure = false
    this.workspaceClientNeedsRestore = false
    this.clearRecoveryTimer()
    this.serverCrashTracker.reset()
    this.setRecoveryRequired(null)
    this.spawnedServer = nextSpawned
    this.ownership = nextOwnership
    this.serverInstanceId = nextServerInstanceId
    this.connectionEpoch = nextConnectionEpoch
    this.upgradeState = nextUpgradeState
    this.upgradeMessage = nextUpgradeMessage
    this.activeAgentTurns = nextActiveAgentTurns
    this.runningServerVersion = nextRunningServerVersion
    this.targetServerVersion = nextTargetServerVersion
    this.activeDataDir = discovery.dataDir
    this.activeDiscovery = discovery
    this.started = true
    this.hostControl = hostControl
    const resolveConfig = async (): Promise<AppServerBridgeConfig> => {
      const currentDiscovery = this.activeDiscovery
      if (!currentDiscovery) {
        throw new Error('app_server_endpoint_unavailable')
      }
      let uiToken = currentDiscovery.uiToken
      const currentHost = this.hostControl
      if (currentHost && !this.hostPreempted && !currentHost.isPreempted) {
        const minted = await currentHost.mintUiToken({ windowLabel: 'app-server-bridge' })
        uiToken = minted.uiToken
      }
      if (!uiToken) {
        throw new Error('app_server_ui_token_unavailable')
      }
      return {
        endpoint: currentDiscovery.ipcPath,
        uiToken,
        ...(this.daemonRunFilePath ? { daemonRunFilePath: this.daemonRunFilePath } : {}),
        ...(this.fallbackTerminalSocketPath
          ? { fallbackTerminalSocketPath: this.fallbackTerminalSocketPath }
          : {}),
        localAgentEnabled: this.getLocalAgentAutoStartEnabled(),
        accountEpoch: this.accountEpoch,
        workspaceEpoch: this.workspaceEpoch
      }
    }

    const manager = this.createBridgeManager({
      dataDir: discovery.dataDir,
      channel: desktopInstallationProfile.releaseChannel,
      resolveConfig,
      resolveWindowScope: () => this.resolveWindowScope(),
      senderValidation: {
        devRendererUrl: this.devRendererUrl,
        isRegisteredSender: (sender: BridgeSenderLike) => {
          for (const win of productWindows) {
            if (!win.isDestroyed() && (win.webContents as unknown) === sender) {
              return true
            }
          }
          return false
        }
      },
      onReady: (info) => {
        if (info.connectionEpoch > 0) {
          this.connectionEpoch = info.connectionEpoch
        }
        this.serverInstanceId ??= info.assignedConnectionId
        this.setRecoveryRequired(null)
        this.logInfo('[app-server-runtime] utility bridge ready', info)
      },
      onBridgeRestarted: () => {
        this.bridgeRestartedCount += 1
        this.logInfo('[app-server-runtime] utility bridge restarted; reissuing window ports')
        void manager.reissueActiveWindowPorts?.(() => this.resolveWindowScope())
      },
      onRecoveryRequired: (event) => {
        this.logWarn('[app-server-runtime] utility bridge recovery required', event)
        this.setRecoveryRequired(event)
        this.onRecoveryRequired?.(event)
      }
    })
    this.manager = manager
    this.unregisterBroker = this.registerPortBroker(manager, () => this.resolveWindowScope())
    this.installFenceSubscriptions()

    this.active = true
    try {
      await manager.start()
      return this.startGeneration === gen
    } catch (error) {
      this.logWarn('[app-server-runtime] failed to start utility bridge', error)
      await this.shutdown('bridge_start_failed')
      return false
    }
  }

  /**
   * Pushes a strictly monotonic `(accountEpoch, workspaceEpoch)` fence update to
   * `AppServerBridgeManager` so in-flight RPCs and subscriptions drop at once.
   * When `kind === 'workspace'` and a `workspaceId` is supplied, only windows
   * that accessed that workspace are fenced and receive replacement ports.
   */
  bumpAccessFence(kind: 'account' | 'workspace', reason: string, workspaceId?: string): void {
    const scopedWorkspaceId =
      kind === 'workspace' && typeof workspaceId === 'string' && workspaceId.trim().length > 0
        ? workspaceId.trim()
        : undefined
    if (kind === 'account') {
      this.accountEpoch += 1
    } else {
      this.workspaceEpoch += 1
    }
    if (scopedWorkspaceId) {
      this.manager?.updateAccessFence(
        this.accountEpoch,
        this.workspaceEpoch,
        reason,
        scopedWorkspaceId
      )
      return
    }
    this.manager?.updateAccessFence(this.accountEpoch, this.workspaceEpoch, reason)
    if (reason !== 'account_signed_out' || localWorkspacesAvailable()) {
      void this.manager?.reissueActiveWindowPorts?.(() => this.resolveWindowScope())
    }
  }

  setDataPlaneEnabled(enabled: boolean): void {
    this.manager?.setDataPlaneEnabled?.(enabled)
  }

  wakeDataPlane(): void {
    this.manager?.wakeDataPlane?.()
  }

  getAgentSubsystemCliState(options: {
    readonly localAgentEnabled: boolean
    readonly preventSleepEnabled: boolean
  }): ElectronCliState {
    const hostDisconnected = this.hostControl?.isConnected === false
    let phase: ElectronCliState['phase'] = this.isHostControlActive
      ? this.agentSubsystemPhase
      : 'stopped'
    if (hostDisconnected && (phase === 'running' || phase === 'starting')) {
      phase = 'offline'
    }
    const desiredState: 'running' | 'stopped' = options.localAgentEnabled ? 'running' : 'stopped'
    const base: ElectronCliState = {
      phase,
      desiredState,
      localAgentEnabled: options.localAgentEnabled,
      updatedAtMs: this.agentSubsystemUpdatedAtMs,
      preventSleepEnabled: options.preventSleepEnabled,
      ...(this.agentSubsystemMessage ? { message: this.agentSubsystemMessage } : {})
    }
    if (phase === 'starting') {
      return {
        ...base,
        startupStage: 'bootstrap',
        runtimeOwnership: 'owned'
      }
    }
    if (phase === 'offline') {
      return {
        ...base,
        connectivity: 'offline',
        runtimeOwnership: 'owned'
      }
    }
    if (phase === 'running') {
      const pid = this.daemonPid ?? this.spawnedServer?.pid ?? process.pid
      const connectivity =
        this.checkLocalPlatform() || this.agentSubsystemCloudSyncActive ? 'online' : 'offline'
      const runtime: CliRuntimeState = {
        schemaVersion: 1,
        phase: 'running',
        startupStage: 'ready',
        connectivity,
        ...(this.agentSubsystemMachineId ? { machineId: this.agentSubsystemMachineId } : {}),
        ...(this.agentSubsystemConnectedWorkspaces
          ? {
              connectedWorkspaces: this.agentSubsystemConnectedWorkspaces.map((ws) => ({
                id: ws.id,
                name: ws.name,
                slug: null,
                role: 'member',
                backendConnection:
                  connectivity === 'online' ? ('connected' as const) : ('disconnected' as const)
              }))
            }
          : {}),
        pid,
        updatedAtMs: this.agentSubsystemUpdatedAtMs,
        issues: this.agentSubsystemIssues,
        ...(this.agentSubsystemE2eeState ? { e2ee: this.agentSubsystemE2eeState } : {}),
        ...(this.serverInstanceId
          ? {
              supervisor: {
                instanceId: this.serverInstanceId,
                pid,
                launchMode: 'electron' as const
              }
            }
          : {})
      }
      return {
        ...base,
        startupStage: 'ready',
        connectivity,
        runtimeOwnership: 'owned',
        runtime
      }
    }
    return base
  }

  /**
   * Queries `lody-app-server` on demand for the live embedded agent status so
   * callers like `cli.getState` reflect background cloud sync attachment or
   * subsystem state changes without a background polling timer.
   */
  async refreshAgentSubsystemStatus(): Promise<void> {
    const owner = this.hostControl
    if (
      !this.isHostControlActive ||
      !owner ||
      owner.isConnected === false ||
      this.agentSubsystemPhase === 'starting' ||
      this.agentSubsystemPhase === 'stopping'
    ) {
      return
    }
    try {
      const status = await owner.agentSubsystem.status()
      if (owner !== this.hostControl || this.hostControl.isConnected === false) return
      if (status.running) {
        const nextPid = status.pid ?? this.spawnedServer?.pid ?? this.daemonPid
        const nextMachineId =
          typeof status.machineId === 'string' && status.machineId.length > 0
            ? status.machineId
            : this.agentSubsystemMachineId
        const nextCloudActive =
          typeof status.cloudSyncActive === 'boolean'
            ? status.cloudSyncActive
            : this.agentSubsystemCloudSyncActive
        const nextConnectedWorkspaces = Array.isArray(status.connectedWorkspaces)
          ? status.connectedWorkspaces
          : this.agentSubsystemConnectedWorkspaces
        const probedState = this.probeDaemonState
          ? await this.probeDaemonState().catch(() => null)
          : null
        const nextE2ee = probedState
          ? typeof (probedState as Record<string, unknown>).e2ee === 'object' &&
            (probedState as Record<string, unknown>).e2ee !== null
            ? ((probedState as Record<string, unknown>).e2ee as Record<string, unknown>)
            : undefined
          : this.agentSubsystemE2eeState
        const nextIssues = probedState
          ? Array.isArray((probedState as Record<string, unknown>).issues)
            ? ((probedState as Record<string, unknown>).issues as CliRuntimeState['issues'])
            : []
          : this.agentSubsystemIssues
        const changed =
          this.agentSubsystemPhase !== 'running' ||
          this.agentSubsystemCloudSyncActive !== nextCloudActive ||
          this.daemonPid !== nextPid ||
          this.agentSubsystemMachineId !== nextMachineId ||
          JSON.stringify(this.agentSubsystemConnectedWorkspaces) !==
            JSON.stringify(nextConnectedWorkspaces) ||
          JSON.stringify(this.agentSubsystemE2eeState) !== JSON.stringify(nextE2ee) ||
          JSON.stringify(this.agentSubsystemIssues) !== JSON.stringify(nextIssues) ||
          this.agentSubsystemMessage !== undefined
        this.daemonPid = nextPid
        this.agentSubsystemMachineId = nextMachineId
        this.agentSubsystemCloudSyncActive = nextCloudActive
        this.agentSubsystemConnectedWorkspaces = nextConnectedWorkspaces
        this.agentSubsystemE2eeState = nextE2ee
        this.agentSubsystemIssues = nextIssues
        this.agentSubsystemPhase = 'running'
        this.agentSubsystemMessage = undefined
        if (changed) {
          this.agentSubsystemUpdatedAtMs = Date.now()
          this.onAgentSubsystemStateChanged?.()
        }
      } else if (this.agentSubsystemPhase === 'running') {
        this.daemonPid = null
        this.agentSubsystemMachineId = null
        this.agentSubsystemCloudSyncActive = false
        this.agentSubsystemConnectedWorkspaces = undefined
        this.agentSubsystemE2eeState = undefined
        this.agentSubsystemIssues = []
        this.agentSubsystemPhase = 'stopped'
        this.agentSubsystemMessage = undefined
        this.agentSubsystemUpdatedAtMs = Date.now()
        this.onAgentSubsystemStateChanged?.()
      }
    } catch {
      // Keep the existing reported state if the on-demand query fails.
    }
  }

  private recordOutput(event: CliOutputEvent): void {
    this.outputBuffer.push(event)
    if (this.outputBuffer.length > 2000) {
      this.outputBuffer.splice(0, this.outputBuffer.length - 2000)
    }
  }

  getOutputBacklog(): CliOutputEvent[] {
    return this.outputBuffer.slice()
  }

  getIncompatibleE2eeWorkspaces(options: {
    readonly localAgentEnabled: boolean
    readonly preventSleepEnabled: boolean
  }): IncompatibleE2eeWorkspace[] {
    return extractIncompatibleE2eeWorkspaces(this.getAgentSubsystemCliState(options))
  }

  async resetIncompatibleLocalE2ee(input: {
    readonly accountId: string
    readonly workspaceId: string
    readonly resetId: string
    readonly localAgentEnabled: boolean
    readonly preventSleepEnabled: boolean
    readonly fallbackReset?: (message: LocalE2eeResetRequest) => Promise<unknown>
    readonly fallbackMachineId?: () => Promise<string | null>
  }): Promise<{
    ok: true
    workspaceId: string
    resetId: string
    incompatibleWorkspaces: IncompatibleE2eeWorkspace[]
  }> {
    await this.refreshAgentSubsystemStatus()
    const machineId = this.agentSubsystemMachineId ?? (await input.fallbackMachineId?.()) ?? null
    if (!machineId) {
      throw new Error('e2ee_local_agent_unavailable')
    }
    const resetFn = this.resetDaemonE2eeIdentity ?? input.fallbackReset
    if (!resetFn) {
      throw new Error('e2ee_local_agent_unavailable')
    }
    await resetFn({
      accountId: input.accountId,
      machineId,
      workspaceId: input.workspaceId,
      resetId: input.resetId
    })
    await this.refreshAgentSubsystemStatus()
    return {
      ok: true as const,
      workspaceId: input.workspaceId,
      resetId: input.resetId,
      incompatibleWorkspaces: this.getIncompatibleE2eeWorkspaces({
        localAgentEnabled: input.localAgentEnabled,
        preventSleepEnabled: input.preventSleepEnabled
      })
    }
  }

  private resolveVerifiedAccountId(): string | undefined {
    if (this.checkLocalPlatform() || !this.authService) return undefined
    const accountId = this.authService.getVerifiedSessionAccountId
      ? this.authService.getVerifiedSessionAccountId()
      : this.authService.getCachedSessionIdentity().userId
    return typeof accountId === 'string' && accountId.trim().length > 0 ? accountId : undefined
  }

  private async startWorkspaceClientLocked(
    owner: HostControlLike,
    explicitAccountId?: string
  ): Promise<void> {
    if (!owner.startDaemon || owner !== this.hostControl || owner.isPreempted) return
    const accountId = explicitAccountId ?? this.resolveVerifiedAccountId()
    const params: DaemonStartParams = accountId ? { accountId } : {}
    const session = { accountId: accountId ?? null }
    this.workspaceClientSession = session
    await owner.startDaemon(params).catch((error) => {
      if (owner === this.hostControl && this.workspaceClientSession === session) {
        this.workspaceClientSession = null
      }
      this.logWarn('[app-server-runtime] failed to start workspace client runtime', error)
    })
  }

  /**
   * Ensures `lody-client` inside `lody-app-server` is started so plaintext and
   * E2EE workspace routes work even when the local-agent subsystem is disabled.
   */
  async ensureWorkspaceClientStarted(explicitAccountId?: string): Promise<void> {
    if (!this.isHostControlActive || !this.hostControl) return
    await this.enqueueAgentControl(async () => {
      const owner = this.hostControl
      if (!this.isHostControlActive || !owner) return
      await this.startWorkspaceClientLocked(owner, explicitAccountId)
    })
  }

  /**
   * Cold-start entry point for Electron Main: starts the workspace client so
   * plaintext and E2EE workspaces are accessible regardless of the local-agent
   * setting, and enables the local agent when auto-start is on.
   */
  async initializeWorkspaceAndAgent(readAutoStart: () => boolean): Promise<void> {
    this.lastReadAutoStart = readAutoStart
    if (!this.isHostControlActive || !this.hostControl) return
    if (readAutoStart()) {
      await this.setAgentSubsystemEnabled(true)
      return
    }
    await this.ensureWorkspaceClientStarted()
  }

  private async runAgentSubsystemToggle(
    enabled: boolean,
    options?: DaemonStartParams & DaemonStopParams
  ): Promise<DaemonStatusResult | DaemonStopResult | null> {
    if (!this.isHostControlActive || !this.hostControl) {
      return null
    }
    const owner = this.hostControl
    this.agentSubsystemPhase = enabled ? 'starting' : 'stopping'
    this.agentSubsystemMessage = undefined
    this.agentSubsystemUpdatedAtMs = Date.now()
    this.onAgentSubsystemStateChanged?.()
    const effectiveAccountId = enabled
      ? (options?.accountId ?? this.resolveVerifiedAccountId())
      : undefined
    const session = enabled ? { accountId: effectiveAccountId ?? null } : null
    if (session) this.workspaceClientSession = session
    const effectiveOptions = effectiveAccountId
      ? {
          ...options,
          accountId: effectiveAccountId
        }
      : options
    try {
      const result = await owner.agentSubsystem.setEnabled(enabled, effectiveOptions)
      if (owner === this.hostControl) {
        if (enabled && 'running' in result && result.running) {
          this.daemonPid = result.pid ?? this.spawnedServer?.pid ?? this.daemonPid
          this.agentSubsystemMachineId =
            typeof result.machineId === 'string' && result.machineId.length > 0
              ? result.machineId
              : this.agentSubsystemMachineId
          this.agentSubsystemCloudSyncActive =
            typeof result.cloudSyncActive === 'boolean'
              ? result.cloudSyncActive
              : this.checkLocalPlatform()
          this.agentSubsystemConnectedWorkspaces = Array.isArray(result.connectedWorkspaces)
            ? result.connectedWorkspaces
            : this.agentSubsystemConnectedWorkspaces
          this.agentSubsystemPhase = 'running'
        } else {
          if (enabled && this.workspaceClientSession === session) {
            this.workspaceClientSession = null
          }
          this.daemonPid = null
          this.agentSubsystemMachineId = null
          this.agentSubsystemCloudSyncActive = false
          this.agentSubsystemConnectedWorkspaces = undefined
          this.agentSubsystemPhase = 'stopped'
        }
        this.agentSubsystemUpdatedAtMs = Date.now()
        this.onAgentSubsystemStateChanged?.()
      }
      return result
    } catch (error) {
      if (owner === this.hostControl) {
        if (enabled && this.workspaceClientSession === session) {
          this.workspaceClientSession = null
        }
        this.agentSubsystemPhase = enabled ? 'offline' : 'stopped'
        this.agentSubsystemCloudSyncActive = false
        this.agentSubsystemConnectedWorkspaces = undefined
        this.agentSubsystemMessage = error instanceof Error ? error.message : String(error)
        this.agentSubsystemUpdatedAtMs = Date.now()
        this.onAgentSubsystemStateChanged?.()
      }
      throw error
    }
  }

  /**
   * Toggles the `lody-daemon` subsystem inside `lody-app-server` via Main-only
   * `AppServerHostControl`. Returns `null` when `DesktopHost` control is not
   * active so callers fall back to legacy `CliService`.
   */
  async setAgentSubsystemEnabled(
    enabled: boolean,
    options?: DaemonStartParams & DaemonStopParams
  ): Promise<DaemonStatusResult | DaemonStopResult | null> {
    if (!this.isHostControlActive || !this.hostControl) {
      return null
    }
    return await this.enqueueAgentControl(async () => {
      if (!this.isHostControlActive) return null
      return await this.runAgentSubsystemToggle(enabled, options)
    })
  }

  async restartAgentSubsystem(shouldEnable: () => boolean): Promise<void> {
    if (!this.isHostControlActive || !this.hostControl) return
    await this.enqueueAgentControl(async () => {
      if (!this.isHostControlActive) return
      await this.runAgentSubsystemToggle(false)
      if (!this.isHostControlActive || !shouldEnable()) return
      await this.runAgentSubsystemToggle(true)
    })
  }

  createShutdownResource(): { name: string; close: () => Promise<void> } {
    return {
      name: 'app-server-bridge',
      close: () => this.shutdown('app_quit')
    }
  }

  async shutdown(reason = 'runtime_shutdown'): Promise<void> {
    this.shuttingDown = true
    this.startGeneration += 1
    this.startPromise = null
    this.clearRecoveryTimer()
    this.serverCrashTracker.reset()
    this.spawnedServerExited = false
    this.pendingRecoveryReason = null
    this.bridgeNeedsReconfigure = false
    this.workspaceClientNeedsRestore = false
    this.activeDiscovery = null
    this.lastReadAutoStart = null
    const wasActive =
      this.active ||
      this.started ||
      this.manager !== null ||
      this.hostControl !== null ||
      this.spawnedServer !== null
    this.active = false
    this.started = false
    this.workspaceClientSession = null
    this.setRecoveryRequired(null)

    for (const unsub of this.unsubscribers.splice(0, this.unsubscribers.length)) {
      try {
        unsub()
      } catch {}
    }

    if (this.unregisterBroker) {
      try {
        this.unregisterBroker()
      } catch {}
      this.unregisterBroker = null
    }

    const dataDirForQuit = this.activeDataDir ?? this.discoverEndpoint().dataDir
    if (
      reason === 'app_quit' &&
      dataDirForQuit &&
      !this.checkLocalPlatform() &&
      this.authService &&
      this.daemonCredentialStore.inMemory.size > 0
    ) {
      await revokeEphemeralDesktopDaemonCredentials({
        dataDir: dataDirForQuit,
        packaged: app.isPackaged,
        devCustody: process.env.LODY_E2E === '1' && process.env.LODY_E2EE_DEV_CUSTODY === '1',
        safeStorage,
        authService: this.authService,
        selfhostOrigin: this.selfhostOrigin,
        authSiteOrigin: this.authSiteOrigin,
        controlApiOrigin: this.controlApiOrigin,
        credentialStore: this.daemonCredentialStore,
        ...(this.fetchFn ? { fetchFn: this.fetchFn } : {})
      }).catch((error) => {
        this.logWarn(
          '[app-server-runtime] failed to revoke ephemeral daemon credentials on quit',
          error
        )
      })
    }

    if (!wasActive) return

    const manager = this.manager
    this.manager = null
    const hostControl = this.hostControl
    this.hostControl = null
    this.daemonPid = null
    this.agentSubsystemPhase = 'stopped'
    this.agentSubsystemCloudSyncActive = false
    this.agentSubsystemMachineId = null
    this.agentSubsystemMessage = undefined
    this.activeDataDir = null
    this.agentSubsystemUpdatedAtMs = Date.now()
    this.onAgentSubsystemStateChanged?.()
    const spawned = this.spawnedServer
    this.spawnedServer = null
    const wasSpawnedOwner = this.ownership === 'spawned'
    this.ownership = 'none'
    this.serverInstanceId = null
    this.connectionEpoch = null

    if (manager) {
      try {
        await manager.shutdown()
      } catch (err) {
        this.logWarn('[app-server-runtime] bridge shutdown error', err)
      }
    }

    let exited = false
    if (wasSpawnedOwner && hostControl && !this.hostPreempted && !hostControl.isPreempted) {
      try {
        const ack = await hostControl.shutdownServer?.({
          reason: reason === 'app_quit' ? 'user_exit' : 'host_restart'
        })
        if (ack?.accepted && ack.shuttingDown && spawned?.pid) {
          exited = await this.waitForOldServerExit(spawned.pid, this.shutdownHandoffTimeoutMs)
        }
      } catch {}
    }

    if (hostControl) {
      try {
        hostControl.close(reason)
      } catch {}
    }

    if (wasSpawnedOwner && spawned && !exited) {
      try {
        await spawned.stop()
      } catch (err) {
        this.logWarn('[app-server-runtime] failed to stop spawned lody-app-server', err)
      }
    }
  }

  private async resolveWindowScope(): Promise<AppServerWindowScope> {
    if (this.checkLocalPlatform()) {
      const local = await this.readLocalAccountScope()
      return {
        accountId: local.accountId,
        workspaceIds: local.workspaceIds,
        accountEpoch: this.accountEpoch,
        workspaceEpoch: this.workspaceEpoch
      }
    }
    const identity = this.authService?.getCachedSessionIdentity()
    const userId = identity?.userId ?? null
    return {
      accountId: userId ?? 'unauthenticated',
      workspaceIds: userId ? ['*'] : localWorkspacesAvailable() ? [LOCAL_WORKSPACES_SCOPE] : [],
      accountEpoch: this.accountEpoch,
      workspaceEpoch: this.workspaceEpoch
    }
  }

  private installFenceSubscriptions(): void {
    if (this.authService?.subscribeCachedSessionIdentity) {
      let lastIdentity = this.authService.getCachedSessionIdentity()
      const unsubAuth = this.authService.subscribeCachedSessionIdentity(() => {
        const next = this.authService!.getCachedSessionIdentity()
        if (next.userId === lastIdentity.userId && next.generation === lastIdentity.generation) {
          return
        }
        const previousUserId = lastIdentity.userId
        const reason = next.userId === null ? 'account_signed_out' : 'account_switched'
        lastIdentity = next
        this.bumpAccessFence('account', reason)
        const needsClientReauth =
          previousUserId !== null ||
          (next.userId !== null &&
            this.workspaceClientSession !== null &&
            this.workspaceClientSession.accountId !== next.userId)
        if (next.userId !== previousUserId && this.isHostControlActive && needsClientReauth) {
          void this.handleAccountIdentityChange(next.userId)
        }
      })
      this.unsubscribers.push(unsubAuth)
    }

    const unsubNative = this.subscribeNativeEpoch((event) => {
      this.bumpAccessFence(event.kind, event.reason, event.workspaceId)
    })
    this.unsubscribers.push(unsubNative)
  }
}
