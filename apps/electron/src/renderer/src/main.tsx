import { installClientLog } from '@lody/components/lib/client-log'
import { installWindowPreparationIntent } from '@lody/components/lib/window-preparation-intent'
import { windowPreparationAtom } from '@lody/components/lib/window-preparation'
import { configureLoroWasmBudget } from '@lody/shared/loro-wasm-budget'
import type { PreparedWindowTarget } from '@lody/shared/electron-ipc'
import { observePreparedTarget, waitForTargetContentPainted } from './warm-window-reveal'
import { preloadMainLayout } from '@lody/components/components/preloaded-main-layout'
import {
  isSessionWindow,
  isTodayWindow,
  isWarmWindow,
  clearWarmWindowFlag
} from '@lody/components/lib/desktop-window'
import { lazy, Suspense, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { createHashHistory, RouterProvider } from '@tanstack/react-router'
import { createRouter } from '@lody/components/router'
import { RecoveryAccountPage } from '@lody/components/components/settings/e2ee/recovery-host'
import {
  detectBrowserLanguage,
  fallbackLanguage,
  initI18n,
  readStoredLanguagePreference
} from '@lody/components/i18n'
import { languageAtom } from '@lody/components/atoms/settings'
import { sidebarCollapsedAtom } from '@lody/components/atoms/sidebar-state'
import '@lody/components/style/index.css'
import { jotaiStore } from '@lody/components/lib'
import { collectBootDiagnostics, renderBootFailure } from '@lody/components/lib/boot-failure'
import { installResizeObserverLoopErrorHandler } from '@lody/components/lib/resize-observer'
import {
  getIpcServices,
  onIpcEvent,
  sendIpc,
  setElectronIpcBridgeOverride
} from '@lody/components/lib/electron-ipc-client'
import { Provider } from 'jotai'

import { ErrorBoundary } from '@/components/error-boundary'
import { isPreviewFocusCaptured } from '@lody/components/lib/commands'
import { authClient } from './auth'
import { installNativeTabBehavior } from './native-tab-behavior'
import { createRendererErrorReporting, type RendererFatalScope } from './renderer-error-reporting'
import { installAppIconBridge } from './app-icon'
import { LocalE2eeRepairWizardHost } from './local-e2ee-repair-wizard'
import { AppServerRecoveryBannerHost } from './app-server-recovery-banner'
import { StableUnsyncedRecoveryHost } from './stable-unsynced-recovery-host'
import { setCanonicalWorkspaceTransportProvider } from '@lody/components/providers/canonical-app-server-registry'
import { setCanonicalCloudTransport } from '@lody/components/providers/canonical-cloud-registry'
import { setCanonicalDocTransport } from '@lody/components/providers/canonical-doc-registry'
import { initRendererAppServerBridge } from './app-server-doc-bridge'
import { loadCanonicalWasmModule } from './app-server-wasm-loader'
import { markTodayWindowBoot } from '@lody/components/lib/today/today-window-boot-timeline'

const DesktopDevbar = lazy(() =>
  import('./devbar/index').then((module) => ({ default: module.DesktopDevbar }))
)

markTodayWindowBoot('renderer-entry')

const stopClientDiagnostics = installClientLog()
import.meta.hot?.dispose(stopClientDiagnostics)

// Desktop windows should not Tab-cycle a focus ring through the whole UI like a web page.
installNativeTabBehavior({ isPreviewFocused: isPreviewFocusCaptured })
installResizeObserverLoopErrorHandler()

const rootElement = document.getElementById('root')
if (!rootElement) {
  // Without #root we have no place to render anything; just throw so the
  // main-process diagnostics catch it via did-finish-load + DevTools.
  throw new Error('Missing #root element.')
}

// Track whether React has committed at least once. Pre-mount fatal errors
// take over the UI (otherwise the window is just a permanent white screen);
// post-mount errors are forwarded to the main process for logging but the
// running UI is left intact so the user doesn't lose state.
let rendererMounted = false
let bootFailureShown = false

const buildInfo: Record<string, string> = {
  Runtime: 'electron',
  Build: typeof __GIT_COMMIT__ === 'string' ? __GIT_COMMIT__ : 'unknown',
  BuildDate: typeof __BUILD_DATE__ === 'string' ? __BUILD_DATE__ : 'unknown',
  Platform:
    typeof window.__LODY_PLATFORM__?.os === 'string' ? window.__LODY_PLATFORM__.os : 'unknown'
}

function reportFatalToMain(error: unknown, scope: RendererFatalScope, copied = false): void {
  try {
    const diag = collectBootDiagnostics(error, { buildInfo })
    void getIpcServices()?.app.reportRendererFatalError({
      scope,
      message: diag.message,
      details: diag.details,
      copied
    })
  } catch (e) {
    console.warn('[Lody] Failed to forward fatal error to main', e)
  }
}

function requestReloadViaMain(): boolean {
  try {
    if (getIpcServices()) {
      void getIpcServices()!.app.requestRendererReload()
      return true
    }
  } catch (e) {
    console.warn('[Lody] requestRendererReload bridge threw', e)
  }
  return false
}

function showBootFailure(error: unknown, scope: RendererFatalScope): void {
  if (bootFailureShown) return
  bootFailureShown = true
  reportFatalToMain(error, scope)
  renderBootFailure(rootElement!, error, {
    buildInfo,
    onReload: () => {
      if (!requestReloadViaMain()) {
        window.location.reload()
      }
    },
    onCopy: () => reportFatalToMain(error, scope, true)
  })
}

function markRendererCommitted(): void {
  if (rendererMounted) return
  rendererMounted = true
  try {
    void getIpcServices()?.app.notifyRendererMounted()
  } catch (e) {
    console.warn('[Lody] notifyRendererMounted bridge failed', e)
  }
}

function RendererCommitSentinel(): null {
  useLayoutEffect(() => {
    markRendererCommitted()
    if (isWarmWindow()) {
      // A hidden window can miss animation frames, so signal through a timer.
      // The spare only needs its committed shell before main can claim it.
      const timer = window.setTimeout(() => sendIpc('app.windowReady', null), 0)
      return () => window.clearTimeout(timer)
    }
    return undefined
  }, [])
  return null
}

function installTodayWindowBinding(router: ReturnType<typeof createRouter>): void {
  if (!isTodayWindow()) return
  const workspaceName = router.history.location.pathname.split('/')[1]
  if (!workspaceName) return
  onIpcEvent('app.todayWindowTarget', (binding) => {
    void (
      binding
        ? router.navigate({
            to: '/$workspaceName/today-window',
            params: { workspaceName },
            search: binding,
            replace: true
          })
        : router.navigate({ to: '/', replace: true })
    ).catch((error) => {
      console.error('[today-window] Could not bind the Today route', error)
    })
  })
}

/**
 * Binds a claimed warm window to a concrete route without a reload. The renderer
 * is already booted; this reproduces the storage flags a fresh auxiliary window
 * would derive from its URL, then navigates client-side.
 */
function installWarmWindowBinding(router: ReturnType<typeof createRouter>): void {
  let preparation: PreparedWindowTarget | null = null
  let stopObserving: (() => void) | undefined
  const navigate = (
    target: { workspace: string; sessionId?: string },
    completed: () => void
  ): void => {
    sessionStorage.setItem('lody:auxiliaryWindow', '1')
    sessionStorage.removeItem('lody:windowFocusConsumed')
    if (target.sessionId) {
      sessionStorage.setItem('lody:sessionWindow', '1')
    }
    jotaiStore.set(sidebarCollapsedAtom, Boolean(target.sessionId))

    const navigation = target.sessionId
      ? router.navigate({
          to: '/$workspaceName/sessions/$sessionId',
          params: { workspaceName: target.workspace, sessionId: target.sessionId },
          search: { tab: `session:${target.sessionId}` },
          state: { focusComposerSessionId: target.sessionId }
        })
      : router.navigate({
          to: '/$workspaceName/chat',
          params: { workspaceName: target.workspace }
        })
    // Main keeps the native window hidden until this exact target has painted.
    void navigation.finally(() => {
      clearWarmWindowFlag()
      completed()
    })
  }
  onIpcEvent('app.windowTarget', (target) => {
    stopObserving?.()
    preparation = null
    jotaiStore.set(windowPreparationAtom, false)
    navigate(target, () =>
      waitForTargetContentPainted(rootElement!, target, () =>
        sendIpc('app.windowContentReady', target)
      )
    )
  })
  onIpcEvent('app.prepareWindowTarget', (target) => {
    stopObserving?.()
    preparation = target
    jotaiStore.set(windowPreparationAtom, true)
    navigate(target, () => {
      if (preparation !== target) return
      stopObserving = observePreparedTarget(rootElement!, target, (ready) =>
        sendIpc('app.preparedWindowState', { ...target, ready })
      )
    })
  })
  onIpcEvent('app.activatePreparedWindow', (target) => {
    if (
      preparation?.preparationId !== target.preparationId ||
      preparation.workspace !== target.workspace ||
      preparation.sessionId !== target.sessionId
    )
      return
    stopObserving?.()
    preparation = null
    jotaiStore.set(windowPreparationAtom, false)
  })
}

const rendererErrorReporting = createRendererErrorReporting({
  hasCommitted: () => rendererMounted,
  reportFatal: reportFatalToMain,
  showBootFailure
})

// Register global handlers BEFORE touching any module that can fail at top
// level (createRouter, authClient init, etc.). They cover three cases:
//   1. Synchronous throws that escape the try/catch (rare).
//   2. Async rejections from boot paths (route loaders, async imports).
//   3. Post-mount asynchronous errors — those only get reported to main
//      for log persistence; the running UI is left alone.
window.addEventListener('error', (event) => {
  rendererErrorReporting.onWindowError(event)
})

window.addEventListener('unhandledrejection', (event) => {
  rendererErrorReporting.onUnhandledRejection(event)
})

try {
  configureLoroWasmBudget()
  installAppIconBridge()
  // Resolve and persist the desktop's first-run language before React can
  // commit. AppInitializer keeps later changes synchronized; awaiting here
  // closes the window where onboarding could paint once in English first.
  const storedLanguage = readStoredLanguagePreference()
  const detectedLanguage = storedLanguage ?? detectBrowserLanguage()
  const bootLanguage = detectedLanguage ?? fallbackLanguage
  // Start preloading the primary shell chunk in parallel with i18n and devbar IPC
  // on non-Today desktop windows so MainLayout does not suspend after mount.
  if (!isTodayWindow()) {
    void preloadMainLayout().catch((error) => {
      console.warn('[Lody] Workspace layout preload failed', error)
    })
  }
  const requireCanonicalWasm =
    typeof __LODY_REQUIRE_CANONICAL_WASM__ === 'boolean' && __LODY_REQUIRE_CANONICAL_WASM__
  const [, devbar, appServerSession] = await Promise.all([
    initI18n(bootLanguage),
    getIpcServices()
      ?.app.getDevbarConfig()
      .catch(() => null),
    initRendererAppServerBridge(undefined, {
      loadCanonicalWasm: loadCanonicalWasmModule,
      requireCanonicalWasm
    }).catch((error) => {
      if (
        requireCanonicalWasm &&
        error instanceof Error &&
        error.message.includes('canonical_wasm_bundle_missing')
      ) {
        throw error
      }
      return null
    })
  ])
  if (appServerSession) {
    setCanonicalCloudTransport(appServerSession.canonicalCloudTransport)
    setCanonicalDocTransport(appServerSession.canonicalDocTransport)
    if (appServerSession.canonicalProvider) {
      setCanonicalWorkspaceTransportProvider(appServerSession.canonicalProvider)
    }
    setElectronIpcBridgeOverride(appServerSession.router)
    const disposeSession = (): void => {
      setCanonicalCloudTransport(null)
      setCanonicalDocTransport(null)
      setCanonicalWorkspaceTransportProvider(null)
      setElectronIpcBridgeOverride(null)
      appServerSession.dispose()
    }
    window.addEventListener('pagehide', disposeSession, { once: true })
    import.meta.hot?.dispose(disposeSession)
  }
  markTodayWindowBoot('i18n-ready')
  if (!storedLanguage && detectedLanguage) {
    jotaiStore.set(languageAtom, detectedLanguage)
  }

  const usesHashHistory =
    window.location.protocol === 'file:' || window.location.pathname.endsWith('/devbar.html')
  if (devbar?.enabled) document.documentElement.setAttribute('data-desktop-devbar', '')
  const router = createRouter({
    authClient,
    recoveryPage: RecoveryAccountPage,
    history: usesHashHistory ? createHashHistory() : undefined
  })
  installWarmWindowBinding(router)
  installTodayWindowBinding(router)
  installWindowPreparationIntent()
  if (isSessionWindow() && !sessionStorage.getItem('lody:windowFocusConsumed')) {
    const sessionId = router.history.location.pathname.split('/sessions/')[1]?.split('/')[0]
    if (sessionId) {
      router.history.replace(router.history.location.href, {
        ...router.history.location.state,
        focusComposerSessionId: sessionId
      })
      sessionStorage.setItem('lody:windowFocusConsumed', '1')
    }
  }
  markTodayWindowBoot('react-render')
  createRoot(rootElement, {
    // ErrorBoundary remains the single owner of caught-error UI and PostHog.
    // React 19 no longer rethrows render errors, so these root callbacks only
    // restore the Electron fatal IPC path that window.error used to observe.
    onCaughtError: (error) => rendererErrorReporting.onReactCaughtError(error),
    onUncaughtError: (error) => rendererErrorReporting.onReactUncaughtError(error)
  }).render(
    <>
      <RendererCommitSentinel />
      <ErrorBoundary name="AppRoot" variant="page" showErrorDetails>
        <Provider store={jotaiStore}>
          <RouterProvider router={router} />
          <ErrorBoundary name="LocalE2eeRepairWizard" fallbackRender={() => null}>
            <LocalE2eeRepairWizardHost />
          </ErrorBoundary>
          <ErrorBoundary name="AppServerRecoveryBanner" fallbackRender={() => null}>
            <AppServerRecoveryBannerHost />
          </ErrorBoundary>
          <ErrorBoundary name="StableUnsyncedRecovery" fallbackRender={() => null}>
            <StableUnsyncedRecoveryHost />
          </ErrorBoundary>
        </Provider>
      </ErrorBoundary>
      {devbar?.enabled && (
        // A diagnostics footer must never take the app down with it: a crash
        // here degrades to no bar, not to the fatal renderer path.
        <ErrorBoundary name="DesktopDevbar" fallbackRender={() => null}>
          <Suspense fallback={null}>
            <DesktopDevbar />
          </Suspense>
        </ErrorBoundary>
      )}
    </>
  )
} catch (error) {
  rendererErrorReporting.reportSynchronousError(error)
}
