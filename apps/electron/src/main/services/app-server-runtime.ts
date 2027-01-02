import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { app, ipcMain, net, safeStorage, type BrowserWindow, type IpcMainEvent } from 'electron'
import type { CliOutputEvent, CliRuntimeState, ElectronCliState } from '@lody/shared'
import type { LocalE2eeResetRequest } from '@lody/shared/e2ee-local-pairing'
import {
  nodeProcessLive,
  runCommandTextLegacy,
  runCommandTextSyncLegacy,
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
import { subscribePowerLifecycle, type PowerLifecycleEvent } from '../power-state-broadcast'
import { productWindows } from '../window-state'
import {
  AppServerBridgeManager,
  BridgeCrashTracker,
  isSameBridgeDocumentUrl,
  registerBridgePortBroker,
  type AppServerBridgeConfig,
  type AppServerBridgeManagerOptions,
  type BridgeAcquireEventLike,
  type BridgeAcquireRejectionReason,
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
import { defaultNextPairingInput } from './next-pairing-input'
import { NextPersonalPairing } from './next-personal-pairing'
import type { NextSignOutOwner } from './auth-service'
import { onNativeBridgeEpochEvent } from './native-encrypted-workspaces'
import {
  NextRuntimeLifecycle,
  type LifecyclePhase,
  type LifecycleResult,
  type LifecycleTimers,
  type NetworkChangedValue,
  type TrimMemoryParams,
  type TrimMemoryValue
} from './next-runtime-lifecycle'

declare const __LODY_NEXT_BUILD__: boolean
declare const __LODY_NEXT_CLOUD_BUILD__: boolean

const DEFAULT_NEXT_SUSPEND_BUDGET_MS = 5_000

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
  notifyAcquireRejected?(
    event: BridgeAcquireEventLike,
    nonce: unknown,
    reason: BridgeAcquireRejectionReason,
    expectedDocumentUrl?: string
  ): void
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
  readonly isNextHostNegotiated?: boolean
  readonly serverInstanceId?: string | null
  readonly connectionEpoch?: number | null
  readonly agentSubsystem: {
    setEnabled(
      enabled: boolean,
      options?: DaemonStartParams & DaemonStopParams,
      mayStart?: () => boolean
    ): Promise<DaemonStatusResult | DaemonStopResult>
    restart?(params?: DaemonStopParams, mayStart?: () => boolean): Promise<DaemonStatusResult>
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
  isAccountRetiring?(): boolean
  getCachedSessionIdentity(): { userId: string | null; generation: number }
  getVerifiedSessionAccountId?(): string | null
  getCachedBootstrapSession?(): { token: string; userId: string | null } | null
  subscribeCachedSessionIdentity?(listener: () => void): () => void
  getSessionToken?(options?: unknown, signal?: AbortSignal): Promise<string | null>
  getBootstrapSession?(
    signal?: AbortSignal
  ): Promise<{ token: string; userId: string | null } | null>
}

export interface InspectedProcessInfo {
  readonly pid: number
  readonly ppid: number
  readonly executable: string
  readonly args?: readonly string[]
  readonly commandLine?: string
  readonly parentName?: string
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
  readonly inspectProcess?: (pid: number) => InspectedProcessInfo | null
  readonly signalProcess?: (pid: number, signal: NodeJS.Signals) => void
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
  readonly nextPersonalPairing?: NextPersonalPairing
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
  readonly subscribePowerLifecycle?: (listener: (event: PowerLifecycleEvent) => void) => () => void
  readonly lifecycleTimers?: LifecycleTimers
  readonly lifecycleNetworkDebounceMs?: number
  readonly lifecycleRequestTimeoutMs?: number
  readonly lifecycleSuspendBudgetMs?: number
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
  nextLifecycle: {
    readonly controller: NextRuntimeLifecycle
    readonly lifetime: AbortController
    readonly host: HostControlLike
    readonly instanceId: string
    readonly epoch: number
  } | null
  unregisterBroker: (() => void) | null
  unsubscribers: Array<() => void>
}

export interface StartFailure {
  readonly reason: string
  readonly detail?: string
  readonly fatal: boolean
  readonly attempts: number
}

type EstablishServerResult =
  | {
      readonly ok: true
      readonly spawned: SpawnedAppServerHandle
      readonly discovery: ReadyDiscovery
    }
  | { readonly ok: false; readonly cancelled: true }
  | {
      readonly ok: false
      readonly cancelled: false
      readonly reason: string
      readonly detail?: string
    }

type StartInternalOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly failure?: StartFailure; readonly handled?: boolean }

export const MAX_RECOVERY_BACKOFF_MS = 30_000

/** Computes progressive exponential retry backoff capped at `maxDelayMs` (default 30s). */
export function computeRetryBackoffMs(
  attempts: number,
  backoffStepsMs: readonly number[],
  maxDelayMs = MAX_RECOVERY_BACKOFF_MS
): number {
  if (attempts <= 0) return 0
  const baseSteps = backoffStepsMs.length > 0 ? backoffStepsMs : [250, 1000, 3000]
  const idx = attempts - 1
  if (idx < baseSteps.length) {
    return Math.min(Math.max(baseSteps[idx] ?? 3000, 0), maxDelayMs)
  }
  const lastBase = Math.max(baseSteps[baseSteps.length - 1] ?? 3000, 1)
  const extraSteps = idx - (baseSteps.length - 1)
  return Math.min(lastBase * 2 ** Math.min(extraSteps, 16), maxDelayMs)
}

export type RuntimeState =
  | { readonly kind: 'stopped'; readonly failure: StartFailure | null }
  | {
      readonly kind: 'starting'
      readonly generation: number
      readonly promise: Promise<boolean>
      readonly previousFailure: StartFailure | null
      releaseSpawn?: () => Promise<void>
    }
  | ActiveRuntimeState
  | {
      readonly kind: 'shutting_down'
      readonly generation: number
      readonly startupRelease?: Promise<boolean>
    }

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

function isNextBuildEnabled(): boolean {
  return typeof __LODY_NEXT_BUILD__ !== 'undefined' && __LODY_NEXT_BUILD__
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

function failureToRecoveryEvent(failure: StartFailure | null): BridgeRecoveryEvent | null {
  if (!failure) return null
  return {
    reason: failure.reason,
    fatal: failure.fatal,
    crashCount: failure.attempts,
    ...(failure.detail ? { detail: failure.detail } : {})
  }
}

function activeOrPendingFailureEvent(state: RuntimeState): BridgeRecoveryEvent | null {
  if (state.kind === 'active') return state.recoveryRequired
  if (state.kind === 'stopped') return failureToRecoveryEvent(state.failure)
  if (state.kind === 'starting') return failureToRecoveryEvent(state.previousFailure)
  return null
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

const SUBREAPER_BASENAMES = new Set([
  'init',
  'systemd',
  'launchd',
  'tini',
  'dumb-init',
  's6-svscan',
  'runsvdir',
  'catatonit',
  'docker-init'
])

function normalizeProcessBasename(raw: string): string {
  return basename(raw.replace(/ \(deleted\)$/, '')).toLowerCase()
}

function canonicalizePath(targetPath: string): string {
  const resolved = resolve(targetPath)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

function isAppServerBinaryName(raw: string): boolean {
  const base = normalizeProcessBasename(raw)
  return base === 'lody-app-server' || base === 'lody-app-server.exe'
}

function extractDataDirFromArgs(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]
    if (token === '--data-dir') {
      return i + 1 < args.length ? args[i + 1]! : null
    }
    if (token.startsWith('--data-dir=')) {
      return token.slice('--data-dir='.length) || null
    }
  }
  return null
}

function hasDataDirInCommandLine(commandLine: string, candidate: string): boolean {
  for (const prefix of [`--data-dir ${candidate}`, `--data-dir=${candidate}`]) {
    let idx = commandLine.indexOf(prefix)
    while (idx !== -1) {
      const before = idx === 0 ? ' ' : commandLine[idx - 1]!
      const afterIdx = idx + prefix.length
      const after = afterIdx >= commandLine.length ? ' ' : commandLine[afterIdx]!
      if (/\s/.test(before) && /\s/.test(after)) {
        return true
      }
      idx = commandLine.indexOf(prefix, idx + 1)
    }
  }
  return false
}

function hasTokenInCommandLine(commandLine: string, token: string): boolean {
  let idx = commandLine.indexOf(token)
  while (idx !== -1) {
    const before = idx === 0 ? ' ' : commandLine[idx - 1]!
    const afterIdx = idx + token.length
    const after = afterIdx >= commandLine.length ? ' ' : commandLine[afterIdx]!
    if (/\s/.test(before) && /\s/.test(after)) {
      return true
    }
    idx = commandLine.indexOf(token, idx + 1)
  }
  return false
}

export function isConfirmedOrphanedDesktopAppServer(
  info: InspectedProcessInfo | null,
  expectedPid: number,
  expectedDataDir: string,
  currentPid: number,
  isPidAliveFn: (pid: number) => boolean
): boolean {
  if (!info || !Number.isInteger(expectedPid) || expectedPid <= 0) return false
  if (info.pid !== expectedPid || info.pid === currentPid) return false
  if (!isAppServerBinaryName(info.executable)) return false

  const expectedResolved = resolve(expectedDataDir)
  const expectedCanonical = canonicalizePath(expectedDataDir)
  if (info.args) {
    if (
      !info.args.includes('serve') ||
      !info.args.includes('--host-secret-stdin') ||
      !info.args.includes('--defer-agent-subsystem')
    ) {
      return false
    }
    const argDataDir = extractDataDirFromArgs(info.args)
    if (!argDataDir) return false
    const actualResolved = resolve(argDataDir)
    const actualCanonical = canonicalizePath(argDataDir)
    if (actualCanonical !== expectedCanonical && actualResolved !== expectedResolved) {
      return false
    }
  } else if (info.commandLine) {
    if (
      !hasTokenInCommandLine(info.commandLine, 'serve') ||
      !hasTokenInCommandLine(info.commandLine, '--host-secret-stdin') ||
      !hasTokenInCommandLine(info.commandLine, '--defer-agent-subsystem')
    ) {
      return false
    }
    if (
      !hasDataDirInCommandLine(info.commandLine, expectedDataDir) &&
      !hasDataDirInCommandLine(info.commandLine, expectedResolved) &&
      !hasDataDirInCommandLine(info.commandLine, expectedCanonical)
    ) {
      return false
    }
  } else {
    return false
  }

  if (info.ppid === currentPid) return false
  if (info.ppid === 1 || !isPidAliveFn(info.ppid)) return true
  if (!info.parentName) return false
  return SUBREAPER_BASENAMES.has(normalizeProcessBasename(info.parentName))
}

function readLinuxParentName(ppid: number): string | undefined {
  try {
    return readlinkSync(`/proc/${ppid}/exe`)
  } catch {
    try {
      return readFileSync(`/proc/${ppid}/comm`, 'utf8').trim() || undefined
    } catch {
      return undefined
    }
  }
}

function defaultInspectProcess(pid: number): InspectedProcessInfo | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (process.platform === 'linux') {
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8')
      const ppidMatch = /^PPid:\s+(\d+)$/m.exec(status)
      if (!ppidMatch) return null
      const ppid = Number(ppidMatch[1])
      const rawCmdline = readFileSync(`/proc/${pid}/cmdline`)
      const args = rawCmdline
        .toString('utf8')
        .split('\0')
        .filter((part) => part.length > 0)
      if (args.length === 0) return null
      let executable = args[0]!
      try {
        executable = readlinkSync(`/proc/${pid}/exe`)
      } catch {
        // Fall back to argv[0] when /proc/<pid>/exe is unreadable.
      }
      const parentName = ppid > 1 ? readLinuxParentName(ppid) : undefined
      return { pid, ppid, executable, args, ...(parentName ? { parentName } : {}) }
    } catch {
      return null
    }
  }
  if (process.platform === 'darwin') {
    const readPsField = (args: readonly string[]): string =>
      runCommandTextSyncLegacy({
        command: 'ps',
        args,
        timeout: 2_000,
        check: 'exit-0'
      }).stdout.trim()
    try {
      const ppidOut = readPsField(['-o', 'ppid=', '-p', String(pid)])
      const ppid = Number(ppidOut)
      if (!Number.isInteger(ppid) || ppid < 0) return null
      const comm = readPsField(['-o', 'comm=', '-p', String(pid)])
      const commandLine = readPsField(['-o', 'args=', '-p', String(pid)])
      if (!comm || !commandLine) return null
      let parentName: string | undefined
      if (ppid > 1) {
        try {
          parentName = readPsField(['-o', 'comm=', '-p', String(ppid)]) || undefined
        } catch {
          parentName = undefined
        }
      }
      return {
        pid,
        ppid,
        executable: comm,
        commandLine,
        ...(parentName ? { parentName } : {})
      }
    } catch {
      return null
    }
  }
  return null
}

