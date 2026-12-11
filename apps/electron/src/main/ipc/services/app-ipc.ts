import {
  writeUsageSharing,
  desktopUsageChoice,
  isEnvUsageSharingDisabled
} from '@lody/shared/node/usage-sharing'
import { ProductWindowIpcService } from '../product-window-ipc-service'
import { assertProductWindowSender } from '../assert-sender'
import {
  isAppResourceLink,
  parseSessionLink,
  INSTALLATION_LINK_SCHEMES
} from '@lody/shared/session-link'
import { desktopInstallationProfile, mainPlatformKind } from '../../platform'
import { getDesktopCallbackProtocol } from '../../desktop-channel'
import { isDefaultLodyProtocolClient, setDefaultLodyProtocolClient } from '../../protocol-client'
import { parseAppIconName } from '../../services/app-icon-core'
import { productWindows } from '../../window-state'
import { parseWindowTarget, openSessionWindow, type WindowTarget } from '../../session-windows'
import { isValidTodayWorkspace, parseTodayWindowTarget } from '../../today-window-target'
import {
  isTodayWindow,
  openTodayWindow,
  prepareTodayCompanion,
  revealTodayWindow,
  setActiveTodayWorkspace,
  updateTodayCompanion
} from '../../today-windows'
import { prepareDetachedPanelWindow, updateDetachedPanelWindow } from '../../detached-panel-windows'
import { windowShortcuts } from '../../window-shortcuts'
import { openLinkInMainWindow } from '../../window'
import { access } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { app, BrowserWindow, nativeTheme, shell, systemPreferences } from 'electron'
import { getIpcContext, IpcMethod } from 'electron-ipc-decorator'
import {
  DetachedPanelWindowActionSchema,
  DetachedPanelWindowOptionsSchema,
  GLOBAL_SHORTCUT_DEFAULTS,
  IPC_PUSH_CHANNELS,
  PathLauncherRequestSchema,
  PathLauncherProbeSchema,
  type DetachedPanelWindowAction,
  type DetachedPanelWindowOptions,
  type NativeThemeSource,
  type RendererFatalErrorReport,
  type SetGlobalShortcutInput,
  type WindowBadgeInput
} from '@lody/shared/electron-ipc'
import { getIpcServiceDeps } from '../ipc-service-deps'
import { parseDevbarControlInput } from '../../services/devbar/control'
import { getDevbarConfig, getDevbarMetrics, setDevbarControl } from '../../services/devbar/service'
import {
  prepareWindow,
  cancelPreparedWindow,
  getWindowWarmupMetrics,
  isWindowWarmupEnabled,
  setWindowWarmupEnabled
} from '../../window-warm-service'
import { setMenuLanguage } from '../../menu'
import { resolveOpenableLocalPath } from '../../services/local-file-open-policy'
import { localFileActionError } from '../../services/local-file-action-error'
import {
  approvePathLauncher,
  resolvePathLauncher,
  hasPathLauncher,
  launchLocalPath
} from '../../services/local-path-launcher-service'
import { takePendingRendererLocalClear } from '../../services/local-reset-service'
import {
  clearDesktopLocalResetRequest,
  writeDesktopLocalResetRequest
} from '@lody/shared/node/desktop-local-reset'
import { quitAndRelaunch, type RelaunchQuitOutcome } from '../../relaunch-intent'
import { parseWindowBadge } from '../../services/window-badge-service'
import {
  findWindow,
  markRendererMounted,
  persistRendererFatalError,
  requestRendererReload
} from '../../renderer-recovery'
import {
  applyResolvedWindowTheme,
  isNativeWindowThemeSource,
  resolveNativeWindowTheme
} from '../../window-theme'
import { writeStartupThemeSource } from '../../theme-settings'
import {
  collectDesktopNativeDiagnostics,
  nativeEngineSwitchView,
  setNativeEngineSetting
} from '../../native-engine-switch'
import {
  appServerCutoverSwitchView,
  setAppServerCloudKillSwitch,
  setAppServerCutoverSetting,
  type AppServerCloudKillSwitchState,
  type AppServerCutoverModuleMap
} from '../../app-server-cutover-switch'
import { formatUnknownError, normalizeExternalHttpUrl } from '../../utils'
import {
  applyAutoLaunchSettings,
  getAutoLaunchEnabled,
  getHideWindowOnAutoLaunchEnabled,
  setHideWindowOnAutoLaunchEnabled
} from '../../auto-launch-settings'

