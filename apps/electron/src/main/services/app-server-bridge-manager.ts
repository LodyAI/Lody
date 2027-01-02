import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import {
  app,
  ipcMain,
  MessageChannelMain,
  utilityProcess,
  type IpcMainEvent,
  type MessagePortMain
} from 'electron'
import { nodeProcessLive } from '@lody/shared/node/process'
import {
  APP_SERVER_BRIDGE_ACQUIRE_CHANNEL,
  APP_SERVER_BRIDGE_PORT_CHANNEL,
  APP_SERVER_BRIDGE_REISSUE_CHANNEL,
  type AppServerWindowScope
} from '@lody/shared/app-server-wire'
import type { BridgeToMainMessage, MainToBridgeMessage } from '../app-server-bridge'
import { getDesktopLog } from '../desktop-log'
import { redactDesktopLogText, type DesktopLog } from '../desktop-log-core'
import { isTrustedProductRendererUrl } from '../ipc/product-renderer-url'
import { productWindows } from '../window-state'

export const BRIDGE_CRASH_WINDOW_MS = 5 * 60 * 1000
export const BRIDGE_MAX_CRASHES_IN_WINDOW = 3
export const BRIDGE_RESTART_BACKOFF_MS = [250, 1000, 3000] as const
export const BRIDGE_COOLDOWN_RETRY_MS = 30_000
export const BRIDGE_READY_TIMEOUT_MS = 15_000
export const BRIDGE_SHUTDOWN_GRACE_MS = 6_000
export const BRIDGE_ZOMBIE_PROBE_DELAY_MS = 1_000

const DANGEROUS_ENV_KEYS = new Set([
  'DEBUG',
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
  'LODY_APP_SERVER_HOST_SECRET',
  'LODY_APP_SERVER_RUNNER_TOKEN',
  'LODY_APP_SERVER_INVOCATION_TOKEN',
  'LODY_APP_SERVER_UI_TOKEN'
])

function isForbiddenBridgeEnvKey(key: string): boolean {
  const upper = key.toUpperCase()
  return DANGEROUS_ENV_KEYS.has(upper) || upper.endsWith('_HOST_SECRET')
}

const FATAL_GONE_REASONS = new Set(['launch-failed', 'integrity-failure'])
const FATAL_BRIDGE_CODES = new Set([
  'launch-failed',
  'integrity-failure',
  'protocol_mismatch'
])
const COOLDOWN_BRIDGE_CODES = new Set(['ENOSPC', 'EMFILE'])

export type ChildProcessGoneReason =
  | 'clean-exit'
  | 'abnormal-exit'
  | 'killed'
  | 'crashed'
  | 'oom'
  | 'launch-failed'
  | 'integrity-failure'
  | 'memory-eviction'

export interface ChildProcessGoneDetails {
  type: string
  reason: ChildProcessGoneReason
  exitCode: number
  serviceName?: string
  name?: string
}

export interface ManagedUtilityChild {
  readonly pid: number | undefined
  readonly stdout: NodeJS.ReadableStream | null
  readonly stderr: NodeJS.ReadableStream | null
  postMessage(message: MainToBridgeMessage, transfer?: MessagePortMain[]): void
  on(event: 'message', listener: (message: BridgeToMainMessage) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
  on(event: 'error', listener: (type: string, location: string, report: string) => void): unknown
  once(event: 'message', listener: (message: BridgeToMainMessage) => void): unknown
  once(event: 'exit', listener: (code: number) => void): unknown
  terminate?: () => boolean
  kill?: () => boolean
}

export interface UtilityProcessForkSpec {
  modulePath: string
  args: string[]
  env: Record<string, string>
  serviceName: string
  stdio: ['ignore', 'pipe', 'pipe']
  allowLoadingUnsignedLibraries: false
}

export interface BridgeSenderFrameLike {
  readonly parent: unknown | null
  readonly url: string
}

export interface BridgeSenderLike {
  readonly id: number
  readonly mainFrame?: BridgeSenderFrameLike | null
  isDestroyed(): boolean
  postMessage(channel: string, message: unknown, transfer?: MessagePortMain[]): void
  on(event: 'destroyed', listener: () => void): unknown
  on(event: 'render-process-gone', listener: (_event: unknown, details: unknown) => void): unknown
  on(event: 'did-navigate', listener: (...args: unknown[]) => void): unknown
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown
}

export interface BridgeAcquireEventLike {
  readonly sender: BridgeSenderLike
  readonly senderFrame: BridgeSenderFrameLike | null
}

export interface BridgeSenderValidationOptions {
  allowedOrigins?: ReadonlySet<string>
  mainDirectory?: string
  platform?: NodeJS.Platform
  devRendererUrl?: string
  isRegisteredSender?: (sender: BridgeSenderLike) => boolean
}

export interface SanitizedBridgeEnvOptions {
  baseEnv?: Record<string, string | undefined>
  parentPid?: number
  serviceName: string
  dataDir?: string
  channel?: string
  extra?: Record<string, string | number | boolean | undefined>
}

export function createSanitizedBridgeEnv(
  options: SanitizedBridgeEnvOptions
): Record<string, string> {
  const sanitized: Record<string, string> = {}
  const baseEnv = options.baseEnv ?? process.env
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (isForbiddenBridgeEnvKey(key)) continue
    sanitized[key] = String(value)
  }

  sanitized.LODY_BRIDGE_PARENT_PID = String(options.parentPid ?? process.pid)
  sanitized.LODY_BRIDGE_SERVICE_NAME = String(options.serviceName)
  if (options.dataDir !== undefined) {
    sanitized.LODY_BRIDGE_DATA_DIR = String(options.dataDir)
  }
  if (options.channel !== undefined) {
    sanitized.LODY_BRIDGE_CHANNEL = String(options.channel)
  }
  if (options.extra) {
    for (const [key, value] of Object.entries(options.extra)) {
      if (value === undefined) continue
      if (isForbiddenBridgeEnvKey(key)) continue
      sanitized[key] = String(value)
    }
  }
  return sanitized
}

export type BridgeAcquireRejectionReason =
  | 'scope_changed_while_waiting'
  | 'scope_recheck_failed'
  | 'bridge_unavailable'
  | 'bridge_not_ready'

/**
 * Returns true only when two URLs refer to the exact same document (identical
 * scheme, origin, pathname, and query), ignoring in-app `#hash` changes.
 */
export function isSameBridgeDocumentUrl(
  beforeUrl: string | undefined,
  afterUrl: string | undefined
): boolean {
  if (!beforeUrl || !afterUrl) return false
  try {
    const before = new URL(beforeUrl)
    const after = new URL(afterUrl)
    before.hash = ''
    after.hash = ''
    return before.href === after.href
  } catch {
    return false
  }
}

