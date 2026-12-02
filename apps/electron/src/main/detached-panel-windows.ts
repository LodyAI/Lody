import {
  BrowserWindow,
  screen,
  type BrowserWindowConstructorOptions,
  type HandlerDetails,
  type WindowOpenHandlerResponse
} from 'electron'
import { randomUUID } from 'node:crypto'
import {
  IPC_PUSH_CHANNELS,
  type DetachedPanelWindowAction,
  type DetachedPanelWindowOptions
} from '@lody/shared/electron-ipc'
import { focusMainWindow } from './window'
import { isAppQuitting, markCompanionWindow, registerProductWindow } from './window-state'

const DETACHED_PANEL_NAME_PREFIX = 'lody-detached-panel-'
const MAX_DETACHED_WINDOWS_PER_OWNER = 12
const PREPARATION_TTL_MS = 5_000
const REVEAL_DEADLINE_MS = 2_000

type PreparedDetachedPanel = {
  owner: BrowserWindow
  name: string
  options: DetachedPanelWindowOptions
  createdAt: number
}

type DetachedPanelRecord = {
  owner: BrowserWindow
  window: BrowserWindow
  name: string
  ready: boolean
  cancelReveal: () => void
}

const preparations = new Map<string, PreparedDetachedPanel>()
const detachedWindows = new Map<string, DetachedPanelRecord>()

function pruneExpiredPreparations(now = performance.now()): void {
  for (const [name, entry] of preparations) {
    if (now - entry.createdAt > PREPARATION_TTL_MS || entry.owner.isDestroyed()) {
      preparations.delete(name)
    }
  }
}

function countOwnerDetachedWindows(owner: BrowserWindow): number {
  let count = 0
  for (const record of detachedWindows.values()) {
    if (record.owner === owner && !record.window.isDestroyed()) {
      count += 1
    }
  }
  return count
}

function computeDetachedWindowBounds(
  owner: BrowserWindow,
  options: DetachedPanelWindowOptions
): { x: number; y: number; width: number; height: number } {
  const referencePoint =
    options.screenX !== undefined && options.screenY !== undefined
      ? { x: Math.round(options.screenX), y: Math.round(options.screenY) }
      : (() => {
          const ownerBounds = owner.getBounds()
          return {
            x: Math.round(ownerBounds.x + ownerBounds.width / 2),
            y: Math.round(ownerBounds.y + ownerBounds.height / 2)
          }
        })()

  const workArea = screen.getDisplayNearestPoint(referencePoint).workArea
  const width = Math.min(options.width, workArea.width)
  const height = Math.min(options.height, workArea.height)

  const desiredX =
    options.screenX !== undefined
      ? Math.round(options.screenX - width / 2)
      : Math.round(owner.getBounds().x + owner.getBounds().width - width + 36)
  const desiredY =
    options.screenY !== undefined
      ? Math.round(options.screenY - 22)
      : Math.round(owner.getBounds().y + 36)

  const maxX = workArea.x + Math.max(0, workArea.width - width)
  const maxY = workArea.y + Math.max(0, workArea.height - height)
  return {
    x: Math.max(workArea.x, Math.min(desiredX, maxX)),
    y: Math.max(workArea.y, Math.min(desiredY, maxY)),
    width,
    height
  }
}

export function prepareDetachedPanelWindow(
  owner: BrowserWindow,
  options: DetachedPanelWindowOptions
): string | null {
  if (isAppQuitting() || owner.isDestroyed()) return null
  pruneExpiredPreparations()
  if (countOwnerDetachedWindows(owner) >= MAX_DETACHED_WINDOWS_PER_OWNER) {
    return null
  }
  const name = `${DETACHED_PANEL_NAME_PREFIX}${randomUUID()}`
  preparations.set(name, {
    owner,
    name,
    options,
    createdAt: performance.now()
  })
  return name
}

