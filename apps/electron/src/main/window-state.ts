import type { BrowserWindow } from 'electron'
import { extractDeepLinkFromArgv } from './deep-link-url'
import {
  extractRendererWorkspaceSlug,
  selectConversationWindow,
  type ConversationWindowCandidate
} from './window-selection'

let mainWindow: BrowserWindow | null = null
let pendingDeepLink: string | null = extractDeepLinkFromArgv(process.argv)
let appQuitting = false
let windowsTrayAvailable = false

// Only product windows enter this set; embedded browsers and recovery probes do not.
export const productWindows = new Set<BrowserWindow>()

// Warm spare windows are product windows (they need product IPC to boot) but
// must never be treated as a user-facing window: they never become the main
// window fallback and never count as a visible product surface.
const warmWindows = new WeakSet<BrowserWindow>()

export function markWarmWindow(window: BrowserWindow): void {
  warmWindows.add(window)
}

export function unmarkWarmWindow(window: BrowserWindow): void {
  warmWindows.delete(window)
}

export function isWarmWindow(window: BrowserWindow): boolean {
  return warmWindows.has(window)
}

const companionWindows = new WeakMap<BrowserWindow, BrowserWindow | null>()
const windowFocusOrder = new WeakMap<BrowserWindow, number>()
let focusSequence = 0

/**
 * Single-surface companions (the Today window) are user-facing but never take
 * over the primary role: deep links, menus and Cmd+W semantics stay on a full
 * workspace window.
 */
export function markCompanionWindow(
  window: BrowserWindow,
  owner: BrowserWindow | null = null
): void {
  companionWindows.set(window, owner)
}

export function getCompanionWindowOwner(window: BrowserWindow): BrowserWindow | null {
  const owner = companionWindows.get(window)
  return owner && !owner.isDestroyed() ? owner : null
}

export function isOwnedCompanionWindow(window: BrowserWindow): boolean {
  return companionWindows.get(window) != null
}

export function getMainWindow(): BrowserWindow | null {
  return mainWindow
}

/**
 * Returns the conversation window to reuse for notifications, deep links, and
 * app activation. Prefers visible, non-minimized product windows over a hidden
 * primary window (for example after closing the primary window on macOS while
 * another conversation window stays open, such as in fullscreen on another Space).
 */
export function getPreferredConversationWindow(options?: {
  workspaceSlug?: string | null
}): BrowserWindow | null {
  const currentMain = getMainWindow()
  const candidates: ConversationWindowCandidate<BrowserWindow>[] = []
  for (const candidate of productWindows) {
    if (candidate.isDestroyed() || isWarmWindow(candidate) || companionWindows.has(candidate)) {
      continue
    }
    candidates.push({
      window: candidate,
      destroyed: false,
      visible: candidate.isVisible(),
      minimized: candidate.isMinimized(),
      isMain: candidate === currentMain,
      lastFocusedSeq: windowFocusOrder.get(candidate) ?? 0,
      workspaceSlug: candidate.webContents.isDestroyed()
        ? null
        : extractRendererWorkspaceSlug(candidate.webContents.getURL())
    })
  }
  return selectConversationWindow(candidates, options)
}

export function setMainWindow(window: BrowserWindow | null): void {
  mainWindow = window
}

export function setPendingDeepLink(url: string | null): void {
  pendingDeepLink = url
}

export function consumePendingDeepLink(): string | null {
  const next = pendingDeepLink
  pendingDeepLink = null
  return next
}

export function setAppQuitting(quitting: boolean): void {
  appQuitting = quitting
}

export function isAppQuitting(): boolean {
  return appQuitting
}

export function setWindowsTrayAvailable(available: boolean): void {
  windowsTrayAvailable = available
}

export function isWindowsTrayAvailable(): boolean {
  return windowsTrayAvailable
}

export function registerProductWindow(window: BrowserWindow, warm: boolean): void {
  productWindows.add(window)
  if (warm) markWarmWindow(window)
  window.on('focus', () => {
    if (isWarmWindow(window) || companionWindows.has(window)) return
    focusSequence += 1
    windowFocusOrder.set(window, focusSequence)
  })
  window.once('closed', () => {
    productWindows.delete(window)
    if (getMainWindow() === window) {
      setMainWindow(
        [...productWindows].find(
          (candidate) =>
            !candidate.isDestroyed() && !isWarmWindow(candidate) && !companionWindows.has(candidate)
        ) ?? null
      )
    }
    // A hidden spare must not keep the process alive once the last real window
    // closes, and holding it while the app idles would only waste memory. A
    // later auxiliary request can prime a replacement when the option remains on.
    if (!isAppQuitting()) {
      const hasRealWindow = [...productWindows].some(
        (candidate) => !candidate.isDestroyed() && !isWarmWindow(candidate)
      )
      if (!hasRealWindow) {
        for (const candidate of [...productWindows]) {
          if (!candidate.isDestroyed() && isWarmWindow(candidate)) {
            candidate.destroy()
          }
        }
      }
    }
  })
}