function defaultSignalProcess(pid: number, signal: NodeJS.Signals): void {
  nodeProcessLive.kill(pid, signal)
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
  private readonly inspectProcess: (pid: number) => InspectedProcessInfo | null
  private readonly signalProcess: (pid: number, signal: NodeJS.Signals) => void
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
  private readonly subscribePowerLifecycle: (
    listener: (event: PowerLifecycleEvent) => void
  ) => () => void
  private readonly lifecycleTimers?: LifecycleTimers
  private readonly lifecycleNetworkDebounceMs?: number
  private readonly lifecycleRequestTimeoutMs?: number
  private readonly lifecycleSuspendBudgetMs: number
  private readonly devRendererUrl?: string
  private readonly daemonRunFilePath?: string
  private readonly fallbackTerminalSocketPath?: string
  private readonly onRecoveryRequired?: (event: BridgeRecoveryEvent) => void
  private readonly onRecoveryStateChanged?: (event: BridgeRecoveryEvent | null) => void
  private readonly onAgentSubsystemStateChanged?: () => void
  private readonly logWarn: (message: string, detail?: unknown) => void
  private readonly logInfo: (message: string, detail?: unknown) => void

  private state: RuntimeState = { kind: 'stopped', failure: null }
  private agentSubsystem: AgentSubsystemState = createStoppedAgentState()
  private accountEpoch = 1
  private workspaceEpoch = 1
  private startGeneration = 0
  private agentControlQueue: Promise<void> = Promise.resolve()
  private readonly daemonCredentialStore = createDesktopDaemonCredentialStore()
  private readonly projectDialogs = new WeakMap<HostControlLike, NextProjectDialog>()
  private readonly nextPersonalPairing?: NextPersonalPairing
  private pairingFenceAbort = new AbortController()
  private nextPowerOpSeq = 0
  private pendingResumeInstanceId: string | null = null
  private agentIntentSeq = 0
  private lastStopIntentSeq = 0
  private readonly serverCrashTracker: BridgeCrashTracker
  private readonly recoveryBackoffMs: readonly number[]
  private transientRecoveryFailures = 0
  private coldStartFailures = 0
  private coldStartRetryTimer: ReturnType<typeof setTimeout> | null = null
  private lastColdStartReadAutoStart: (() => boolean) | null = null
  private lastNotifiedRecovery: { readonly reason: string; readonly fatal: boolean } | null = null
  private stableResetTimer: ReturnType<typeof setTimeout> | null = null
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
        const generation = this.startGeneration
        const hostSecret = randomBytes(32).toString('hex')
        const runId = randomUUID()
        const spawnEnv = (await options.resolveUserProcessEnv?.()) ?? { ...process.env }
        if (generation !== this.startGeneration) throw new Error('app_server_start_cancelled')
        // Strip inherited platform/endpoint overrides so untrusted shell vars cannot
        // redirect lody-app-server away from Electron's logged-in target.
        for (const key of [
          'LODY_PLATFORM',
          'LODY_AUTH_URL',
          'LODY_AUTH_SITE_URL',
          'LODY_SERVER_URL',
          'SITE_URL',
          'LODY_LORO_STREAMS_BASE_URL',
          'LODY_DESKTOP_SELFHOST_ORIGIN',
          // Only this desktop may lend its Host lease, and only through the overrides below.
          'LODY_HOST_LEASE_INSTANCE_ID',
          'LODY_HOST_LEASE_PID',
          'LODY_DAEMON_SUPERVISED',
          'LODY_ELECTRON_BOOTSTRAP',
          'LODY_SUPERVISOR_CONTRACT',
          'LODY_SUPERVISOR_INSTANCE_ID',
          'LODY_SUPERVISOR_PID',
          'LODY_SUPERVISOR_TOKEN'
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
    this.inspectProcess = options.inspectProcess ?? defaultInspectProcess
    this.signalProcess = options.signalProcess ?? defaultSignalProcess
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
    this.nextPersonalPairing = options.nextPersonalPairing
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
    this.subscribePowerLifecycle = options.subscribePowerLifecycle ?? subscribePowerLifecycle
    this.lifecycleTimers = options.lifecycleTimers
    this.lifecycleNetworkDebounceMs = options.lifecycleNetworkDebounceMs
    this.lifecycleRequestTimeoutMs = options.lifecycleRequestTimeoutMs
    this.lifecycleSuspendBudgetMs =
      options.lifecycleSuspendBudgetMs ?? DEFAULT_NEXT_SUSPEND_BUDGET_MS
    this.devRendererUrl = options.devRendererUrl ?? process.env['ELECTRON_RENDERER_URL']
    this.daemonRunFilePath = options.daemonRunFilePath
    this.fallbackTerminalSocketPath = options.fallbackTerminalSocketPath
    this.onRecoveryRequired = options.onRecoveryRequired
    this.onRecoveryStateChanged = options.onRecoveryStateChanged
    this.onAgentSubsystemStateChanged = options.onAgentSubsystemStateChanged
    this.recoveryBackoffMs = options.recoveryBackoffMs ?? [250, 1000, 3000]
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
      recovery: activeOrPendingFailureEvent(this.state)
    }
  }

  private currentRecoveryEvent(): BridgeRecoveryEvent | null {
    return activeOrPendingFailureEvent(this.state)
  }

  private notifyRecoveryEvent(
    event: BridgeRecoveryEvent | null,
    targetState?: ActiveRuntimeState
  ): void {
    if (targetState) {
      targetState.recoveryRequired = event
    }
    if (event === null) {
      if (this.lastNotifiedRecovery !== null) {
        this.lastNotifiedRecovery = null
        this.onRecoveryStateChanged?.(null)
      }
      return
    }
    if (
      this.lastNotifiedRecovery !== null &&
      this.lastNotifiedRecovery.reason === event.reason &&
      this.lastNotifiedRecovery.fatal === event.fatal
    ) {
      return
    }
    this.lastNotifiedRecovery = { reason: event.reason, fatal: event.fatal }
    this.onRecoveryStateChanged?.(event)
    this.onRecoveryRequired?.(event)
  }

  /** Cancels any pending automatic cold-start retry (e.g. when falling back to the legacy backend). */
  cancelColdStartRetry(): void {
    this.clearColdStartRetryTimer()
  }

  private clearColdStartRetryTimer(): void {
    if (this.coldStartRetryTimer !== null) {
      clearTimeout(this.coldStartRetryTimer)
      this.coldStartRetryTimer = null
    }
  }

  private makeStartFailure(reason: string, detail?: string): StartFailure {
    this.coldStartFailures += 1
    return {
      reason,
      ...(detail ? { detail } : {}),
      fatal: false,
      attempts: this.coldStartFailures
    }
  }

  private scheduleColdStartRetry(failure: StartFailure): void {
    this.clearColdStartRetryTimer()
    const event = failureToRecoveryEvent(failure)
    if (!event) return
    this.logWarn('[app-server-runtime] initial app-server start failed; scheduling retry', event)
    this.notifyRecoveryEvent(event)
    const delayMs = computeRetryBackoffMs(failure.attempts, this.recoveryBackoffMs)
    const timer = setTimeout(() => {
      this.coldStartRetryTimer = null
      if (this.state.kind !== 'stopped' || !this.getCutoverSwitch().enabled) return
      void this.start({ retryOnFailure: true })
        .then(async (ok) => {
          if (!ok || !this.isHostControlActive) return
          const readAutoStart =
            this.lastColdStartReadAutoStart ?? this.getLocalAgentAutoStartEnabled
          await this.initializeWorkspaceAndAgent(readAutoStart)
        })
        .catch((error) => {
          this.logWarn('[app-server-runtime] cold-start retry failed', error)
        })
    }, delayMs)
    timer.unref?.()
    this.coldStartRetryTimer = timer
  }

  private async establishServer(options: {
    readonly binaryPath: string
    readonly dataDir: string | undefined
    readonly gen: number
    readonly isCancelled: () => boolean
    readonly context: 'start' | 'upgrade' | 'respawn'
  }): Promise<EstablishServerResult> {
    const { binaryPath, dataDir, gen, isCancelled, context } = options
    const spawnFailedReason =
      context === 'respawn' ? 'app_server_respawn_failed' : 'app_server_spawn_failed'
    const timeoutReason =
      context === 'respawn' ? 'app_server_respawn_timeout' : 'app_server_spawn_timeout'

    let spawned: SpawnedAppServerHandle
    try {
      spawned = await this.spawnManagedServer(binaryPath, dataDir, gen)
    } catch (err) {
      this.logWarn(`[app-server-runtime] failed to ${context} lody-app-server`, err)
      return {
        ok: false,
        cancelled: false,
        reason: spawnFailedReason,
        detail: err instanceof Error ? err.message : String(err)
      }
    }
    if (isCancelled()) {
      await spawned.stop().catch(() => {})
      return { ok: false, cancelled: true }
    }
    const readyDiscovery = await this.waitForSpawnedServerReady(
      this.spawnReadyTimeoutMs,
      spawned.pid,
      gen,
      spawned.exited
    )
    if (isCancelled()) {
      await spawned.stop().catch(() => {})
      return { ok: false, cancelled: true }
    }
    if (
      readyDiscovery.status !== 'ready' ||
      (spawned.pid && readyDiscovery.metadata?.pid !== spawned.pid)
    ) {
      this.logWarn(
        `[app-server-runtime] ${context} lody-app-server did not become ready`,
        readyDiscovery
      )
      await spawned.stop().catch(() => {})
      return {
        ok: false,
        cancelled: false,
        reason: timeoutReason,
        detail: readyDiscovery.status
      }
    }
    // Never send our credential to a different winner of the profile lock.
    if (isNextBuildEnabled() && !spawned.hostSecret) {
      await spawned.stop().catch(() => {})
      return {
        ok: false,
        cancelled: false,
        reason: 'app_server_credentials_unavailable'
      }
    }
    if (spawned.hostSecret) {
      if (!spawned.pid || readyDiscovery.metadata?.pid !== spawned.pid) {
        await spawned.stop().catch(() => {})
        return { ok: false, cancelled: false, reason: 'spawn_pid_mismatch' }
      }
      return {
        ok: true,
        spawned,
        discovery: { ...readyDiscovery, hostSecret: spawned.hostSecret }
      }
    }
    return { ok: true, spawned, discovery: readyDiscovery }
  }

  private setRecoveryRequired(state: ActiveRuntimeState, event: BridgeRecoveryEvent | null): void {
    const unchanged = sameRecoveryEvent(state.recoveryRequired, event)
    state.recoveryRequired = event
    if (event === null) {
      if (this.lastNotifiedRecovery !== null || !unchanged) {
        this.lastNotifiedRecovery = null
        this.onRecoveryStateChanged?.(null)
      }
      return
    }
    if (!unchanged) {
      this.notifyRecoveryEvent(event, state)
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
    const starting =
      this.state.kind === 'starting' && this.state.generation === gen ? this.state : null
    const pending = this.spawnAppServer({
      binaryPath,
      dataDir,
      onOutput: (event) => this.recordOutput(event),
      onExit: ({ code, signal }) => {
        this.handleSpawnedServerExit(gen, spawnedRef, code, signal)
      }
    }).then((handle) => {
      if (!starting) {
        spawnedRef = handle
        return handle
      }
      // Quit can race both readiness and the host handshake. Share exactly
      // this child's release with the stale-generation branch of startInternal.
      let stopped: Promise<void> | undefined
      spawnedRef = {
        ...handle,
        stop: () => (stopped ??= handle.stop())
      }
      return spawnedRef
    })
    if (starting) {
      starting.releaseSpawn = async () => {
        const child = await pending.catch(() => null)
        if (!child) return
        await child.stop()
        await child.exited
      }
    }
    return await pending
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

  private clearStableResetTimer(): void {
    if (this.stableResetTimer !== null) {
      clearTimeout(this.stableResetTimer)
      this.stableResetTimer = null
    }
  }

  private scheduleStableReset(): void {
    this.clearStableResetTimer()
    this.stableResetTimer = setTimeout(() => {
      this.stableResetTimer = null
      if (this.state.kind !== 'active') return
      this.serverCrashTracker.reset()
    }, 60_000)
    this.stableResetTimer.unref?.()
  }

  private isServerCrashReason(reason: string): boolean {
    return (
      reason.startsWith('app_server_exited:') ||
      reason === 'app_server_respawn_failed' ||
      reason === 'app_server_respawn_timeout' ||
      reason === 'spawn_pid_mismatch'
    )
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

    let delayMs: number
    let logCount: number
    if (!this.isServerCrashReason(reason)) {
      // Transient reconnect/restore failures never consume process-crash budget.
      this.transientRecoveryFailures += 1
      logCount = this.transientRecoveryFailures
      delayMs = computeRetryBackoffMs(this.transientRecoveryFailures, this.recoveryBackoffMs)
      if (this.transientRecoveryFailures >= 3) {
        const event: BridgeRecoveryEvent = {
          reason,
          fatal: false,
          crashCount: this.transientRecoveryFailures,
          detail: reason
        }
        this.logWarn('[app-server-runtime] transient recovery failures; retrying with cap', event)
        this.notifyRecoveryEvent(event, state)
      }
    } else {
      this.clearStableResetTimer()
      const decision = this.serverCrashTracker.recordCrash(reason)
      logCount = decision.crashCount
      if (decision.action === 'stop') {
        const event: BridgeRecoveryEvent = {
          reason: decision.reason,
          fatal: decision.fatal,
          crashCount: decision.crashCount,
          detail: reason
        }
        this.logWarn('[app-server-runtime] app-server recovery circuit breaker opened', event)
        this.notifyRecoveryEvent(event, state)
        return
      }
      delayMs = decision.delayMs
      if (decision.action === 'cooldown') {
        const event: BridgeRecoveryEvent = {
          reason: decision.reason,
          fatal: false,
          crashCount: decision.crashCount,
          detail: reason
        }
        this.logWarn(
          '[app-server-runtime] app-server recovery breaker cooling down before retry',
          event
        )
        this.notifyRecoveryEvent(event, state)
      }
    }

    const gen = state.generation
    this.logWarn('[app-server-runtime] scheduling app-server recovery', {
      reason,
      delayMs,
      crashCount: logCount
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
    }, delayMs)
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

  private async restoreWorkspaceAndAgent(
    gen: number,
    options: {
      readonly readAutoStart: () => boolean
      readonly mode: 'cold' | 'recovery'
    }
  ): Promise<{ ok: boolean; retryReason?: string }> {
    const state = this.state
    if (state.kind !== 'active' || state.generation !== gen || !isHostSlotActive(state)) {
      return { ok: false }
    }
    state.lastReadAutoStart = options.readAutoStart
    if (this.authService?.isAccountRetiring?.()) {
      // Reconnect the UI while the browser is pending or cancelled. Only
      // successful authentication may bind a new workspace client.
      state.workspaceClientNeedsRestore = false
      return { ok: true }
    }
    const owner = state.host.control
    if (options.mode === 'cold' && options.readAutoStart()) {
      const result = await this.setAgentSubsystemEnabled(true, undefined, options.readAutoStart)
      if (result || !isNextBuildEnabled() || options.readAutoStart()) {
        if (this.state.kind === 'active' && this.state.generation === gen) {
          this.state.workspaceClientNeedsRestore = false
        }
        return { ok: true }
      }
    }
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
        return await this.startWorkspaceClientLocked(current, owner)
      }).catch((error) => {
        this.logWarn('[app-server-runtime] failed to restore workspace client runtime', error)
        return false
      })
      if (!started) {
        if (
          this.state.kind === 'active' &&
          this.state.generation === gen &&
          isHostSlotActive(this.state) &&
          this.state.host.control === owner
        ) {
          this.state.workspaceClientNeedsRestore = true
          return { ok: false, retryReason: 'workspace_client_restore_failed' }
        }
        return { ok: false }
      }
    }
    if (this.state.kind === 'active' && this.state.generation === gen) {
      this.state.workspaceClientNeedsRestore = false
    }

    if (options.mode === 'recovery' && options.readAutoStart()) {
      try {
        await this.setAgentSubsystemEnabled(true, undefined, options.readAutoStart)
      } catch (error) {
        this.logWarn('[app-server-runtime] failed to restore agent after recovery', error)
      }
    }
    return { ok: true }
  }

  private async restoreWorkspaceAndAgentAfterRecovery(
    gen: number
  ): Promise<{ ok: boolean; retryReason?: string }> {
    const readAutoStart =
      this.activeState?.lastReadAutoStart ??
      this.lastColdStartReadAutoStart ??
      this.getLocalAgentAutoStartEnabled
    return await this.restoreWorkspaceAndAgent(gen, { readAutoStart, mode: 'recovery' })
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

    // A transient IPC failure is not proof that our writer has exited.
    const nextOwner = isNextBuildEnabled() && state.ownership.kind === 'spawned'
    const serverExited = nextOwner
      ? isServerDead(state, this.isPidAlive)
      : triggerReason.startsWith('app_server_exited:') || isSpawnedServerExited(state)

    if (!serverExited) {
      const reachable = nextOwner || (await this.isCurrentServerReachable(state))
      if (isCancelled()) return { ok: false }
      const currentHost = getHostControl(state)
      if (reachable && currentHost) {
        let hostReady = currentHost.isConnected === true
        if (!hostReady && currentHost.connect) {
          try {
            const initRes = await currentHost.connect()
            if (isCancelled()) return { ok: false }
            const negotiated = currentHost.isNextHostNegotiated === true
            state.serverInstanceId = negotiated
              ? (initRes.serverInstanceId ?? null)
              : (initRes.serverInstanceId ?? initRes.assignedConnectionId)
            state.connectionEpoch = initRes.connectionEpoch
            this.syncNextLifecycle(state)
            hostReady = true
          } catch (err) {
            if (isCancelled()) return { ok: false }
            this.logWarn('[app-server-runtime] DesktopHost reconnect failed', err)
            const stillReachable = nextOwner || (await this.isCurrentServerReachable(state))
            if (isCancelled()) return { ok: false }
            if (stillReachable) {
              return { ok: false, retryReason: 'host_reconnect_failed' }
            }
          }
        }
        if (hostReady) {
          if (isNextBuildEnabled() && currentHost.isNextHostNegotiated !== true) {
            return { ok: false, retryReason: 'host_capability_missing' }
          }
          if (
            state.host.kind === 'active' &&
            state.host.control.isNextHostNegotiated === true &&
            !this.authService?.isAccountRetiring?.() &&
            !(await this.ensureResumedBeforeDaemonStart(state))
          ) {
            return { ok: false, retryReason: 'runtime_resume_failed' }
          }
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
          this.transientRecoveryFailures = 0
          this.setRecoveryRequired(state, null)
          this.scheduleStableReset()
          return { ok: true }
        }
      }
    }

    if (nextOwner && !serverExited) {
      return { ok: false, retryReason: 'host_reconnect_failed' }
    }

    // Full coordinated respawn/reattach of lody-app-server + DesktopHost + bridge.
    state.bridgeNeedsReconfigure = true
    state.workspaceClientNeedsRestore = true
    if (state.recovery.kind === 'running') {
      state.recovery.pendingReason = null
    }
    const previousHost = getHostControl(state)
    this.disposeNextLifecycle(state)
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
    if (!nextOwner && previousOwnership.kind === 'spawned' && !previousOwnership.exited) {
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
      const established = await this.establishServer({
        binaryPath,
        dataDir: discovery.dataDir,
        gen,
        isCancelled,
        context: 'respawn'
      })
      if (!established.ok) {
        return established.cancelled ? { ok: false } : { ok: false, retryReason: established.reason }
      }
      discovery = established.discovery
      state.ownership = { kind: 'spawned', handle: established.spawned, exited: false }
      state.runningServerVersion =
        state.targetServerVersion ?? established.discovery.metadata?.version ?? null
    } else if (discovery.status === 'ready') {
      state.ownership = { kind: 'attached' }
      state.runningServerVersion = discovery.metadata?.version ?? null
    } else {
      return { ok: false, retryReason: 'app_server_endpoint_unavailable' }
    }

    if (
      discovery.status !== 'ready' ||
      (!discovery.uiToken &&
        (!discovery.hostSecret || (isNextBuildEnabled() && state.ownership.kind === 'attached')))
    ) {
      return { ok: false, retryReason: 'app_server_credentials_unavailable' }
    }

    state.discovery = discovery
    const hostControl = this.buildHostControlInstance(discovery, {
      desktopNextManaged: isNextBuildEnabled() && state.ownership.kind === 'spawned'
    })
    state.host = hostControl ? { kind: 'active', control: hostControl } : { kind: 'none' }

    if (hostControl?.connect) {
      try {
        const initRes = await hostControl.connect()
        if (isCancelled()) {
          hostControl.close('recovery_cancelled')
          return { ok: false }
        }
        const negotiated = hostControl.isNextHostNegotiated === true
        state.serverInstanceId = negotiated
          ? (initRes.serverInstanceId ?? null)
          : (initRes.serverInstanceId ?? initRes.assignedConnectionId)
        state.connectionEpoch = initRes.connectionEpoch
        this.syncNextLifecycle(state)
        if (isNextBuildEnabled() && !negotiated) {
          return { ok: false, retryReason: 'host_capability_missing' }
        }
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
    this.clearColdStartRetryTimer()
    this.clearStableResetTimer()
    this.transientRecoveryFailures = 0
    this.coldStartFailures = 0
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
          if (this.lastColdStartReadAutoStart && this.isHostControlActive) {
            await this.initializeWorkspaceAndAgent(this.lastColdStartReadAutoStart)
          }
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
      if (!isSameBridgeDocumentUrl(pending.initialUrl, pending.senderFrame?.url)) continue
      if (typeof manager.acquireWindowPort !== 'function') continue
      const acquireEvent: BridgeAcquireEventLike = {
        sender: pending.sender,
        senderFrame: pending.senderFrame
      }
      let scopePromise: Promise<AppServerWindowScope>
      try {
        scopePromise = Promise.resolve(this.resolveWindowScope())
      } catch (error) {
        scopePromise = Promise.reject(error)
      }
      void scopePromise
        .then((scope) =>
          manager.acquireWindowPort!(acquireEvent, pending.nonce, scope, () =>
            this.resolveWindowScope()
          )
        )
        .catch(() => {
          manager.notifyAcquireRejected?.(
            acquireEvent,
            pending.nonce,
            'scope_recheck_failed',
            pending.initialUrl
          )
        })
    }
  }

  /**
   * Starts `AppServerHostControl` and `AppServerBridgeManager` only when the
   * D4-A cutover switch is enabled AND an `app-server` endpoint is available
   * (or spawnable). Coalesces concurrent `start()` calls and runs R4 2A
   * graceful hot-handoff when an older `lody-app-server` is already running.
   * When disabled (default Stable), performs zero work and spawns zero processes.
   */
  async start(options?: { readonly retryOnFailure?: boolean }): Promise<boolean> {
    if (this.state.kind === 'shutting_down' && this.state.startupRelease) return false
    if (this.state.kind === 'active') return true
    if (this.state.kind === 'starting') {
      return await this.state.promise
    }
    const retryOnFailure = options?.retryOnFailure ?? isNextBuildEnabled()
    this.clearColdStartRetryTimer()
    const previousFailure = this.state.kind === 'stopped' ? this.state.failure : null
    const gen = ++this.startGeneration
    let resolveStart!: (ok: boolean) => void
    let rejectStart!: (error: unknown) => void
    const promise = new Promise<boolean>((resolve, reject) => {
      resolveStart = resolve
      rejectStart = reject
    })
    let outcome: StartInternalOutcome = { ok: false }
    this.state = { kind: 'starting', generation: gen, promise, previousFailure }
    this.startInternal(gen, retryOnFailure)
      .then(
        (res) => {
          outcome = res
          resolveStart(res.ok)
        },
        (error) => {
          outcome = {
            ok: false,
            failure: this.makeStartFailure(
              'app_server_start_error',
              error instanceof Error ? error.message : String(error)
            )
          }
          rejectStart(error)
        }
      )
      .finally(() => {
        if (this.state.kind === 'starting' && this.state.generation === gen) {
          const failure = !outcome.ok ? (outcome.failure ?? null) : null
          this.state = { kind: 'stopped', failure }
          if (failure && !outcome.handled) {
            if (retryOnFailure) {
              this.scheduleColdStartRetry(failure)
            } else {
              const event = failureToRecoveryEvent(failure)
              if (event) this.notifyRecoveryEvent(event)
            }
          } else if (!failure && previousFailure !== null) {
            this.notifyRecoveryEvent(null)
          }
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
          await this.runAgentSubsystemToggle(true, undefined, readAutoStart).catch((error) => {
            this.logWarn('[app-server-runtime] failed to start embedded agent on auth', error)
          })
        })
        return
      }
    }
    // A browser login can finish after the managed Next host has lost ownership.
    // Only that host's recovery path may resume the writer.
    if (!isNextBuildEnabled()) await cli.restartAutoStart()
  }

  /** Fence every window before opening the browser or committing explicit sign-out. */
  async retireNextCloudAccount(): Promise<void> {
    if (
      !isNextBuildEnabled() ||
      this.checkLocalPlatform() ||
      !this.authService?.isAccountRetiring?.() ||
      !isHostSlotActive(this.state)
    ) {
      throw new Error('account_transition_unavailable')
    }
    const state = this.state
    const owner = state.host.control
    const guard = this.captureHostGuard(state, owner)
    this.bumpAccessFence('account', 'account_retiring')
    await this.enqueueAgentControl(async () => {
      if (!this.isHostGuardCurrent(guard) || !owner.stopDaemon) throw new Error('account_changed')
      await this.stopAgentAndConfirm(guard)
      if (!this.isHostGuardCurrent(guard)) throw new Error('account_changed')
      const client = await owner.stopDaemon({})
      if (client?.stopped !== true || !this.isHostGuardCurrent(guard)) {
        throw new Error('account_retirement_unconfirmed')
      }
      state.workspaceClientSession = null
    })
  }

  /**
   * Revokes any safeStorage-sealed daemon CLI credential for the active account
   * (while the session token is still valid) and stops the embedded agent
   * subsystem so the signed-out account's cloud sync halts immediately.
   */
  async prepareSignOut(pinned?: NextSignOutOwner): Promise<void> {
    const dataDir = this.activeState?.dataDir ?? this.discoverEndpoint().dataDir
    if (dataDir && !this.checkLocalPlatform() && this.authService) {
      await revokeDesktopDaemonCredential({
        dataDir,
        packaged: app.isPackaged,
        devCustody: process.env.LODY_E2E === '1' && process.env.LODY_E2EE_DEV_CUSTODY === '1',
        safeStorage,
        // An explicit Next sign-out targets the login that initiated it. Never
        // rediscover the current user after waiting for the previous writer.
        authService: pinned
          ? {
              getCachedSessionIdentity: () => ({
                userId: pinned.userId,
                generation: pinned.generation
              }),
              getSessionToken: async () => pinned.token,
              getBootstrapSession: async () => pinned
            }
          : this.authService,
        selfhostOrigin: this.selfhostOrigin,
        authSiteOrigin: this.authSiteOrigin,
        controlApiOrigin: this.controlApiOrigin,
        credentialStore: this.daemonCredentialStore,
        ...(this.fetchFn ? { fetchFn: this.fetchFn } : {})
      }).catch((error) => {
        this.logWarn('[app-server-runtime] failed to revoke daemon credential on sign-out', error)
      })
    }
    if (pinned) return // The retiring Next owner has already confirmed both stops.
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
      const guard = this.captureHostGuard(state, owner)
      await owner.agentSubsystem.setEnabled(false).catch((error) => {
        this.logWarn('[app-server-runtime] failed to stop embedded agent on account change', error)
      })
      if (this.isHostGuardCurrent(guard) && owner.stopDaemon) {
        await owner.stopDaemon({}).catch((error) => {
          this.logWarn(
            '[app-server-runtime] failed to stop lody-client daemon on account change',
            error
          )
        })
      }
      if (!this.isHostGuardCurrent(guard)) return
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
    discovery: Extract<AppServerDesktopDiscoveryResult, { status: 'ready' }>,
    options?: { readonly desktopNextManaged?: boolean }
  ): HostControlLike | null {
    // Merely connecting to an attached endpoint as DesktopHost would
    // preempt its owner. Next only authenticates using its own child's secret.
    if (!discovery.hostSecret || (isNextBuildEnabled() && !options?.desktopNextManaged)) return null
    const isNextCloudBuild =
      typeof __LODY_NEXT_CLOUD_BUILD__ !== 'undefined' && __LODY_NEXT_CLOUD_BUILD__ === true
    const nextProjectDialog =
      typeof __LODY_NEXT_BUILD__ !== 'undefined' &&
      __LODY_NEXT_BUILD__ &&
      !isNextCloudBuild &&
      !app.isPackaged &&
      this.checkLocalPlatform()
        ? new NextProjectDialog()
        : undefined
    const pairingHandler =
      typeof __LODY_NEXT_BUILD__ !== 'undefined' &&
      __LODY_NEXT_BUILD__ &&
      isNextCloudBuild &&
      !this.checkLocalPlatform()
        ? (this.nextPersonalPairing ??
          new NextPersonalPairing({ scanPairingString: defaultNextPairingInput }))
        : undefined
    let createdHost: HostControlLike | null = null
    const nextPersonalPairing = pairingHandler
      ? {
          handler: pairingHandler,
          resolveOwner: (connectionId: string) => {
            const current = this.state
            if (
              !isHostSlotActive(current) ||
              !createdHost ||
              current.host.control !== createdHost ||
              this.authService?.isAccountRetiring?.() ||
              !current.manager.windowConnectionId
            ) {
              return null
            }
            // Pairing belongs to the authenticated connection, not the reusable host object.
            const binding = current.nextLifecycle
            if (
              !binding ||
              binding.host !== createdHost ||
              createdHost.isNextHostNegotiated !== true ||
              createdHost.isConnected !== true ||
              createdHost.serverInstanceId !== binding.instanceId ||
              createdHost.connectionEpoch !== binding.epoch ||
              binding.lifetime.signal.aborted
            )
              return null
            let matched: BrowserWindow | null = null
            for (const win of productWindows) {
              if (win.isDestroyed() || win.webContents.isDestroyed()) continue
              if (current.manager.windowConnectionId(win.webContents) === connectionId) {
                if (matched !== null) return null
                matched = win
              }
            }
            if (!matched) return null
            return {
              owner: matched,
              signal: AbortSignal.any([binding.lifetime.signal, this.pairingFenceAbort.signal])
            }
          }
        }
      : undefined
    const hostOptions = {
      dataDir: discovery.dataDir,
      ...(nextProjectDialog ? { nextProjectDialog } : {}),
      ...(nextPersonalPairing ? { nextPersonalPairing } : {}),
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
    const handlers = createHostRequestHandlers(hostOptions)
    const credential = handlers['host/auth-token']
    const auth = this.authService
    if (isNextCloudBuild && credential && auth) {
      handlers['host/auth-token'] = async (params) => {
        if (auth.isAccountRetiring?.()) return {}
        const before = auth.getCachedSessionIdentity()
        const result = await credential(params)
        // A sealed-key read or mint may finish after a different login won.
        const after = auth.getCachedSessionIdentity()
        return auth.isAccountRetiring?.() ||
          before.generation !== after.generation ||
          (before.userId !== null && before.userId !== after.userId)
          ? {}
          : result
      }
    }
    createdHost = this.createHostControl({
      endpoint: discovery.ipcPath,
      hostSecret: discovery.hostSecret,
      ...(options?.desktopNextManaged ? { desktopNextManaged: true } : {}),
      ...(this.onHostRequest ? { onRequest: this.onHostRequest } : {}),
      requestHandlers: {
        ...handlers,
        ...this.hostRequestHandlers
      },
      onDisconnected: (reason) => {
        const state = this.state
        if (state.kind !== 'active' || getHostControl(state) !== createdHost) return
        this.disposeNextLifecycle(state)
        this.logWarn('[app-server-runtime] DesktopHost disconnected', { reason })
        this.markAgentSubsystemOffline(reason)
        if (isHostPreempted(state)) return
        this.scheduleServerRecovery(reason)
      },
      onPreempted: (notice) => {
        const state = this.state
        if (state.kind !== 'active' || !createdHost || getHostControl(state) !== createdHost) return
        this.disposeNextLifecycle(state)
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

  private async reclaimOrphanedDesktopServer(
    discovery: ReadyDiscovery,
    pid: number,
    gen: number
  ): Promise<boolean> {
    const info = this.inspectProcess(pid)
    if (
      !isConfirmedOrphanedDesktopAppServer(
        info,
        pid,
        discovery.dataDir,
        process.pid,
        this.isPidAlive
      )
    ) {
      this.logInfo(
        '[app-server-runtime] live app-server without credentials is not a reclaimable desktop orphan',
        {
          pid,
          ppid: info?.ppid ?? null,
          dataDir: discovery.dataDir
        }
      )
      return false
    }
    this.logWarn('[app-server-runtime] reclaiming orphaned desktop lody-app-server', {
      pid,
      ppid: info?.ppid ?? null,
      dataDir: discovery.dataDir
    })
    try {
      this.signalProcess(pid, 'SIGTERM')
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') return true
      this.logWarn('[app-server-runtime] failed to SIGTERM orphaned lody-app-server', err)
      return false
    }
    let exited = await this.waitForOldServerExit(pid, this.shutdownHandoffTimeoutMs, gen)
    if (this.startGeneration !== gen) return false
    if (!exited) {
      const recheck = this.inspectProcess(pid)
      if (
        !isConfirmedOrphanedDesktopAppServer(
          recheck,
          pid,
          discovery.dataDir,
          process.pid,
          this.isPidAlive
        )
      ) {
        return false
      }
      try {
        this.signalProcess(pid, 'SIGKILL')
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') return true
        this.logWarn('[app-server-runtime] failed to SIGKILL orphaned lody-app-server', err)
        return false
      }
      exited = await this.waitForOldServerExit(pid, 2_000, gen)
      if (this.startGeneration !== gen) return false
    }
    if (!exited) {
      this.logWarn('[app-server-runtime] orphaned lody-app-server did not exit after SIGKILL', {
        pid
      })
    }
    return exited
  }

  private async startInternal(
    gen: number,
    retryOnFailure: boolean
  ): Promise<StartInternalOutcome> {
    const cutover = this.getCutoverSwitch()
    if (!cutover.enabled) {
      return { ok: false }
    }

    const isCancelled = (): boolean => this.startGeneration !== gen
    let discovery = this.discoverEndpoint()
    const binaryPath = this.resolveAppServerBinary()
    const targetVersion = binaryPath ? await this.queryBinaryVersion(binaryPath) : null
    if (isCancelled()) return { ok: false }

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
        if (isCancelled()) return { ok: false }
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
        } else if (
          probe.status === 'reachable' &&
          !discovery.hostSecret &&
          !discovery.uiToken &&
          binaryPath &&
          pid !== undefined
        ) {
          const reclaimed = await this.reclaimOrphanedDesktopServer(discovery, pid, gen)
          if (isCancelled()) return { ok: false }
          if (reclaimed) {
            discovery = {
              status: 'absent',
              dataDir: discovery.dataDir,
              metadataPath: discovery.metadataPath ?? getAppServerMetadataPath(discovery.dataDir)
            }
          }
        }
      }
    }

    let existingHost: HostControlLike | null = null

    if (discovery.status === 'absent') {
      if (!binaryPath) {
        return {
          ok: false,
          failure: this.makeStartFailure('app_server_binary_missing')
        }
      }
      const established = await this.establishServer({
        binaryPath,
        dataDir: discovery.dataDir,
        gen,
        isCancelled,
        context: 'start'
      })
      if (!established.ok) {
        return established.cancelled
          ? { ok: false }
          : { ok: false, failure: this.makeStartFailure(established.reason, established.detail) }
      }
      discovery = established.discovery
      nextSpawned = established.spawned
      nextOwnership = 'spawned'
      nextRunningServerVersion = targetVersion ?? established.discovery.metadata?.version ?? null
    } else if (discovery.status === 'ready') {
      nextOwnership = 'attached'
      nextRunningServerVersion = discovery.metadata?.version ?? null

      if (
        !isNextBuildEnabled() &&
        binaryPath &&
        targetVersion &&
        discovery.hostSecret &&
        (!nextRunningServerVersion ||
          isRunningVersionOlder(nextRunningServerVersion, targetVersion))
      ) {
        existingHost = this.buildHostControlInstance(discovery, { desktopNextManaged: false })
        if (existingHost) {
          try {
            const initRes = existingHost.connect ? await existingHost.connect() : null
            if (initRes) {
              nextServerInstanceId = initRes.serverInstanceId ?? initRes.assignedConnectionId
              nextConnectionEpoch = initRes.connectionEpoch
            }
            const status = await existingHost.agentSubsystem.status()
            if (isCancelled()) {
              existingHost.close('start_cancelled')
              return { ok: false }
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
                if (isCancelled()) return { ok: false }
                if (!exited) {
                  this.logWarn(
                    '[app-server-runtime] timed out waiting for old lody-app-server exit during 2A handoff'
                  )
                  return {
                    ok: false,
                    failure: this.makeStartFailure('upgrade_handoff_timeout')
                  }
                }

                const established = await this.establishServer({
                  binaryPath,
                  dataDir: discovery.dataDir,
                  gen,
                  isCancelled,
                  context: 'upgrade'
                })
                if (!established.ok) {
                  return established.cancelled
                    ? { ok: false }
                    : {
                        ok: false,
                        failure: this.makeStartFailure(established.reason, established.detail)
                      }
                }
                discovery = established.discovery
                nextSpawned = established.spawned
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
      return {
        ok: false,
        failure: this.makeStartFailure('app_server_endpoint_unavailable', discovery.reason)
      }
    }

    if (discovery.status !== 'ready') {
      existingHost?.close('discovery_unavailable')
      await nextSpawned?.stop().catch(() => {})
      return {
        ok: false,
        failure: this.makeStartFailure('app_server_endpoint_unavailable')
      }
    }

    if (
      !discovery.uiToken &&
      (!discovery.hostSecret || (isNextBuildEnabled() && nextOwnership === 'attached'))
    ) {
      this.logWarn('[app-server-runtime] missing hostSecret/uiToken; bridge remains inactive')
      existingHost?.close('missing_credentials')
      await nextSpawned?.stop().catch(() => {})
      return {
        ok: false,
        failure: this.makeStartFailure('app_server_credentials_unavailable')
      }
    }

    const hostControl =
      existingHost ??
      this.buildHostControlInstance(discovery, {
        desktopNextManaged: isNextBuildEnabled() && nextOwnership === 'spawned'
      })

    if (hostControl?.connect && nextServerInstanceId === null) {
      try {
        const initRes = await hostControl.connect()
        if (isCancelled()) {
          hostControl.close('start_cancelled')
          await nextSpawned?.stop().catch(() => {})
          return { ok: false }
        }
        const negotiated = hostControl.isNextHostNegotiated === true
        nextServerInstanceId = negotiated
          ? (initRes.serverInstanceId ?? null)
          : (initRes.serverInstanceId ?? initRes.assignedConnectionId)
        nextConnectionEpoch = initRes.connectionEpoch
      } catch (err) {
        this.logWarn('[app-server-runtime] HostControl connect failed', err)
      }
    }

    if (isCancelled()) {
      hostControl?.close('start_cancelled')
      await nextSpawned?.stop()
      return { ok: false }
    }
    if (isNextBuildEnabled() && nextSpawned && hostControl?.isNextHostNegotiated !== true) {
      hostControl?.close('host_capability_missing')
      await nextSpawned?.stop()
      return {
        ok: false,
        failure: this.makeStartFailure('host_capability_missing')
      }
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
    const previousRecovery = this.currentRecoveryEvent()

    this.clearColdStartRetryTimer()
    this.clearStableResetTimer()
    this.transientRecoveryFailures = 0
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
          // A UI bridge epoch cannot replace our DesktopHost epoch during reconnect.
          if (!(isNextBuildEnabled() && current.ownership.kind === 'spawned')) {
            if (info.connectionEpoch > 0) {
              current.connectionEpoch = info.connectionEpoch
            }
            current.serverInstanceId ??= info.assignedConnectionId
          }
          this.syncNextLifecycle(current)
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
          return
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
      nextLifecycle: null,
      unregisterBroker: null,
      unsubscribers: []
    }
    this.state = activeState
    if (previousRecovery !== null || this.lastNotifiedRecovery !== null) {
      this.notifyRecoveryEvent(null, activeState)
    }
    this.disarmEarlyPortBroker()
    activeState.unregisterBroker = this.registerPortBroker(manager, () => this.resolveWindowScope())
    this.syncNextLifecycle(activeState)
    this.installFenceSubscriptions(activeState)
    this.flushPendingPortAcquires(manager)

    try {
      await manager.start()
      if (this.startGeneration === gen) {
        this.coldStartFailures = 0
        return { ok: true }
      }
      return { ok: false }
    } catch (error) {
      this.logWarn('[app-server-runtime] failed to start utility bridge', error)
      const failure = this.makeStartFailure(
        'bridge_start_failed',
        error instanceof Error ? error.message : String(error)
      )
      await this.shutdown('bridge_start_failed')
      if (this.state.kind === 'stopped' && this.startGeneration === gen + 1) {
        this.coldStartFailures = failure.attempts
        this.state = { kind: 'stopped', failure }
        if (retryOnFailure) {
          this.scheduleColdStartRetry(failure)
        } else {
          const event = failureToRecoveryEvent(failure)
          if (event) this.notifyRecoveryEvent(event)
        }
      }
      return { ok: false, failure, handled: true }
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
    this.pairingFenceAbort.abort()
    this.pairingFenceAbort = new AbortController()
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

  /** Main-process-only connectivity hint for the managed Next app-server instance. */
  async notifyNetworkChanged(
    online: boolean
  ): Promise<LifecycleResult<NetworkChangedValue> | null> {
    const lifecycle = this.activeState?.nextLifecycle?.controller
    if (!lifecycle) return null
    try {
      return await lifecycle.networkChanged(online)
    } catch (error) {
      this.logWarn('[app-server-runtime] managed networkChanged failed', error)
      return { ok: false, confirmed: false, reason: 'transport_error', state: lifecycle.state }
    }
  }

  /** Main-process-only cache eviction hint for the managed Next app-server instance. */
  async trimMemory(params?: TrimMemoryParams): Promise<LifecycleResult<TrimMemoryValue> | null> {
    const lifecycle = this.activeState?.nextLifecycle?.controller
    if (!lifecycle) return null
    try {
      return await lifecycle.trimMemory(params)
    } catch (error) {
      this.logWarn('[app-server-runtime] managed trimMemory failed', error)
      return { ok: false, confirmed: false, reason: 'transport_error', state: lifecycle.state }
    }
  }

  getNextRuntimeLifecycleState(): {
    readonly instanceId: string
    readonly epoch: number
    readonly phase: LifecyclePhase
  } | null {
    const active = this.activeState
    const entry = active?.nextLifecycle
    if (!entry) return null
    return {
      instanceId: entry.instanceId,
      epoch: entry.epoch,
      phase: entry.controller.state
    }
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
      const guard = this.captureHostGuard(state, owner)
      const observed = this.agentSubsystem
      const status = await owner.agentSubsystem.status()
      if (
        !this.isHostGuardCurrent(guard) ||
        this.agentSubsystem !== observed ||
        getHostControl(state)?.isConnected === false
      ) {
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
        if (
          !this.isHostGuardCurrent(guard) ||
          this.agentSubsystem !== observed ||
          getHostControl(state)?.isConnected === false
        ) {
          return
        }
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
  ): Promise<boolean> {
    if (
      !owner.startDaemon ||
      this.state !== state ||
      getHostControl(state) !== owner ||
      owner.isPreempted
    ) {
      return false
    }
    if (isNextBuildEnabled() && !(await this.ensureResumedBeforeDaemonStart(state))) {
      return false
    }
    if (this.state !== state || getHostControl(state) !== owner || owner.isPreempted) {
      return false
    }
    const accountId = explicitAccountId ?? this.resolveVerifiedAccountId()
    const params: DaemonStartParams = accountId ? { accountId } : {}
    const session = { accountId: accountId ?? null }
    state.workspaceClientSession = session
    try {
      await owner.startDaemon(params)
      return true
    } catch (error) {
      if (
        this.state === state &&
        getHostControl(state) === owner &&
        state.workspaceClientSession === session
      ) {
        state.workspaceClientSession = null
      }
      this.logWarn('[app-server-runtime] failed to start workspace client runtime', error)
      return false
    }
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
    this.lastColdStartReadAutoStart = readAutoStart
    if (!isHostSlotActive(this.state)) return
    const gen = this.state.generation
    const res = await this.restoreWorkspaceAndAgent(gen, { readAutoStart, mode: 'cold' })
    if (
      !res.ok &&
      res.retryReason &&
      this.state.kind === 'active' &&
      this.state.generation === gen
    ) {
      this.scheduleServerRecovery(res.retryReason)
    }
  }

  private captureHostGuard(state: ActiveRuntimeState, owner: HostControlLike) {
    const identity = this.authService?.getCachedSessionIdentity()
    return {
      state,
      owner,
      serverInstanceId: state.serverInstanceId,
      connectionEpoch: state.connectionEpoch,
      userId: identity?.userId ?? null,
      identityGeneration: identity?.generation ?? null
    }
  }

  private isHostGuardCurrent(guard: {
    readonly state: ActiveRuntimeState
    readonly owner: HostControlLike
    readonly serverInstanceId: string | null
    readonly connectionEpoch: number | null
    readonly userId: string | null
    readonly identityGeneration: number | null
  }): boolean {
    if (
      this.state !== guard.state ||
      !isHostSlotActive(this.state) ||
      this.state.host.control !== guard.owner ||
      guard.owner.isPreempted
    )
      return false
    if (
      isNextBuildEnabled() &&
      (guard.owner.isNextHostNegotiated !== true ||
        guard.owner.isConnected === false ||
        guard.owner.connectionEpoch !== guard.connectionEpoch ||
        guard.owner.serverInstanceId !== guard.serverInstanceId)
    )
      return false
    if (guard.state.serverInstanceId !== guard.serverInstanceId) return false
    if (guard.state.connectionEpoch !== guard.connectionEpoch) return false
    if (guard.identityGeneration !== null && this.authService) {
      const next = this.authService.getCachedSessionIdentity()
      if (next.userId !== guard.userId || next.generation !== guard.identityGeneration) {
        return false
      }
    }
    return true
  }

  private applyRunningAgentState(
    state: ActiveRuntimeState,
    result: DaemonStatusResult,
    previousRunning: Extract<AgentSubsystemState, { phase: 'running' }> | null
  ): void {
    this.transitionAgentState({
      phase: 'running',
      daemonPid: result.pid ?? getSpawnedHandle(state)?.pid ?? previousRunning?.daemonPid ?? null,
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
  }

  private async stopAgentAndConfirm(
    guard: ReturnType<AppServerRuntime['captureHostGuard']>
  ): Promise<void> {
    const receipt = await guard.owner.agentSubsystem.setEnabled(false)
    if (!this.isHostGuardCurrent(guard)) return
    if (!('stopped' in receipt) || !receipt.stopped) {
      throw new Error('desktop_next_agent_stop_unconfirmed')
    }
    this.transitionAgentState(createStoppedAgentState())
  }

  private async runAgentSubsystemToggle(
    enabled: boolean,
    options?: DaemonStartParams & DaemonStopParams,
    shouldKeepEnabled?: () => boolean
  ): Promise<DaemonStatusResult | DaemonStopResult | null> {
    if (!isHostSlotActive(this.state)) {
      return null
    }
    const state = this.state
    const owner = state.host.control
    const guard = this.captureHostGuard(state, owner)
    const readPreference =
      shouldKeepEnabled ?? (isNextBuildEnabled() ? this.getLocalAgentAutoStartEnabled : undefined)
    const mayStart = () => this.isHostGuardCurrent(guard) && (readPreference?.() ?? true)
    if (enabled && !mayStart()) return null
    if (enabled && isNextBuildEnabled() && !(await this.ensureResumedBeforeDaemonStart(state))) {
      return null
    }
    if (!isHostSlotActive(this.state) || this.state !== state || state.host.control !== owner) {
      return null
    }
    if (!this.isHostGuardCurrent(guard) || (enabled && !mayStart())) return null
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
      const result = isNextBuildEnabled()
        ? await owner.agentSubsystem.setEnabled(enabled, effectiveOptions, mayStart)
        : await owner.agentSubsystem.setEnabled(enabled, effectiveOptions)
      if (!this.isHostGuardCurrent(guard)) return null
      if (enabled && !mayStart()) {
        await this.stopAgentAndConfirm(guard)
        return null
      }
      if (isNextBuildEnabled() && !enabled && (!('stopped' in result) || !result.stopped)) {
        throw new Error('desktop_next_agent_stop_unconfirmed')
      }
      if (enabled && 'running' in result && result.running) {
        this.applyRunningAgentState(state, result, previousRunning)
      } else {
        if (enabled && state.workspaceClientSession === session) {
          state.workspaceClientSession = null
        }
        this.transitionAgentState(createStoppedAgentState())
      }
      return result
    } catch (error) {
      if (this.isHostGuardCurrent(guard)) {
        if (enabled && state.workspaceClientSession === session) {
          state.workspaceClientSession = null
        }
        const message = error instanceof Error ? error.message : String(error)
        this.transitionAgentState(
          enabled || isNextBuildEnabled()
            ? createOfflineAgentState(message)
            : createStoppedAgentState(Date.now(), message)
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
    options?: DaemonStartParams & DaemonStopParams,
    shouldKeepEnabled?: () => boolean
  ): Promise<DaemonStatusResult | DaemonStopResult | null> {
    if (!isHostSlotActive(this.state)) {
      return null
    }
    const guard = this.captureHostGuard(this.state, this.state.host.control)
    const intentSeq = ++this.agentIntentSeq
    if (!enabled) {
      this.lastStopIntentSeq = intentSeq
    }
    return await this.enqueueAgentControl(async () => {
      if (!isHostSlotActive(this.state)) return null
      if (isNextBuildEnabled() && !this.isHostGuardCurrent(guard)) return null
      if (enabled && intentSeq < this.lastStopIntentSeq) return null
      const live = isNextBuildEnabled()
        ? () =>
            intentSeq >= this.lastStopIntentSeq &&
            (shouldKeepEnabled ?? this.getLocalAgentAutoStartEnabled)()
        : shouldKeepEnabled
      return await this.runAgentSubsystemToggle(enabled, options, live)
    })
  }

  async restartAgentSubsystem(
    shouldEnable: () => boolean,
    options?: DaemonStopParams
  ): Promise<void> {
    if (!isHostSlotActive(this.state)) return
    const guard = this.captureHostGuard(this.state, this.state.host.control)
    const intentSeq = ++this.agentIntentSeq
    await this.enqueueAgentControl(async () => {
      if (!isHostSlotActive(this.state)) return
      if (isNextBuildEnabled() && !this.isHostGuardCurrent(guard)) return
      if (intentSeq < this.lastStopIntentSeq) return
      const state = this.state
      const owner = state.host.control
      if (isNextBuildEnabled()) {
        if (!owner.isNextHostNegotiated || !owner.agentSubsystem.restart) {
          throw new Error('desktop_next_host_capability_missing')
        }
        if (!shouldEnable()) {
          await this.runAgentSubsystemToggle(false, options)
          return
        }
        if (!(await this.ensureResumedBeforeDaemonStart(state))) return
        if (
          !isHostSlotActive(this.state) ||
          this.state !== state ||
          state.host.control !== owner ||
          intentSeq < this.lastStopIntentSeq ||
          !shouldEnable()
        ) {
          return
        }
        if (!this.isHostGuardCurrent(guard)) return
        const previousRunning = this.agentSubsystem.phase === 'running' ? this.agentSubsystem : null
        this.transitionAgentState({
          phase: 'starting',
          message: undefined,
          updatedAtMs: Date.now()
        })
        try {
          const mayStart = () =>
            this.isHostGuardCurrent(guard) && intentSeq >= this.lastStopIntentSeq && shouldEnable()
          const result = await owner.agentSubsystem.restart(options, mayStart)
          if (!this.isHostGuardCurrent(guard)) return
          if (!mayStart()) {
            await this.stopAgentAndConfirm(guard)
            return
          }
          if (result.running) {
            this.applyRunningAgentState(state, result, previousRunning)
          } else {
            this.transitionAgentState(createStoppedAgentState())
          }
        } catch (error) {
          if (this.isHostGuardCurrent(guard)) {
            const message = error instanceof Error ? error.message : String(error)
            this.transitionAgentState(createOfflineAgentState(message))
          }
          throw error
        }
        return
      }
      await this.runAgentSubsystemToggle(false, options)
      if (!isHostSlotActive(this.state) || !shouldEnable()) return
      await this.runAgentSubsystemToggle(true, undefined, shouldEnable)
    })
  }

  createShutdownResource(): { name: string; close: () => Promise<void> } {
    return {
      name: 'app-server-bridge',
      close: () => this.shutdown('app_quit')
    }
  }

  private async drainStartingServer(released: Promise<boolean>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      // A timeout ends the wait, never the cleanup. A late spawn is still
      // stopped and can never become an active host in this generation.
      const done = await Promise.race([
        released,
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), this.shutdownHandoffTimeoutMs)
        })
      ])
      if (!done) throw new Error('app_server_start_cleanup_unconfirmed')
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  async shutdown(reason = 'runtime_shutdown'): Promise<void> {
    if (this.state.kind === 'shutting_down' && this.state.startupRelease) {
      return this.drainStartingServer(this.state.startupRelease)
    }
    const gen = ++this.startGeneration
    const previousState = this.state
    const active = previousState.kind === 'active' ? previousState : null
    if (active) {
      this.clearRecoveryTimer(active)
    }
    this.clearEarlyPortBroker()
    this.clearColdStartRetryTimer()
    this.clearStableResetTimer()
    this.transientRecoveryFailures = 0
    this.coldStartFailures = 0
    this.serverCrashTracker.reset()
    const startupRelease =
      reason === 'app_quit' && previousState.kind === 'starting' && previousState.releaseSpawn
        ? previousState.releaseSpawn().then(
            () => true,
            () => false
          )
        : undefined
    this.state = { kind: 'shutting_down', generation: gen, startupRelease }

    try {
      if (
        activeOrPendingFailureEvent(previousState) !== null ||
        this.lastNotifiedRecovery !== null
      ) {
        this.lastNotifiedRecovery = null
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
        this.disposeNextLifecycle(active)
        this.pendingResumeInstanceId = null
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

      if (!active) {
        if (startupRelease) await this.drainStartingServer(startupRelease)
        return
      }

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

      if (
        wasSpawnedOwner &&
        spawned &&
        !exited &&
        !(isNextBuildEnabled() && (hostWasPreempted || hostControl?.isPreempted))
      ) {
        try {
          await spawned.stop()
        } catch (err) {
          this.logWarn('[app-server-runtime] failed to stop spawned lody-app-server', err)
        }
      }
    } finally {
      const finish = (confirmed: boolean) => {
        if (confirmed && this.state.kind === 'shutting_down' && this.state.generation === gen) {
          this.state = { kind: 'stopped', failure: null }
        }
      }
      // A deadline cannot release an outstanding writer for reuse.
      if (startupRelease) void startupRelease.then(finish)
      else finish(true)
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
        if (this.authService?.isAccountRetiring?.()) return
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

    if (isNextBuildEnabled() && state.ownership.kind === 'spawned') {
      const unsubPower = this.subscribePowerLifecycle((event) => {
        try {
          this.handlePowerLifecycleEvent(state, event)
        } catch (error) {
          this.logWarn('[app-server-runtime] power lifecycle handler error', error)
        }
      })
      state.unsubscribers.push(unsubPower)
    }
  }

  private syncNextLifecycle(state: ActiveRuntimeState): NextRuntimeLifecycle | null {
    if (
      !isNextBuildEnabled() ||
      this.state !== state ||
      state.ownership.kind !== 'spawned' ||
      state.host.kind !== 'active' ||
      isHostPreempted(state) ||
      state.host.control.isNextHostNegotiated !== true ||
      !state.host.control.request
    ) {
      this.disposeNextLifecycle(state)
      return null
    }
    const host = state.host.control
    const instanceId = host.serverInstanceId
    const epoch = host.connectionEpoch
    if (
      !instanceId ||
      !epoch ||
      !Number.isSafeInteger(epoch) ||
      epoch <= 0 ||
      state.serverInstanceId !== instanceId ||
      state.connectionEpoch !== epoch ||
      host.isConnected === false ||
      !host.request
    ) {
      this.disposeNextLifecycle(state)
      return null
    }
    if (this.pendingResumeInstanceId !== null && this.pendingResumeInstanceId !== instanceId) {
      this.pendingResumeInstanceId = null
    }
    if (
      state.nextLifecycle &&
      state.nextLifecycle.host === host &&
      state.nextLifecycle.instanceId === instanceId &&
      state.nextLifecycle.epoch === epoch
    ) {
      return state.nextLifecycle.controller
    }
    this.disposeNextLifecycle(state)
    const requestFn = host.request.bind(host)
    const controller: NextRuntimeLifecycle = new NextRuntimeLifecycle({
      binding: { instanceId, epoch, managed: true },
      transport: {
        request: (method, params, options) => {
          if (host.isConnected === false) {
            return Promise.reject(new Error('host_control_disconnected'))
          }
          return requestFn(method, params, options)
        }
      },
      ...(this.lifecycleTimers ? { timers: this.lifecycleTimers } : {}),
      ...(this.lifecycleNetworkDebounceMs !== undefined
        ? { networkDebounceMs: this.lifecycleNetworkDebounceMs }
        : {}),
      ...(this.lifecycleRequestTimeoutMs !== undefined
        ? { requestTimeoutMs: this.lifecycleRequestTimeoutMs }
        : {}),
      isBindingCurrent: (binding) =>
        this.state === state &&
        state.ownership.kind === 'spawned' &&
        state.host.kind === 'active' &&
        state.host.control === host &&
        host.isNextHostNegotiated === true &&
        host.isConnected !== false &&
        host.serverInstanceId === binding.instanceId &&
        host.connectionEpoch === binding.epoch &&
        !isHostPreempted(state) &&
        state.serverInstanceId === binding.instanceId &&
        state.connectionEpoch === binding.epoch &&
        state.nextLifecycle?.controller === controller
    })
    state.nextLifecycle = { controller, host, instanceId, epoch, lifetime: new AbortController() }
    this.installNextResourceHints(state.nextLifecycle)
    return controller
  }

  // Electron exposes a network snapshot in main, not a change subscription.
  private sampleNextNetwork(): void {
    try {
      if (!app.isReady()) return
      const online = net.online
      if (typeof online === 'boolean') void this.notifyNetworkChanged(online)
    } catch {
      // A missing snapshot conveys neither connectivity nor authorization.
    }
  }

  private installNextResourceHints(
    binding: NonNullable<ActiveRuntimeState['nextLifecycle']>
  ): void {
    const { signal } = binding.lifetime
    const focus = (_event: unknown, window: BrowserWindow) => {
      if (!signal.aborted && productWindows.has(window)) this.sampleNextNetwork()
    }
    const pressure = (_event: unknown, { reason }: { reason: string }) => {
      // Only explicit memory failures justify eviction. Let Rust apply its room and byte limits.
      if (reason !== 'oom' && reason !== 'memory-eviction') return
      if (signal.aborted || binding.controller.state !== 'running' || this.pendingResumeInstanceId)
        return
      void this.trimMemory()
    }
    const rendererGone = (event: unknown, _contents: unknown, details: { reason: string }) =>
      pressure(event, details)
    app.on('browser-window-focus', focus)
    app.on('render-process-gone', rendererGone)
    app.on('child-process-gone', pressure)
    signal.addEventListener(
      'abort',
      () => {
        app.removeListener('browser-window-focus', focus)
        app.removeListener('render-process-gone', rendererGone)
        app.removeListener('child-process-gone', pressure)
      },
      { once: true }
    )
    this.sampleNextNetwork()
  }

  private disposeNextLifecycle(state: ActiveRuntimeState): void {
    this.nextPowerOpSeq += 1
    const entry = state.nextLifecycle
    if (!entry) return
    if (
      entry.controller.state === 'suspended' ||
      entry.controller.state === 'suspending' ||
      entry.controller.state === 'resuming' ||
      entry.controller.state === 'unknown'
    ) {
      this.pendingResumeInstanceId = entry.instanceId
    }
    state.nextLifecycle = null
    entry.lifetime.abort()
    try {
      entry.controller.dispose()
    } catch {}
  }

  private async ensureResumedBeforeDaemonStart(state: ActiveRuntimeState): Promise<boolean> {
    if (!isNextBuildEnabled()) return true
    if (this.state !== state) return false
    if (this.authService?.isAccountRetiring?.()) return false
    const lifecycle = this.syncNextLifecycle(state)
    if (!lifecycle) return false
    const needsResume =
      this.pendingResumeInstanceId === lifecycle.instanceId ||
      lifecycle.state === 'suspended' ||
      lifecycle.state === 'suspending' ||
      lifecycle.state === 'resuming' ||
      lifecycle.state === 'unknown'
    if (!needsResume) return true
    const res = await lifecycle.resume({ force: true })
    if (!res.ok) {
      this.logWarn('[app-server-runtime] runtime/resume required before daemon/start failed', res)
      return false
    }
    if (this.pendingResumeInstanceId === lifecycle.instanceId) {
      this.pendingResumeInstanceId = null
    }
    return true
  }

  private handlePowerLifecycleEvent(state: ActiveRuntimeState, event: PowerLifecycleEvent): void {
    if (!isNextBuildEnabled() || this.state !== state) return
    if (event.kind === 'sleep') {
      if (event.raw !== 'suspend') return
      const lifecycle = this.syncNextLifecycle(state)
      if (!lifecycle) return
      const opSeq = ++this.nextPowerOpSeq
      void this.suspendManagedInstance(state, lifecycle, opSeq).catch((error) => {
        this.logWarn('[app-server-runtime] managed suspend failed', error)
      })
      return
    }
    this.nextPowerOpSeq += 1
    const lifecycle = this.syncNextLifecycle(state)
    if (!lifecycle) return
    const needsResume =
      this.pendingResumeInstanceId === lifecycle.instanceId || lifecycle.state !== 'running'
    this.sampleNextNetwork()
    if (event.raw !== 'resume' && !needsResume) return
    void lifecycle
      .resume(this.pendingResumeInstanceId === lifecycle.instanceId ? { force: true } : undefined)
      .then((res) => {
        if (res.ok && this.pendingResumeInstanceId === lifecycle.instanceId) {
          this.pendingResumeInstanceId = null
        } else if (!res.ok) {
          this.logWarn('[app-server-runtime] managed resume unconfirmed', res)
        }
      })
      .catch((error) => {
        this.logWarn('[app-server-runtime] managed resume failed', error)
      })
  }

  private async suspendManagedInstance(
    state: ActiveRuntimeState,
    lifecycle: NextRuntimeLifecycle,
    opSeq: number
  ): Promise<void> {
    if (state.activeAgentTurns !== null && state.activeAgentTurns > 0) {
      this.logInfo('[app-server-runtime] skipping managed suspend due to active turns', {
        activeAgentTurns: state.activeAgentTurns
      })
      return
    }
    if (state.host.kind !== 'active' || isHostPreempted(state)) return
    const host = state.host.control
    let status: DaemonStatusResult
    try {
      status = await host.agentSubsystem.status()
    } catch (error) {
      this.logWarn('[app-server-runtime] skipping managed suspend; turn status unavailable', error)
      return
    }
    if (
      this.nextPowerOpSeq !== opSeq ||
      this.state !== state ||
      state.nextLifecycle?.controller !== lifecycle ||
      state.host.kind !== 'active' ||
      state.host.control !== host ||
      isHostPreempted(state)
    ) {
      return
    }
    if (
      typeof status.running !== 'boolean' ||
      status.activeAgentTurns === undefined ||
      !Number.isSafeInteger(status.activeAgentTurns) ||
      status.activeAgentTurns < 0
    ) {
      this.logWarn('[app-server-runtime] skipping managed suspend; incomplete agent status')
      return
    }
    if (
      status.running ||
      status.activeAgentTurns > 0 ||
      status.cloudSyncActive !== false ||
      status.sorbetMirrorActive !== false ||
      status.e2eeGatewayActive !== false
    ) {
      this.logInfo('[app-server-runtime] skipping managed suspend; shared resources active', {
        running: status.running,
        activeAgentTurns: status.activeAgentTurns,
        cloudSyncActive: status.cloudSyncActive === true,
        sorbetMirrorActive: status.sorbetMirrorActive === true,
        e2eeGatewayActive: status.e2eeGatewayActive === true
      })
      return
    }
    const res = await lifecycle.suspend(this.lifecycleSuspendBudgetMs)
    if (!res.ok) {
      this.logWarn('[app-server-runtime] managed suspend unconfirmed', res)
    }
  }
}
