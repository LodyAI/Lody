import { getCompanionWindowOwner, productWindows } from './window-state'
import { requestRendererReload } from './renderer-recovery'
import { app, BrowserWindow, Menu, shell } from 'electron'
import { closeFocusedTabOrWindow } from './close-focused-tab-or-window'
import {
  toPassthroughMenuTemplate,
  windowShortcuts,
  type PassthroughRoleActions,
  type WindowShortcutMode
} from './window-shortcuts'
import type { AppUpdaterService } from './services/app-updater-service'
import { toSiteLocalePrefix, type SupportedLanguage } from '@lody/shared/language'
import {
  getAppLanguage,
  onAppLanguageChange,
  setAppLanguage,
  translateAppText,
  translateMenu
} from './app-language'

type SupportedLocale = SupportedLanguage

// Menus are drawn in the product language main currently speaks (`app-language.ts`).
export { translateAppText, translateMenu }

type SetupApplicationMenuOptions = {
  appUpdaterService: AppUpdaterService
  getMainWindow: () => BrowserWindow | null
  openOrFocusMainWindow: () => BrowserWindow
}

let menuOptions: SetupApplicationMenuOptions | null = null
let cachedNormalMenu: Menu | null = null
let cachedPassthroughMenu: Menu | null = null
let appliedMenuMode: WindowShortcutMode | null = null
let menuModeSubscriptionInstalled = false

function sendMenuAction(action: string): void {
  if (!menuOptions) {
    return
  }
  let window = BrowserWindow.getFocusedWindow() ?? menuOptions.getMainWindow()
  if (!window || window.isDestroyed()) {
    window = menuOptions.openOrFocusMainWindow()
  }
  const contents = (getCompanionWindowOwner(window) ?? window).webContents
  if (contents.isDestroyed()) {
    return
  }
  if (contents.isLoading()) {
    contents.once('did-finish-load', () => {
      if (!contents.isDestroyed()) {
        contents.send('app.menuAction', action)
      }
    })
    return
  }
  contents.send('app.menuAction', action)
}

function handleCloseFocusedTabOrWindow(targetWindow?: Electron.BaseWindow): void {
  const focused =
    targetWindow && 'webContents' in targetWindow
      ? (targetWindow as BrowserWindow)
      : BrowserWindow.getFocusedWindow()
  closeFocusedTabOrWindow({
    focused,
    mainWindow:
      focused && productWindows.has(focused) && !getCompanionWindowOwner(focused)
        ? focused
        : (menuOptions?.getMainWindow() ?? null),
    sendCloseCurrentTabOrWindow: () => sendMenuAction('close-current-tab-or-window')
  })
}

function resolveMenuTargetWindow(window?: Electron.BaseWindow): BrowserWindow | null {
  return window instanceof BrowserWindow ? window : BrowserWindow.getFocusedWindow()
}

function passthroughRoleActions(): PassthroughRoleActions {
  return {
    toggleDevTools: {
      label: translateAppText('desktop.menu.toggleDevTools'),
      click: (_item, window) => {
        resolveMenuTargetWindow(window)?.webContents.toggleDevTools()
      }
    },
    resetZoom: {
      label: translateAppText('desktop.menu.actualSize'),
      click: (_item, window) => {
        resolveMenuTargetWindow(window)?.webContents.setZoomLevel(0)
      }
    },
    zoomIn: {
      label: translateAppText('desktop.menu.zoomIn'),
      click: (_item, window) => {
        const target = resolveMenuTargetWindow(window)
        if (target) target.webContents.setZoomLevel(target.webContents.getZoomLevel() + 0.5)
      }
    },
    zoomOut: {
      label: translateAppText('desktop.menu.zoomOut'),
      click: (_item, window) => {
        const target = resolveMenuTargetWindow(window)
        if (target) target.webContents.setZoomLevel(target.webContents.getZoomLevel() - 0.5)
      }
    },
    togglefullscreen: {
      label: translateAppText('desktop.menu.toggleFullScreen'),
      click: (_item, window) => {
        const target = resolveMenuTargetWindow(window)
        if (target) target.setFullScreen(!target.isFullScreen())
      }
    },
    minimize: {
      label: translateAppText('desktop.menu.minimize'),
      click: (_item, window) => {
        resolveMenuTargetWindow(window)?.minimize()
      }
    }
  }
}

