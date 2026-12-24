import { app, Menu, Tray, nativeImage, type BrowserWindow } from 'electron'
import { formatUnknownError } from '../utils'
import { onAppLanguageChange, translateAppText } from '../app-language'

type WindowsTrayServiceOptions = {
  iconPath: string
  productName: string
  openOrFocusMainWindow: () => BrowserWindow
}

export class WindowsTrayService {
  private tray: Tray | null = null
  private stopLanguageListener: (() => void) | null = null

  constructor(private readonly options: WindowsTrayServiceOptions) {}

  start(): boolean {
    if (process.platform !== 'win32') {
      return false
    }

    if (this.tray) {
      return true
    }

    try {
      const trayIcon = nativeImage.createFromPath(this.options.iconPath)
      this.tray = trayIcon.isEmpty() ? new Tray(this.options.iconPath) : new Tray(trayIcon)
    } catch (error) {
      console.warn(`[Tray] Failed to create tray icon: ${formatUnknownError(error)}`)
      return false
    }

    this.tray.setToolTip(this.options.productName)
    this.tray.setContextMenu(this.buildContextMenu())
    // The tray outlives the renderer that chooses the language, so it redraws itself.
    this.stopLanguageListener = onAppLanguageChange(() => {
      this.tray?.setContextMenu(this.buildContextMenu())
    })
    // Left click opens the app directly; the context menu stays on right click.
    this.tray.on('click', () => {
      this.options.openOrFocusMainWindow()
    })

    return true
  }

  stop(): void {
    if (!this.tray) {
      return
    }
    this.stopLanguageListener?.()
    this.stopLanguageListener = null
    this.tray.destroy()
    this.tray = null
  }

  private buildContextMenu(): Menu {
    return Menu.buildFromTemplate([
      {
        label: translateAppText('desktop.tray.open', { appName: this.options.productName }),
        click: () => {
          this.options.openOrFocusMainWindow()
        }
      },
      {
        label: translateAppText('desktop.tray.openDevTools'),
        click: () => {
          this.openDevTools()
        }
      },
      { type: 'separator' },
      {
        label: translateAppText('desktop.tray.quit'),
        click: () => {
          app.quit()
        }
      }
    ])
  }

  private openDevTools(): void {
    try {
      const window = this.options.openOrFocusMainWindow()
      if (window.isDestroyed() || window.webContents.isDestroyed()) {
        console.warn('[Tray] Open DevTools ignored because the main window is destroyed')
        return
      }

      if (!window.webContents.isDevToolsOpened()) {
        console.info('[Tray] Opening DevTools for main window')
        window.webContents.openDevTools({ mode: 'detach', activate: true })
      } else {
        console.info('[Tray] Focusing existing DevTools for main window')
      }

      setTimeout(() => {
        if (window.isDestroyed() || window.webContents.isDestroyed()) {
          return
        }
        window.webContents.devToolsWebContents?.focus()
      }, 0)
    } catch (error) {
      console.warn(`[Tray] Failed to open DevTools: ${formatUnknownError(error)}`)
    }
  }
}
