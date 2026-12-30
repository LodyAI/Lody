import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { app, ipcMain, safeStorage, type IpcMainEvent } from 'electron'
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
  APP_SERVER_BRIDGE_ACQUIRE_CHANNEL,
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
  type BridgeAcquireEventLike,
  type BridgeRecoveryEvent,
  type BridgeSenderFrameLike,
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
  NextProjectDialog,
  createDesktopDaemonCredentialStore,
  createHostRequestHandlers,
  revokeDesktopDaemonCredential,
  revokeEphemeralDesktopDaemonCredentials
} from './app-server-host-handlers'
import { onNativeBridgeEpochEvent } from './native-encrypted-workspaces'

declare const __LODY_NEXT_BUILD__: boolean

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
  windowConnectionId?(sender: Pick<BridgeSenderLike, 'id' | 'isDestroyed'>): string | undefined
  start(): Promise<void>
  reconfigure?(): Promise<void>
  retryRecovery?(): Promise<void>
  acquireWindowPort?(
    event: BridgeAcquireEventLike,
    nonce: unknown,
    scope: AppServerWindowScope,
    resolveLatestScope?: () => Promise<AppServerWindowScope> | AppServerWindowScope
  ): Promise<{ ok: true; windowId: number } | { ok: false; reason: string }>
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
  getCachedBootstrapSession?(): { token: string; userId: string | null } | null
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
  readonly subscribePortAcquire?: (
    listener: (event: IpcMainEvent, nonce: unknown) => void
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

type ReadyDiscovery = Extract<AppServerDesktopDiscoveryResult, { status: 'ready' }>

export type ServerOwnershipState =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'spawned'
      readonly handle: SpawnedAppServerHandle
      exited: boolean
    }
  | { readonly kind: 'attached' }

export type HostSlotState =
  | { readonly kind: 'none' }
  | { readonly kind: 'active'; readonly control: HostControlLike }
  | { readonly kind: 'preempted'; readonly control: HostControlLike; readonly reason: string }

export type UpgradeStatus =
  | { readonly state: 'idle'; readonly message: null }
  | { readonly state: 'upgraded'; readonly message: null }
  | { readonly state: 'pending_active_turns'; readonly message: string }
  | { readonly state: 'preempted'; readonly message: string }

export type RecoveryState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'scheduled'; readonly timer: ReturnType<typeof setTimeout> }
  | {
      readonly kind: 'running'
      readonly promise: Promise<boolean>
      pendingReason: string | null
    }

/**
 * Explicit runtime lifecycle state machine. Resources (`manager`, `host`,
 * `ownership`, `discovery`, `recovery`, `workspaceClientSession`) only exist
 * while `kind === 'active'`, making half-open and half-closed states
 * unrepresentable at the type level.
 */
export interface ActiveRuntimeState {
  readonly kind: 'active'
  readonly generation: number
  startPromise: Promise<boolean> | null
  readonly manager: BridgeManagerLike
  host: HostSlotState
  ownership: ServerOwnershipState
  discovery: ReadyDiscovery
  readonly dataDir: string
  serverInstanceId: string | null
  connectionEpoch: number | null
  upgrade: UpgradeStatus
  readonly activeAgentTurns: number | null
  runningServerVersion: string | null
  readonly targetServerVersion: string | null
  recovery: RecoveryState
  recoveryRequired: BridgeRecoveryEvent | null
  bridgeNeedsReconfigure: boolean
  workspaceClientNeedsRestore: boolean
  /**
   * Live workspace client/agent session state: `null` when stopped or not yet started,
   * `{ accountId: null }` when started unauthenticated (local-only or pre-session-resolution),
   * or `{ accountId }` when started for an authenticated account.
   */
  workspaceClientSession: { readonly accountId: string | null } | null
  lastReadAutoStart: (() => boolean) | null
  bridgeRestartedCount: number
  unregisterBroker: (() => void) | null
  unsubscribers: Array<() => void>
}

export type RuntimeState =
  | { readonly kind: 'stopped' }
  | {
      readonly kind: 'starting'
      readonly generation: number
      readonly promise: Promise<boolean>
    }
  | ActiveRuntimeState
  | { readonly kind: 'shutting_down'; readonly generation: number }

export type AgentSubsystemState =
  | {
      readonly phase: 'stopped'
      readonly message: string | undefined
      readonly updatedAtMs: number
    }
  | {
      readonly phase: 'starting'
      readonly message: undefined
      readonly updatedAtMs: number
    }
  | {
      readonly phase: 'stopping'
      readonly message: undefined
      readonly updatedAtMs: number
    }
  | {
      readonly phase: 'offline'
      readonly message: string | undefined
      readonly updatedAtMs: number
    }
  | {
      readonly phase: 'running'
      readonly daemonPid: number | null
      readonly machineId: string | null
      readonly cloudSyncActive: boolean
      readonly connectedWorkspaces: Array<{ id: string; name: string }> | undefined
      readonly e2eeState: Record<string, unknown> | undefined
      readonly issues: CliRuntimeState['issues']
      readonly message: undefined
      readonly updatedAtMs: number
    }

function getHostControl(state: RuntimeState): HostControlLike | null {
  if (state.kind !== 'active' || state.host.kind === 'none') return null
  return state.host.control
}

function isHostPreempted(state: ActiveRuntimeState): boolean {
  if (state.host.kind === 'preempted') return true
  return state.host.kind === 'active' && Boolean(state.host.control.isPreempted)
}

function isHostSlotActive(state: RuntimeState): state is ActiveRuntimeState & {
  host: { readonly kind: 'active'; readonly control: HostControlLike }
} {
  return state.kind === 'active' && state.host.kind === 'active' && !state.host.control.isPreempted
}

function getSpawnedHandle(state: ActiveRuntimeState): SpawnedAppServerHandle | null {
  return state.ownership.kind === 'spawned' ? state.ownership.handle : null
}

function isSpawnedServerExited(state: ActiveRuntimeState): boolean {
  return state.ownership.kind === 'spawned' && state.ownership.exited
}

function isServerDead(state: ActiveRuntimeState, isPidAlive: (pid: number) => boolean): boolean {
  if (isSpawnedServerExited(state)) return true
  const pid = getSpawnedHandle(state)?.pid
  return pid !== undefined && !isPidAlive(pid)
}