function buildMenuTemplate(
  options: SetupApplicationMenuOptions,
  locale: SupportedLocale
): Electron.MenuItemConstructorOptions[] {
  const { appUpdaterService } = options
  const isMac = process.platform === 'darwin'
  const appName = app.name

  return [
    // App menu (Lody) — macOS only
    ...(isMac
      ? [
          {
            label: appName,
            submenu: [
              {
                label: translateAppText('menu.about', { appName }),
                click: () => sendMenuAction('about')
              },
              { type: 'separator' as const },
              {
                label: translateAppText('menu.settings'),
                accelerator: 'CmdOrCtrl+,' as const,
                // Show ⌘, in the menu but don't register the accelerator — the renderer's
                // command registry owns the binding (so it shows + is rebindable in the
                // keyboard-shortcuts settings page). Clicking the item still works.
                registerAccelerator: false,
                click: () => sendMenuAction('settings')
              },
              {
                label: translateAppText('menu.checkForUpdates'),
                click: () => {
                  void appUpdaterService.checkForUpdates()
                  sendMenuAction('check-updates')
                }
              },
              { type: 'separator' as const },
              { role: 'services' as const },
              { type: 'separator' as const },
              { role: 'hide' as const },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
              { role: 'quit' as const }
            ] as Electron.MenuItemConstructorOptions[]
          }
        ]
      : []),

    // File menu
    {
      label: translateAppText('menu.file'),
      submenu: [
        {
          label: translateAppText('menu.openProject'),
          accelerator: 'CmdOrCtrl+O',
          click: () => sendMenuAction('import-project')
        },
        {
          label: translateAppText('menu.newSession'),
          accelerator: 'CmdOrCtrl+N',
          click: () => sendMenuAction('new-session')
        },
        {
          label: translateAppText('menu.close'),
          accelerator: 'CmdOrCtrl+W',
          click: (_item, targetWindow) => handleCloseFocusedTabOrWindow(targetWindow)
        },
        ...(isMac
          ? []
          : [
              { type: 'separator' as const },
              {
                label: translateAppText('menu.settings'),
                accelerator: 'CmdOrCtrl+,' as const,
                // See the macOS Settings item above — display ⌘, but let the renderer
                // command registry own the binding.
                registerAccelerator: false,
                click: () => sendMenuAction('settings')
              },
              {
                label: translateAppText('menu.checkForUpdates'),
                click: () => {
                  void appUpdaterService.checkForUpdates()
                  sendMenuAction('check-updates')
                }
              },
              { type: 'separator' as const },
              { role: 'quit' as const }
            ])
      ] as Electron.MenuItemConstructorOptions[]
    },

    // Edit menu
    {
      label: translateAppText('menu.edit'),
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'delete' },
        { type: 'separator' },
        { role: 'selectAll' },
        ...(isMac
          ? [
              { type: 'separator' as const },
              {
                label: translateAppText('desktop.menu.speech'),
                submenu: [{ role: 'startSpeaking' as const }, { role: 'stopSpeaking' as const }]
              }
            ]
          : [])
      ] as Electron.MenuItemConstructorOptions[]
    },

    // View menu
    {
      label: translateAppText('menu.view'),
      submenu: [
        {
          label: translateAppText('menu.reload'),
          accelerator: 'CmdOrCtrl+R',
          click: (_item, window) => {
            if (window instanceof BrowserWindow) requestRendererReload(window)
          }
        },
        {
          label: translateAppText('menu.forceReload'),
          accelerator: 'CmdOrCtrl+Shift+R',
          click: (_item, window) => {
            if (window instanceof BrowserWindow)
              requestRendererReload(window, { ignoreCache: true })
          }
        },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },

    // Window menu
    {
      label: translateAppText('menu.window'),
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        ...(isMac
          ? [
              { type: 'separator' as const },
              { role: 'front' as const },
              { type: 'separator' as const },
              { role: 'window' as const }
            ]
          : [
              {
                label: translateAppText('menu.closeWindow'),
                click: (_item: Electron.MenuItem, target?: Electron.BaseWindow) =>
                  (target ?? BrowserWindow.getFocusedWindow())?.close()
              }
            ])
      ] as Electron.MenuItemConstructorOptions[]
    },

    // Help menu
    {
      label: translateAppText('menu.help'),
      role: 'help' as const,
      submenu: [
        {
          label: translateAppText('menu.documentation'),
          click: () => {
            void shell.openExternal(`https://lody.ai${toSiteLocalePrefix(locale)}/docs`)
          }
        },
        {
          label: translateAppText('menu.feedback'),
          click: () => sendMenuAction('feedback')
        }
      ]
    }
  ]
}

function applyApplicationMenuMode(nextMode: WindowShortcutMode, force = false): void {
  if (!cachedNormalMenu || !cachedPassthroughMenu) return
  if (!force && appliedMenuMode === nextMode) return
  appliedMenuMode = nextMode
  Menu.setApplicationMenu(nextMode === 'passthrough' ? cachedPassthroughMenu : cachedNormalMenu)
}

function buildAndSetMenu(): void {
  if (!menuOptions) {
    return
  }
  const normalTemplate = buildMenuTemplate(menuOptions, getAppLanguage())
  cachedNormalMenu = Menu.buildFromTemplate(normalTemplate)
  cachedPassthroughMenu = Menu.buildFromTemplate(
    toPassthroughMenuTemplate(normalTemplate, passthroughRoleActions())
  )
  applyApplicationMenuMode(windowShortcuts.getActiveMenuMode(), true)
}

export function setupApplicationMenu(options: SetupApplicationMenuOptions): void {
  menuOptions = options
  if (!menuModeSubscriptionInstalled) {
    menuModeSubscriptionInstalled = true
    windowShortcuts.subscribeActiveMenuMode((mode) => applyApplicationMenuMode(mode))
    onAppLanguageChange(() => buildAndSetMenu())
  }
  buildAndSetMenu()
}

/** The renderer's chosen product language; every main-process surface redraws in it. */
export function setMenuLanguage(locale: string): void {
  setAppLanguage(locale)
}
