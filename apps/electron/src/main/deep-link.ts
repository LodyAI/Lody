import { desktopInstallationProfile } from './platform'
import { getDesktopCallbackProtocol } from './desktop-channel'
import { parseDeepLinkArg, resolveDesktopDeepLink } from './deep-link-url'
import { app, dialog, shell } from 'electron'
import { prepareAppLanguage, translateAppText } from './app-language'
import {
  consumePendingDeepLink,
  getPreferredConversationWindow,
  setPendingDeepLink
} from './window-state'
import { readDesktopLoginCallback } from './services/desktop-login'
import { focusMainWindow } from './window'
import { describeDeepLinkForAuthDebug, describeUrlForAuthDebug, logAuthDebug } from './auth-debug'
import {
  getDeepLinkMode,
  nextSessionTargetKey,
  prepareDeepLinkDispatch,
  sendPreparedDeepLink
} from './next-session-target'

let lastHandledDeepLink: string | null = null
let lastHandledAt = 0
let authCallbackHandler: ((token: string) => Promise<void>) | null = null

export function initializeAuthDeepLinks(handler: (token: string) => Promise<void>): void {
  authCallbackHandler = handler
  const pending = consumePendingDeepLink()
  if (!pending) return
  const token = readLoginCallback(pending)
  if (token !== null) void handler(token)
  else setPendingDeepLink(pending)
}

function readLoginCallback(url: string): string | null {
  return (
    readDesktopLoginCallback(url, getDesktopCallbackProtocol(desktopInstallationProfile)) ??
    readDesktopLoginCallback(url, desktopInstallationProfile.desktopProtocol)
  )
}

function shouldSkipDuplicateDeepLink(key: string): boolean {
  const now = Date.now()
  if (lastHandledDeepLink === key && now - lastHandledAt < 5000) {
    return true
  }
  lastHandledDeepLink = key
  lastHandledAt = now
  return false
}

export function handleDeepLink(url: string): void {
  logAuthDebug('handleDeepLink received URL', {
    deepLink: describeDeepLinkForAuthDebug(url)
  })
  const intake = parseDeepLinkArg(url)
  const route = intake ? resolveDesktopDeepLink(intake) : null
  if (route?.kind === 'forward' || route?.kind === 'unsupported') {
    // Never bounce to the shared scheme: only Stable's private alias is a handoff.
    // Do not include URLs/tokens in native error messages or rejected-promise logs.
    void app
      .whenReady()
      .then(async () => {
        try {
          if (route.kind === 'forward' && app.getApplicationNameForProtocol(route.url)) {
            await shell.openExternal(route.url)
            return
          }
        } catch {
          /* Report a redacted failure below. */
        }
        // A link can arrive before any renderer has stated the language.
        await prepareAppLanguage()
        await dialog.showMessageBox({
          type: 'error',
          title: translateAppText('desktop.deepLink.unableTitle'),
          message:
            route.kind === 'forward'
              ? translateAppText('desktop.deepLink.requiresStable')
              : translateAppText('desktop.deepLink.unsupported')
        })
      })
      .catch(() => {})
    return
  }
  const parsedDeepLink = route?.kind === 'local' ? route.url : null
  if (!parsedDeepLink) {
    logAuthDebug('handleDeepLink ignored URL because parseDeepLinkArg returned null', {
      deepLink: describeDeepLinkForAuthDebug(url)
    })
    return
  }
  const authToken = readLoginCallback(parsedDeepLink)
  if (authToken !== null && authCallbackHandler) {
    // Authentication belongs to main even if there is no mounted product page.
    void authCallbackHandler(authToken)
    const window = getPreferredConversationWindow()
    if (window && !window.isDestroyed()) focusMainWindow(window)
    return
  }
  const mode = getDeepLinkMode()
  const prepared = prepareDeepLinkDispatch(parsedDeepLink, mode)
  if (prepared.kind === 'ignored') {
    logAuthDebug('handleDeepLink ignored non-session deep link in Next mode')
    return
  }
  const dedupeKey =
    prepared.kind === 'next' ? nextSessionTargetKey(prepared.target) : parsedDeepLink
  if (shouldSkipDuplicateDeepLink(dedupeKey)) {
    logAuthDebug('handleDeepLink skipped duplicate deep link', {
      deepLink: mode.next ? 'next_session_target' : describeDeepLinkForAuthDebug(parsedDeepLink)
    })
    return
  }

  logAuthDebug('handleDeepLink accepted deep link', {
    deepLink: mode.next ? 'next_session_target' : describeDeepLinkForAuthDebug(parsedDeepLink)
  })
  setPendingDeepLink(parsedDeepLink)

  const window = getPreferredConversationWindow()
  if (!window || window.isDestroyed()) {
    logAuthDebug('handleDeepLink deferred because main window is unavailable')
    return
  }

  logAuthDebug('handleDeepLink focusing main window')
  focusMainWindow(window)

  const contents = window.webContents
  if (contents.isDestroyed()) {
    logAuthDebug('handleDeepLink aborted because webContents is destroyed')
    return
  }
  if (contents.isLoading()) {
    logAuthDebug('handleDeepLink deferred because webContents is still loading')
    return
  }

  const currentUrl = contents.getURL()
  if (!currentUrl || currentUrl === 'about:blank') {
    logAuthDebug('handleDeepLink deferred because current renderer URL is not ready', {
      currentUrl: describeUrlForAuthDebug(currentUrl)
    })
    return
  }

  const outcome = sendPreparedDeepLink(contents, prepared)
  logAuthDebug('handleDeepLink dispatched deep link to renderer', {
    outcome,
    deepLink: mode.next ? 'next_session_target' : describeDeepLinkForAuthDebug(parsedDeepLink),
    currentUrl: describeUrlForAuthDebug(currentUrl)
  })
  setPendingDeepLink(null)
}