export function allowDetachedPanelWindow(
  owner: BrowserWindow,
  details: HandlerDetails,
  baseOptions: BrowserWindowConstructorOptions
): WindowOpenHandlerResponse | undefined {
  if (details.url !== 'about:blank' || !details.frameName.startsWith(DETACHED_PANEL_NAME_PREFIX)) {
    return undefined
  }
  const preparation = preparations.get(details.frameName)
  if (!preparation || preparation.owner !== owner) {
    return { action: 'deny' }
  }
  preparations.delete(details.frameName)
  if (
    performance.now() - preparation.createdAt > PREPARATION_TTL_MS ||
    owner.isDestroyed() ||
    isAppQuitting() ||
    countOwnerDetachedWindows(owner) >= MAX_DETACHED_WINDOWS_PER_OWNER
  ) {
    return { action: 'deny' }
  }

  const bounds = computeDetachedWindowBounds(owner, preparation.options)
  const { name } = preparation
  return {
    action: 'allow',
    outlivesOpener: false,
    overrideBrowserWindowOptions: {
      ...baseOptions,
      ...bounds,
      minWidth: preparation.options.minWidth ?? 320,
      minHeight: preparation.options.minHeight ?? 280,
      title: preparation.options.title ?? 'Lody'
    },
    createWindow: (browserOptions) => {
      const window = new BrowserWindow(browserOptions)
      const record: DetachedPanelRecord = {
        owner,
        window,
        name,
        ready: false,
        cancelReveal: () => {}
      }
      detachedWindows.set(name, record)
      registerProductWindow(window, false)
      markCompanionWindow(window, owner)

      const blockNavigation = (event: { preventDefault(): void }) => event.preventDefault()
      window.webContents.on('will-navigate', blockNavigation)
      window.webContents.on('will-frame-navigate', blockNavigation)
      window.webContents.on('will-redirect', blockNavigation)
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

      const ownerContents = owner.webContents
      const sendFullscreen = () => {
        if (!ownerContents.isDestroyed()) {
          ownerContents.send(IPC_PUSH_CHANNELS.appDetachedPanelFullscreen, {
            name,
            fullscreen: window.isFullScreen()
          })
        }
      }
      window.on('enter-full-screen', sendFullscreen)
      window.on('leave-full-screen', sendFullscreen)

      const revealNow = () => {
        if (record.ready || window.isDestroyed()) return
        record.ready = true
        record.cancelReveal()
        focusMainWindow(window)
      }
      const revealDeadline = setTimeout(revealNow, REVEAL_DEADLINE_MS)
      record.cancelReveal = () => clearTimeout(revealDeadline)

      const destroyOnOwnerLoss = () => {
        clearTimeout(revealDeadline)
        detachedWindows.delete(name)
        if (!window.isDestroyed()) window.destroy()
      }
      owner.once('closed', destroyOnOwnerLoss)
      ownerContents.once('render-process-gone', destroyOnOwnerLoss)
      ownerContents.once('did-navigate', destroyOnOwnerLoss)

      window.once('closed', () => {
        clearTimeout(revealDeadline)
        owner.removeListener('closed', destroyOnOwnerLoss)
        if (!ownerContents.isDestroyed()) {
          ownerContents.removeListener('render-process-gone', destroyOnOwnerLoss)
          ownerContents.removeListener('did-navigate', destroyOnOwnerLoss)
        }
        if (detachedWindows.get(name) === record) {
          detachedWindows.delete(name)
        }
      })

      return window.webContents
    }
  }
}

export function updateDetachedPanelWindow(
  owner: BrowserWindow,
  name: string,
  action: DetachedPanelWindowAction
): boolean {
  const record = detachedWindows.get(name)
  if (!record || record.owner !== owner || record.window.isDestroyed()) {
    throw new Error('Unknown detached panel window')
  }
  switch (action.type) {
    case 'show':
      if (!record.ready) {
        record.ready = true
        record.cancelReveal()
      }
      focusMainWindow(record.window)
      return record.window.isAlwaysOnTop()
    case 'focus':
      focusMainWindow(record.window)
      return record.window.isAlwaysOnTop()
    case 'pin':
      record.window.setAlwaysOnTop(action.pinned)
      return record.window.isAlwaysOnTop()
    case 'close':
      record.window.close()
      return false
  }
}

export function getDetachedPanelWindow(owner: BrowserWindow, name: string): BrowserWindow | null {
  const record = detachedWindows.get(name)
  if (!record || record.owner !== owner || record.window.isDestroyed()) {
    return null
  }
  return record.window
}
