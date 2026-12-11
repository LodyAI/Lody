import type { IpcMainEvent } from 'electron'
import type { AppServerWindowScope } from '../../shared/app-server-wire'
import {
  initAppServerCutoverSwitch,
  onAppServerCloudKillSwitch,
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
  type DaemonStopResult
} from './app-server-host-control'
import { onNativeBridgeEpochEvent } from './native-encrypted-workspaces'

export interface AppServerBridgeStatus {
  readonly cutoverEnabled: boolean
  readonly active: boolean
  readonly bridgeReady: boolean
  readonly hostControlActive: boolean
  readonly accountEpoch: number
  readonly workspaceEpoch: number
  readonly source: AppServerCutoverSwitch['source']
  readonly modules: AppServerCutoverSwitch['modules']
}

export interface BridgeManagerLike {
  readonly isReady: boolean
  start(): Promise<void>
  updateAccessFence(accountEpoch: number, workspaceEpoch: number, reason?: string): void
  shutdown(graceMs?: number): Promise<void>
  createShutdownResource(): { name: string; close: () => Promise<void> }
}

export interface HostControlLike {
  readonly agentSubsystem: {
    setEnabled(
      enabled: boolean,
      options?: DaemonStartParams & DaemonStopParams
    ): Promise<DaemonStatusResult | DaemonStopResult>
    status(): Promise<DaemonStatusResult>
  }
  mintUiToken(params?: { windowLabel?: string; ttlMs?: number }): Promise<{ uiToken: string }>
  close(reason?: string): void
}

export interface AuthIdentitySource {
  getCachedSessionIdentity(): { userId: string | null; generation: number }
  subscribeCachedSessionIdentity?(listener: () => void): () => void
}

export interface AppServerRuntimeOptions {
  readonly getCutoverSwitch?: () => AppServerCutoverSwitch
  readonly discoverEndpoint?: () => AppServerDesktopDiscoveryResult
  readonly authService?: AuthIdentitySource
  readonly isLocalPlatform?: () => boolean
  readonly readLocalAccountScope?: () => Promise<{ accountId: string; workspaceIds: string[] }>
  readonly createBridgeManager?: (options: AppServerBridgeManagerOptions) => BridgeManagerLike
  readonly createHostControl?: (options: AppServerHostControlOptions) => HostControlLike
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
  readonly subscribeKillSwitch?: (listener: () => void) => () => void
  readonly devRendererUrl?: string
  readonly onRecoveryRequired?: (event: BridgeRecoveryEvent) => void
  readonly logWarn?: (message: string, detail?: unknown) => void
  readonly logInfo?: (message: string, detail?: unknown) => void
}

export class AppServerRuntime {
  private readonly getCutoverSwitch: () => AppServerCutoverSwitch
  private readonly discoverEndpoint: () => AppServerDesktopDiscoveryResult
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
  private readonly subscribeKillSwitch: (listener: () => void) => () => void
  private readonly devRendererUrl?: string
  private readonly onRecoveryRequired?: (event: BridgeRecoveryEvent) => void
  private readonly logWarn: (message: string, detail?: unknown) => void
  private readonly logInfo: (message: string, detail?: unknown) => void

  private manager: BridgeManagerLike | null = null
  private hostControl: HostControlLike | null = null
  private unregisterBroker: (() => void) | null = null
  private unsubscribers: Array<() => void> = []
  private accountEpoch = 1
  private workspaceEpoch = 1
  private active = false
  private started = false
  private killed = false

  constructor(options: AppServerRuntimeOptions = {}) {
    this.getCutoverSwitch = options.getCutoverSwitch ?? (() => initAppServerCutoverSwitch())
    this.discoverEndpoint = options.discoverEndpoint ?? (() => discoverAppServerForDesktop())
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
    this.registerPortBroker =
      options.registerPortBroker ??
      ((mgr, resolveScope) => registerBridgePortBroker(mgr as AppServerBridgeManager, resolveScope))
    this.subscribeNativeEpoch = options.subscribeNativeEpoch ?? onNativeBridgeEpochEvent
    this.subscribeKillSwitch =
      options.subscribeKillSwitch ??
      ((listener) =>
        onAppServerCloudKillSwitch((state) => {
          if (state.disabled) listener()
        }))
    this.devRendererUrl = options.devRendererUrl ?? process.env['ELECTRON_RENDERER_URL']
    this.onRecoveryRequired = options.onRecoveryRequired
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
    return Boolean(this.active && this.hostControl && !this.killed)
  }