export function validateBridgeSenderFrame(
  event: BridgeAcquireEventLike,
  options: BridgeSenderValidationOptions = {}
): { ok: true; origin: string } | { ok: false; reason: string } {
  const frame = event.senderFrame
  if (!frame) {
    return { ok: false, reason: 'missing_sender_frame' }
  }
  if (frame.parent !== null) {
    return { ok: false, reason: 'subframe_forbidden' }
  }
  if (event.sender.mainFrame && frame !== event.sender.mainFrame) {
    return { ok: false, reason: 'non_main_frame_forbidden' }
  }
  if (event.sender.isDestroyed()) {
    return { ok: false, reason: 'sender_destroyed' }
  }
  if (options.isRegisteredSender && !options.isRegisteredSender(event.sender)) {
    return { ok: false, reason: 'unregistered_sender' }
  }

  let parsed: URL
  try {
    parsed = new URL(frame.url)
  } catch {
    return { ok: false, reason: 'invalid_sender_url' }
  }

  if (options.allowedOrigins && options.allowedOrigins.size > 0) {
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'app:') {
      if (!options.allowedOrigins.has(parsed.origin)) {
        return { ok: false, reason: 'origin_not_allowlisted' }
      }
      return { ok: true, origin: parsed.origin }
    }
  }

  if (parsed.protocol === 'file:') {
    const trusted = isTrustedProductRendererUrl(frame.url, {
      mainDirectory: options.mainDirectory ?? __dirname,
      platform: options.platform ?? process.platform,
      devRendererUrl: options.devRendererUrl
    })
    if (!trusted) {
      return { ok: false, reason: 'untrusted_file_renderer' }
    }
    return { ok: true, origin: parsed.origin }
  }

  if (options.devRendererUrl) {
    const trusted = isTrustedProductRendererUrl(frame.url, {
      mainDirectory: options.mainDirectory ?? __dirname,
      platform: options.platform ?? process.platform,
      devRendererUrl: options.devRendererUrl
    })
    if (trusted) {
      return { ok: true, origin: parsed.origin }
    }
  }

  return { ok: false, reason: 'origin_not_allowlisted' }
}

export type CrashDecision =
  | { action: 'restart'; delayMs: number; crashCount: number }
  | { action: 'cooldown'; delayMs: number; reason: string; crashCount: number }
  | { action: 'stop'; reason: string; fatal: boolean; crashCount: number }

export class BridgeCrashTracker {
  private readonly timestamps: number[] = []
  private readonly windowMs: number
  private readonly maxCrashes: number
  private readonly backoffMs: readonly number[]
  private readonly cooldownMs: number
  private readonly now: () => number
  private tripped = false

  constructor(options?: {
    windowMs?: number
    maxCrashes?: number
    backoffMs?: readonly number[]
    cooldownMs?: number
    now?: () => number
  }) {
    this.windowMs = options?.windowMs ?? BRIDGE_CRASH_WINDOW_MS
    this.maxCrashes = options?.maxCrashes ?? BRIDGE_MAX_CRASHES_IN_WINDOW
    this.backoffMs = options?.backoffMs ?? BRIDGE_RESTART_BACKOFF_MS
    this.cooldownMs = options?.cooldownMs ?? BRIDGE_COOLDOWN_RETRY_MS
    this.now = options?.now ?? (() => Date.now())
  }

  get isTripped(): boolean {
    return this.tripped
  }

  recordCrash(reason: string): CrashDecision {
    const current = this.now()
    while (this.timestamps.length > 0 && current - this.timestamps[0]! > this.windowMs) {
      this.timestamps.shift()
    }
    this.timestamps.push(current)
    const crashCount = this.timestamps.length

    if (FATAL_BRIDGE_CODES.has(reason) || FATAL_GONE_REASONS.has(reason)) {
      this.tripped = true
      return { action: 'stop', reason, fatal: true, crashCount }
    }

    if (COOLDOWN_BRIDGE_CODES.has(reason)) {
      this.tripped = true
      return { action: 'cooldown', delayMs: this.cooldownMs, reason, crashCount }
    }

    if (crashCount >= this.maxCrashes) {
      this.tripped = true
      return { action: 'cooldown', delayMs: this.cooldownMs, reason, crashCount }
    }

    const delayMs = this.backoffMs[Math.min(crashCount - 1, this.backoffMs.length - 1)] ?? 3000
    return { action: 'restart', delayMs, crashCount }
  }

  reset(): void {
    this.timestamps.length = 0
    this.tripped = false
  }
}

export interface BridgeRecoveryEvent {
  reason: string
  fatal: boolean
  crashCount: number
  detail?: string
}

export interface BridgeChannelPair {
  port1: MessagePortMain
  port2: MessagePortMain
}

export interface AppServerBridgeConfig {
  endpoint: string
  uiToken: string
  accountEpoch: number
  workspaceEpoch: number
  clientInstanceId?: string
  daemonRunFilePath?: string
  fallbackTerminalSocketPath?: string
  localAgentEnabled?: boolean
}

export interface AppServerBridgeManagerOptions {
  bridgeEntryPath?: string
  dataDir?: string
  channel?: string
  readyTimeoutMs?: number
  shutdownGraceMs?: number
  zombieProbeDelayMs?: number
  baseEnv?: Record<string, string | undefined>
  resolveConfig: () => Promise<AppServerBridgeConfig> | AppServerBridgeConfig
  resolveWindowScope?: (
    sender: BridgeSenderLike
  ) => AppServerWindowScope | Promise<AppServerWindowScope>
  senderValidation?: BridgeSenderValidationOptions
  forkUtilityProcess?: (spec: UtilityProcessForkSpec) => ManagedUtilityChild
  createMessageChannel?: () => BridgeChannelPair
  subscribeChildProcessGone?: (listener: (details: ChildProcessGoneDetails) => void) => () => void
  probePid?: (pid: number) => void
  killPid?: (pid: number, signal: NodeJS.Signals) => void
  getLog?: () => DesktopLog
  now?: () => number
  onReady?: (info: { connectionEpoch: number; assignedConnectionId: string }) => void
  onRecoveryRequired?: (event: BridgeRecoveryEvent) => void
  onBridgeRestarted?: () => void
}

interface ActiveChildInstance {
  readonly instanceId: number
  readonly serviceName: string
  readonly child: ManagedUtilityChild
  pid: number | undefined
  goneDetails?: ChildProcessGoneDetails
  crashHandled: boolean
  fatalReported: boolean
}

interface RegisteredWindowRecord {
  windowId: number
  portLeaseId: string
  connection?: { readonly instanceId: number; readonly id: string }
  sender: BridgeSenderLike
  scope: AppServerWindowScope
  hooksAttached: boolean
  detachListeners?: () => void
  reconnectTimer: ReturnType<typeof setTimeout> | null
  reconnectAttempts: number
}