function createStoppedAgentState(
  updatedAtMs = Date.now(),
  message: string | undefined = undefined
): AgentSubsystemState {
  return { phase: 'stopped', message, updatedAtMs }
}

function createOfflineAgentState(reason: string, updatedAtMs = Date.now()): AgentSubsystemState {
  return { phase: 'offline', message: reason, updatedAtMs }
}

function sameRecoveryEvent(
  left: BridgeRecoveryEvent | null,
  right: BridgeRecoveryEvent | null
): boolean {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.reason === right.reason &&
      left.fatal === right.fatal &&
      left.crashCount === right.crashCount &&
      left.detail === right.detail)
  )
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
  private readonly subscribePortAcquire: (
    listener: (event: IpcMainEvent, nonce: unknown) => void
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

  private state: RuntimeState = { kind: 'stopped' }
  private agentSubsystem: AgentSubsystemState = createStoppedAgentState()
  private accountEpoch = 1
  private workspaceEpoch = 1
  private startGeneration = 0
  private agentControlQueue: Promise<void> = Promise.resolve()
  private readonly daemonCredentialStore = createDesktopDaemonCredentialStore()
  private readonly projectDialogs = new WeakMap<HostControlLike, NextProjectDialog>()
  private readonly serverCrashTracker: BridgeCrashTracker
  private unsubscribeEarlyPortAcquire: (() => void) | null = null
  private readonly pendingPortAcquires = new Map<
    number,
    {
      readonly sender: BridgeSenderLike
      readonly senderFrame: BridgeSenderFrameLike | null
      readonly initialUrl: string | undefined
      readonly nonce: unknown
      readonly detach: () => void
    }
  >()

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
    this.subscribePortAcquire =
      options.subscribePortAcquire ??
      ((listener) => {
        ipcMain.on(APP_SERVER_BRIDGE_ACQUIRE_CHANNEL, listener)
        return () => {
          ipcMain.removeListener(APP_SERVER_BRIDGE_ACQUIRE_CHANNEL, listener)
        }
      })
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

  private get activeState(): ActiveRuntimeState | null {
    return this.state.kind === 'active' ? this.state : null
  }

  private getStartPromise(): Promise<boolean> | null {
    if (this.state.kind === 'starting') return this.state.promise
    if (this.state.kind === 'active') return this.state.startPromise
    return null
  }

  get isActive(): boolean {
    return this.state.kind === 'active'
  }

  get isBridgeReady(): boolean {
    return this.state.kind === 'active' && Boolean(this.state.manager.isReady)
  }

  get isHostControlActive(): boolean {
    return isHostSlotActive(this.state)
  }

  async chooseNextProjectDirectory(
    sender: Pick<BridgeSenderLike, 'id' | 'isDestroyed'>,
    currentDocument: () => boolean,
    pick: () => Promise<{ canceled: boolean; filePaths: string[] }>
  ): Promise<string | null> {
    const state = this.state
    if (!isHostSlotActive(state)) throw new Error('project_selection_unavailable')
    const host = state.host.control
    const dialog = this.projectDialogs.get(host)
    const connection = state.manager.windowConnectionId?.(sender)
    if (!dialog || !connection) throw new Error('project_selection_unavailable')
    const account = this.accountEpoch
    const workspace = this.workspaceEpoch
    return dialog.choose(
      connection,
      () =>
        this.state === state &&
        isHostSlotActive(this.state) &&
        this.state.host.control === host &&
        host.isConnected !== false &&
        this.accountEpoch === account &&
        this.workspaceEpoch === workspace &&
        state.manager.windowConnectionId?.(sender) === connection &&
        currentDocument(),
      pick
    )
  }

  private transitionAgentState(next: AgentSubsystemState): void {
    this.agentSubsystem = next
    this.onAgentSubsystemStateChanged?.()
  }

  /**
   * True once `lody-app-server` owns desktop E2EE custody (cutover enabled and
   * runtime started/active or recovering). Stays fenced through transient
   * disconnects, respawns, and preemption so calls never fall back to legacy
   * Main `e2ee-account-runtime`.
   */
  isE2eeCutoverActive(): boolean {
    const cutover = this.getCutoverSwitch()
    return cutover.enabled && this.state.kind === 'active'
  }

  /**
   * Counts-only diagnostics matching `NativeEngineDiagnosticsSchema` for Bug Reports.
   * Queries `daemon/debug-snapshot` on the already-active `lody-app-server` and never
   * starts a host or exposes paths, messages, or identifiers.
   */
  async collectDiagnostics(_workspaceId: string) {
    if (!isHostSlotActive(this.state)) return null
    const state = this.state
    const hostControl = state.host.control
    const cutover = this.getCutoverSwitch()
    const snapshot = hostControl.request
      ? await hostControl
          .request<{ readonly version?: string }>('daemon/debug-snapshot', {}, { timeoutMs: 5_000 })
          .catch(() => null)
      : null
    const rawVersion =
      typeof snapshot?.version === 'string'
        ? snapshot.version
        : typeof state.runningServerVersion === 'string'
          ? state.runningServerVersion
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
    const active = this.activeState
    const daemonPid = this.agentSubsystem.phase === 'running' ? this.agentSubsystem.daemonPid : null
    return {
      cutoverEnabled: cutover.enabled,
      active: active !== null,
      bridgeReady: this.isBridgeReady,
      hostControlActive: this.isHostControlActive,
      accountEpoch: this.accountEpoch,
      workspaceEpoch: this.workspaceEpoch,
      source: cutover.source,
      ownership: active ? active.ownership.kind : 'none',
      serverInstanceId: active?.serverInstanceId ?? null,
      connectionEpoch: active?.connectionEpoch ?? null,
      upgradeState: active?.upgrade.state ?? 'idle',
      upgradeMessage: active?.upgrade.message ?? null,
      daemonPid,
      activeAgentTurns: active?.activeAgentTurns ?? null,
      runningServerVersion: active?.runningServerVersion ?? null,
      targetServerVersion: active?.targetServerVersion ?? null,
      recovery: active?.recoveryRequired ?? null
    }
  }

  private setRecoveryRequired(state: ActiveRuntimeState, event: BridgeRecoveryEvent | null): void {
    const unchanged = sameRecoveryEvent(state.recoveryRequired, event)
    state.recoveryRequired = event
    if (!unchanged) {
      this.onRecoveryStateChanged?.(event)
    }
  }

  private clearRecoveryTimer(state: ActiveRuntimeState | null = this.activeState): void {
    if (state?.recovery.kind === 'scheduled') {
      clearTimeout(state.recovery.timer)
      state.recovery = { kind: 'idle' }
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
    const state = this.state
    if (state.kind !== 'active' || state.generation !== gen) return
    if (state.ownership.kind !== 'spawned') return
    if (spawnedHandle && state.ownership.handle !== spawnedHandle) return
    const reason = `app_server_exited:${signal ?? code ?? 'unknown'}`
    state.ownership.exited = true
    this.markAgentSubsystemOffline(reason)
    if (isHostPreempted(state)) return
    this.scheduleServerRecovery(reason)
  }

  private scheduleServerRecovery(reason: string): void {
    const state = this.state
    if (state.kind !== 'active' || isHostPreempted(state)) {
      return
    }
    if (state.recovery.kind === 'running') {
      if (!state.recovery.pendingReason || reason.startsWith('app_server_exited:')) {
        state.recovery.pendingReason = reason
      }
      return
    }
    if (state.recovery.kind === 'scheduled') {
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
      this.setRecoveryRequired(state, event)
      this.onRecoveryRequired?.(event)
      return
    }
    const gen = state.generation
    this.logWarn('[app-server-runtime] scheduling app-server recovery', {
      reason,
      delayMs: decision.delayMs,
      crashCount: decision.crashCount
    })
    const timer = setTimeout(() => {
      const current = this.state
      if (current.kind !== 'active' || current.generation !== gen) {
        return
      }
      if (current.recovery.kind === 'scheduled' && current.recovery.timer === timer) {
        current.recovery = { kind: 'idle' }
      }
      if (isHostPreempted(current)) {
        return
      }
      void this.triggerServerRecovery(gen, reason, true).catch((error) => {
        this.logWarn('[app-server-runtime] app-server recovery failed', error)
      })
    }, decision.delayMs)
    timer.unref?.()
    state.recovery = { kind: 'scheduled', timer }
  }

  private async isCurrentServerReachable(state: ActiveRuntimeState): Promise<boolean> {
    if (isSpawnedServerExited(state)) return false
    const pid = getSpawnedHandle(state)?.pid ?? state.discovery.metadata?.pid
    if (pid !== undefined && !this.isPidAlive(pid)) {
      return false
    }
    const ipcPath = state.discovery.ipcPath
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
    const state = this.state
    if (state.kind !== 'active' || state.generation !== gen || !isHostSlotActive(state)) {
      return { ok: false }
    }
    const readAutoStart = state.lastReadAutoStart ?? this.getLocalAgentAutoStartEnabled
    const owner = state.host.control
    if (owner.startDaemon) {
      const started = await this.enqueueAgentControl(async () => {
        const current = this.state
        if (
          current.kind !== 'active' ||
          current.generation !== gen ||
          !isHostSlotActive(current) ||
          current.host.control !== owner ||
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
        if (this.state.kind === 'active' && this.state.generation === gen) {
          this.state.workspaceClientNeedsRestore = true
        }
        return { ok: false, retryReason: 'workspace_client_restore_failed' }
      }
    }
    if (this.state.kind === 'active' && this.state.generation === gen) {
      this.state.workspaceClientNeedsRestore = false
    }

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
    const initial = this.state
    if (initial.kind !== 'active' || initial.generation !== gen) {
      return false
    }
    if (initial.recovery.kind === 'running') {
      return await initial.recovery.promise
    }
    this.clearRecoveryTimer(initial)
    let retryReason: string | null = null
    let queuedReason: string | null = null
    let resolveRecovery!: (ok: boolean) => void
    const promise = new Promise<boolean>((resolve) => {
      resolveRecovery = resolve
    })
    initial.recovery = { kind: 'running', promise, pendingReason: null }
    this.runServerRecovery(gen, triggerReason)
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
        const current = this.state
        if (
          current.kind === 'active' &&
          current.generation === gen &&
          current.recovery.kind === 'running' &&
          current.recovery.promise === promise
        ) {
          queuedReason = current.recovery.pendingReason
          current.recovery = { kind: 'idle' }
        }
      })
      .then(resolveRecovery)
    const ok = await promise
    const nextReason = retryReason ?? queuedReason
    if (nextReason && this.state.kind === 'active' && this.state.generation === gen) {
      if (rescheduleOnFailure || queuedReason) {
        this.scheduleServerRecovery(nextReason)
      }
    }
    return ok && !queuedReason
  }

  private async reconfigureBridgeAfterRecovery(
    state: ActiveRuntimeState,
    isCancelled: () => boolean
  ): Promise<{ ok: boolean; retryReason?: string }> {
    const manager = state.manager
    const restartedBefore = state.bridgeRestartedCount
    try {
      if (typeof manager.reconfigure === 'function') {
        await manager.reconfigure()
        if (isCancelled()) return { ok: false }
        if (state.bridgeRestartedCount === restartedBefore) {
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
    state.bridgeNeedsReconfigure = false
    return { ok: true }
  }

  private checkPostRecoveryState(state: ActiveRuntimeState): { ok: boolean; retryReason?: string } {
    const pendingReason = state.recovery.kind === 'running' ? state.recovery.pendingReason : null
    if (isServerDead(state, this.isPidAlive)) {
      return {
        ok: false,
        retryReason: pendingReason ?? 'app_server_exited:during_recovery'
      }
    }
    const hostControl = getHostControl(state)
    if (!hostControl || hostControl.isConnected === false) {
      return {
        ok: false,
        retryReason: pendingReason ?? 'host_control_disconnected'
      }
    }
    if (state.bridgeNeedsReconfigure || !state.manager.isReady) {
      return {
        ok: false,
        retryReason: pendingReason ?? 'bridge_reconfigure_incomplete'
      }
    }
    if (state.workspaceClientNeedsRestore) {
      return {
        ok: false,
        retryReason: pendingReason ?? 'workspace_client_restore_failed'
      }
    }
    if (pendingReason) {
      return { ok: false, retryReason: pendingReason }
    }
    return { ok: true }
  }

  private async runServerRecovery(
    gen: number,
    triggerReason: string
  ): Promise<{ ok: boolean; retryReason?: string }> {
    const isCancelled = (): boolean =>
      this.state.kind !== 'active' || this.state.generation !== gen || isHostPreempted(this.state)

    if (isCancelled()) return { ok: false }
    const state = this.state as ActiveRuntimeState

    const serverExited =
      triggerReason.startsWith('app_server_exited:') || isSpawnedServerExited(state)

    if (!serverExited) {
      const reachable = await this.isCurrentServerReachable(state)
      if (isCancelled()) return { ok: false }
      const currentHost = getHostControl(state)
      if (reachable && currentHost) {
        let hostReady = currentHost.isConnected === true
        if (!hostReady && currentHost.connect) {
          try {
            const initRes = await currentHost.connect()
            if (isCancelled()) return { ok: false }
            state.serverInstanceId = initRes.serverInstanceId ?? initRes.assignedConnectionId
            state.connectionEpoch = initRes.connectionEpoch
            hostReady = true
          } catch (err) {
            if (isCancelled()) return { ok: false }
            this.logWarn('[app-server-runtime] DesktopHost reconnect failed', err)
            const stillReachable = await this.isCurrentServerReachable(state)
            if (isCancelled()) return { ok: false }
            if (stillReachable) {
              return { ok: false, retryReason: 'host_reconnect_failed' }
            }
          }
        }
        if (hostReady) {
          if (state.bridgeNeedsReconfigure || !state.manager.isReady) {
            const bridgeRes = await this.reconfigureBridgeAfterRecovery(state, isCancelled)
            if (!bridgeRes.ok) {
              return bridgeRes
            }
          }
          const restoreRes = await this.restoreWorkspaceAndAgentAfterRecovery(gen)
          if (isCancelled()) return { ok: false }
          const postState = this.checkPostRecoveryState(state)
          if (!restoreRes.ok) {
            return !postState.ok && postState.retryReason?.startsWith('app_server_exited:')
              ? postState
              : restoreRes
          }
          if (!postState.ok) {
            return postState
          }
          this.setRecoveryRequired(state, null)
          return { ok: true }
        }
      }
    }

    // Full coordinated respawn/reattach of lody-app-server + DesktopHost + bridge.
    state.bridgeNeedsReconfigure = true
    state.workspaceClientNeedsRestore = true
    if (state.recovery.kind === 'running') {
      state.recovery.pendingReason = null
    }
    const previousHost = getHostControl(state)
    state.host = { kind: 'none' }
    if (previousHost) {
      try {
        previousHost.close('server_recovery_replace')
      } catch {}
    }

    const previousOwnership = state.ownership
    state.ownership = { kind: 'none' }
    state.serverInstanceId = null
    state.connectionEpoch = null
    if (previousOwnership.kind === 'spawned' && !previousOwnership.exited) {
      await previousOwnership.handle.stop().catch(() => {})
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
      state.ownership = { kind: 'spawned', handle: spawned, exited: false }
      state.runningServerVersion =
        state.targetServerVersion ?? readyDiscovery.metadata?.version ?? null
    } else if (discovery.status === 'ready') {
      state.ownership = { kind: 'attached' }
      state.runningServerVersion = discovery.metadata?.version ?? null
    } else {
      return { ok: false, retryReason: 'app_server_endpoint_unavailable' }
    }

    if (discovery.status !== 'ready' || (!discovery.hostSecret && !discovery.uiToken)) {
      return { ok: false, retryReason: 'app_server_credentials_unavailable' }
    }

    state.discovery = discovery
    const hostControl = this.buildHostControlInstance(discovery)
    state.host = hostControl ? { kind: 'active', control: hostControl } : { kind: 'none' }

    if (hostControl?.connect) {
      try {
        const initRes = await hostControl.connect()
        if (isCancelled()) {
          hostControl.close('recovery_cancelled')
          return { ok: false }
        }
        state.serverInstanceId = initRes.serverInstanceId ?? initRes.assignedConnectionId
        state.connectionEpoch = initRes.connectionEpoch
      } catch (err) {
        if (isCancelled()) {
          hostControl.close('recovery_cancelled')
          return { ok: false }
        }
        this.logWarn('[app-server-runtime] HostControl reconnect after respawn failed', err)
        return { ok: false, retryReason: 'host_reconnect_failed' }
      }
    }

    const bridgeRes = await this.reconfigureBridgeAfterRecovery(state, isCancelled)
    if (!bridgeRes.ok) {
      return bridgeRes
    }

    const restoreRes = await this.restoreWorkspaceAndAgentAfterRecovery(gen)
    if (isCancelled()) return { ok: false }
    const postState = this.checkPostRecoveryState(state)
    if (!restoreRes.ok) {
      return !postState.ok && postState.retryReason?.startsWith('app_server_exited:')
        ? postState
        : restoreRes
    }
    if (!postState.ok) {
      return postState
    }
    this.setRecoveryRequired(state, null)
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
    const active = this.activeState
    if (active && isHostPreempted(active)) {
      return { ok: false, error: 'host_preempted' }
    }
    if (active) {
      this.clearRecoveryTimer(active)
    }
    this.serverCrashTracker.reset()
    try {
      if (active) {
        const hostControl = getHostControl(active)
        const hostDisconnected = !hostControl || hostControl.isConnected === false
        if (
          isServerDead(active, this.isPidAlive) ||
          hostDisconnected ||
          active.bridgeNeedsReconfigure ||
          active.workspaceClientNeedsRestore
        ) {
          const recovered = await this.triggerServerRecovery(
            active.generation,
            'manual_retry',
            false
          )
          if (recovered) {
            const current = this.activeState
            if (current && current.generation === active.generation) {
              this.setRecoveryRequired(current, null)
            }
            return { ok: true }
          }
          return { ok: false, error: 'app_server_unavailable' }
        }
        if (active.manager.retryRecovery) {
          await active.manager.retryRecovery()
          const current = this.activeState
          if (current && current.generation === active.generation) {
            this.setRecoveryRequired(current, null)
          }
          return { ok: true }
        }
      }
      const started = await this.start()
      if (started) {
        const current = this.activeState
        if (current) {
          this.setRecoveryRequired(current, null)
        }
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
   * Arms an early IPC listener before the initial window loads so port requests
   * arriving while `lody-app-server` is still starting are buffered and fulfilled
   * as soon as the bridge manager activates, instead of timing out after 15s.
   */
  preparePortBroker(): void {
    if (!this.getCutoverSwitch().enabled) return
    if (this.state.kind === 'active' || this.unsubscribeEarlyPortAcquire) return
    this.unsubscribeEarlyPortAcquire = this.subscribePortAcquire((event, nonce) => {
      if (this.state.kind === 'active') return
      const sender = event.sender as unknown as BridgeSenderLike
      if (!sender || sender.isDestroyed()) return
      const senderFrame = event.senderFrame as unknown as BridgeSenderFrameLike | null
      const windowId = sender.id
      const previous = this.pendingPortAcquires.get(windowId)
      if (previous) {
        previous.detach()
        this.pendingPortAcquires.delete(windowId)
      }
      const drop = (): void => {
        const current = this.pendingPortAcquires.get(windowId)
        if (current && current.nonce === nonce) {
          current.detach()
          this.pendingPortAcquires.delete(windowId)
        }
      }
      sender.on('destroyed', drop)
      sender.on('did-navigate', drop)
      sender.on('render-process-gone', drop)
      const detach = (): void => {
        sender.removeListener?.('destroyed', drop)
        sender.removeListener?.('did-navigate', drop)
        sender.removeListener?.('render-process-gone', drop)
      }
      this.pendingPortAcquires.set(windowId, {
        sender,
        senderFrame,
        initialUrl: senderFrame?.url,
        nonce,
        detach
      })
    })
  }

  private disarmEarlyPortBroker(): void {
    if (this.unsubscribeEarlyPortAcquire) {
      try {
        this.unsubscribeEarlyPortAcquire()
      } catch {}
      this.unsubscribeEarlyPortAcquire = null
    }
  }

  private clearEarlyPortBroker(): void {
    this.disarmEarlyPortBroker()
    for (const pending of this.pendingPortAcquires.values()) {
      pending.detach()
    }
    this.pendingPortAcquires.clear()
  }

  private flushPendingPortAcquires(manager: BridgeManagerLike): void {
    if (this.pendingPortAcquires.size === 0) return
    const queued = [...this.pendingPortAcquires.values()]
    this.pendingPortAcquires.clear()
    for (const pending of queued) {
      pending.detach()
      if (pending.sender.isDestroyed()) continue
      if (pending.senderFrame?.url !== pending.initialUrl) continue
      if (typeof manager.acquireWindowPort !== 'function') continue
      void Promise.resolve(this.resolveWindowScope())
        .then((scope) =>
          manager.acquireWindowPort!(
            {
              sender: pending.sender,
              senderFrame: pending.senderFrame
            },
            pending.nonce,
            scope,
            () => this.resolveWindowScope()
          )
        )
        .catch(() => {})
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
    if (this.state.kind === 'active') return true
    if (this.state.kind === 'starting') {
      return await this.state.promise
    }
    const gen = ++this.startGeneration
    let resolveStart!: (ok: boolean) => void
    let rejectStart!: (error: unknown) => void
    const promise = new Promise<boolean>((resolve, reject) => {
      resolveStart = resolve
      rejectStart = reject
    })
    this.state = { kind: 'starting', generation: gen, promise }
    this.startInternal(gen)
      .then(resolveStart, rejectStart)
      .finally(() => {
        if (this.state.kind === 'starting' && this.state.generation === gen) {
          this.state = { kind: 'stopped' }
        } else if (this.state.kind === 'active' && this.state.generation === gen) {
          this.state.startPromise = null
        }
      })
    return await promise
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
      const pendingStart = this.getStartPromise()
      if (pendingStart) await pendingStart.catch(() => false)
      if (generation !== this.startGeneration) return
      if (isHostSlotActive(this.state)) {
        const readAutoStart = () =>
          cli.getCliAutoStartEnabled
            ? cli.getCliAutoStartEnabled()
            : this.getLocalAgentAutoStartEnabled()
        await this.enqueueAgentControl(async () => {
          if (generation !== this.startGeneration || !isHostSlotActive(this.state)) return
          const owner = this.state.host.control
          if (!readAutoStart()) {
            await this.startWorkspaceClientLocked(this.state, owner)
            return
          }
          if (this.agentSubsystem.phase === 'running' || this.agentSubsystem.phase === 'starting') {
            await this.runAgentSubsystemToggle(false).catch((error) => {
              this.logWarn('[app-server-runtime] failed to stop embedded agent on auth', error)
            })
          }
          if (generation !== this.startGeneration || !isHostSlotActive(this.state)) return
          if (!readAutoStart()) {
            await this.startWorkspaceClientLocked(this.state, owner)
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
    const dataDir = this.activeState?.dataDir ?? this.discoverEndpoint().dataDir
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
    if (isHostSlotActive(this.state)) {
      await this.enqueueAgentControl(async () => {
        if (!isHostSlotActive(this.state)) return
        const state = this.state
        const owner = state.host.control
        await this.runAgentSubsystemToggle(false).catch((error) => {
          this.logWarn('[app-server-runtime] failed to stop embedded agent on sign-out', error)
        })
        if (this.state === state && getHostControl(state) === owner && owner.stopDaemon) {
          await owner.stopDaemon({}).catch((error) => {
            this.logWarn(
              '[app-server-runtime] failed to stop lody-client daemon on sign-out',
              error
            )
          })
        }
        if (this.state === state && getHostControl(state) === owner) {
          state.workspaceClientSession = null
        }
      })
    }
  }

  private async resumeWorkspaceClientLocked(
    state: ActiveRuntimeState,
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
      await this.startWorkspaceClientLocked(state, owner, nextUserId ?? undefined)
    }
  }

  /**
   * Ensures local-workspace services are running again after sign-out completes,
   * even when the account identity already transitioned to `null` before
   * `prepareSignOut()` ran (for example after automatic session expiry).
   */
  async finishSignOut(): Promise<void> {
    if (!isHostSlotActive(this.state) || !localWorkspacesAvailable()) return
    await this.enqueueAgentControl(async () => {
      if (!isHostSlotActive(this.state)) return
      const state = this.state
      if (state.workspaceClientSession !== null) return
      await this.resumeWorkspaceClientLocked(state, state.host.control, null)
    })
  }

  private async handleAccountIdentityChange(nextUserId: string | null): Promise<void> {
    if (!isHostSlotActive(this.state)) return
    await this.enqueueAgentControl(async () => {
      if (!isHostSlotActive(this.state)) return
      const state = this.state
      const owner = state.host.control
      if (state.workspaceClientSession?.accountId === nextUserId) return
      await owner.agentSubsystem.setEnabled(false).catch((error) => {
        this.logWarn('[app-server-runtime] failed to stop embedded agent on account change', error)
      })
      if (this.state === state && getHostControl(state) === owner && owner.stopDaemon) {
        await owner.stopDaemon({}).catch((error) => {
          this.logWarn(
            '[app-server-runtime] failed to stop lody-client daemon on account change',
            error
          )
        })
      }
      if (this.state !== state || getHostControl(state) !== owner) return
      state.workspaceClientSession = null
      this.transitionAgentState(createStoppedAgentState())

      await this.resumeWorkspaceClientLocked(state, owner, nextUserId)
    })
  }

  private markAgentSubsystemOffline(reason: string): void {
    this.transitionAgentState(createOfflineAgentState(reason))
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
    const nextProjectDialog =
      typeof __LODY_NEXT_BUILD__ !== 'undefined' &&
      __LODY_NEXT_BUILD__ &&
      !app.isPackaged &&
      this.checkLocalPlatform()
        ? new NextProjectDialog()
        : undefined
    const hostOptions = {
      dataDir: discovery.dataDir,
      ...(nextProjectDialog ? { nextProjectDialog } : {}),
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
        const state = this.state
        if (state.kind !== 'active' || getHostControl(state) !== createdHost) return
        this.logWarn('[app-server-runtime] DesktopHost disconnected', { reason })
        this.markAgentSubsystemOffline(reason)
        if (isHostPreempted(state)) return
        this.scheduleServerRecovery(reason)
      },
      onPreempted: (notice) => {
        const state = this.state
        if (state.kind !== 'active' || !createdHost || getHostControl(state) !== createdHost) return
        this.clearRecoveryTimer(state)
        const message = `DesktopHost preempted: ${notice.reason}`
        state.host = { kind: 'preempted', control: createdHost, reason: notice.reason }
        state.upgrade = { state: 'preempted', message }
        this.transitionAgentState(createStoppedAgentState(Date.now(), message))
        this.logWarn('[app-server-runtime] DesktopHost preempted', notice)
        this.bumpAccessFence('account', `host_preempted:${notice.reason}`)
      }
    })
    if (nextProjectDialog) this.projectDialogs.set(createdHost, nextProjectDialog)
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

    const nextUpgrade: UpgradeStatus =
      nextUpgradeState === 'pending_active_turns'
        ? { state: 'pending_active_turns', message: nextUpgradeMessage ?? '' }
        : nextUpgradeState === 'upgraded'
          ? { state: 'upgraded', message: null }
          : { state: 'idle', message: null }
    const nextOwnershipState: ServerOwnershipState =
      nextOwnership === 'spawned' && nextSpawned
        ? { kind: 'spawned', handle: nextSpawned, exited: false }
        : nextOwnership === 'attached'
          ? { kind: 'attached' }
          : { kind: 'none' }
    const nextHostState: HostSlotState = hostControl
      ? { kind: 'active', control: hostControl }
      : { kind: 'none' }
    const previousStartPromise =
      this.state.kind === 'starting' && this.state.generation === gen ? this.state.promise : null
    const previousRecovery = this.state.kind === 'active' ? this.state.recoveryRequired : null

    this.serverCrashTracker.reset()
    const resolveConfig = async (): Promise<AppServerBridgeConfig> => {
      const currentState = this.activeState
      if (!currentState) {
        throw new Error('app_server_endpoint_unavailable')
      }
      const currentDiscovery = currentState.discovery
      let uiToken = currentDiscovery.uiToken
      if (isHostSlotActive(currentState)) {
        const minted = await currentState.host.control.mintUiToken({
          windowLabel: 'app-server-bridge'
        })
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
        const current = this.activeState
        if (current && current.generation === gen) {
          if (info.connectionEpoch > 0) {
            current.connectionEpoch = info.connectionEpoch
          }
          current.serverInstanceId ??= info.assignedConnectionId
          this.setRecoveryRequired(current, null)
        }
        this.logInfo('[app-server-runtime] utility bridge ready', info)
      },
      onBridgeRestarted: () => {
        const current = this.activeState
        if (current && current.generation === gen) {
          current.bridgeRestartedCount += 1
        }
        this.logInfo('[app-server-runtime] utility bridge restarted; reissuing window ports')
        void manager.reissueActiveWindowPorts?.(() => this.resolveWindowScope())
      },
      onRecoveryRequired: (event) => {
        this.logWarn('[app-server-runtime] utility bridge recovery required', event)
        const current = this.activeState
        if (current && current.generation === gen) {
          this.setRecoveryRequired(current, event)
        }
        this.onRecoveryRequired?.(event)
      }
    })
    const activeState: ActiveRuntimeState = {
      kind: 'active',
      generation: gen,
      startPromise: previousStartPromise,
      manager,
      host: nextHostState,
      ownership: nextOwnershipState,
      discovery,
      dataDir: discovery.dataDir,
      serverInstanceId: nextServerInstanceId,
      connectionEpoch: nextConnectionEpoch,
      upgrade: nextUpgrade,
      activeAgentTurns: nextActiveAgentTurns,
      runningServerVersion: nextRunningServerVersion,
      targetServerVersion: nextTargetServerVersion,
      recovery: { kind: 'idle' },
      recoveryRequired: null,
      bridgeNeedsReconfigure: false,
      workspaceClientNeedsRestore: false,
      workspaceClientSession: null,
      lastReadAutoStart: null,
      bridgeRestartedCount: 0,
      unregisterBroker: null,
      unsubscribers: []
    }
    this.state = activeState
    if (previousRecovery !== null) {
      this.onRecoveryStateChanged?.(null)
    }
    this.disarmEarlyPortBroker()
    activeState.unregisterBroker = this.registerPortBroker(manager, () => this.resolveWindowScope())
    this.installFenceSubscriptions(activeState)
    this.flushPendingPortAcquires(manager)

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
    const manager = this.activeState?.manager
    if (scopedWorkspaceId) {
      manager?.updateAccessFence(this.accountEpoch, this.workspaceEpoch, reason, scopedWorkspaceId)
      return
    }
    manager?.updateAccessFence(this.accountEpoch, this.workspaceEpoch, reason)
    if (reason !== 'account_signed_out' || localWorkspacesAvailable()) {
      void manager?.reissueActiveWindowPorts?.(() => this.resolveWindowScope())
    }
  }

  setDataPlaneEnabled(enabled: boolean): void {
    this.activeState?.manager.setDataPlaneEnabled?.(enabled)
  }

  wakeDataPlane(): void {
    this.activeState?.manager.wakeDataPlane?.()
  }

  getAgentSubsystemCliState(options: {
    readonly localAgentEnabled: boolean
    readonly preventSleepEnabled: boolean
  }): ElectronCliState {
    const active = this.activeState
    const hostDisconnected = active ? getHostControl(active)?.isConnected === false : false
    const agent = this.agentSubsystem
    let phase: ElectronCliState['phase'] = this.isHostControlActive ? agent.phase : 'stopped'
    if (hostDisconnected && (phase === 'running' || phase === 'starting')) {
      phase = 'offline'
    }
    const desiredState: 'running' | 'stopped' = options.localAgentEnabled ? 'running' : 'stopped'
    const base: ElectronCliState = {
      phase,
      desiredState,
      localAgentEnabled: options.localAgentEnabled,
      updatedAtMs: agent.updatedAtMs,
      preventSleepEnabled: options.preventSleepEnabled,
      ...(agent.message ? { message: agent.message } : {})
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
    if (phase === 'running' && agent.phase === 'running') {
      const pid =
        agent.daemonPid ?? (active ? getSpawnedHandle(active)?.pid : undefined) ?? process.pid
      const connectivity = this.checkLocalPlatform() || agent.cloudSyncActive ? 'online' : 'offline'
      const runtime: CliRuntimeState = {
        schemaVersion: 1,
        phase: 'running',
        startupStage: 'ready',
        connectivity,
        ...(agent.machineId ? { machineId: agent.machineId } : {}),
        ...(agent.connectedWorkspaces
          ? {
              connectedWorkspaces: agent.connectedWorkspaces.map((ws) => ({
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
        updatedAtMs: agent.updatedAtMs,
        issues: agent.issues,
        ...(agent.e2eeState ? { e2ee: agent.e2eeState } : {}),
        ...(active?.serverInstanceId
          ? {
              supervisor: {
                instanceId: active.serverInstanceId,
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
    if (!isHostSlotActive(this.state)) {
      return
    }
    const state = this.state
    const owner = state.host.control
    if (
      owner.isConnected === false ||
      this.agentSubsystem.phase === 'starting' ||
      this.agentSubsystem.phase === 'stopping'
    ) {
      return
    }
    try {
      const status = await owner.agentSubsystem.status()
      const currentHost = getHostControl(state)
      if (this.state !== state || currentHost !== owner || currentHost.isConnected === false) {
        return
      }
      if (status.running) {
        const prev = this.agentSubsystem.phase === 'running' ? this.agentSubsystem : null
        const nextPid = status.pid ?? getSpawnedHandle(state)?.pid ?? prev?.daemonPid ?? null
        const nextMachineId =
          typeof status.machineId === 'string' && status.machineId.length > 0
            ? status.machineId
            : (prev?.machineId ?? null)
        const nextCloudActive =
          typeof status.cloudSyncActive === 'boolean'
            ? status.cloudSyncActive
            : (prev?.cloudSyncActive ?? false)
        const nextConnectedWorkspaces = Array.isArray(status.connectedWorkspaces)
          ? status.connectedWorkspaces
          : prev?.connectedWorkspaces
        const probedState = this.probeDaemonState
          ? await this.probeDaemonState().catch(() => null)
          : null
        const nextE2ee = probedState
          ? typeof (probedState as Record<string, unknown>).e2ee === 'object' &&
            (probedState as Record<string, unknown>).e2ee !== null
            ? ((probedState as Record<string, unknown>).e2ee as Record<string, unknown>)
            : undefined
          : prev?.e2eeState
        const nextIssues = probedState
          ? Array.isArray((probedState as Record<string, unknown>).issues)
            ? ((probedState as Record<string, unknown>).issues as CliRuntimeState['issues'])
            : []
          : (prev?.issues ?? [])
        const changed =
          !prev ||
          prev.cloudSyncActive !== nextCloudActive ||
          prev.daemonPid !== nextPid ||
          prev.machineId !== nextMachineId ||
          JSON.stringify(prev.connectedWorkspaces) !== JSON.stringify(nextConnectedWorkspaces) ||
          JSON.stringify(prev.e2eeState) !== JSON.stringify(nextE2ee) ||
          JSON.stringify(prev.issues) !== JSON.stringify(nextIssues) ||
          this.agentSubsystem.message !== undefined
        const nextState: Extract<AgentSubsystemState, { phase: 'running' }> = {
          phase: 'running',
          daemonPid: nextPid,
          machineId: nextMachineId,
          cloudSyncActive: nextCloudActive,
          connectedWorkspaces: nextConnectedWorkspaces,
          e2eeState: nextE2ee,
          issues: nextIssues,
          message: undefined,
          updatedAtMs: changed ? Date.now() : this.agentSubsystem.updatedAtMs
        }
        this.agentSubsystem = nextState
        if (changed) {
          this.onAgentSubsystemStateChanged?.()
        }
      } else if (this.agentSubsystem.phase === 'running') {
        this.transitionAgentState(createStoppedAgentState())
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
    const currentMachineId =
      this.agentSubsystem.phase === 'running' ? this.agentSubsystem.machineId : null
    const machineId = currentMachineId ?? (await input.fallbackMachineId?.()) ?? null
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
    state: ActiveRuntimeState,
    owner: HostControlLike,
    explicitAccountId?: string
  ): Promise<void> {
    if (
      !owner.startDaemon ||
      this.state !== state ||
      getHostControl(state) !== owner ||
      owner.isPreempted
    ) {
      return
    }
    const accountId = explicitAccountId ?? this.resolveVerifiedAccountId()
    const params: DaemonStartParams = accountId ? { accountId } : {}
    const session = { accountId: accountId ?? null }
    state.workspaceClientSession = session
    await owner.startDaemon(params).catch((error) => {
      if (
        this.state === state &&
        getHostControl(state) === owner &&
        state.workspaceClientSession === session
      ) {
        state.workspaceClientSession = null
      }
      this.logWarn('[app-server-runtime] failed to start workspace client runtime', error)
    })
  }

  /**
   * Ensures `lody-client` inside `lody-app-server` is started so plaintext and
   * E2EE workspace routes work even when the local-agent subsystem is disabled.
   */
  async ensureWorkspaceClientStarted(explicitAccountId?: string): Promise<void> {
    if (!isHostSlotActive(this.state)) return
    await this.enqueueAgentControl(async () => {
      if (!isHostSlotActive(this.state)) return
      await this.startWorkspaceClientLocked(this.state, this.state.host.control, explicitAccountId)
    })
  }

  /**
   * Cold-start entry point for Electron Main: starts the workspace client so
   * plaintext and E2EE workspaces are accessible regardless of the local-agent
   * setting, and enables the local agent when auto-start is on.
   */
  async initializeWorkspaceAndAgent(readAutoStart: () => boolean): Promise<void> {
    if (!isHostSlotActive(this.state)) return
    this.state.lastReadAutoStart = readAutoStart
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
    if (!isHostSlotActive(this.state)) {
      return null
    }
    const state = this.state
    const owner = state.host.control
    const previousRunning = this.agentSubsystem.phase === 'running' ? this.agentSubsystem : null
    this.transitionAgentState({
      phase: enabled ? 'starting' : 'stopping',
      message: undefined,
      updatedAtMs: Date.now()
    })
    const effectiveAccountId = enabled
      ? (options?.accountId ?? this.resolveVerifiedAccountId())
      : undefined
    const session = enabled ? { accountId: effectiveAccountId ?? null } : null
    if (session) state.workspaceClientSession = session
    const effectiveOptions = effectiveAccountId
      ? {
          ...options,
          accountId: effectiveAccountId
        }
      : options
    try {
      const result = await owner.agentSubsystem.setEnabled(enabled, effectiveOptions)
      if (this.state === state && getHostControl(state) === owner) {
        if (enabled && 'running' in result && result.running) {
          this.transitionAgentState({
            phase: 'running',
            daemonPid:
              result.pid ?? getSpawnedHandle(state)?.pid ?? previousRunning?.daemonPid ?? null,
            machineId:
              typeof result.machineId === 'string' && result.machineId.length > 0
                ? result.machineId
                : (previousRunning?.machineId ?? null),
            cloudSyncActive:
              typeof result.cloudSyncActive === 'boolean'
                ? result.cloudSyncActive
                : this.checkLocalPlatform(),
            connectedWorkspaces: Array.isArray(result.connectedWorkspaces)
              ? result.connectedWorkspaces
              : previousRunning?.connectedWorkspaces,
            e2eeState: previousRunning?.e2eeState,
            issues: previousRunning?.issues ?? [],
            message: undefined,
            updatedAtMs: Date.now()
          })
        } else {
          if (enabled && state.workspaceClientSession === session) {
            state.workspaceClientSession = null
          }
          this.transitionAgentState(createStoppedAgentState())
        }
      }
      return result
    } catch (error) {
      if (this.state === state && getHostControl(state) === owner) {
        if (enabled && state.workspaceClientSession === session) {
          state.workspaceClientSession = null
        }
        const message = error instanceof Error ? error.message : String(error)
        this.transitionAgentState(
          enabled ? createOfflineAgentState(message) : createStoppedAgentState(Date.now(), message)
        )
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
    if (!isHostSlotActive(this.state)) {
      return null
    }
    return await this.enqueueAgentControl(async () => {
      if (!isHostSlotActive(this.state)) return null
      return await this.runAgentSubsystemToggle(enabled, options)
    })
  }

  async restartAgentSubsystem(shouldEnable: () => boolean): Promise<void> {
    if (!isHostSlotActive(this.state)) return
    await this.enqueueAgentControl(async () => {
      if (!isHostSlotActive(this.state)) return
      await this.runAgentSubsystemToggle(false)
      if (!isHostSlotActive(this.state) || !shouldEnable()) return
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
    const gen = ++this.startGeneration
    const previousState = this.state
    const active = previousState.kind === 'active' ? previousState : null
    if (active) {
      this.clearRecoveryTimer(active)
    }
    this.clearEarlyPortBroker()
    this.serverCrashTracker.reset()
    this.state = { kind: 'shutting_down', generation: gen }

    try {
      if (active && active.recoveryRequired !== null) {
        this.onRecoveryStateChanged?.(null)
      }

      if (active) {
        for (const unsub of active.unsubscribers.splice(0, active.unsubscribers.length)) {
          try {
            unsub()
          } catch {}
        }
        if (active.unregisterBroker) {
          try {
            active.unregisterBroker()
          } catch {}
          active.unregisterBroker = null
        }
      }

      const dataDirForQuit = active?.dataDir ?? this.discoverEndpoint().dataDir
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

      if (!active) return

      const manager = active.manager
      const hostControl = getHostControl(active)
      const hostWasPreempted = isHostPreempted(active)
      const spawned = getSpawnedHandle(active)
      const wasSpawnedOwner = active.ownership.kind === 'spawned'
      this.transitionAgentState(createStoppedAgentState())

      try {
        await manager.shutdown()
      } catch (err) {
        this.logWarn('[app-server-runtime] bridge shutdown error', err)
      }

      let exited = false
      if (wasSpawnedOwner && hostControl && !hostWasPreempted) {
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
    } finally {
      if (this.state.kind === 'shutting_down' && this.state.generation === gen) {
        this.state = { kind: 'stopped' }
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

  private installFenceSubscriptions(state: ActiveRuntimeState): void {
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
            state.workspaceClientSession !== null &&
            state.workspaceClientSession.accountId !== next.userId)
        if (next.userId !== previousUserId && this.isHostControlActive && needsClientReauth) {
          void this.handleAccountIdentityChange(next.userId)
        }
      })
      state.unsubscribers.push(unsubAuth)
    }

    const unsubNative = this.subscribeNativeEpoch((event) => {
      this.bumpAccessFence(event.kind, event.reason, event.workspaceId)
    })
    state.unsubscribers.push(unsubNative)
  }
}
