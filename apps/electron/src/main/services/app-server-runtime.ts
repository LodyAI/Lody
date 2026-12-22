import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app, safeStorage, type IpcMainEvent } from 'electron'
import type { CliRuntimeState, ElectronCliState } from '@lody/shared'
import { nodeProcessLive, startProcessLegacy } from '@lody/shared/node/process'
import type { AppServerWindowScope, InitializeResult } from '../../shared/app-server-wire'
import {
  initAppServerCutoverSwitch,
  type AppServerCutoverSwitch
} from '../app-server-cutover-switch'
import { desktopInstallationProfile, isLocalPlatform, readLocalPlatformSnapshot } from '../platform'
import { productWindows } from '../window-state'
import {
  AppServerBridgeManager,
  registerBridgePortBroker,
  type AppServerBridgeConfig,
  type AppServerBridgeManagerOptions,
  type BridgeRecoveryEvent,
  type BridgeSenderLike
} from './app-server-bridge-manager'
import {
  discoverAppServerForDesktop,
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
import {
  createDesktopDaemonCredentialStore,
  createHostRequestHandlers,
  revokeDesktopDaemonCredential,
  revokeEphemeralDesktopDaemonCredentials
} from './app-server-host-handlers'
import { onNativeBridgeEpochEvent } from './native-encrypted-workspaces'

export type AppServerOwnership = 'none' | 'spawned' | 'attached'
export type AppServerUpgradeState = 'idle' | 'upgraded' | 'pending_active_turns' | 'preempted'

export interface SpawnedAppServerHandle {
  readonly hostSecret?: string
  readonly pid?: number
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
  readonly modules: AppServerCutoverSwitch['modules']
  readonly ownership: AppServerOwnership
  readonly serverInstanceId: string | null
  readonly connectionEpoch: number | null
  readonly upgradeState: AppServerUpgradeState
  readonly upgradeMessage: string | null
  readonly daemonPid: number | null
  readonly activeAgentTurns: number | null
  readonly runningServerVersion: string | null
  readonly targetServerVersion: string | null
}

export interface BridgeManagerLike {
  readonly isReady: boolean
  start(): Promise<void>
  updateAccessFence(accountEpoch: number, workspaceEpoch: number, reason?: string): void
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
  close(reason?: string): void
}

export interface AuthIdentitySource {
  getCachedSessionIdentity(): { userId: string | null; generation: number }
  getVerifiedSessionAccountId?(): string | null
  readOfflineIdentityForToken?(token: string): string | null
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
  }) => Promise<SpawnedAppServerHandle>
  readonly isPidAlive?: (pid: number) => boolean
  readonly waitForServerExit?: (pid: number | undefined, timeoutMs: number) => Promise<boolean>
  readonly waitForServerReady?: (timeoutMs: number) => Promise<AppServerDesktopDiscoveryResult>
  readonly shutdownHandoffTimeoutMs?: number
  readonly spawnReadyTimeoutMs?: number
  readonly agentSubsystemStatusPollMs?: number
  readonly selfhostOrigin?: string
  readonly authSiteOrigin?: string
  readonly controlApiOrigin?: string
  readonly fetchFn?: typeof fetch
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
  readonly onRecoveryRequired?: (event: BridgeRecoveryEvent) => void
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
  return left[3] < right[3]
}

function defaultResolveAppServerBinary(): string | null {
  const explicit = process.env['LODY_APP_SERVER_BIN']?.trim()
  if (explicit && existsSync(explicit)) return explicit
  const binaryName = process.platform === 'win32' ? 'lody-app-server.exe' : 'lody-app-server'
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath
  if (resourcesPath) {
    const packaged = join(resourcesPath, 'cli', binaryName)
    if (existsSync(packaged)) return packaged
  }
  return null
}

