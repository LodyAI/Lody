import { onProductWindowMessage } from './ipc/product-window-ipc-service'
import { closeDesktopE2eeAccount, resumeDesktopE2eeAccount } from './services/e2ee-account-runtime'
import { makeApplicationRuntime } from '@lody/shared/node/application-runtime'
import {
  LoginShellCacheLive,
  loginShellEnvLayer,
  recoverLoginShellCacheShutdown
} from '@lody/shared/node/login-shell-env'
import { squashProcessFailure } from '@lody/shared/node/process'
import { Layer } from 'effect'
import { bindUserShellEnvCacheLegacy, warmupUserShellEnvCacheLegacy } from './services/shell-env'
import { handleWindowContentReady } from './window-target'
import { installPowerStateBroadcast } from './power-state-broadcast'
import { installLocalFileResourceProtocol } from './services/local-file-resource-protocol'
import { app, BrowserWindow, dialog, safeStorage, session } from 'electron'
import { installSelfhostSession, type Selfhost } from './e2e-selfhost'
import { electronApp, is } from '@electron-toolkit/utils'
import dns from 'node:dns'
import { writeHeapSnapshot } from 'node:v8'
import icon from '../../resources/icon.png?asset'
import macIcon from '../../build/icon-mac.padded.png?asset'
import aquaIcon from '../../resources/app-icons/aqua.png?asset'
import trayIcon from '../../build/icon-win-transparent.png?asset'
import { createElectronAppIconService } from './services/app-icon-service'
import { handleDeepLink, initializeAuthDeepLinks } from './deep-link'
import {
  attachSelftestAuthCallbackStdin,
  isSelftestAuthCallbackStdinEnabled,
  redactNextCloudLoginState
} from './services/desktop-login'
import type { DesktopLaunchEvent } from './services/desktop-launch-buffer'
import { registerLodyProtocolClient } from './protocol-client'
import { getDesktopCallbackProtocol } from './desktop-channel'
import { disposeIpcServices, registerIpcServices } from './ipc/register-services'
import { initAppServerCutoverSwitch } from './app-server-cutover-switch'
import { initNativeEngineSwitch } from './native-engine-switch'
import {
  focusMainWindow,
  openMainWindow,
  openOrFocusMainWindow,
  reloadMainWindowForDevbar,
  setMainWindowOnboardingReloadTarget,
  setMainWindowProductReloadTarget
} from './window'
import { resolveProcessMainWindowRuntimePolicy } from './window-runtime-policy'
import {
  getMainWindow,
  getPreferredConversationWindow,
  isAppQuitting,
  productWindows,
  setAppQuitting,
  setWindowsTrayAvailable
} from './window-state'
import { CliService, resolveUserProcessEnv } from './services/cli-service'
import { createElectronStorageGuard } from './services/storage-guard-electron'
import { observeCliStorageWriteFailures } from './services/storage-guard-cli'
import type { DesktopExecutionHost } from './services/desktop-execution-host'
import {
  createDesktopQuitBarrier,
  drainMainProcessQuitResources,
  finishUnconfirmedDesktopQuit,
  recordUnconfirmedDesktopQuit,
  reportPreviousUnconfirmedDesktopQuit,
  waitForQuitRecovery
} from './services/desktop-shutdown'
import { cancelRequestedRelaunch, relaunchIfRequested } from './relaunch-intent'
import { applyPendingDesktopLocalReset } from './services/local-reset-service'
import { TerminalRelay } from './services/terminal-relay'
import { LoroDataPlaneRelay } from './services/loro-data-plane-relay'
import { AppServerRuntime } from './services/app-server-runtime'
import { NotificationService } from './services/notification-service'
import { AuthService } from './services/auth-service'
import { authClient, offlineAuthIdentity } from './auth'
import { AppUpdaterService } from './services/app-updater-service'
import { shouldConstructUpdaterEnabled } from './services/app-updater-sparkle-policy'
import { startDevbarDevframeService, stopDevbarDevframeService } from './services/devbar/service'
import { GlobalShortcutsService } from './services/global-shortcuts-service'
import { toggleTodayWindow } from './today-windows'
import { WindowsTrayService } from './services/windows-tray-service'
import {
  WindowBadgeService,
  bindWindowBadgeToBrowserWindows
} from './services/window-badge-service'
import { setupApplicationMenu, translateAppText } from './menu'
import { requestRendererReload } from './renderer-recovery'
import { editableHistoryStore, parseEditableHistorySnapshot } from './editable-history-state'
import { windowShortcuts } from './window-shortcuts'
import { closeProductWindowsForQuit } from './renderer-unload'
import {
  flushElectronMainErrorReporting,
  installElectronMainErrorReporting,
  setErrorReportingSignedIn
} from './posthog-error-reporting'
import { IPC_PUSH_CHANNELS, IPC_SEND_CHANNELS } from '@lody/shared/electron-ipc'
import { BrowserCookieImportService } from './services/browser-cookie-import-service'
import { PublicBrowserService } from './services/public-browser-service'
import { desktopInstallationProfile, isLocalPlatform } from './platform'
import { mainPlatformKind } from './platform'
import { getLodyDataDir } from '@lody/shared/node/installation-profile'
import { NEXT_TEST_CHANNEL, NEXT_TEST_IDENTITY } from '../../next-test-identity.mjs'
import { getLocalDaemonRunFilePath, readLocalDaemonRunFile } from '@lody/shared/node/local-ipc'
import {
  getLocalTerminalSocketPath,
  resolveLocalTerminalSocketPath
} from '@lody/shared/node/local-terminal'
import {
  getInitialDesktopPath,
  markOnboardingCompleted,
  resetOnboardingCompleted
} from './onboarding-state'
import { handlePreparedWindowState, handleWindowWarmReady } from './window-warm-service'
import { extractDeepLinkFromArgv } from './deep-link-url'
import { shouldHideMainWindowOnAutoLaunch } from './auto-launch-policy'
import {
  getAutoLaunchInvocationStatus,
  getHideWindowOnAutoLaunchEnabled
} from './auto-launch-settings'

