import { createRequire } from 'node:module'
import { join } from 'node:path'
import { app, type BrowserWindow } from 'electron'
import { getMacWindowButtonPosition } from './window-theme'

type WindowButtons = { setCompact(handle: Buffer, compact: boolean): boolean }
const layouts = new WeakMap<BrowserWindow, () => void>()

/** Only the sender's window changes. Other windows retain the platform spacing. */
export function setNavigationRailVisible(window: BrowserWindow, visible: boolean): void {
  if (process.platform !== 'darwin') return
  const previous = layouts.get(window)
  if (previous) {
    if (!visible) previous()
    return
  }
  if (!visible) return

  const directory = app.isPackaged
    ? process.resourcesPath
    : join(__dirname, '../../native/window-buttons/build')
  const file = join(directory, 'window_buttons.node')
  const buttons = createRequire(file)(file) as WindowButtons
  const restore = () => {
    layouts.delete(window)
    window.webContents.off('did-start-navigation', resetOnNavigation)
    if (window.isDestroyed()) return
    buttons.setCompact(window.getNativeWindowHandle(), false)
    window.setWindowButtonPosition(getMacWindowButtonPosition(false))
  }
  // A document reload skips React cleanup. Same-document tab switches keep the rail.
  const resetOnNavigation = (
    event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>
  ) => {
    if (event.isMainFrame && !event.isSameDocument) restore()
  }

  window.setWindowButtonPosition(getMacWindowButtonPosition(true))
  // AppKit owns relayout on title changes and resizes. The native observer
  // maintains spacing until the rail leaves this window.
  if (!buttons.setCompact(window.getNativeWindowHandle(), true)) {
    window.setWindowButtonPosition(getMacWindowButtonPosition(false))
    throw new Error('Native window buttons are unavailable')
  }
  window.webContents.on('did-start-navigation', resetOnNavigation)
  layouts.set(window, restore)
}
