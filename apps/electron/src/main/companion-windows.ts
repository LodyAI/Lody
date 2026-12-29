import {
  BrowserWindow,
  nativeTheme,
  type BrowserWindowConstructorOptions,
  type Event as ElectronEvent,
  type HandlerDetails,
  type WebFrameMain,
  type WindowOpenHandlerResponse
} from 'electron'
import { IPC_PUSH_CHANNELS } from '@lody/shared/electron-ipc'
import { installContextMenu } from './context-menu'
import { isAppQuitting, markCompanionWindow, registerProductWindow } from './window-state'
import { getBaseWindowChromeOptions } from './window-theme'

export type CompanionWindowHandle = {
  readonly owner: BrowserWindow
  readonly window: BrowserWindow
  readonly name: string
  readonly openedAt: number
  isReady: () => boolean
  reveal: () => boolean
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
    ...getBaseWindowChromeOptions(theme, process.platform),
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
  allowFrameNavigation?: (event: {
    url: string
    isMainFrame: boolean
    frame: WebFrameMain | null
    initiator?: WebFrameMain | null
  }) => boolean
  onWindowOpen?: (details: HandlerDetails) => void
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
      let ready = false
      let deadline: ReturnType<typeof setTimeout> | null = null
      const cancelReveal = () => {
        if (deadline !== null) {
          clearTimeout(deadline)
          deadline = null
        }
      }
      const handle: CompanionWindowHandle = {
        owner,
        window,
        name,
        openedAt,
        isReady: () => ready,
        reveal: () => {
          if (ready) return false
          ready = true
          cancelReveal()
          return true
        }
      }
      registerProductWindow(window, false)
      markCompanionWindow(window, owner)
      installContextMenu(window)

      const blockNavigation = (event: ElectronEvent) => event.preventDefault()
      window.webContents.on('will-navigate', blockNavigation)
      window.webContents.on('will-frame-navigate', (event) => {
        if (!params.allowFrameNavigation?.(event)) event.preventDefault()
      })
      window.webContents.on('will-redirect', blockNavigation)
      window.webContents.setWindowOpenHandler((details) => {
        params.onWindowOpen?.(details)
        return { action: 'deny' }
      })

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

      deadline = setTimeout(() => {
        deadline = null
        if (ready || window.isDestroyed() || isAppQuitting()) return
        params.onRevealTimeout(handle)
      }, params.revealDeadlineMs)

      params.onCreated(handle)

      const unsubscribeOwnerLoss = subscribeOwnerLoss(owner, () => {
        cancelReveal()
        params.onOwnerLoss(handle)
      })

      window.once('closed', () => {
        cancelReveal()
        unsubscribeOwnerLoss()
        params.onClosed(handle)
      })

      return window.webContents
    }
  }
}