function sameWorkspaceIds(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function terminateUtilityChild(child: ManagedUtilityChild): void {
  if (typeof child.terminate === 'function') {
    child.terminate()
    return
  }
  const killFn = child.kill
  if (typeof killFn === 'function') {
    Reflect.apply(killFn, child, [])
  }
}

function defaultForkUtilityProcess(spec: UtilityProcessForkSpec): ManagedUtilityChild {
  const child = utilityProcess.fork(spec.modulePath, spec.args, {
    env: spec.env,
    serviceName: spec.serviceName,
    stdio: spec.stdio,
    allowLoadingUnsignedLibraries: spec.allowLoadingUnsignedLibraries
  })
  return {
    get pid() {
      return child.pid
    },
    get stdout() {
      return child.stdout
    },
    get stderr() {
      return child.stderr
    },
    postMessage: (msg, transfer) => child.postMessage(msg, transfer),
    on: ((event: string, listener: (...args: never[]) => void) =>
      (child as unknown as { on(e: string, l: (...a: never[]) => void): unknown }).on(
        event,
        listener
      )) as ManagedUtilityChild['on'],
    once: ((event: string, listener: (...args: never[]) => void) =>
      (child as unknown as { once(e: string, l: (...a: never[]) => void): unknown }).once(
        event,
        listener
      )) as ManagedUtilityChild['once'],
    terminate: () => Reflect.apply(child.kill, child, [])
  }
}

/**
 * Manages the Electron `utilityProcess` (`app-server-bridge`) lifecycle:
 * sanitized environment, two-stage readiness barrier, dual crash/OOM
 * detection, 5-minute sliding-window circuit breaker, zombie probe, and
 * one-time `MessagePortMain` brokering with zero Main-thread data traffic.
 */
export class AppServerBridgeManager {
  private readonly bridgeEntryPath: string
  private readonly dataDir?: string
  private readonly channel?: string
  private readonly readyTimeoutMs: number
  private readonly shutdownGraceMs: number
  private readonly zombieProbeDelayMs: number
  private readonly baseEnv?: Record<string, string | undefined>
  private readonly resolveConfig: () => Promise<AppServerBridgeConfig> | AppServerBridgeConfig
  private readonly resolveWindowScope?: (
    sender: BridgeSenderLike
  ) => AppServerWindowScope | Promise<AppServerWindowScope>
  private readonly senderValidation: BridgeSenderValidationOptions
  private readonly forkUtilityProcess: (spec: UtilityProcessForkSpec) => ManagedUtilityChild
  private readonly createMessageChannel: () => BridgeChannelPair
  private readonly subscribeChildProcessGone: (
    listener: (details: ChildProcessGoneDetails) => void
  ) => () => void
  private readonly probePid: (pid: number) => void
  private readonly killPid: (pid: number, signal: NodeJS.Signals) => void
  private readonly getLog: () => DesktopLog
  private readonly crashTracker: BridgeCrashTracker
  private readonly onReady?: (info: {
    connectionEpoch: number
    assignedConnectionId: string
  }) => void
  private readonly onRecoveryRequired?: (event: BridgeRecoveryEvent) => void
  private readonly onBridgeRestarted?: () => void

  private nextInstanceId = 1
  private activeInstance: ActiveChildInstance | null = null
  private instancesByServiceName = new Map<string, ActiveChildInstance>()
  private ipcReady = false
  private bridgeReady = false
  private readyWaiters: Array<{
    resolve: () => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }> = []
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempts = 0
  private hasEverBeenReady = false
  private zombieTimers = new Set<ReturnType<typeof setTimeout>>()
  private unsubscribeGone: (() => void) | null = null
  private shuttingDown = false
  private disposed = false
  private currentAccountEpoch = 0
  private currentWorkspaceEpoch = 0
  private dataPlaneEnabled: boolean | undefined = undefined
  private readonly activeWindows = new Map<number, RegisteredWindowRecord>()

  constructor(options: AppServerBridgeManagerOptions) {
    this.bridgeEntryPath =
      options.bridgeEntryPath ?? fileURLToPath(new URL('./app-server-bridge.js', import.meta.url))
    this.dataDir = options.dataDir
    this.channel = options.channel
    this.readyTimeoutMs = options.readyTimeoutMs ?? BRIDGE_READY_TIMEOUT_MS
    this.shutdownGraceMs = options.shutdownGraceMs ?? BRIDGE_SHUTDOWN_GRACE_MS
    this.zombieProbeDelayMs = options.zombieProbeDelayMs ?? BRIDGE_ZOMBIE_PROBE_DELAY_MS
    this.baseEnv = options.baseEnv
    this.resolveConfig = options.resolveConfig
    this.resolveWindowScope = options.resolveWindowScope
    this.senderValidation = options.senderValidation ?? {
      isRegisteredSender: (sender) => {
        for (const win of productWindows) {
          if (!win.isDestroyed() && (win.webContents as unknown) === sender) {
            return true
          }
        }
        return false
      }
    }
    this.forkUtilityProcess = options.forkUtilityProcess ?? defaultForkUtilityProcess
    this.createMessageChannel = options.createMessageChannel ?? (() => new MessageChannelMain())
    this.subscribeChildProcessGone =
      options.subscribeChildProcessGone ??
      ((listener) => {
        const handler = (_event: Electron.Event, details: Electron.Details): void => {
          listener(details as ChildProcessGoneDetails)
        }
        app.on('child-process-gone', handler)
        return () => app.removeListener('child-process-gone', handler)
      })
    this.probePid = options.probePid ?? ((pid) => nodeProcessLive.kill(pid, 0))
    this.killPid = options.killPid ?? ((pid, signal) => nodeProcessLive.kill(pid, signal))
    this.getLog = options.getLog ?? getDesktopLog
    this.crashTracker = new BridgeCrashTracker({ now: options.now })
    this.onReady = options.onReady
    this.onRecoveryRequired = options.onRecoveryRequired
    this.onBridgeRestarted = options.onBridgeRestarted
  }

  get serviceName(): string | null {
    return this.activeInstance?.serviceName ?? null
  }

  get isReady(): boolean {
    return this.bridgeReady
  }

  /** The server issued this ID in the utility process handshake, never via a renderer message. */
  windowConnectionId(sender: Pick<BridgeSenderLike, 'id' | 'isDestroyed'>): string | undefined {
    const record = this.activeWindows.get(sender.id)
    if (
      !this.bridgeReady ||
      this.disposed ||
      this.shuttingDown ||
      !record?.connection ||
      record.sender !== sender ||
      sender.isDestroyed() ||
      record.scope.accountEpoch !== this.currentAccountEpoch ||
      record.scope.workspaceEpoch !== this.currentWorkspaceEpoch ||
      record.connection.instanceId !== this.activeInstance?.instanceId
    )
      return undefined
    return record.connection.id
  }

  get isCircuitBreakerTripped(): boolean {
    return this.crashTracker.isTripped
  }

  async start(): Promise<void> {
    if (this.disposed) {
      throw new Error('AppServerBridgeManager has been shut down')
    }
    this.shuttingDown = false
    if (!this.unsubscribeGone) {
      this.unsubscribeGone = this.subscribeChildProcessGone((details) => {
        this.handleChildProcessGone(details)
      })
    }
    if (!this.activeInstance) {
      this.spawnBridgeInstance(false)
    }
    await this.waitUntilReady()
  }

  /**
   * Resets the crash circuit breaker and spawns a fresh `app-server-bridge`
   * utility process on explicit user recovery.
   */
  async retryRecovery(): Promise<void> {
    if (this.disposed || this.shuttingDown) {
      throw new Error('AppServerBridgeManager has been shut down')
    }
    if (this.bridgeReady && this.activeInstance) {
      this.crashTracker.reset()
      return
    }
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    const stale = this.activeInstance
    if (stale) {
      stale.crashHandled = true
      this.activeInstance = null
      this.ipcReady = false
      this.bridgeReady = false
      try {
        terminateUtilityChild(stale.child)
      } catch {}
    }
    this.crashTracker.reset()
    if (!this.unsubscribeGone) {
      this.unsubscribeGone = this.subscribeChildProcessGone((details) => {
        this.handleChildProcessGone(details)
      })
    }
    this.spawnBridgeInstance(true)
    await this.waitUntilReady()
  }

  async reconfigure(): Promise<void> {
    if (this.disposed || this.shuttingDown) {
      throw new Error('AppServerBridgeManager has been shut down')
    }
    if (!this.activeInstance || !this.ipcReady) {
      await this.retryRecovery()
      return
    }
    const instance = this.activeInstance
    this.bridgeReady = false
    await this.configureBridgeInstanceAsync(instance)
    await this.waitUntilReady()
  }

  async waitUntilReady(timeoutMs = this.readyTimeoutMs): Promise<void> {
    if (this.bridgeReady && this.activeInstance) {
      return
    }
    if (this.disposed || this.shuttingDown) {
      throw new Error('AppServerBridgeManager is shutting down')
    }
    if (this.crashTracker.isTripped) {
      throw new Error('AppServerBridgeManager circuit breaker is open')
    }
    if (!this.activeInstance && !this.restartTimer) {
      if (!this.unsubscribeGone) {
        this.unsubscribeGone = this.subscribeChildProcessGone((details) => {
          this.handleChildProcessGone(details)
        })
      }
      this.spawnBridgeInstance(false)
    }
    return new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => {
        const idx = this.readyWaiters.findIndex((w) => w.timer === timer)
        if (idx >= 0) this.readyWaiters.splice(idx, 1)
        rejectReady(new Error(`app-server-bridge readiness timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.readyWaiters.push({ resolve: resolveReady, reject: rejectReady, timer })
    })
  }

  /**
   * Notifies a validated, un-navigated renderer that a pending port acquire
   * was rejected without transferring any MessagePort, so the renderer can
   * immediately re-acquire with the latest scope instead of waiting 15s.
   */
  notifyAcquireRejected(
    event: BridgeAcquireEventLike,
    nonce: unknown,
    reason: BridgeAcquireRejectionReason,
    expectedDocumentUrl?: string
  ): void {
    if (typeof nonce !== 'string' || nonce.length === 0 || nonce.length > 128) {
      return
    }
    if (!validateBridgeSenderFrame(event, this.senderValidation).ok) {
      return
    }
    if (
      expectedDocumentUrl !== undefined &&
      !isSameBridgeDocumentUrl(expectedDocumentUrl, event.senderFrame?.url)
    ) {
      return
    }
    try {
      event.sender.postMessage(APP_SERVER_BRIDGE_PORT_CHANNEL, { nonce, ok: false, reason }, [])
    } catch {}
  }

  async acquireWindowPort(
    event: BridgeAcquireEventLike,
    nonce: unknown,
    scope: AppServerWindowScope,
    resolveLatestScope?: () => Promise<AppServerWindowScope> | AppServerWindowScope
  ): Promise<{ ok: true; windowId: number } | { ok: false; reason: string }> {
    const validation = validateBridgeSenderFrame(event, this.senderValidation)
    if (!validation.ok) {
      return { ok: false, reason: validation.reason }
    }
    if (typeof nonce !== 'string' || nonce.length === 0 || nonce.length > 128) {
      return { ok: false, reason: 'invalid_nonce' }
    }

    const initialUrl = event.senderFrame?.url
    const initialScope: AppServerWindowScope = {
      accountId: scope.accountId,
      workspaceIds: [...scope.workspaceIds],
      accountEpoch: scope.accountEpoch,
      workspaceEpoch: scope.workspaceEpoch
    }

    try {
      await this.waitUntilReady()
    } catch (err) {
      const rejectionReason: BridgeAcquireRejectionReason =
        this.shuttingDown || this.disposed ? 'bridge_unavailable' : 'bridge_not_ready'
      this.notifyAcquireRejected(event, nonce, rejectionReason, initialUrl)
      return { ok: false, reason: err instanceof Error ? err.message : String(err) }
    }

    const instance = this.activeInstance
    if (!instance || this.shuttingDown || this.disposed) {
      this.notifyAcquireRejected(event, nonce, 'bridge_unavailable', initialUrl)
      return { ok: false, reason: 'bridge_unavailable' }
    }

    const postWaitValidation = validateBridgeSenderFrame(event, this.senderValidation)
    if (!postWaitValidation.ok) {
      return { ok: false, reason: postWaitValidation.reason }
    }
    if (!isSameBridgeDocumentUrl(initialUrl, event.senderFrame?.url)) {
      return { ok: false, reason: 'sender_navigated_while_waiting' }
    }

    let currentScope = initialScope
    if (resolveLatestScope) {
      try {
        const latest = await resolveLatestScope()
        if (
          latest.accountId !== initialScope.accountId ||
          latest.accountEpoch !== initialScope.accountEpoch ||
          latest.workspaceEpoch !== initialScope.workspaceEpoch ||
          !sameWorkspaceIds(latest.workspaceIds, initialScope.workspaceIds)
        ) {
          this.notifyAcquireRejected(event, nonce, 'scope_changed_while_waiting', initialUrl)
          return { ok: false, reason: 'scope_changed_while_waiting' }
        }
        currentScope = latest
      } catch {
        this.notifyAcquireRejected(event, nonce, 'scope_recheck_failed', initialUrl)
        return { ok: false, reason: 'scope_recheck_failed' }
      }

      if (this.activeInstance !== instance || this.shuttingDown || this.disposed) {
        this.notifyAcquireRejected(event, nonce, 'bridge_unavailable', initialUrl)
        return { ok: false, reason: 'bridge_unavailable' }
      }
      const postScopeValidation = validateBridgeSenderFrame(event, this.senderValidation)
      if (!postScopeValidation.ok) {
        return { ok: false, reason: postScopeValidation.reason }
      }
      if (!isSameBridgeDocumentUrl(initialUrl, event.senderFrame?.url)) {
        return { ok: false, reason: 'sender_navigated_while_waiting' }
      }
    }

    const windowId = event.sender.id
    if (event.sender.isDestroyed()) {
      return { ok: false, reason: 'sender_destroyed' }
    }

    const effectiveScope: AppServerWindowScope = {
      accountId: currentScope.accountId,
      workspaceIds: [...currentScope.workspaceIds],
      accountEpoch: Math.max(currentScope.accountEpoch, this.currentAccountEpoch),
      workspaceEpoch: Math.max(currentScope.workspaceEpoch, this.currentWorkspaceEpoch)
    }

    const portLeaseId = randomUUID()
    const { port1, port2 } = this.createMessageChannel()
    instance.child.postMessage(
      {
        type: 'attach-window',
        windowId,
        portLeaseId,
        scope: effectiveScope
      },
      [port2]
    )

    if (event.sender.isDestroyed()) {
      try {
        port1.close()
      } catch {}
      instance.child.postMessage({
        type: 'detach-window',
        windowId,
        portLeaseId,
        reason: 'sender_destroyed_race'
      })
      return { ok: false, reason: 'sender_destroyed' }
    }

    try {
      event.sender.postMessage(APP_SERVER_BRIDGE_PORT_CHANNEL, nonce, [port1])
    } catch {
      try {
        port1.close()
      } catch {}
      instance.child.postMessage({
        type: 'detach-window',
        windowId,
        portLeaseId,
        reason: 'post_message_failed'
      })
      return { ok: false, reason: 'post_message_failed' }
    }

    this.registerWindowLifecycle(windowId, portLeaseId, event.sender, effectiveScope)
    return { ok: true, windowId }
  }

  /** Re-issues a fresh MessagePort pair to a single live window (e.g. after per-window disconnect). */
  async reissueWindowPort(
    windowId: number,
    resolveScopeForSender?: (
      sender: BridgeSenderLike
    ) => AppServerWindowScope | Promise<AppServerWindowScope>
  ): Promise<boolean> {
    const instance = this.activeInstance
    if (!instance || !this.bridgeReady || this.shuttingDown || this.disposed) {
      return false
    }
    const record = this.activeWindows.get(windowId)
    if (!record) return false
    if (record.reconnectTimer !== null) {
      clearTimeout(record.reconnectTimer)
      record.reconnectTimer = null
    }
    if (record.sender.isDestroyed()) {
      record.detachListeners?.()
      this.activeWindows.delete(windowId)
      return false
    }
    let nextScope: AppServerWindowScope
    if (resolveScopeForSender) {
      try {
        const resolved = await resolveScopeForSender(record.sender)
        nextScope = {
          accountId: resolved.accountId,
          workspaceIds: [...resolved.workspaceIds],
          accountEpoch: Math.max(resolved.accountEpoch, this.currentAccountEpoch),
          workspaceEpoch: Math.max(resolved.workspaceEpoch, this.currentWorkspaceEpoch)
        }
      } catch {
        return false
      }
    } else {
      nextScope = {
        accountId: record.scope.accountId,
        workspaceIds: [...record.scope.workspaceIds],
        accountEpoch: Math.max(record.scope.accountEpoch, this.currentAccountEpoch),
        workspaceEpoch: Math.max(record.scope.workspaceEpoch, this.currentWorkspaceEpoch)
      }
    }
    if (
      this.activeInstance !== instance ||
      !this.bridgeReady ||
      this.shuttingDown ||
      this.disposed ||
      this.activeWindows.get(windowId) !== record
    ) {
      return false
    }
    const portLeaseId = randomUUID()
    const reissueNonce = randomUUID()
    const { port1, port2 } = this.createMessageChannel()
    instance.child.postMessage(
      {
        type: 'attach-window',
        windowId,
        portLeaseId,
        scope: nextScope
      },
      [port2]
    )
    if (record.sender.isDestroyed()) {
      try {
        port1.close()
      } catch {}
      instance.child.postMessage({
        type: 'detach-window',
        windowId,
        portLeaseId,
        reason: 'sender_destroyed_race'
      })
      record.detachListeners?.()
      this.activeWindows.delete(windowId)
      return false
    }
    try {
      record.sender.postMessage(APP_SERVER_BRIDGE_REISSUE_CHANNEL, reissueNonce, [port1])
      record.portLeaseId = portLeaseId
      delete record.connection
      record.scope = nextScope
      return true
    } catch {
      try {
        port1.close()
      } catch {}
      instance.child.postMessage({
        type: 'detach-window',
        windowId,
        portLeaseId,
        reason: 'reissue_post_message_failed'
      })
      return false
    }
  }

  /** Re-issues fresh connection-epoch MessagePort pairs to live windows after bridge reconnect. */
  async reissueActiveWindowPorts(
    resolveScopeForSender?: (
      sender: BridgeSenderLike
    ) => AppServerWindowScope | Promise<AppServerWindowScope>
  ): Promise<number> {
    const instance = this.activeInstance
    if (!instance || !this.bridgeReady || this.shuttingDown || this.disposed) {
      return 0
    }
    let reissued = 0
    for (const windowId of [...this.activeWindows.keys()]) {
      if (
        this.activeInstance !== instance ||
        !this.bridgeReady ||
        this.shuttingDown ||
        this.disposed
      ) {
        break
      }
      if (await this.reissueWindowPort(windowId, resolveScopeForSender)) {
        reissued += 1
      }
    }
    return reissued
  }

  updateAccessFence(
    accountEpoch: number,
    workspaceEpoch: number,
    reason?: string,
    workspaceId?: string
  ): void {
    if (accountEpoch < this.currentAccountEpoch || workspaceEpoch < this.currentWorkspaceEpoch) {
      return
    }
    const scopedWorkspaceId =
      typeof workspaceId === 'string' && workspaceId.trim().length > 0
        ? workspaceId.trim()
        : undefined
    this.currentAccountEpoch = accountEpoch
    this.currentWorkspaceEpoch = workspaceEpoch
    for (const record of this.activeWindows.values()) {
      record.scope = {
        ...record.scope,
        accountEpoch,
        workspaceEpoch
      }
    }
    this.activeInstance?.child.postMessage({
      type: 'bridge:access-fence',
      accountEpoch,
      workspaceEpoch,
      ...(reason ? { reason } : {}),
      ...(scopedWorkspaceId ? { workspaceId: scopedWorkspaceId } : {})
    })
  }

  setDataPlaneEnabled(enabled: boolean): void {
    this.dataPlaneEnabled = enabled
    this.activeInstance?.child.postMessage({
      type: 'bridge:data-plane-control',
      enabled
    })
  }

  wakeDataPlane(): void {
    this.activeInstance?.child.postMessage({
      type: 'bridge:data-plane-control',
      wake: true
    })
  }

  detachWindow(windowId: number, reason = 'window_detached'): void {
    const existing = this.activeWindows.get(windowId)
    if (existing?.reconnectTimer) {
      clearTimeout(existing.reconnectTimer)
      existing.reconnectTimer = null
    }
    existing?.detachListeners?.()
    this.activeWindows.delete(windowId)
    this.activeInstance?.child.postMessage({
      type: 'detach-window',
      windowId,
      ...(existing ? { portLeaseId: existing.portLeaseId } : {}),
      reason
    })
  }

  createShutdownResource(): { name: string; close: () => Promise<void> } {
    return {
      name: 'app-server-bridge',
      close: () => this.shutdown()
    }
  }

  async shutdown(graceMs = this.shutdownGraceMs): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.shuttingDown = true
    this.bridgeReady = false
    this.ipcReady = false

    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    for (const record of this.activeWindows.values()) {
      if (record.reconnectTimer !== null) {
        clearTimeout(record.reconnectTimer)
        record.reconnectTimer = null
      }
      record.detachListeners?.()
    }
    this.activeWindows.clear()
    this.rejectReadyWaiters(new Error('AppServerBridgeManager shutting down'))

    const instance = this.activeInstance
    if (!instance) {
      this.instancesByServiceName.clear()
      this.unsubscribeGone?.()
      this.unsubscribeGone = null
      for (const timer of this.zombieTimers) clearTimeout(timer)
      this.zombieTimers.clear()
      return
    }

    const capturedPid = instance.pid
    let exited = false
    const exitPromise = new Promise<void>((resolveExit) => {
      instance.child.once('exit', () => {
        exited = true
        resolveExit()
      })
    })

    try {
      instance.child.postMessage({ type: 'bridge:shutdown' })
    } catch {}

    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      exitPromise,
      new Promise<void>((resolveTimeout) => {
        timer = setTimeout(resolveTimeout, graceMs)
      })
    ])
    if (timer !== undefined) clearTimeout(timer)

    if (!exited) {
      try {
        terminateUtilityChild(instance.child)
      } catch {}
      let fallbackTimer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        exitPromise,
        new Promise<void>((resolveWait) => {
          fallbackTimer = setTimeout(resolveWait, Math.min(500, graceMs))
        })
      ])
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer)
    }

    if (capturedPid !== undefined && this.zombieProbeDelayMs > 0) {
      this.scheduleZombieProbe(capturedPid)
    }

    this.activeInstance = null
    this.instancesByServiceName.clear()
    this.unsubscribeGone?.()
    this.unsubscribeGone = null
  }

  private registerWindowLifecycle(
    windowId: number,
    portLeaseId: string,
    sender: BridgeSenderLike,
    scope: AppServerWindowScope
  ): void {
    const existing = this.activeWindows.get(windowId)
    if (existing) {
      if (existing.reconnectTimer !== null) {
        clearTimeout(existing.reconnectTimer)
        existing.reconnectTimer = null
      }
      existing.portLeaseId = portLeaseId
      delete existing.connection
      existing.scope = scope
      existing.reconnectAttempts = 0
      return
    }
    const record: RegisteredWindowRecord = {
      windowId,
      portLeaseId,
      sender,
      scope,
      hooksAttached: true,
      reconnectTimer: null,
      reconnectAttempts: 0
    }
    this.activeWindows.set(windowId, record)

    const onNavigate = (): void => teardown('did-navigate')
    const onGone = (): void => teardown('render-process-gone')
    const onDestroyed = (): void => teardown('destroyed')
    const detachListeners = (): void => {
      sender.removeListener?.('did-navigate', onNavigate)
      sender.removeListener?.('render-process-gone', onGone)
      sender.removeListener?.('destroyed', onDestroyed)
    }
    record.detachListeners = detachListeners

    const teardown = (reason: string): void => {
      if (this.activeWindows.get(windowId) === record) {
        if (record.reconnectTimer !== null) {
          clearTimeout(record.reconnectTimer)
          record.reconnectTimer = null
        }
        detachListeners()
        this.activeWindows.delete(windowId)
        this.activeInstance?.child.postMessage({
          type: 'detach-window',
          windowId,
          portLeaseId: record.portLeaseId,
          reason
        })
      }
    }

    sender.on('did-navigate', onNavigate)
    sender.on('render-process-gone', onGone)
    sender.on('destroyed', onDestroyed)
  }

  private async configureBridgeInstanceAsync(instance: ActiveChildInstance): Promise<void> {
    const cfg = await Promise.resolve(this.resolveConfig())
    if (this.activeInstance !== instance || this.shuttingDown || this.disposed) return
    this.currentAccountEpoch = Math.max(this.currentAccountEpoch, cfg.accountEpoch)
    this.currentWorkspaceEpoch = Math.max(this.currentWorkspaceEpoch, cfg.workspaceEpoch)
    const effectiveLocalAgentEnabled =
      this.dataPlaneEnabled !== undefined ? this.dataPlaneEnabled : cfg.localAgentEnabled
    instance.child.postMessage({
      type: 'bridge:configure',
      endpoint: cfg.endpoint,
      uiToken: cfg.uiToken,
      ...(cfg.clientInstanceId ? { clientInstanceId: cfg.clientInstanceId } : {}),
      ...(cfg.daemonRunFilePath ? { daemonRunFilePath: cfg.daemonRunFilePath } : {}),
      ...(cfg.fallbackTerminalSocketPath
        ? { fallbackTerminalSocketPath: cfg.fallbackTerminalSocketPath }
        : {}),
      ...(effectiveLocalAgentEnabled !== undefined
        ? { localAgentEnabled: effectiveLocalAgentEnabled }
        : {}),
      accountEpoch: this.currentAccountEpoch,
      workspaceEpoch: this.currentWorkspaceEpoch
    })
  }

  private configureBridgeInstance(instance: ActiveChildInstance): void {
    void this.configureBridgeInstanceAsync(instance).catch((err) => {
      if (this.activeInstance !== instance || this.shuttingDown || this.disposed) return
      this.getLog().error(
        'app-server-bridge',
        `Failed to resolve config for ${instance.serviceName}: ${err instanceof Error ? err.message : String(err)}`
      )
      this.rejectReadyWaiters(err instanceof Error ? err : new Error(String(err)))
    })
  }

  private scheduleWindowReconnect(
    instance: ActiveChildInstance,
    windowId: number,
    portLeaseId: string
  ): void {
    if (
      this.shuttingDown ||
      this.disposed ||
      this.activeInstance !== instance ||
      !this.bridgeReady
    ) {
      return
    }
    const record = this.activeWindows.get(windowId)
    if (!record || record.portLeaseId !== portLeaseId || record.sender.isDestroyed()) {
      return
    }
    if (record.reconnectTimer !== null) {
      clearTimeout(record.reconnectTimer)
      record.reconnectTimer = null
    }
    const delayMs =
      BRIDGE_RESTART_BACKOFF_MS[
        Math.min(record.reconnectAttempts, BRIDGE_RESTART_BACKOFF_MS.length - 1)
      ] ?? 3000
    record.reconnectAttempts += 1
    record.reconnectTimer = setTimeout(() => {
      record.reconnectTimer = null
      if (
        this.shuttingDown ||
        this.disposed ||
        this.activeInstance !== instance ||
        !this.bridgeReady ||
        this.activeWindows.get(windowId) !== record ||
        record.portLeaseId !== portLeaseId
      ) {
        return
      }
      void this.reissueWindowPort(windowId)
    }, delayMs)
    record.reconnectTimer.unref?.()
  }

  private scheduleSocketReconnect(instance: ActiveChildInstance): void {
    if (this.shuttingDown || this.disposed || this.activeInstance !== instance) return
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
    }
    const delayMs =
      BRIDGE_RESTART_BACKOFF_MS[
        Math.min(this.reconnectAttempts, BRIDGE_RESTART_BACKOFF_MS.length - 1)
      ] ?? 3000
    this.reconnectAttempts += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (
        this.shuttingDown ||
        this.disposed ||
        this.activeInstance !== instance ||
        !this.ipcReady
      ) {
        return
      }
      this.configureBridgeInstance(instance)
    }, delayMs)
    this.reconnectTimer.unref?.()
  }

  private spawnBridgeInstance(isRestart: boolean): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    const instanceId = this.nextInstanceId++
    const serviceName = `lody-app-server-bridge-${instanceId}`
    const env = createSanitizedBridgeEnv({
      baseEnv: this.baseEnv,
      serviceName,
      dataDir: this.dataDir,
      channel: this.channel
    })

    const child = this.forkUtilityProcess({
      modulePath: this.bridgeEntryPath,
      args: [],
      env,
      serviceName,
      stdio: ['ignore', 'pipe', 'pipe'],
      allowLoadingUnsignedLibraries: false
    })

    const instance: ActiveChildInstance = {
      instanceId,
      serviceName,
      child,
      pid: child.pid,
      crashHandled: false,
      fatalReported: false
    }
    this.activeInstance = instance
    this.instancesByServiceName.set(serviceName, instance)
    this.ipcReady = false
    this.bridgeReady = false

    this.pipeStdioStream(child.stdout, 'info', serviceName)
    this.pipeStdioStream(child.stderr, 'warn', serviceName)

    child.on('message', (msg) => {
      if (this.activeInstance !== instance || this.shuttingDown || this.disposed) return
      if (!msg || typeof msg !== 'object') return

      if (msg.type === 'bridge:ipc-ready') {
        if (this.ipcReady) return
        this.ipcReady = true
        instance.pid = child.pid ?? instance.pid
        this.configureBridgeInstance(instance)
        return
      }

      if (msg.type === 'bridge:ready') {
        const shouldNotifyRestarted = isRestart || this.hasEverBeenReady
        this.hasEverBeenReady = true
        if (msg.connectionEpoch > 0) {
          this.reconnectAttempts = 0
        }
        this.bridgeReady = true
        this.resolveReadyWaiters()
        this.onReady?.({
          connectionEpoch: msg.connectionEpoch,
          assignedConnectionId: msg.assignedConnectionId
        })
        if (shouldNotifyRestarted) {
          this.onBridgeRestarted?.()
        }
        return
      }

      if (msg.type === 'bridge:window-ready') {
        if (msg.connectionEpoch > 0) {
          this.reconnectAttempts = 0
        }
        const record = this.activeWindows.get(msg.windowId)
        if (record && record.portLeaseId === msg.portLeaseId) {
          record.reconnectAttempts = 0
          record.connection = { instanceId: instance.instanceId, id: msg.assignedConnectionId }
        }
        return
      }

      if (msg.type === 'bridge:window-disconnected') {
        const record = this.activeWindows.get(msg.windowId)
        if (record && record.portLeaseId === msg.portLeaseId) delete record.connection
        this.getLog().warn(
          'app-server-bridge',
          `Bridge window ${msg.windowId} disconnected (${serviceName}): ${redactDesktopLogText(msg.reason)}`
        )
        this.scheduleWindowReconnect(instance, msg.windowId, msg.portLeaseId)
        return
      }

      if (msg.type === 'bridge:access-fence-applied') {
        if (
          msg.workspaceId &&
          msg.reason !== 'account_signed_out' &&
          Array.isArray(msg.fencedWindowIds)
        ) {
          for (const windowId of msg.fencedWindowIds) {
            void this.reissueWindowPort(windowId, this.resolveWindowScope)
          }
        }
        return
      }

      if (msg.type === 'bridge:disconnected') {
        this.bridgeReady = false
        this.getLog().warn(
          'app-server-bridge',
          `Bridge disconnected (${serviceName}): ${redactDesktopLogText(msg.reason)}`
        )
        this.scheduleSocketReconnect(instance)
        return
      }

      if (msg.type === 'bridge:fatal') {
        instance.fatalReported = true
        this.handleFatalBridgeError(instance, msg.code, msg.message)
      }
    })

    child.on('exit', (code) => {
      const capturedPid = instance.pid ?? child.pid
      if (capturedPid !== undefined) {
        this.scheduleZombieProbe(capturedPid)
      }
      if (this.activeInstance === instance) {
        this.activeInstance = null
        this.ipcReady = false
        this.bridgeReady = false
      }
      const reason = instance.goneDetails?.reason ?? (code === 0 ? 'clean-exit' : 'abnormal-exit')
      if (this.instancesByServiceName.get(instance.serviceName) === instance) {
        this.instancesByServiceName.delete(instance.serviceName)
      }
      if (this.shuttingDown || this.disposed) return
      this.handleUnexpectedTermination(instance, reason, `exitCode=${code}`)
    })
  }

  private pipeStdioStream(
    stream: NodeJS.ReadableStream | null,
    level: 'info' | 'warn',
    serviceName: string
  ): void {
    if (!stream) return
    const decoder = new StringDecoder('utf-8')
    let pending = ''
    const flushLines = (final: boolean): void => {
      const lines = pending.split(/\r?\n/)
      pending = final ? '' : (lines.pop() ?? '')
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        this.getLog()[level](
          'app-server-bridge',
          `[${serviceName}] ${redactDesktopLogText(trimmed)}`
        )
      }
    }
    stream.on('data', (chunk: Buffer | string) => {
      pending += typeof chunk === 'string' ? chunk : decoder.write(chunk)
      flushLines(false)
    })
    stream.on('end', () => {
      pending += decoder.end()
      flushLines(true)
    })
  }

  private handleChildProcessGone(details: ChildProcessGoneDetails): void {
    if (details.type !== 'Utility') return
    const targetName = details.serviceName ?? details.name
    if (!targetName) return
    const instance = this.instancesByServiceName.get(targetName)
    if (!instance) return
    instance.goneDetails = details
    if (this.shuttingDown || this.disposed) {
      if (this.instancesByServiceName.get(targetName) === instance) {
        this.instancesByServiceName.delete(targetName)
      }
      return
    }
    if (FATAL_GONE_REASONS.has(details.reason)) {
      this.handleUnexpectedTermination(instance, details.reason, `exitCode=${details.exitCode}`)
      if (this.instancesByServiceName.get(targetName) === instance) {
        this.instancesByServiceName.delete(targetName)
      }
    }
  }

  private handleFatalBridgeError(
    instance: ActiveChildInstance,
    code: string,
    message: string
  ): void {
    if (instance.crashHandled) return
    instance.crashHandled = true
    this.bridgeReady = false
    this.ipcReady = false
    const decision = this.crashTracker.recordCrash(code)
    this.getLog().error(
      'app-server-bridge',
      `Fatal bridge error (${instance.serviceName}) code=${code}: ${redactDesktopLogText(message)}`
    )
    this.rejectReadyWaiters(new Error(`app-server-bridge fatal error (${code}): ${message}`))
    if (decision.action === 'stop') {
      this.onRecoveryRequired?.({
        reason: decision.reason,
        fatal: decision.fatal,
        crashCount: decision.crashCount,
        detail: message
      })
    } else if (decision.action === 'cooldown') {
      this.onRecoveryRequired?.({
        reason: decision.reason,
        fatal: false,
        crashCount: decision.crashCount,
        detail: message
      })
      if (this.restartTimer !== null) {
        clearTimeout(this.restartTimer)
      }
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null
        if (this.shuttingDown || this.disposed) return
        this.crashTracker.reset()
        this.spawnBridgeInstance(true)
      }, decision.delayMs)
      this.restartTimer.unref?.()
    }
    if (this.activeInstance === instance) {
      terminateUtilityChild(instance.child)
    }
  }

  private handleUnexpectedTermination(
    instance: ActiveChildInstance,
    reason: string,
    detail: string
  ): void {
    if (instance.crashHandled) return
    instance.crashHandled = true
    if (reason === 'clean-exit') return

    const decision = this.crashTracker.recordCrash(reason)
    this.getLog().error(
      'app-server-bridge',
      `Bridge terminated (${instance.serviceName}) reason=${reason} ${detail} action=${decision.action} crashes=${decision.crashCount}`
    )

    if (decision.action === 'stop') {
      this.rejectReadyWaiters(
        new Error(`app-server-bridge stopped after ${decision.crashCount} crashes (${reason})`)
      )
      this.onRecoveryRequired?.({
        reason: decision.reason,
        fatal: decision.fatal,
        crashCount: decision.crashCount,
        detail
      })
      return
    }

    if (decision.action === 'cooldown') {
      this.rejectReadyWaiters(
        new Error(`app-server-bridge cooling down after ${decision.crashCount} crashes (${reason})`)
      )
      this.onRecoveryRequired?.({
        reason: decision.reason,
        fatal: false,
        crashCount: decision.crashCount,
        detail
      })
    }

    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
    }
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.shuttingDown || this.disposed) return
      if (decision.action === 'cooldown') {
        this.crashTracker.reset()
      }
      this.spawnBridgeInstance(true)
    }, decision.delayMs)
    this.restartTimer.unref?.()
  }

  private scheduleZombieProbe(pid: number): void {
    const timer = setTimeout(() => {
      this.zombieTimers.delete(timer)
      try {
        this.probePid(pid)
        this.getLog().warn(
          'app-server-bridge',
          `Detected wedged utility process pid=${pid} after exit; sending SIGKILL`
        )
        try {
          this.killPid(pid, 'SIGKILL')
        } catch {}
      } catch (err) {
        const errno = (err as NodeJS.ErrnoException)?.code
        if (errno && errno !== 'ESRCH') {
          this.getLog().warn('app-server-bridge', `Zombie probe pid=${pid} failed: ${errno}`)
        }
      }
    }, this.zombieProbeDelayMs)
    timer.unref?.()
    this.zombieTimers.add(timer)
  }

  private resolveReadyWaiters(): void {
    const waiters = this.readyWaiters.splice(0, this.readyWaiters.length)
    for (const waiter of waiters) {
      clearTimeout(waiter.timer)
      waiter.resolve()
    }
  }

  private rejectReadyWaiters(error: Error): void {
    const waiters = this.readyWaiters.splice(0, this.readyWaiters.length)
    for (const waiter of waiters) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }
}

export function registerBridgePortBroker(
  manager: AppServerBridgeManager,
  resolveScope: (event: IpcMainEvent) => AppServerWindowScope | Promise<AppServerWindowScope>
): () => void {
  const handler = (event: IpcMainEvent, nonce: unknown): void => {
    const acquireEvent: BridgeAcquireEventLike = {
      sender: event.sender as unknown as BridgeSenderLike,
      senderFrame: event.senderFrame as unknown as BridgeSenderFrameLike | null
    }
    const initialUrl = acquireEvent.senderFrame?.url
    let scopePromise: Promise<AppServerWindowScope>
    try {
      scopePromise = Promise.resolve(resolveScope(event))
    } catch (error) {
      scopePromise = Promise.reject(error)
    }
    void scopePromise
      .then((scope) =>
        manager.acquireWindowPort(acquireEvent, nonce, scope, () => resolveScope(event))
      )
      .catch(() => {
        manager.notifyAcquireRejected(acquireEvent, nonce, 'scope_recheck_failed', initialUrl)
      })
  }
  ipcMain.on(APP_SERVER_BRIDGE_ACQUIRE_CHANNEL, handler)
  return () => {
    ipcMain.removeListener(APP_SERVER_BRIDGE_ACQUIRE_CHANNEL, handler)
  }
}
