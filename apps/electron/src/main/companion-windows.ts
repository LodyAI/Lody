import {
  BrowserWindow,
  nativeTheme,
  type BrowserWindowConstructorOptions,
  type WindowOpenHandlerResponse
} from 'electron'
import { IPC_PUSH_CHANNELS } from '@lody/shared/electron-ipc'
import { installContextMenu } from './context-menu'
import { isAppQuitting, markCompanionWindow, registerProductWindow } from './window-state'
import { getMainWindowBackgroundColor, getMainWindowTitleBarOverlay } from './window-theme'

export type CompanionWindowHandle = {
  owner: BrowserWindow
  window: BrowserWindow
  name: string
  ready: boolean
  openedAt: number
  cancelReveal: () => void
}

type OwnerLossFanout = {
  callbacks: Set<() => void>
  detach: () => void
}

const ownerLossFanouts = new WeakMap<BrowserWindow, OwnerLossFanout>()

function subscribeOwnerLoss(owner: BrowserWindow, callback: () => void): () => void {
  let fanout = ownerLossFanouts.get(owner)
  if (!fanout) {
    const callbacks = new Set<() => void>()
    const ownerContents = owner.webContents
    const trigger = () => {
      const snapshot = [...callbacks]
      callbacks.clear()
      ownerLossFanouts.delete(owner)
      detach()
      for (const fn of snapshot) fn()
    }
    const detach = () => {
      owner.removeListener('closed', trigger)
      if (!ownerContents.isDestroyed()) {
        ownerContents.removeListener('render-process-gone', trigger)
        ownerContents.removeListener('did-navigate', trigger)
      }
    }
    owner.once('closed', trigger)
    ownerContents.once('render-process-gone', trigger)
    ownerContents.once('did-navigate', trigger)
    fanout = { callbacks, detach }
    ownerLossFanouts.set(owner, fanout)
  }
  fanout.callbacks.add(callback)
  return () => {
    const current = ownerLossFanouts.get(owner)
    if (!current) return
    current.callbacks.delete(callback)
    if (current.callbacks.size === 0) {
      ownerLossFanouts.delete(owner)
      current.detach()
    }
  }
}

export function buildCompanionBaseOptions(): BrowserWindowConstructorOptions {
  const theme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
  return {
    show: false,
    backgroundColor: getMainWindowBackgroundColor(theme),
    autoHideMenuBar: true,
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 16 } }
      : {}),
    ...(process.platform === 'win32'
      ? {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: getMainWindowTitleBarOverlay(theme)
        }
      : {}),
    webPreferences: { sandbox: false, nodeIntegration: false, contextIsolation: true }
  }
}

export function createCompanionWindowResponse(params: {
  owner: BrowserWindow
  name: string
  openedAt: number
  outlivesOpener: boolean
  revealDeadlineMs: number
  overrideBrowserWindowOptions: BrowserWindowConstructorOptions
  onCreated: (handle: CompanionWindowHandle) => void
  onRevealTimeout: (handle: CompanionWindowHandle) => void
  onOwnerLoss: (handle: CompanionWindowHandle) => void
  onClosed: (handle: CompanionWindowHandle) => void
}): WindowOpenHandlerResponse {
  const { owner, name, openedAt } = params
  return {
    action: 'allow',
    outlivesOpener: params.outlivesOpener,
    overrideBrowserWindowOptions: {
      ...buildCompanionBaseOptions(),
      ...params.overrideBrowserWindowOptions
    },
    createWindow: (browserOptions) => {
      const window = new BrowserWindow(browserOptions)
      const handle: CompanionWindowHandle = {
        owner,
        window,
        name,
        ready: false,
        openedAt,
        cancelReveal: () => {}
      }
      registerProductWindow(window, false)
      markCompanionWindow(window, owner)
      installContextMenu(window)

      const blockNavigation = (event: { preventDefault(): void }) => event.preventDefault()
      window.webContents.on('will-navigate', blockNavigation)
      window.webContents.on('will-frame-navigate', blockNavigation)
      window.webContents.on('will-redirect', blockNavigation)
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

      const ownerContents = owner.webContents
      const sendFullscreen = () => {
        if (!ownerContents.isDestroyed()) {
          ownerContents.send(IPC_PUSH_CHANNELS.appCompanionFullscreen, {
            name,
            fullscreen: window.isFullScreen()
          })
        }
      }
      window.on('enter-full-screen', sendFullscreen)
      window.on('leave-full-screen', sendFullscreen)

      const deadline = setTimeout(() => {
        if (handle.ready || window.isDestroyed() || isAppQuitting()) return
        params.onRevealTimeout(handle)
      }, params.revealDeadlineMs)
      handle.cancelReveal = () => clearTimeout(deadline)

      params.onCreated(handle)

      const unsubscribeOwnerLoss = subscribeOwnerLoss(owner, () => {
        clearTimeout(deadline)
        params.onOwnerLoss(handle)
      })

      window.once('closed', () => {
        clearTimeout(deadline)
        unsubscribeOwnerLoss()
        params.onClosed(handle)
      })

      return window.webContents
    }
  }
}