function defaultQueryBinaryVersion(binaryPath: string): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const result = nodeProcessLive.spawnSync(binaryPath, ['--version'], {
        encoding: 'utf8',
        timeout: 3_000,
        windowsHide: true
      })
      if (result.status !== 0) {
        resolve(null)
        return
      }
      const out = `${result.stdout?.toString() ?? ''}\n${result.stderr?.toString() ?? ''}`
      resolve(parseVersionOutput(out))
    } catch {
      resolve(null)
    }
  })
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
  }) => Promise<SpawnedAppServerHandle>
  private readonly isPidAlive: (pid: number) => boolean
  private readonly waitForServerExitFn?: (
    pid: number | undefined,
    timeoutMs: number
  ) => Promise<boolean>
  private readonly waitForServerReadyFn?: (
    timeoutMs: number
  ) => Promise<AppServerDesktopDiscoveryResult>
  private readonly shutdownHandoffTimeoutMs: number
  private readonly spawnReadyTimeoutMs: number
  private readonly agentSubsystemStatusPollMs: number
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
  private readonly onRecoveryRequired?: (event: BridgeRecoveryEvent) => void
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
  private agentSubsystemMessage: string | undefined = undefined
  private agentSubsystemUpdatedAtMs = Date.now()
  private agentControlGeneration = 0
  private workspaceClientGeneration = 0
  private agentControlQueue: Promise<void> = Promise.resolve()
  private agentSubsystemPollTimer: ReturnType<typeof setTimeout> | null = null
  private agentSubsystemPollGen = 0
  private readonly daemonCredentialStore = createDesktopDaemonCredentialStore()
  private activeDataDir: string | null = null
  private activeAgentTurns: number | null = null
  private runningServerVersion: string | null = null
  private targetServerVersion: string | null = null
  private hostPreempted = false

  constructor(options: AppServerRuntimeOptions = {}) {
    this.getCutoverSwitch = options.getCutoverSwitch ?? (() => initAppServerCutoverSwitch())
    this.discoverEndpoint = options.discoverEndpoint ?? (() => discoverAppServerForDesktop())
    this.resolveAppServerBinary = options.resolveAppServerBinary ?? defaultResolveAppServerBinary
    this.queryBinaryVersion = options.queryBinaryVersion ?? defaultQueryBinaryVersion
    this.spawnAppServer =
      options.spawnAppServer ??
      (async ({ binaryPath, dataDir }) => {
        const hostSecret = randomBytes(32).toString('hex')
        const spawnEnv: NodeJS.ProcessEnv = { ...process.env }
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
        const handle = startProcessLegacy({
          command: binaryPath,
          args: [
            'serve',
            '--host-secret-stdin',
            '--defer-agent-subsystem',
            ...(dataDir ? ['--data-dir', dataDir] : [])
          ],
          options: {
            env: spawnEnv,
            stdio: ['pipe', 'ignore', 'ignore'],
            windowsHide: true
          },
          processGroup: true
        })
        const spawnedHandle: SpawnedAppServerHandle = {
          hostSecret,
          pid: handle.child.pid,
          stop: async () => {
            await handle
              .terminate({ gracefulSignal: 'SIGTERM', graceMs: 3_000, killWaitMs: 2_000 })
              .catch(() => {})
          }
        }
        handle.child.once('exit', (code, signal) => {
          if (this.spawnedServer !== spawnedHandle || !this.active) return
          this.markAgentSubsystemOffline(`app_server_exited:${signal ?? code ?? 'unknown'}`)
        })
        // A competing owner may close stdin before discovery completes.
        handle.child.stdin!.on('error', () => {})
        handle.child.stdin!.end(hostSecret + '\n')
        return spawnedHandle
      })
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive
    this.waitForServerExitFn = options.waitForServerExit
    this.waitForServerReadyFn = options.waitForServerReady
    this.shutdownHandoffTimeoutMs = options.shutdownHandoffTimeoutMs ?? 5_000
    this.spawnReadyTimeoutMs = options.spawnReadyTimeoutMs ?? 10_000
    this.agentSubsystemStatusPollMs = options.agentSubsystemStatusPollMs ?? 1_000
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
    this.onRecoveryRequired = options.onRecoveryRequired
    this.onAgentSubsystemStateChanged = options.onAgentSubsystemStateChanged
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

  /**
   * True when `lody-app-server` owns desktop E2EE custody (`e2eeRuntime` cutover
   * enabled and HostControl is active), fencing legacy Main `e2ee-account-runtime`.
   */
  isE2eeCutoverActive(): boolean {
    const cutover = this.getCutoverSwitch()
    return cutover.enabled && cutover.modules.e2eeRuntime && this.isHostControlActive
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
      modules: cutover.modules,
      ownership: this.ownership,
      serverInstanceId: this.serverInstanceId,
      connectionEpoch: this.connectionEpoch,
      upgradeState: this.upgradeState,
      upgradeMessage: this.upgradeMessage,
      daemonPid: this.daemonPid,
      activeAgentTurns: this.activeAgentTurns,
      runningServerVersion: this.runningServerVersion,
      targetServerVersion: this.targetServerVersion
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
   * refreshes auth if running, starts if stopped, and cancels if a newer user
   * toggle supersedes it.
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
        const wsGen = this.workspaceClientGeneration
        // Never preempt a queued user disable when auto-start is already off,
        // but still start the workspace client (`daemon/start`) so E2EE and
        // plaintext workspaces stay accessible with the local agent off.
        if (!readAutoStart()) {
          await this.enqueueAgentControl(async () => {
            if (
              wsGen !== this.workspaceClientGeneration ||
              generation !== this.startGeneration ||
              !this.isHostControlActive
            ) {
              return
            }
            const owner = this.hostControl
            if (!owner) return
            await this.startWorkspaceClientLocked(owner)
          })
          return
        }
        const opGen = ++this.agentControlGeneration
        await this.enqueueAgentControl(async () => {
          if (
            wsGen !== this.workspaceClientGeneration ||
            generation !== this.startGeneration ||
            !this.isHostControlActive
          ) {
            return
          }
          const owner = this.hostControl
          if (!owner) return
          if (opGen !== this.agentControlGeneration) {
            // A newer user agent toggle superseded the agent portion, but the
            // workspace client still needs to be running for the authenticated account.
            await this.startWorkspaceClientLocked(owner)
            return
          }
          if (!readAutoStart()) {
            await this.startWorkspaceClientLocked(owner)
            await this.runAgentSubsystemToggle(false, undefined, opGen).catch((error) => {
              this.logWarn('[app-server-runtime] failed to stop embedded agent on auth', error)
            })
            return
          }
          if (this.agentSubsystemPhase === 'running' || this.agentSubsystemPhase === 'starting') {
            await this.runAgentSubsystemToggle(false, undefined, opGen).catch((error) => {
              this.logWarn('[app-server-runtime] failed to stop embedded agent on auth', error)
            })
          }
          if (
            wsGen !== this.workspaceClientGeneration ||
            generation !== this.startGeneration ||
            !this.isHostControlActive
          ) {
            return
          }
          if (opGen !== this.agentControlGeneration) {
            await this.startWorkspaceClientLocked(owner)
            return
          }
          if (!readAutoStart()) {
            await this.startWorkspaceClientLocked(owner)
            await this.runAgentSubsystemToggle(false, undefined, opGen).catch((error) => {
              this.logWarn('[app-server-runtime] failed to stop embedded agent on auth', error)
            })
            return
          }
          await this.runAgentSubsystemToggle(true, undefined, opGen).catch((error) => {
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
      const wsGen = ++this.workspaceClientGeneration
      const opGen = ++this.agentControlGeneration
      await this.enqueueAgentControl(async () => {
        if (wsGen !== this.workspaceClientGeneration || !this.isHostControlActive) {
          return
        }
        const owner = this.hostControl
        try {
          if (opGen === this.agentControlGeneration) {
            await this.runAgentSubsystemToggle(false, undefined, opGen)
          } else if (owner) {
            await owner.agentSubsystem.setEnabled(false)
          }
        } catch (error) {
          this.logWarn('[app-server-runtime] failed to stop embedded agent on sign-out', error)
        }
        if (
          owner &&
          owner === this.hostControl &&
          wsGen === this.workspaceClientGeneration &&
          owner.stopDaemon
        ) {
          await owner.stopDaemon({}).catch((error) => {
            this.logWarn(
              '[app-server-runtime] failed to stop lody-client daemon on sign-out',
              error
            )
          })
        }
      })
    }
  }

  private async handleAccountIdentityChange(nextUserId: string | null): Promise<void> {
    if (!this.isHostControlActive) return
    // Separate workspace-client lifecycle generation from user agent-toggle generation:
    // a user toggling the local agent while `daemon/stop` is pending must never cancel
    // restarting the workspace client (`daemon/start`) for the newly signed-in account.
    const wsGen = ++this.workspaceClientGeneration
    const opGen = ++this.agentControlGeneration
    await this.enqueueAgentControl(async () => {
      const owner = this.hostControl
      if (!this.isHostControlActive || !owner) return
      this.clearAgentSubsystemStatusPoll()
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
      if (owner !== this.hostControl || wsGen !== this.workspaceClientGeneration) {
        return
      }
      if (opGen === this.agentControlGeneration) {
        this.daemonPid = null
        this.agentSubsystemMachineId = null
        this.agentSubsystemCloudSyncActive = false
        this.agentSubsystemPhase = 'stopped'
        this.agentSubsystemMessage = undefined
        this.agentSubsystemUpdatedAtMs = Date.now()
        this.onAgentSubsystemStateChanged?.()
      }

      const confirmedUserId = this.authService?.getCachedSessionIdentity().userId ?? null
      if (nextUserId !== null && confirmedUserId === nextUserId) {
        if (opGen === this.agentControlGeneration && this.getLocalAgentAutoStartEnabled()) {
          await this.runAgentSubsystemToggle(true, undefined, opGen).catch((error) => {
            this.logWarn(
              '[app-server-runtime] failed to resume embedded agent for new account',
              error
            )
          })
        } else {
          await this.startWorkspaceClientLocked(owner, nextUserId)
        }
      }
    })
  }

  private markAgentSubsystemOffline(reason: string): void {
    this.clearAgentSubsystemStatusPoll()
    this.agentSubsystemPhase = 'offline'
    this.agentSubsystemCloudSyncActive = false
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
    this.activeDataDir = discovery.dataDir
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
      },
      onPreempted: (notice) => {
        this.hostPreempted = true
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

  private async waitForOldServerExit(pid: number | undefined, timeoutMs: number): Promise<boolean> {
    if (this.waitForServerExitFn) {
      return await this.waitForServerExitFn(pid, timeoutMs)
    }
    const deadline = Date.now() + timeoutMs
    while (Date.now() <= deadline) {
      const pidGone = pid === undefined ? true : !this.isPidAlive(pid)
      const disc = this.discoverEndpoint()
      if (pidGone && disc.status === 'absent') {
        return true
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    const pidGone = pid === undefined ? true : !this.isPidAlive(pid)
    return pidGone && this.discoverEndpoint().status === 'absent'
  }

  private async waitForSpawnedServerReady(
    timeoutMs: number
  ): Promise<AppServerDesktopDiscoveryResult> {
    if (this.waitForServerReadyFn) {
      return await this.waitForServerReadyFn(timeoutMs)
    }
    const deadline = Date.now() + timeoutMs
    let latest = this.discoverEndpoint()
    while (latest.status !== 'ready' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      latest = this.discoverEndpoint()
    }
    return latest
  }

  private async startInternal(gen: number): Promise<boolean> {
    const cutover = this.getCutoverSwitch()
    if (!cutover.enabled) {
      return false
    }

    this.hostPreempted = false
    this.upgradeState = 'idle'
    this.upgradeMessage = null
    this.activeAgentTurns = null
    this.runningServerVersion = null
    this.targetServerVersion = null

    let discovery = this.discoverEndpoint()
    const binaryPath = this.resolveAppServerBinary()
    const targetVersion = binaryPath ? await this.queryBinaryVersion(binaryPath) : null
    if (this.startGeneration !== gen) return false
    this.targetServerVersion = targetVersion

    let existingHost: HostControlLike | null = null

    if (discovery.status === 'absent') {
      if (!binaryPath) {
        return false
      }
      let spawned: SpawnedAppServerHandle
      try {
        spawned = await this.spawnAppServer({ binaryPath, dataDir: discovery.dataDir })
      } catch (err) {
        this.logWarn('[app-server-runtime] failed to spawn lody-app-server', err)
        return false
      }
      if (this.startGeneration !== gen) {
        await spawned.stop().catch(() => {})
        return false
      }
      const readyDiscovery = await this.waitForSpawnedServerReady(this.spawnReadyTimeoutMs)
      if (this.startGeneration !== gen) {
        await spawned.stop().catch(() => {})
        return false
      }
      if (readyDiscovery.status !== 'ready') {
        this.logWarn(
          '[app-server-runtime] spawned lody-app-server did not become ready',
          readyDiscovery
        )
        await spawned.stop().catch(() => {})
        return false
      }
      discovery = readyDiscovery
      this.spawnedServer = spawned
      this.ownership = 'spawned'
      this.runningServerVersion = targetVersion ?? discovery.metadata?.version ?? null
    } else if (discovery.status === 'ready') {
      this.ownership = 'attached'
      this.runningServerVersion = discovery.metadata?.version ?? null

      if (
        binaryPath &&
        targetVersion &&
        discovery.hostSecret &&
        (!this.runningServerVersion ||
          isRunningVersionOlder(this.runningServerVersion, targetVersion))
      ) {
        existingHost = this.buildHostControlInstance(discovery)
        if (existingHost) {
          try {
            const initRes = existingHost.connect ? await existingHost.connect() : null
            if (initRes) {
              this.serverInstanceId = initRes.serverInstanceId ?? initRes.assignedConnectionId
              this.connectionEpoch = initRes.connectionEpoch
            }
            const status = await existingHost.agentSubsystem.status()
            if (this.startGeneration !== gen) {
              existingHost.close('start_cancelled')
              return false
            }
            const effectiveRunningVersion = status.version ?? this.runningServerVersion
            this.runningServerVersion = effectiveRunningVersion
            if (status.serverInstanceId) this.serverInstanceId = status.serverInstanceId
            this.connectionEpoch = status.connectionEpoch

            const needsUpgrade =
              effectiveRunningVersion !== null &&
              isRunningVersionOlder(effectiveRunningVersion, targetVersion)

            if (needsUpgrade) {
              const activeTurns =
                typeof status.activeAgentTurns === 'number' ? status.activeAgentTurns : 0
              this.activeAgentTurns = activeTurns

              if (activeTurns === 0 && existingHost.shutdownServer) {
                await existingHost.shutdownServer({ reason: 'upgrade_handoff' })
                existingHost.close('hot_handoff_replaced')
                existingHost = null

                const exited = await this.waitForOldServerExit(
                  status.pid ?? discovery.metadata?.pid,
                  this.shutdownHandoffTimeoutMs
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
                  spawned = await this.spawnAppServer({ binaryPath, dataDir: discovery.dataDir })
                } catch (err) {
                  this.logWarn('[app-server-runtime] failed to spawn new lody-app-server', err)
                  return false
                }
                if (this.startGeneration !== gen) {
                  await spawned.stop().catch(() => {})
                  return false
                }
                const nextDiscovery = await this.waitForSpawnedServerReady(this.spawnReadyTimeoutMs)
                if (this.startGeneration !== gen) {
                  await spawned.stop().catch(() => {})
                  return false
                }
                if (nextDiscovery.status !== 'ready') {
                  await spawned.stop().catch(() => {})
                  return false
                }
                discovery = nextDiscovery
                this.spawnedServer = spawned
                this.ownership = 'spawned'
                this.upgradeState = 'upgraded'
                this.runningServerVersion = targetVersion
                this.upgradeMessage = null
                this.serverInstanceId = null
                this.connectionEpoch = null
              } else if (activeTurns > 0) {
                this.upgradeState = 'pending_active_turns'
                this.upgradeMessage = `lody-app-server v${effectiveRunningVersion} has ${activeTurns} active agent turn(s); waiting until idle before upgrading to v${targetVersion}`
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
      return false
    }

    // Never send our credential to a different winner of the profile lock.
    const spawned = this.spawnedServer
    if (spawned?.hostSecret) {
      if (!spawned.pid || discovery.metadata?.pid !== spawned.pid) {
        await this.shutdown('spawn_pid_mismatch')
        return false
      }
      discovery = { ...discovery, hostSecret: spawned.hostSecret }
    }

    if (!discovery.hostSecret && !discovery.uiToken) {
      this.logWarn('[app-server-runtime] missing hostSecret/uiToken; bridge remains inactive')
      return false
    }

    this.started = true
    const hostControl = existingHost ?? this.buildHostControlInstance(discovery)
    this.hostControl = hostControl

    if (hostControl?.connect && this.serverInstanceId === null) {
      try {
        const initRes = await hostControl.connect()
        if (this.startGeneration !== gen) {
          hostControl.close('start_cancelled')
          return false
        }
        this.serverInstanceId = initRes.serverInstanceId ?? initRes.assignedConnectionId
        this.connectionEpoch = initRes.connectionEpoch
      } catch (err) {
        this.logWarn('[app-server-runtime] HostControl connect failed', err)
      }
    }

    const activeDiscovery = discovery
    const resolveConfig = async (): Promise<AppServerBridgeConfig> => {
      let uiToken = activeDiscovery.uiToken
      if (hostControl && !hostControl.isPreempted) {
        const minted = await hostControl.mintUiToken({ windowLabel: 'app-server-bridge' })
        uiToken = minted.uiToken
      }
      if (!uiToken) {
        throw new Error('app_server_ui_token_unavailable')
      }
      return {
        endpoint: activeDiscovery.ipcPath,
        uiToken,
        accountEpoch: this.accountEpoch,
        workspaceEpoch: this.workspaceEpoch
      }
    }

    const manager = this.createBridgeManager({
      dataDir: activeDiscovery.dataDir,
      channel: desktopInstallationProfile.releaseChannel,
      resolveConfig,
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
        this.connectionEpoch = info.connectionEpoch
        this.serverInstanceId ??= info.assignedConnectionId
        this.logInfo('[app-server-runtime] utility bridge ready', info)
      },
      onBridgeRestarted: () => {
        this.logInfo('[app-server-runtime] utility bridge restarted; reissuing window ports')
        void manager.reissueActiveWindowPorts?.(() => this.resolveWindowScope())
      },
      onRecoveryRequired: (event) => {
        this.logWarn('[app-server-runtime] utility bridge recovery required', event)
        this.onRecoveryRequired?.(event)
      }
    })
    this.manager = manager
    this.unregisterBroker = this.registerPortBroker(manager, () => this.resolveWindowScope())
    this.installFenceSubscriptions()

    this.active = true
    try {
      await manager.start()
      return true
    } catch (error) {
      this.logWarn('[app-server-runtime] failed to start utility bridge', error)
      await this.shutdown('bridge_start_failed')
      return false
    }
  }

  /**
   * Pushes a strictly monotonic `(accountEpoch, workspaceEpoch)` fence update to
   * `AppServerBridgeManager` so in-flight RPCs and subscriptions drop at once.
   */
  bumpAccessFence(kind: 'account' | 'workspace', reason: string): void {
    if (kind === 'account') {
      this.accountEpoch += 1
    } else {
      this.workspaceEpoch += 1
    }
    this.manager?.updateAccessFence(this.accountEpoch, this.workspaceEpoch, reason)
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
        pid,
        updatedAtMs: this.agentSubsystemUpdatedAtMs,
        issues: [],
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

  private clearAgentSubsystemStatusPoll(): void {
    this.agentSubsystemPollGen += 1
    if (this.agentSubsystemPollTimer !== null) {
      clearTimeout(this.agentSubsystemPollTimer)
      this.agentSubsystemPollTimer = null
    }
  }

  private scheduleAgentSubsystemStatusPoll(
    owner: HostControlLike,
    pollGen: number,
    remainingAttempts = 60
  ): void {
    if (
      remainingAttempts <= 0 ||
      pollGen !== this.agentSubsystemPollGen ||
      owner !== this.hostControl ||
      owner.isConnected === false ||
      this.checkLocalPlatform()
    ) {
      return
    }
    if (this.agentSubsystemPollTimer !== null) {
      clearTimeout(this.agentSubsystemPollTimer)
    }
    const timer = setTimeout(() => {
      if (this.agentSubsystemPollTimer === timer) {
        this.agentSubsystemPollTimer = null
      }
      if (
        pollGen !== this.agentSubsystemPollGen ||
        owner !== this.hostControl ||
        owner.isConnected === false
      ) {
        return
      }
      void owner.agentSubsystem
        .status()
        .then((status) => {
          if (
            pollGen !== this.agentSubsystemPollGen ||
            owner !== this.hostControl ||
            owner.isConnected === false
          ) {
            return
          }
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
            const changed =
              this.agentSubsystemPhase !== 'running' ||
              this.agentSubsystemCloudSyncActive !== nextCloudActive ||
              this.daemonPid !== nextPid ||
              this.agentSubsystemMachineId !== nextMachineId ||
              this.agentSubsystemMessage !== undefined
            this.daemonPid = nextPid
            this.agentSubsystemMachineId = nextMachineId
            this.agentSubsystemCloudSyncActive = nextCloudActive
            this.agentSubsystemPhase = 'running'
            this.agentSubsystemMessage = undefined
            if (changed) {
              this.agentSubsystemUpdatedAtMs = Date.now()
              this.onAgentSubsystemStateChanged?.()
            }
            if (!nextCloudActive) {
              this.scheduleAgentSubsystemStatusPoll(owner, pollGen, remainingAttempts - 1)
            }
            return
          }
          if (this.agentSubsystemPhase === 'running') {
            this.daemonPid = null
            this.agentSubsystemMachineId = null
            this.agentSubsystemCloudSyncActive = false
            this.agentSubsystemPhase = 'stopped'
            this.agentSubsystemMessage = undefined
            this.agentSubsystemUpdatedAtMs = Date.now()
            this.onAgentSubsystemStateChanged?.()
            return
          }
          if (this.agentSubsystemPhase === 'offline') {
            this.scheduleAgentSubsystemStatusPoll(owner, pollGen, remainingAttempts - 1)
          }
        })
        .catch(() => {
          if (
            pollGen === this.agentSubsystemPollGen &&
            owner === this.hostControl &&
            owner.isConnected !== false &&
            (this.agentSubsystemPhase === 'offline' ||
              (this.agentSubsystemPhase === 'running' && !this.agentSubsystemCloudSyncActive))
          ) {
            this.scheduleAgentSubsystemStatusPoll(owner, pollGen, remainingAttempts - 1)
          }
        })
    }, this.agentSubsystemStatusPollMs)
    timer.unref?.()
    this.agentSubsystemPollTimer = timer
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
    await owner.startDaemon(params).catch((error) => {
      this.logWarn('[app-server-runtime] failed to start workspace client runtime', error)
    })
  }

  /**
   * Ensures `lody-client` inside `lody-app-server` is started so plaintext and
   * E2EE workspace routes work even when the local-agent subsystem is disabled.
   */
  async ensureWorkspaceClientStarted(explicitAccountId?: string): Promise<void> {
    if (!this.isHostControlActive || !this.hostControl) return
    const wsGen = this.workspaceClientGeneration
    await this.enqueueAgentControl(async () => {
      const owner = this.hostControl
      if (wsGen !== this.workspaceClientGeneration || !this.isHostControlActive || !owner) return
      await this.startWorkspaceClientLocked(owner, explicitAccountId)
    })
  }

  /**
   * Cold-start entry point for Electron Main: starts the workspace client first
   * so plaintext and E2EE workspaces are accessible regardless of the local-agent
   * setting, then reconciles the local agent against the latest auto-start toggle
   * without overwriting any user toggle that arrived while startup was waiting.
   */
  async initializeWorkspaceAndAgent(readAutoStart: () => boolean): Promise<void> {
    if (!this.isHostControlActive || !this.hostControl) return
    const initialAgentGen = this.agentControlGeneration
    if (readAutoStart()) {
      await this.setAgentSubsystemEnabled(true)
      return
    }
    await this.ensureWorkspaceClientStarted()
    if (!this.isHostControlActive || !this.hostControl) return
    if (this.agentControlGeneration !== initialAgentGen) return
    const latestAutoStart = readAutoStart()
    await this.setAgentSubsystemEnabled(latestAutoStart)
  }

  private async runAgentSubsystemToggle(
    enabled: boolean,
    options?: DaemonStartParams & DaemonStopParams,
    opGen: number = this.agentControlGeneration
  ): Promise<DaemonStatusResult | DaemonStopResult | null> {
    if (!this.isHostControlActive || !this.hostControl) {
      return null
    }
    const owner = this.hostControl
    this.clearAgentSubsystemStatusPoll()
    this.agentSubsystemPhase = enabled ? 'starting' : 'stopping'
    this.agentSubsystemMessage = undefined
    this.agentSubsystemUpdatedAtMs = Date.now()
    this.onAgentSubsystemStateChanged?.()
    const verifiedAccountId =
      enabled && !this.checkLocalPlatform() && this.authService && options?.accountId === undefined
        ? this.authService.getVerifiedSessionAccountId
          ? this.authService.getVerifiedSessionAccountId()
          : this.authService.getCachedSessionIdentity().userId
        : undefined
    const effectiveOptions =
      typeof verifiedAccountId === 'string' && verifiedAccountId.trim().length > 0
        ? {
            ...options,
            accountId: verifiedAccountId
          }
        : options
    try {
      const result = await owner.agentSubsystem.setEnabled(enabled, effectiveOptions)
      if (owner === this.hostControl && opGen === this.agentControlGeneration) {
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
          this.agentSubsystemPhase = 'running'
          if (!this.checkLocalPlatform() && !this.agentSubsystemCloudSyncActive) {
            this.scheduleAgentSubsystemStatusPoll(owner, this.agentSubsystemPollGen)
          }
        } else {
          this.daemonPid = null
          this.agentSubsystemMachineId = null
          this.agentSubsystemCloudSyncActive = false
          this.agentSubsystemPhase = 'stopped'
        }
        this.agentSubsystemUpdatedAtMs = Date.now()
        this.onAgentSubsystemStateChanged?.()
      }
      return result
    } catch (error) {
      if (owner === this.hostControl && opGen === this.agentControlGeneration) {
        this.agentSubsystemPhase = enabled ? 'offline' : 'stopped'
        this.agentSubsystemCloudSyncActive = false
        this.agentSubsystemMessage = error instanceof Error ? error.message : String(error)
        this.agentSubsystemUpdatedAtMs = Date.now()
        this.onAgentSubsystemStateChanged?.()
        if (enabled && owner.isConnected !== false && !this.checkLocalPlatform()) {
          this.scheduleAgentSubsystemStatusPoll(owner, this.agentSubsystemPollGen)
        }
      }
      throw error
    }
  }

  /**
   * Toggles the `lody-daemon` subsystem inside `lody-app-server` via Main-only
   * `AppServerHostControl`. Serializes concurrent transitions and supersedes
   * any older pending login restart. Returns `null` when `DesktopHost` control
   * is not active so callers fall back to legacy `CliService`.
   */
  async setAgentSubsystemEnabled(
    enabled: boolean,
    options?: DaemonStartParams & DaemonStopParams
  ): Promise<DaemonStatusResult | DaemonStopResult | null> {
    if (!this.isHostControlActive || !this.hostControl) {
      return null
    }
    const opGen = ++this.agentControlGeneration
    return await this.enqueueAgentControl(async () => {
      if (opGen !== this.agentControlGeneration || !this.isHostControlActive) {
        return null
      }
      return await this.runAgentSubsystemToggle(enabled, options, opGen)
    })
  }

  async restartAgentSubsystem(shouldEnable: () => boolean): Promise<void> {
    if (!this.isHostControlActive || !this.hostControl) return
    const opGen = ++this.agentControlGeneration
    await this.enqueueAgentControl(async () => {
      if (opGen !== this.agentControlGeneration || !this.isHostControlActive) return
      await this.runAgentSubsystemToggle(false, undefined, opGen)
      if (opGen !== this.agentControlGeneration || !this.isHostControlActive || !shouldEnable()) {
        return
      }
      await this.runAgentSubsystemToggle(true, undefined, opGen)
    })
  }

  createShutdownResource(): { name: string; close: () => Promise<void> } {
    return {
      name: 'app-server-bridge',
      close: () => this.shutdown('app_quit')
    }
  }

  async shutdown(reason = 'runtime_shutdown'): Promise<void> {
    this.startGeneration += 1
    this.workspaceClientGeneration += 1
    this.agentControlGeneration += 1
    this.clearAgentSubsystemStatusPoll()
    this.startPromise = null
    const wasActive =
      this.active ||
      this.started ||
      this.manager !== null ||
      this.hostControl !== null ||
      this.spawnedServer !== null
    this.active = false
    this.started = false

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
      workspaceIds: userId ? ['*'] : [],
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
        if (previousUserId !== null && next.userId !== previousUserId && this.isHostControlActive) {
          void this.handleAccountIdentityChange(next.userId)
        }
      })
      this.unsubscribers.push(unsubAuth)
    }

    const unsubNative = this.subscribeNativeEpoch((event) => {
      this.bumpAccessFence(event.kind, event.reason)
    })
    this.unsubscribers.push(unsubNative)
  }
}