const autoLaunchSupported = process.platform === 'darwin' || process.platform === 'win32'

const CUTOVER_MODULE_KEYS = [
  'workspaceMeta',
  'roostSessions',
  'todayBridge',
  'e2eeRuntime'
] as const

function parseCutoverModuleMap(raw: unknown): Partial<AppServerCutoverModuleMap> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!CUTOVER_MODULE_KEYS.includes(key as (typeof CUTOVER_MODULE_KEYS)[number])) {
      return undefined
    }
    if (record[key] !== undefined && typeof record[key] !== 'boolean') {
      return undefined
    }
  }
  return {
    ...(typeof record.workspaceMeta === 'boolean' ? { workspaceMeta: record.workspaceMeta } : {}),
    ...(typeof record.roostSessions === 'boolean' ? { roostSessions: record.roostSessions } : {}),
    ...(typeof record.todayBridge === 'boolean' ? { todayBridge: record.todayBridge } : {}),
    ...(typeof record.e2eeRuntime === 'boolean' ? { e2eeRuntime: record.e2eeRuntime } : {})
  }
}

function parseSetCutoverInput(
  raw: unknown
): { enabled: boolean; modules?: Partial<AppServerCutoverModuleMap> } | null {
  if (typeof raw === 'boolean') return { enabled: raw }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== 'enabled' && key !== 'modules') return null
  }
  if (typeof record.enabled !== 'boolean') return null
  if (record.modules === undefined) return { enabled: record.enabled }
  const modules = parseCutoverModuleMap(record.modules)
  if (!modules) return null
  return { enabled: record.enabled, modules }
}

function parseCloudKillSwitchInput(raw: unknown): AppServerCloudKillSwitchState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('Expected cloud kill-switch object')
  }
  const record = raw as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!['disabled', 'disabledModules', 'reason', 'updatedAt'].includes(key)) {
      throw new TypeError(`Unexpected kill-switch field: ${key}`)
    }
  }
  if (typeof record.disabled !== 'boolean') {
    throw new TypeError('Expected boolean kill-switch disabled flag')
  }
  let disabledModules: Partial<AppServerCutoverModuleMap> | undefined
  if (record.disabledModules !== undefined) {
    disabledModules = parseCutoverModuleMap(record.disabledModules)
    if (!disabledModules) throw new TypeError('Invalid kill-switch disabledModules')
  }
  if (
    record.reason !== undefined &&
    (typeof record.reason !== 'string' || record.reason.length > 500)
  ) {
    throw new TypeError('Invalid kill-switch reason')
  }
  if (
    record.updatedAt !== undefined &&
    (typeof record.updatedAt !== 'number' || !Number.isFinite(record.updatedAt))
  ) {
    throw new TypeError('Invalid kill-switch updatedAt')
  }
  return {
    disabled: record.disabled,
    ...(disabledModules ? { disabledModules } : {}),
    ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
    ...(typeof record.updatedAt === 'number' ? { updatedAt: record.updatedAt } : {})
  }
}