const LODY_PROTOCOL = desktopInstallationProfile.desktopProtocol
const PRODUCT_NAME = desktopInstallationProfile.desktopProductName
const DESKTOP_FILE_NAME = `${desktopInstallationProfile.desktopAppId}.desktop`
const DEEP_LINK_DEBUG_PREFIX = '[electron-auth-debug]'
const IS_E2E = !app.isPackaged && process.env.LODY_E2E === '1'
declare const __LODY_DESKTOP_BUILD_JSON__: string | null
declare const __LODY_NEXT_CLOUD_BUILD__: boolean

type E2EBootDiagnostic = { stage: string; error?: string }
type E2EGlobal = typeof globalThis & {
  __LODY_E2E_BOOT_DIAGNOSTIC__?: E2EBootDiagnostic
  __LODY_E2E_WRITE_HEAP_SNAPSHOT__?: (path: string) => string
}

export function startApplication(
  executionHost: DesktopExecutionHost | undefined,
  selfhost: Selfhost | null
): void {
  const nextBuild = process.env.LODY_NEXT?.trim() === '1'
  initNativeEngineSwitch()
  // Resolved flags reach the embedded daemon through its own launch env (`cli-service`), never this
  // process's: `app.relaunch()` inherits `process.env`, where a derived value would pin the engine.
  const appServerCutover = initAppServerCutoverSwitch()
  if (nextBuild && !appServerCutover.enabled) {
    throw new Error('LODY_NEXT=1 requires LODY_DESKTOP_APP_SERVER=1')
  }
  const createShellRuntime = () =>
    makeApplicationRuntime(LoginShellCacheLive.pipe(Layer.provide(loginShellEnvLayer())), {
      recover: recoverLoginShellCacheShutdown,
      project: squashProcessFailure
    })
  let applicationRuntime = createShellRuntime()
  bindUserShellEnvCacheLegacy(applicationRuntime)
  // Start probing the login shell immediately inside the app Scope so it
  // overlaps app.whenReady(), window creation, and auth instead of blocking CLI launch.
  warmupUserShellEnvCacheLegacy()
  if (typeof __LODY_DESKTOP_BUILD_JSON__ === 'string') {
    console.info('[desktop-build]', __LODY_DESKTOP_BUILD_JSON__)
  }
  if (IS_E2E) {
    ;(globalThis as E2EGlobal).__LODY_E2E_WRITE_HEAP_SNAPSHOT__ = (path) => writeHeapSnapshot(path)
  }

  function recordE2EBootDiagnostic(stage: string, error?: unknown): void {
    if (!IS_E2E) return
    const diagnostic: E2EBootDiagnostic = { stage }
    if (error !== undefined) {
      diagnostic.error = error instanceof Error ? (error.stack ?? error.message) : String(error)
    }
    const e2eGlobal = globalThis as E2EGlobal
    e2eGlobal.__LODY_E2E_BOOT_DIAGNOSTIC__ = diagnostic
  }

  function logDeepLinkDebug(message: string, meta?: Record<string, unknown>): void {
    if (meta) {
      console.info(DEEP_LINK_DEBUG_PREFIX, message, meta)
      return
    }
    console.info(DEEP_LINK_DEBUG_PREFIX, message)
  }

  if (!isLocalPlatform()) {
    installElectronMainErrorReporting()
    setErrorReportingSignedIn(() => offlineAuthIdentity.exists())
  }

  try {
    dns.setDefaultResultOrder('ipv4first')
  } catch (error) {
    console.warn('[Auth] Failed to set DNS result order to ipv4first', error)
  }

  if (!isLocalPlatform()) {
    authClient.setupMain({
      csp: false,
      bridges: true,
      scheme: false,
      // Pin the target to the main window so Better Auth events always reach the
      // visible renderer that owns login state and CLI restart.
      getWindow: () => getMainWindow()
    })
    logDeepLinkDebug('authClient.setupMain initialized', {
      csp: false,
      bridges: true,
      scheme: false
    })
  }

  function createGlobalShortcutsService(iconPath: string): GlobalShortcutsService {
    return new GlobalShortcutsService(
      [
        {
          id: 'app.focus',
          handler: () => {
            openOrFocusMainWindow({ icon: iconPath })
          }
        },
        {
          id: 'today.toggleWindow',
          handler: () => {
            toggleTodayWindow()
          }
        }
      ],
      {
        onTriggered: (payload) => {
          const target =
            getMainWindow() ?? BrowserWindow.getAllWindows().find((window) => !window.isDestroyed())
          target?.webContents.send(IPC_PUSH_CHANNELS.appGlobalShortcut, payload)
        }
      }
    )
  }

  registerLodyProtocolClient({
    protocol: getDesktopCallbackProtocol(desktopInstallationProfile),
    productName: PRODUCT_NAME,
    desktopFileName: DESKTOP_FILE_NAME,
    iconPath: icon,
    log: logDeepLinkDebug,
    disabled: desktopInstallationProfile.disableProtocolRegistration
  })

  recordE2EBootDiagnostic('waiting-for-app-ready')
  const appReady = app.whenReady().then(async () => {
    if (selfhost) installSelfhostSession(session.defaultSession, selfhost)
    installLocalFileResourceProtocol()
    // Before any window can reopen the local stores: a reset armed with
    // `lody app reset-cache` is the way back for a user whose renderer is wedged,
    // so it has to run while nothing holds that storage open.
    await applyPendingDesktopLocalReset()
    await startDevbarDevframeService()
    recordE2EBootDiagnostic('initializing-services')
    installPowerStateBroadcast()
    if (
      process.platform === 'darwin' &&
      !app.isPackaged &&
      !resolveProcessMainWindowRuntimePolicy(app.isPackaged).suppressAppActivation
    ) {
      app.dock?.setIcon(macIcon)
    }
    const appIconService = createElectronAppIconService(macIcon, aquaIcon)
    if (process.platform === 'darwin' && app.isPackaged) {
      void Promise.resolve()
        .then(() => appIconService.getState())
        .catch((error: unknown) => {
          console.warn('[Electron] Failed to restore app icon', error)
        })
    }

    logDeepLinkDebug('app.whenReady resolved', {
      isDefaultProtocolClient: app.isDefaultProtocolClient(LODY_PROTOCOL),
      protocol: LODY_PROTOCOL
    })
    const nextCloudBuild =
      typeof __LODY_NEXT_CLOUD_BUILD__ !== 'undefined' && __LODY_NEXT_CLOUD_BUILD__ === true
    let selftestAuthCallbackStdin: ReturnType<typeof attachSelftestAuthCallbackStdin> | null = null
    const authService = new AuthService(
      (state) => {
        // Only redacted lifecycle data goes to diagnostics, never the session.
        console.info('[Auth] login transition', {
          attemptId: state.attemptId,
          phase: state.phase,
          error: state.error
        })
        selftestAuthCallbackStdin?.onLoginState(state)
        const outgoing = nextCloudBuild ? redactNextCloudLoginState(state) : state
        for (const window of productWindows) {
          if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
            try {
              window.webContents.send('auth.loginState', outgoing)
            } catch {
              // A closing renderer cannot roll back the authoritative result.
              console.warn('[Auth] Login state delivery failed; snapshot remains available')
            }
          }
        }
      },
      () => {
        void appServerRuntime
          .onAuthenticated(cliService)
          .catch(() => console.warn('[Auth] CLI restart failed'))
      },
      selfhost?.VITE_SITE_URL ? { siteOrigin: selfhost.VITE_SITE_URL } : undefined
    )
    if (
      desktopInstallationProfile.manualLoginCallbackEnabled ||
      isSelftestAuthCallbackStdinEnabled({
        isPackaged: app.isPackaged,
        localPlatform: isLocalPlatform(),
        env: process.env
      })
    ) {
      selftestAuthCallbackStdin = attachSelftestAuthCallbackStdin({
        protocols: desktopInstallationProfile.manualLoginCallbackEnabled
          ? NEXT_TEST_IDENTITY.manualLoginCallbackProtocols
          : [
              getDesktopCallbackProtocol(desktopInstallationProfile),
              desktopInstallationProfile.desktopProtocol
            ],
        getPhase: () => authService.login.getState().phase,
        complete: (token) => authService.login.complete(token),
        focusWindow: () => {
          const window = getPreferredConversationWindow()
          if (window && !window.isDestroyed()) focusMainWindow(window)
        }
      })
    }
    const storageGuard = createElectronStorageGuard()
    const observeStorageFailure = observeCliStorageWriteFailures(storageGuard)
    let terminalRelay: TerminalRelay
    let loroDataPlaneRelay: LoroDataPlaneRelay | null = null
    const cliService = new CliService({
      executionHost,
      onRuntimeState: (runtime) => {
        if (appServerRuntime.isActive) {
          appServerRuntime.wakeDataPlane()
        } else {
          loroDataPlaneRelay?.wake()
        }
        void observeStorageFailure(runtime).catch((error) =>
          console.warn('[Storage guard] Could not observe CLI storage failure', error)
        )
      },
      resolveBootstrapSession: async () => {
        return await authService.getBootstrapSession()
      }
    })
    if (!isLocalPlatform()) {
      initializeAuthDeepLinks(async (token) => {
        await authService.login.complete(token)
      })
    }
    terminalRelay = new TerminalRelay(() =>
      resolveLocalTerminalSocketPath(mainPlatformKind, getLocalDaemonRunFilePath(mainPlatformKind))
    )
    loroDataPlaneRelay = new LoroDataPlaneRelay(() => {
      const run = readLocalDaemonRunFile(getLocalDaemonRunFilePath(mainPlatformKind))
      if (!run.token || !run.dataPlaneSocketPath) throw new Error('local_ipc_credentials_missing')
      return { socketPath: run.dataPlaneSocketPath, token: run.token }
    })
    loroDataPlaneRelay.setEnabled(cliService.getCliAutoStartEnabled())

    const appUpdaterService = new AppUpdaterService({
      enabled: shouldConstructUpdaterEnabled({
        localPlatform: isLocalPlatform(),
        forceEnable: process.env.LODY_ELECTRON_ENABLE_UPDATER === '1',
        autoUpdateDisabled: desktopInstallationProfile.autoUpdateDisabled
      })
    })
    const trustedAuthUrl =
      selfhost?.VITE_CONVEX_DEPLOY_URL ?? import.meta.env.VITE_CONVEX_DEPLOY_URL
    const trustedAuthSiteUrl =
      selfhost?.VITE_CONVEX_SITE_URL ?? import.meta.env.VITE_CONVEX_SITE_URL ?? trustedAuthUrl
    const trustedServerUrl = selfhost?.VITE_SERVER_URL ?? import.meta.env.VITE_SERVER_URL
    const isNextTestChannel = desktopInstallationProfile.releaseChannel === NEXT_TEST_CHANNEL
    const appServerRuntime = new AppServerRuntime({
      authService,
      selfhostOrigin: selfhost?.VITE_CONVEX_DEPLOY_URL,
      ...(isLocalPlatform()
        ? {}
        : {
            authSiteOrigin: trustedAuthSiteUrl,
            controlApiOrigin: trustedAuthUrl
          }),
      getLocalAgentAutoStartEnabled: () => cliService.getCliAutoStartEnabled(),
      daemonRunFilePath: getLocalDaemonRunFilePath(mainPlatformKind),
      fallbackTerminalSocketPath: getLocalTerminalSocketPath(mainPlatformKind),
      resolveUserProcessEnv,
      spawnEnvOverrides: {
        LODY_PLATFORM: mainPlatformKind,
        ...(isNextTestChannel
          ? {
              LODY_DATA_DIR: getLodyDataDir(mainPlatformKind),
              ...(process.env.XDG_STATE_HOME ? { XDG_STATE_HOME: process.env.XDG_STATE_HOME } : {})
            }
          : {}),
        // The desktop already holds this installation's Host lease; the engine runs under it.
        ...(executionHost
          ? {
              LODY_HOST_LEASE_INSTANCE_ID: executionHost.instanceId,
              LODY_HOST_LEASE_PID: String(process.pid)
            }
          : {}),
        ...(isLocalPlatform()
          ? {}
          : {
              ...(trustedAuthUrl ? { LODY_AUTH_URL: trustedAuthUrl } : {}),
              ...(trustedAuthSiteUrl ? { LODY_AUTH_SITE_URL: trustedAuthSiteUrl } : {}),
              ...(trustedServerUrl ? { LODY_SERVER_URL: trustedServerUrl } : {}),
              ...(selfhost?.VITE_CONVEX_DEPLOY_URL
                ? { LODY_DESKTOP_SELFHOST_ORIGIN: selfhost.VITE_CONVEX_DEPLOY_URL }
                : {}),
              ...(import.meta.env.VITE_LORO_STREAMS_BASE_URL
                ? { LODY_LORO_STREAMS_BASE_URL: import.meta.env.VITE_LORO_STREAMS_BASE_URL }
                : {}),
              LODY_LORO_STREAMS_WS_ENABLED: import.meta.env.VITE_LORO_STREAMS_WS_ENABLED ?? '0'
            })
      },
      getCutoverSwitch: () => appServerCutover,
      probeDaemonState: () => cliService.probeLocalDaemonState(),
      resetDaemonE2eeIdentity: (message) => cliService.resetLocalE2eeIdentity(message),
      onRecoveryStateChanged: (event) => {
        for (const window of productWindows) {
          if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
            try {
              window.webContents.send(IPC_PUSH_CHANNELS.appServerRecovery, event)
            } catch {
              console.warn(
                '[AppServer] Recovery state delivery failed; status query remains available'
              )
            }
          }
        }
      },
      onAgentSubsystemStateChanged: () => {
        cliService.syncExternalCliState()
        if (
          appServerRuntime.isHostControlActive &&
          appServerRuntime.getAgentSubsystemCliState({
            localAgentEnabled: cliService.getCliAutoStartEnabled(),
            preventSleepEnabled: cliService.getCliState().preventSleepEnabled
          }).phase === 'running'
        ) {
          appServerRuntime.wakeDataPlane()
        }
      }
    })
    cliService.setExternalCliStateProvider((options) =>
      appServerRuntime.isHostControlActive
        ? appServerRuntime.getAgentSubsystemCliState(options)
        : null
    )
    const notificationService = new NotificationService(
      (options) => getPreferredConversationWindow(options),
      focusMainWindow
    )
    const windowsTrayService = new WindowsTrayService({
      iconPath: trayIcon,
      productName: PRODUCT_NAME,
      openOrFocusMainWindow: () => openOrFocusMainWindow({ icon })
    })
    const windowBadgeService = new WindowBadgeService({
      dedupeSingleWorkspace: nextBuild && !nextCloudBuild
    })
    const publicBrowserService = new PublicBrowserService()
    const browserCookieImportService = new BrowserCookieImportService()
    bindWindowBadgeToBrowserWindows(windowBadgeService)

    if (!isLocalPlatform() && !safeStorage.isEncryptionAvailable()) {
      const isLinux = process.platform === 'linux'
      const hint = isLinux
        ? 'Ensure an OS keyring service (such as gnome-keyring-daemon or KWallet) is installed and running, ' +
          'or launch with --password-store=gnome-libsecret, --password-store=kwallet5, or --password-store=kwallet6.'
        : 'Check that your OS keychain is configured and accessible.'
      console.warn(
        `[Auth] safeStorage encryption is not available. Authentication may fail. ${hint}`
      )
    }

    electronApp.setAppUserModelId(desktopInstallationProfile.desktopAppId)
    const globalShortcutsService = createGlobalShortcutsService(icon)
    globalShortcutsService.registerAll()
    app.once('will-quit', () => {
      disposeIpcServices()
      globalShortcutsService.dispose()
    })
    windowShortcuts.install(app, {
      getFocusedWindow: () => BrowserWindow.getFocusedWindow(),
      isDev: is.dev,
      platform: process.platform,
      onReload: (window, reload) => requestRendererReload(window, reload),
      onDockedFocusExit: (window) => {
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send(IPC_PUSH_CHANNELS.appPreviewFocusExit, null)
        }
      }
    })

    const completeOnboarding = (window: BrowserWindow): void => {
      markOnboardingCompleted()
      setMainWindowProductReloadTarget(window)
    }
    const restartOnboarding = (window: BrowserWindow): void => {
      resetOnboardingCompleted()
      setMainWindowOnboardingReloadTarget(window)
      requestRendererReload(window)
    }
    const ipcDeps = {
      appIconService,
      cliService,
      appUpdaterService,
      authService,
      notificationService,
      terminalRelay,
      publicBrowserService,
      browserCookieImportService,
      storageGuard,
      loroDataPlaneRelay,
      appServerRuntime,
      windowBadgeService,
      globalShortcutsService,
      getMainWindow,
      completeOnboarding,
      restartOnboarding,
      reloadMainWindowForDevbar
    }
    registerIpcServices(ipcDeps)

    setupApplicationMenu({
      appUpdaterService,
      getMainWindow,
      openOrFocusMainWindow: () => openOrFocusMainWindow({ icon })
    })
    const initialPath = nextBuild ? '/' : getInitialDesktopPath()
    const loginItemSettings = getAutoLaunchInvocationStatus()
    const hideWindowOnAutoLaunch = shouldHideMainWindowOnAutoLaunch({
      preferenceEnabled: getHideWindowOnAutoLaunchEnabled(),
      launchedAtLogin: loginItemSettings.launchedAtLogin,
      initialPath,
      hasInitialDeepLink: Boolean(extractDeepLinkFromArgv(process.argv))
    })
    if (appServerCutover.enabled) {
      appServerRuntime.preparePortBroker()
    }
    recordE2EBootDiagnostic('opening-main-window')
    openMainWindow({ icon, initialPath, hideWindowOnAutoLaunch })
    recordE2EBootDiagnostic('main-window-opened')
    // Startup notification delivery never gates rendering or a subsequent quit.
    void reportPreviousUnconfirmedDesktopQuit(app.getPath('userData'), () => {
      if (isAppQuitting()) return Promise.resolve({ shown: false })
      return notificationService.showQuitWarning({
        title: translateAppText('desktop.quitUnconfirmed.title'),
        body: translateAppText('desktop.quitUnconfirmed.detail')
      })
    }).catch(() => console.warn('[Electron] Previous quit warning remains pending'))
    // Warmup is off by default and only enabled from Developer mode. When it is
    // enabled, session-windows primes the spare after an auxiliary request so
    // ordinary single-window sessions never pay an idle renderer cost.
    onProductWindowMessage(IPC_SEND_CHANNELS.appWindowReady, (event) =>
      handleWindowWarmReady(event.sender.id)
    )
    onProductWindowMessage(IPC_SEND_CHANNELS.appPreparedWindowState, (event, state) => {
      if (event.senderFrame === event.sender.mainFrame)
        handlePreparedWindowState(event.sender.id, state)
    })
    onProductWindowMessage(IPC_SEND_CHANNELS.appWindowContentReady, (event, target) => {
      if (event.senderFrame === event.sender.mainFrame)
        handleWindowContentReady(event.sender.id, target)
    })
    onProductWindowMessage(IPC_SEND_CHANNELS.appEditableHistory, (event, payload) => {
      if (event.senderFrame !== event.sender.mainFrame) return
      const snapshot = parseEditableHistorySnapshot(payload)
      if (snapshot) {
        editableHistoryStore.set(event.sender, snapshot)
      }
    })
    console.info('[Electron] Initial desktop surface selected', {
      initialPath,
      hideWindowOnAutoLaunch
    })
    setWindowsTrayAvailable(windowsTrayService.start())
    const startLocalAgent = async () => {
      if (appServerCutover.enabled) {
        await appServerRuntime.start({ retryOnFailure: nextBuild }).catch(() => false)
        if (isAppQuitting()) return
        if (appServerRuntime.isHostControlActive) {
          await appServerRuntime.initializeWorkspaceAndAgent(() =>
            cliService.getCliAutoStartEnabled()
          )
          return
        }
        if (nextBuild) {
          console.error(
            '[Electron] LODY_NEXT=1 refused legacy CLI fallback; AppServer will retry automatically'
          )
          return
        }
        appServerRuntime.cancelColdStartRetry()
      }
      cliService.autoStart(getMainWindow()?.webContents ?? undefined)
    }
    void startLocalAgent().catch(() => console.warn('[Electron] Local agent startup failed'))
    appUpdaterService.start()

    let quitRecoveryOnly = false
    app.on('activate', () => {
      if (quitRecoveryOnly) return
      const windows = BrowserWindow.getAllWindows()
      if (windows.length === 0) {
        openMainWindow({ icon })
        return
      }
      openOrFocusMainWindow({ icon })
    })

    const unconfirmedQuitResources = new Set<string>()
    const beforeQuit = createDesktopQuitBarrier({
      // Every renderer approves unload (closing its window) before anything is
      // torn down, so a Stay answer leaves relays and the CLI running.
      prepare: () => closeProductWindowsForQuit(() => unconfirmedQuitResources.add('renderer')),
      stop: async () => {
        setAppQuitting(true)
        setWindowsTrayAvailable(false)
        windowsTrayService.stop()
        windowBadgeService.reset()
        terminalRelay.destroy()
        loroDataPlaneRelay?.destroy()
        appUpdaterService.stop()
        publicBrowserService.destroyAll()
        const [cliResult, shellResult] = await Promise.allSettled([
          cliService.shutdownForQuit(),
          applicationRuntime.closeLegacy(),
          drainMainProcessQuitResources(
            [
              appServerRuntime.createShutdownResource(),
              { name: 'e2ee', close: () => closeDesktopE2eeAccount({ quit: true }) },
              { name: 'error-reporting', close: flushElectronMainErrorReporting },
              { name: 'devbar', close: stopDevbarDevframeService }
            ],
            15_000,
            (resource, state) => console.info('[Electron] Quit resource', { resource, state })
          ).then((unconfirmed) => {
            for (const resource of unconfirmed) unconfirmedQuitResources.add(resource)
          })
        ])
        const failures = [cliResult, shellResult].flatMap((result) =>
          result.status === 'rejected' ? [result.reason] : []
        )
        if (failures.length > 0)
          throw new AggregateError(failures, 'Desktop resource cleanup failed')
      },
      quit: () => {
        if (unconfirmedQuitResources.size === 0) {
          app.quit()
          return
        }
        // Only main-owned work may end at process termination. The CLI and shell
        // process owners above must first confirm release; never orphan them.
        cancelRequestedRelaunch()
        // A second menu/dock Quit while marker I/O is pending must not replace
        // the nonzero terminal exit.
        app.on('before-quit', (event) => event.preventDefault())
        console.error('[Electron] Quit persistence unconfirmed', {
          resources: [...unconfirmedQuitResources]
        })
        // No shutdown UI, including update installation and OS shutdown/logout.
        void finishUnconfirmedDesktopQuit({
          record: () => recordUnconfirmedDesktopQuit(app.getPath('userData')),
          exit: (code) => app.exit(code)
        })
      },
      recover: async () => {
        // One bounded owner retry before rebuilding services, never a second live CLI.
        const retried = await waitForQuitRecovery(
          Promise.allSettled([
            cliService.shutdownForQuit(),
            applicationRuntime.closeLegacy(),
            closeDesktopE2eeAccount({ quit: true })
          ])
        )
        if (!retried || retried.some((result) => result.status === 'rejected')) return false
        if (!applicationRuntime.isReleased()) return false
        applicationRuntime = createShellRuntime()
        bindUserShellEnvCacheLegacy(applicationRuntime)
        warmupUserShellEnvCacheLegacy()
        terminalRelay = new TerminalRelay(() =>
          resolveLocalTerminalSocketPath(
            mainPlatformKind,
            getLocalDaemonRunFilePath(mainPlatformKind)
          )
        )
        loroDataPlaneRelay = new LoroDataPlaneRelay(() => {
          const run = readLocalDaemonRunFile(getLocalDaemonRunFilePath(mainPlatformKind))
          if (!run.token || !run.dataPlaneSocketPath)
            throw new Error('local_ipc_credentials_missing')
          return { socketPath: run.dataPlaneSocketPath, token: run.token }
        })
        loroDataPlaneRelay.setEnabled(cliService.getCliAutoStartEnabled())
        ipcDeps.terminalRelay = terminalRelay
        ipcDeps.loroDataPlaneRelay = loroDataPlaneRelay
        quitRecoveryOnly = false
        setAppQuitting(false)
        setWindowsTrayAvailable(windowsTrayService.start())
        appUpdaterService.start()
        resumeDesktopE2eeAccount()
        void startLocalAgent().catch(() => console.warn('[Electron] Local agent recovery failed'))
        openOrFocusMainWindow({ icon })
        return true
      },
      reportFailure: (error, recovered) => {
        // A timeout does not prove exit. Keep ownership until quit succeeds.
        console.error('[Electron] Quit blocked by owned resources', error)
        if (recovered) return
        quitRecoveryOnly = true
        // Both actions re-enter the ownership barrier; neither force-exits a live owner.
        dialog.showMessageBoxSync({
          type: 'error',
          title: PRODUCT_NAME,
          message: translateAppText('Lody could not fully quit. Please restart Lody.'),
          buttons: [translateAppText('desktop.unloadConfirm.quit'), translateAppText('Retry quit')],
          defaultId: 1,
          cancelId: 1
        })
        queueMicrotask(() => app.quit())
      },
      cancelled: () => {
        unconfirmedQuitResources.clear()
        resumeDesktopE2eeAccount()
        cancelRequestedRelaunch()
      }
    })
    app.on('will-quit', () => {
      selftestAuthCallbackStdin?.dispose()
      relaunchIfRequested()
    })
    app.on('before-quit', (event) => {
      void beforeQuit(event)
    })

    process.on('exit', () => {
      setWindowsTrayAvailable(false)
      windowsTrayService.stop()
      terminalRelay.destroy()
      loroDataPlaneRelay?.destroy()
      cliService.killAllProcesses()
      appUpdaterService.stop()
      publicBrowserService.destroyAll()
    })
  })
  void appReady.catch(async (error: unknown) => {
    recordE2EBootDiagnostic('failed', error)
    console.error('[Electron] Fatal error while creating the main window', error)
    try {
      await applicationRuntime.closeLegacy()
    } catch (cleanupError) {
      console.error('[Electron] Startup resource cleanup failed', cleanupError)
    }
    if (!IS_E2E) app.exit(1)
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit()
    }
  })
}

// The entry retains launch events while it acquires ownership and loads this module.
export function handleDesktopLaunch(event: DesktopLaunchEvent): void {
  if (event.url) handleDeepLink(event.url)
  if (event.activate) {
    const window = getPreferredConversationWindow()
    if (window && !window.isDestroyed()) openOrFocusMainWindow({ icon })
  }
}