  getStatus(): AppServerBridgeStatus {
    const cutover = this.getCutoverSwitch()
    return {
      cutoverEnabled: cutover.enabled && !this.killed,
      active: this.active,
      bridgeReady: this.isBridgeReady,
      hostControlActive: this.isHostControlActive,
      accountEpoch: this.accountEpoch,
      workspaceEpoch: this.workspaceEpoch,
      source: this.killed ? 'cloud_kill_switch' : cutover.source,
      modules: this.killed
        ? {
            workspaceMeta: false,
            roostSessions: false,
            todayBridge: false,
            e2eeRuntime: false
          }
        : cutover.modules
    }
  }

  /**
   * Starts `AppServerHostControl` and `AppServerBridgeManager` only when the
   * D4-A cutover switch is enabled AND an `app-server` endpoint is available.
   * When disabled (default Stable), performs zero work and spawns zero processes.
   */
  async start(): Promise<boolean> {
    if (this.started) return this.active
    const cutover = this.getCutoverSwitch()
    if (!cutover.enabled || this.killed) {
      return false
    }

    const discovery = this.discoverEndpoint()
    if (discovery.status !== 'ready') {
      if (discovery.status !== 'absent') {
        this.logWarn('[app-server-runtime] endpoint unavailable', {
          status: discovery.status,
          reason: discovery.reason
        })
      }
      return false
    }

    if (!discovery.hostSecret && !discovery.uiToken) {
      this.logWarn('[app-server-runtime] missing hostSecret/uiToken; bridge remains inactive')
      return false
    }

    this.started = true
    const hostControl = discovery.hostSecret
      ? this.createHostControl({
          endpoint: discovery.ipcPath,
          hostSecret: discovery.hostSecret,
          onPreempted: (notice) => {
            this.logWarn('[app-server-runtime] DesktopHost preempted', notice)
            this.bumpAccessFence('account', `host_preempted:${notice.reason}`)
          }
        })
      : null
    this.hostControl = hostControl

    const resolveConfig = async (): Promise<AppServerBridgeConfig> => {
      let uiToken = discovery.uiToken
      if (hostControl) {
        const minted = await hostControl.mintUiToken({ windowLabel: 'app-server-bridge' })
        uiToken = minted.uiToken
      }
      if (!uiToken) {
        throw new Error('app_server_ui_token_unavailable')
      }
      return {
        endpoint: discovery.ipcPath,
        uiToken,
        accountEpoch: this.accountEpoch,
        workspaceEpoch: this.workspaceEpoch
      }
    }

    const manager = this.createBridgeManager({
      dataDir: discovery.dataDir,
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
        this.logInfo('[app-server-runtime] utility bridge ready', info)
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
    return await this.hostControl.agentSubsystem.setEnabled(enabled, options)
  }

  createShutdownResource(): { name: string; close: () => Promise<void> } {
    return {
      name: 'app-server-bridge',
      close: () => this.shutdown('app_quit')
    }
  }

  async shutdown(reason = 'runtime_shutdown'): Promise<void> {
    const wasActive =
      this.active || this.started || this.manager !== null || this.hostControl !== null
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

    if (!wasActive) return

    const manager = this.manager
    this.manager = null
    const hostControl = this.hostControl
    this.hostControl = null

    if (manager) {
      try {
        await manager.shutdown()
      } catch (err) {
        this.logWarn('[app-server-runtime] bridge shutdown error', err)
      }
    }

    if (hostControl) {
      try {
        hostControl.close(reason)
      } catch {}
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
        const reason = next.userId === null ? 'account_signed_out' : 'account_switched'
        lastIdentity = next
        this.bumpAccessFence('account', reason)
      })
      this.unsubscribers.push(unsubAuth)
    }

    const unsubNative = this.subscribeNativeEpoch((event) => {
      this.bumpAccessFence(event.kind, event.reason)
    })
    this.unsubscribers.push(unsubNative)

    const unsubKill = this.subscribeKillSwitch(() => {
      this.killed = true
      this.bumpAccessFence('account', 'cloud_kill_switch')
      void this.shutdown('cloud_kill_switch')
    })
    this.unsubscribers.push(unsubKill)
  }
}