function getAutoLaunchStatus() {
  if (!autoLaunchSupported) {
    return {
      supported: false,
      enabled: false,
      hideWindowOnAutoLaunch: false
    }
  }
  try {
    const enabled = getAutoLaunchEnabled()
    return {
      supported: true,
      enabled,
      hideWindowOnAutoLaunch: getHideWindowOnAutoLaunchEnabled()
    }
  } catch (error) {
    return {
      supported: true,
      enabled: false,
      hideWindowOnAutoLaunch: getHideWindowOnAutoLaunchEnabled(),
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

function isSetGlobalShortcutInput(value: unknown): value is SetGlobalShortcutInput {
  if (!value || typeof value !== 'object') return false
  const candidate = value as { id?: unknown; binding?: unknown }
  if (typeof candidate.id !== 'string') return false
  if (!(candidate.id in GLOBAL_SHORTCUT_DEFAULTS)) return false
  return candidate.binding === null || typeof candidate.binding === 'string'
}

function syncNativeThemeWindows(): void {
  const resolvedTheme = resolveNativeWindowTheme(nativeTheme.shouldUseDarkColors)
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue
    applyResolvedWindowTheme(window, resolvedTheme, process.platform)
    window.webContents.send(IPC_PUSH_CHANNELS.appNativeTheme, resolvedTheme)
  }
}

let osAppearanceWatchInstalled = false

export function installNativeThemeWatch(): void {
  if (osAppearanceWatchInstalled) return
  osAppearanceWatchInstalled = true
  nativeTheme.on('updated', syncNativeThemeWindows)
  if (process.platform === 'darwin') {
    systemPreferences.subscribeNotification('AppleInterfaceThemeChangedNotification', () => {
      setImmediate(syncNativeThemeWindows)
    })
  }
}

function todayWindowSender(): BrowserWindow {
  const { event } = getIpcContext()
  assertProductWindowSender(event)
  const window = BrowserWindow.fromWebContents(event.sender)
  if (!isTodayWindow(window)) throw new Error('Not a Today window')
  return window
}

export class AppIpc extends ProductWindowIpcService {
  static override readonly groupName = 'app'

  @IpcMethod()
  async getDefaultLinkHandler() {
    assertProductWindowSender(getIpcContext().event)
    return { isDefault: isDefaultLodyProtocolClient() }
  }

  @IpcMethod()
  async setDefaultLinkHandler() {
    assertProductWindowSender(getIpcContext().event)
    const requested = setDefaultLodyProtocolClient()
    return { requested, isDefault: isDefaultLodyProtocolClient() }
  }

  @IpcMethod()
  async getLinkInstallations() {
    assertProductWindowSender(getIpcContext().event)
    return INSTALLATION_LINK_SCHEMES.flatMap((scheme) => {
      if (scheme === getDesktopCallbackProtocol(desktopInstallationProfile)) return []
      const name = app.getApplicationNameForProtocol(`${scheme}://session/probe`)
      return name ? [{ scheme, name }] : []
    })
  }

  @IpcMethod()
  async openSessionInInstallation(raw: string, scheme: string) {
    assertProductWindowSender(getIpcContext().event)
    if (
      !INSTALLATION_LINK_SCHEMES.includes(scheme) ||
      typeof raw !== 'string' ||
      !parseSessionLink(raw)?.workspaceId
    ) {
      throw new Error('Invalid installation link')
    }
    const target = new URL(raw)
    target.protocol = `${scheme}:`
    await shell.openExternal(target.href)
  }

  @IpcMethod()
  async getAppIconState() {
    assertProductWindowSender(getIpcContext().event)
    return getIpcServiceDeps().appIconService.getState()
  }

  @IpcMethod()
  async setAppIcon(raw: { name: string }) {
    assertProductWindowSender(getIpcContext().event)
    const name = parseAppIconName(raw?.name)
    return getIpcServiceDeps().appIconService.setIcon(name)
  }

  @IpcMethod()
  async openWindow(raw: WindowTarget) {
    const { event } = getIpcContext()
    assertProductWindowSender(event)
    openSessionWindow(parseWindowTarget(raw))
  }

  @IpcMethod()
  async openTodayWindow(raw: { workspace: string; member?: string; date?: string }) {
    assertProductWindowSender(getIpcContext().event)
    openTodayWindow(parseTodayWindowTarget(raw))
  }

  @IpcMethod()
  async prepareTodayCompanion(raw: { workspace: string; member?: string; date?: string }) {
    return prepareTodayCompanion(this.getSenderWindow(), parseTodayWindowTarget(raw))
  }

  @IpcMethod()
  async updateTodayCompanion(
    name: string,
    action:
      | { type: 'show' }
      | { type: 'pin'; pinned: boolean }
      | { type: 'target'; target: { workspace: string; member?: string; date?: string } }
  ) {
    const owner = this.getSenderWindow()
    if (typeof name !== 'string' || !action) throw new Error('Invalid Today companion action')
    if (action.type === 'show') return updateTodayCompanion(owner, name, action)
    if (action.type === 'pin' && typeof action.pinned === 'boolean') {
      return updateTodayCompanion(owner, name, action)
    }
    if (action.type === 'target') {
      return updateTodayCompanion(owner, name, {
        type: 'target',
        target: parseTodayWindowTarget(action.target)
      })
    }
    throw new Error('Invalid Today companion action')
  }

  @IpcMethod()
  async prepareDetachedPanelWindow(raw: DetachedPanelWindowOptions) {
    return prepareDetachedPanelWindow(
      this.getSenderWindow(),
      DetachedPanelWindowOptionsSchema.parse(raw)
    )
  }

  @IpcMethod()
  async updateDetachedPanelWindow(name: string, rawAction: DetachedPanelWindowAction) {
    const owner = this.getSenderWindow()
    if (typeof name !== 'string' || !name) {
      throw new Error('Invalid detached panel action')
    }
    return updateDetachedPanelWindow(owner, name, DetachedPanelWindowActionSchema.parse(rawAction))
  }

  /** Enables or disables docked preview shortcut passthrough for the calling window. */
  @IpcMethod()
  async setPreviewShortcutPassthrough(enabled: boolean): Promise<void> {
    if (typeof enabled !== 'boolean') {
      throw new Error('Invalid preview shortcut passthrough value')
    }
    windowShortcuts.setDockedRendererFocus(this.getSenderWindow(), enabled)
  }

  /** Syncs the active workspace slug so the global Today toggle shortcut knows which workspace to open. */
  @IpcMethod()
  async setActiveTodayWorkspace(workspace: string | null) {
    assertProductWindowSender(getIpcContext().event)
    const normalized = workspace ?? null
    if (normalized !== null && !isValidTodayWorkspace(normalized)) {
      throw new Error('Invalid Today workspace')
    }
    setActiveTodayWorkspace(normalized)
  }

  /** The Today window's pin: keep it above every other window. */
  @IpcMethod()
  async setTodayWindowAlwaysOnTop(enabled: boolean): Promise<boolean> {
    const window = todayWindowSender()
    if (typeof enabled !== 'boolean') throw new Error('Invalid always-on-top value')
    window.setAlwaysOnTop(enabled)
    return window.isAlwaysOnTop()
  }

  @IpcMethod()
  async getTodayWindowAlwaysOnTop(): Promise<boolean> {
    return todayWindowSender().isAlwaysOnTop()
  }

  /** The Today window committed its bound day: a reopening window shows now. */
  @IpcMethod()
  async revealTodayWindow(bindingId: number): Promise<void> {
    revealTodayWindow(todayWindowSender(), bindingId)
  }

  /** A conversation opened from the Today window shows in the primary window. */
  @IpcMethod()
  async openSessionInMainWindow(raw: string) {
    todayWindowSender()
    if (typeof raw !== 'string' || !parseSessionLink(raw)?.workspaceId)
      throw new Error('Invalid session link')
    openLinkInMainWindow(raw)
  }

  @IpcMethod()
  async prepareWindow(raw: WindowTarget, requestId: string): Promise<void> {
    const { event } = getIpcContext()
    assertProductWindowSender(event)
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(requestId))
      throw new Error('Invalid preparation request')
    const source = BrowserWindow.fromWebContents(event.sender)
    if (source) prepareWindow(source, parseWindowTarget(raw), requestId)
  }

  @IpcMethod()
  async cancelPreparedWindow(requestId: string): Promise<void> {
    const { event } = getIpcContext()
    assertProductWindowSender(event)
    if (typeof requestId !== 'string' || requestId.length > 64)
      throw new Error('Invalid preparation request')
    cancelPreparedWindow(event.sender.id, requestId)
  }

  @IpcMethod()
  async prepareCacheClear() {
    const { event } = getIpcContext()
    assertProductWindowSender(event)
    for (const window of productWindows) {
      if (window.webContents !== event.sender) window.destroy()
    }
  }

  /**
   * Arms the same one-shot reset `lody app reset-cache` writes, then quits and
   * relaunches, so the reset runs in a fresh process before any window loads (a
   * renderer reload keeps a storage backend that already failed). Quit goes
   * through the normal barrier: renderers may answer Stay, and the embedded CLI
   * must confirm exit. When the app stays running, the request is withdrawn so it
   * cannot fire at some later launch, and `cancelled` lets the caller recover.
   */
  @IpcMethod()
  async relaunchIntoLocalReset(mode: unknown): Promise<RelaunchQuitOutcome> {
    const { event } = getIpcContext()
    assertProductWindowSender(event)
    if (mode !== 'cache' && mode !== 'hard') throw new Error('Invalid local reset mode')
    await writeDesktopLocalResetRequest({ mode, platform: mainPlatformKind })
    const outcome = await quitAndRelaunch()
    if (outcome === 'cancelled') {
      await clearDesktopLocalResetRequest({ platform: mainPlatformKind }).catch(
        (error: unknown) => {
          console.error('[Electron] Could not withdraw a cancelled local reset', error)
        }
      )
    }
    return outcome
  }

  /**
   * Reports a cache clear armed from the CLI (`lody app reset-cache`) to the
   * booting renderer, which owns the precise clear. One-shot: a later reload of
   * the same window must not repeat it.
   */
  @IpcMethod()
  async consumePendingLocalClear() {
    const { event } = getIpcContext()
    assertProductWindowSender(event)
    return takePendingRendererLocalClear()
  }

  @IpcMethod()
  async getDevbarConfig() {
    return getDevbarConfig()
  }

  @IpcMethod()
  async setDevbarControl(raw: unknown) {
    const { event } = getIpcContext()
    assertProductWindowSender(event)
    const window = BrowserWindow.fromWebContents(event.sender)
    const mainWindow = getIpcServiceDeps().getMainWindow()
    if (!window || window !== mainWindow) {
      return { ok: false as const, error: 'main_window_required' as const }
    }

    let input
    try {
      input = parseDevbarControlInput(raw)
    } catch {
      return { ok: false as const, error: 'invalid_input' as const }
    }

    const result = await setDevbarControl(input)
    const reload = (enabled: boolean): void => {
      setImmediate(() => {
        if (window.isDestroyed()) return
        void getIpcServiceDeps()
          .reloadMainWindowForDevbar(window, enabled)
          .catch((error) => {
            console.error('[Devbar] Failed to switch renderer entry', error)
          })
      })
    }
    if (!result.ok) {
      // A failed capability restart has already closed the previous Hub. Leave
      // the dedicated renderer too, instead of showing a disconnected Devbar.
      if (window.webContents.getURL().includes('/devbar.html')) reload(false)
      return { ok: false as const, error: 'start_failed' as const, config: result.config }
    }
    reload(input.enabled)
    return { ok: true as const, config: result.config }
  }

  @IpcMethod()
  async getWindowWarmup() {
    return { enabled: isWindowWarmupEnabled() }
  }

  @IpcMethod()
  async setWindowWarmup(raw: unknown) {
    const { event } = getIpcContext()
    assertProductWindowSender(event)
    if (typeof raw !== 'boolean') {
      return { ok: false as const, error: 'invalid_input' as const }
    }
    // The spare pool never changes the renderer entry, so toggling it must not
    // reload the window the way setDevbarControl does.
    setWindowWarmupEnabled(raw)
    return { ok: true as const, enabled: isWindowWarmupEnabled() }
  }

  @IpcMethod()
  async getDevbarMetrics() {
    const snapshot = getDevbarMetrics()
    if (!snapshot) return null
    return { ...snapshot, warmPool: getWindowWarmupMetrics(app.getAppMetrics()) }
  }

  @IpcMethod()
  async getFullscreen() {
    const { event } = getIpcContext()
    return BrowserWindow.fromWebContents(event.sender)?.isFullScreen() ?? false
  }

  @IpcMethod()
  async isOnboardingCompleted() {
    const state = await import('../../onboarding-state')
    return state.isOnboardingCompleted()
  }

  @IpcMethod()
  async completeOnboarding() {
    const { event } = getIpcContext()
    const { getMainWindow, completeOnboarding } = getIpcServiceDeps()
    const mainWindow = getMainWindow()
    if (
      !mainWindow ||
      mainWindow.isDestroyed() ||
      event.sender !== mainWindow.webContents ||
      event.senderFrame !== event.sender.mainFrame
    ) {
      return { ok: false as const, error: 'untrusted_sender' as const }
    }
    try {
      completeOnboarding(mainWindow)
      return { ok: true as const }
    } catch (error) {
      return {
        ok: false as const,
        error: 'completion_failed' as const,
        message: formatUnknownError(error)
      }
    }
  }

  @IpcMethod()
  async restartOnboarding() {
    const { event } = getIpcContext()
    const { getMainWindow, restartOnboarding } = getIpcServiceDeps()
    const mainWindow = getMainWindow()
    if (
      !mainWindow ||
      mainWindow.isDestroyed() ||
      event.sender !== mainWindow.webContents ||
      event.senderFrame !== event.sender.mainFrame
    ) {
      return { ok: false as const, error: 'untrusted_sender' as const }
    }
    try {
      restartOnboarding(mainWindow)
      return { ok: true as const }
    } catch (error) {
      return {
        ok: false as const,
        error: 'restart_failed' as const,
        message: formatUnknownError(error)
      }
    }
  }

  @IpcMethod()
  async getAutoLaunchStatus() {
    return getAutoLaunchStatus()
  }

  @IpcMethod()
  async setAutoLaunchEnabled(enabledRaw: boolean) {
    if (typeof enabledRaw !== 'boolean') {
      const status = getAutoLaunchStatus()
      return {
        ok: false,
        supported: status.supported,
        enabled: status.enabled,
        hideWindowOnAutoLaunch: status.hideWindowOnAutoLaunch,
        error: 'invalid_enabled_flag'
      }
    }
    if (!autoLaunchSupported) {
      return {
        ok: false,
        supported: false,
        enabled: false,
        hideWindowOnAutoLaunch: false,
        error: 'unsupported_platform'
      }
    }
    try {
      applyAutoLaunchSettings(enabledRaw)
      const status = getAutoLaunchStatus()
      return {
        ok: true,
        supported: status.supported,
        enabled: status.enabled,
        hideWindowOnAutoLaunch: status.hideWindowOnAutoLaunch
      }
    } catch (error) {
      const status = getAutoLaunchStatus()
      return {
        ok: false,
        supported: status.supported,
        enabled: status.enabled,
        hideWindowOnAutoLaunch: status.hideWindowOnAutoLaunch,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  @IpcMethod()
  async setAutoLaunchHideWindow(enabledRaw: boolean) {
    if (typeof enabledRaw !== 'boolean') {
      const status = getAutoLaunchStatus()
      return {
        ok: false,
        supported: status.supported,
        enabled: status.enabled,
        hideWindowOnAutoLaunch: status.hideWindowOnAutoLaunch,
        error: 'invalid_enabled_flag'
      }
    }
    if (!autoLaunchSupported) {
      return {
        ok: false,
        supported: false,
        enabled: false,
        hideWindowOnAutoLaunch: false,
        error: 'unsupported_platform'
      }
    }

    const previous = getHideWindowOnAutoLaunchEnabled()
    try {
      setHideWindowOnAutoLaunchEnabled(enabledRaw)
      const status = getAutoLaunchStatus()
      return {
        ok: true,
        supported: status.supported,
        enabled: status.enabled,
        hideWindowOnAutoLaunch: status.hideWindowOnAutoLaunch
      }
    } catch (error) {
      try {
        setHideWindowOnAutoLaunchEnabled(previous)
      } catch {
        // Preserve the original failure for the renderer.
      }
      const status = getAutoLaunchStatus()
      return {
        ok: false,
        supported: status.supported,
        enabled: status.enabled,
        hideWindowOnAutoLaunch: status.hideWindowOnAutoLaunch,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  @IpcMethod()
  async getGlobalShortcuts() {
    return getIpcServiceDeps().globalShortcutsService.list()
  }

  @IpcMethod()
  async setGlobalShortcut(input: SetGlobalShortcutInput) {
    if (!isSetGlobalShortcutInput(input)) {
      return { ok: false as const, error: 'invalid' as const }
    }
    return getIpcServiceDeps().globalShortcutsService.setBinding(input)
  }

  @IpcMethod()
  async setGlobalShortcutsSuspended(suspended: boolean) {
    getIpcServiceDeps().globalShortcutsService.setSuspended(suspended === true)
  }

  @IpcMethod()
  async setWindowBadge(badgeRaw: WindowBadgeInput) {
    const badge = parseWindowBadge(badgeRaw)
    if (!badge) {
      return { ok: false as const, error: 'invalid_badge' }
    }
    const { event } = getIpcContext()
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) {
      return { ok: false as const, error: 'unknown_window' }
    }
    getIpcServiceDeps().windowBadgeService.setBadge(win.id, badge)
    return { ok: true as const }
  }

  @IpcMethod()
  async openExternalUrl(urlRaw: string) {
    if (typeof urlRaw === 'string' && isAppResourceLink(urlRaw)) {
      const { event } = getIpcContext()
      assertProductWindowSender(event)
      event.sender.send('app.deepLink', urlRaw)
      return { opened: true, url: urlRaw }
    }
    const externalUrl = normalizeExternalHttpUrl(urlRaw)
    if (!externalUrl) {
      return { opened: false, error: 'invalid_url' }
    }
    try {
      await shell.openExternal(externalUrl)
      return { opened: true, url: externalUrl }
    } catch (error) {
      return { opened: false, url: externalUrl, error: formatUnknownError(error) }
    }
  }

  @IpcMethod()
  async revealLocalPath(pathRaw: unknown) {
    if (typeof pathRaw !== 'string') {
      return { revealed: false as const, error: 'invalid_path' }
    }
    const targetPath = pathRaw.trim()
    if (!targetPath || !isAbsolute(targetPath)) {
      return { revealed: false as const, error: 'invalid_path' }
    }
    try {
      await access(targetPath)
    } catch (error) {
      return { revealed: false as const, error: localFileActionError(error) }
    }
    shell.showItemInFolder(targetPath)
    return { revealed: true as const }
  }

  // Hands a workspace file to the OS default handler — the same thing a
  // double-click in Finder/Explorer does. Limit this to known documents and
  // ordinary folders; unsupported types can still use `revealLocalPath`.
  @IpcMethod()
  async openLocalPath(pathRaw: unknown) {
    if (typeof pathRaw !== 'string') {
      return { opened: false as const, error: 'invalid_path' }
    }
    const targetPath = pathRaw.trim()
    if (!targetPath || !isAbsolute(targetPath)) {
      return { opened: false as const, error: 'invalid_path' }
    }
    let openPath: string | null
    try {
      openPath = await resolveOpenableLocalPath(targetPath)
      if (!openPath) return { opened: false as const, error: 'unsupported_file_type' }
    } catch (error) {
      return { opened: false as const, error: localFileActionError(error) }
    }
    // `shell.openPath` resolves to '' on success and to the failure message
    // otherwise; it never rejects.
    const failure = await shell.openPath(openPath)
    if (failure) {
      return { opened: false as const, error: failure }
    }
    return { opened: true as const }
  }

  @IpcMethod()
  async launchLocalPath(payload: unknown) {
    const parsed = PathLauncherRequestSchema.safeParse(payload)
    if (!parsed.success) {
      return { launched: false as const, error: 'invalid_payload' }
    }
    const input = resolvePathLauncher(parsed.data)
    return input
      ? await launchLocalPath(input)
      : { launched: false as const, error: 'unknown_launcher' }
  }

  @IpcMethod()
  async approvePathLauncher(payload: unknown) {
    const owner = BrowserWindow.fromWebContents(getIpcContext().event.sender)!
    return approvePathLauncher(payload, owner)
  }

  @IpcMethod()
  async probePathLaunchers(payload: unknown) {
    const parsed = PathLauncherProbeSchema.safeParse(payload)
    if (!parsed.success) {
      return { availableIds: [] }
    }
    const availability = await Promise.all(
      parsed.data.launchers.map(async (request) => {
        const input = resolvePathLauncher(request)
        return {
          launcherId: request.launcherId,
          available: input ? await hasPathLauncher(input) : false
        }
      })
    )
    return {
      availableIds: availability
        .filter(({ available }) => available)
        .map(({ launcherId }) => launcherId)
    }
  }

  @IpcMethod()
  async setUsageSharingEnabled(enabled: boolean) {
    if (typeof enabled !== 'boolean') throw new TypeError('Expected a boolean')
    if (enabled && isEnvUsageSharingDisabled()) return
    writeUsageSharing(enabled)
  }

  @IpcMethod()
  async getUsageSharingEnabled() {
    return desktopUsageChoice()
  }

  @IpcMethod()
  async isUsageSharingDisabledByEnv() {
    return isEnvUsageSharingDisabled()
  }

  @IpcMethod()
  async setPreventSleepEnabled(enabledRaw: boolean) {
    const { cliService } = getIpcServiceDeps()
    if (typeof enabledRaw !== 'boolean') {
      return { ok: false, enabled: cliService.getPreventSleepEnabled() }
    }
    cliService.setPreventSleepEnabled(enabledRaw)
    return { ok: true, enabled: enabledRaw }
  }

  @IpcMethod()
  async getPreventSleepEnabled() {
    return { enabled: getIpcServiceDeps().cliService.getPreventSleepEnabled() }
  }

  @IpcMethod()
  async getNativeEngineSwitch() {
    return nativeEngineSwitchView()
  }

  /** Stores the choice; it applies after Lody restarts. */
  @IpcMethod()
  async setNativeEngineEnabled(enabledRaw: boolean) {
    if (typeof enabledRaw !== 'boolean') return nativeEngineSwitchView()
    return setNativeEngineSetting(enabledRaw)
  }

  /** Counts-only native engine diagnostics for an encrypted workspace's bug report. */
  @IpcMethod()
  async collectNativeDiagnostics(workspaceId: unknown) {
    assertProductWindowSender(getIpcContext().event)
    if (typeof workspaceId !== 'string' || !workspaceId) throw new Error('Invalid workspace')
    return collectDesktopNativeDiagnostics(workspaceId)
  }

  /** Applies a changed native engine switch through the normal quit barrier. */
  @IpcMethod()
  async relaunchForNativeEngine(): Promise<RelaunchQuitOutcome> {
    assertProductWindowSender(getIpcContext().event)
    return quitAndRelaunch()
  }

  @IpcMethod()
  async getAppServerCutoverSwitch() {
    return appServerCutoverSwitchView()
  }

  /** Stores the D4-A cutover preference on Nightly/Canary; applies on restart. */
  @IpcMethod()
  async setAppServerCutoverEnabled(input: unknown) {
    assertProductWindowSender(getIpcContext().event)
    const parsed = parseSetCutoverInput(input)
    if (!parsed) return appServerCutoverSwitchView()
    return setAppServerCutoverSetting(parsed.enabled, parsed.modules)
  }

  /** Applies an emergency Cloud Kill-Switch fallback for `lody-app-server`. */
  @IpcMethod()
  async syncAppServerCloudKillSwitch(input: unknown) {
    assertProductWindowSender(getIpcContext().event)
    return setAppServerCloudKillSwitch(parseCloudKillSwitchInput(input))
  }

  @IpcMethod()
  async getAppServerBridgeStatus() {
    const { appServerRuntime } = getIpcServiceDeps()
    if (appServerRuntime) {
      return appServerRuntime.getStatus()
    }
    const view = appServerCutoverSwitchView()
    return {
      cutoverEnabled: view.enabled,
      active: false,
      bridgeReady: false,
      hostControlActive: false,
      accountEpoch: 0,
      workspaceEpoch: 0,
      source: view.source,
      modules: view.modules
    }
  }

  @IpcMethod()
  async relaunchForAppServerCutover(): Promise<RelaunchQuitOutcome> {
    assertProductWindowSender(getIpcContext().event)
    return quitAndRelaunch()
  }

  @IpcMethod()
  async setLanguage(locale: string) {
    if (typeof locale === 'string') {
      setMenuLanguage(locale)
    }
  }

  @IpcMethod()
  async setNativeTheme(source: NativeThemeSource) {
    if (isNativeWindowThemeSource(source)) {
      nativeTheme.themeSource = source
      syncNativeThemeWindows()
    }
  }

  /**
   * Records the theme the next launch should open in.
   *
   * Deliberately separate from `setNativeTheme`, which also follows a preview
   * (hovering a theme in Settings) so the native chrome tracks what the user is
   * looking at. Only a committed choice belongs on disk.
   */
  @IpcMethod()
  async setStartupThemeSource(source: NativeThemeSource) {
    if (isNativeWindowThemeSource(source)) {
      writeStartupThemeSource(source)
    }
  }

  @IpcMethod()
  async notifyRendererMounted() {
    const { event } = getIpcContext()
    const window = findWindow(event.sender)
    if (window) markRendererMounted(window)
  }

  @IpcMethod()
  async reportRendererFatalError(payloadRaw: RendererFatalErrorReport) {
    if (!payloadRaw || typeof payloadRaw !== 'object') return
    const payload = payloadRaw as Record<string, unknown>
    void persistRendererFatalError({
      scope: typeof payload.scope === 'string' ? payload.scope : 'unknown',
      message: typeof payload.message === 'string' ? payload.message : '(no message)',
      details: typeof payload.details === 'string' ? payload.details : '',
      copied: payload.copied === true
    })
  }

  @IpcMethod()
  async requestRendererReload() {
    const { event } = getIpcContext()
    const window = findWindow(event.sender)
    if (window) requestRendererReload(window)
  }
}
