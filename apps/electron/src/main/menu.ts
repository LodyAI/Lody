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
import {
  normalizeSupportedLanguage,
  toSiteLocalePrefix,
  type SupportedLanguage
} from '@lody/shared/language'
import en from '../../../../locales/en.json'

type SupportedLocale = SupportedLanguage

const localeResources: Partial<Record<SupportedLocale, Record<string, string>>> = {
  en: en as Record<string, string>
}

const DEFERRED_LOCALE_LOADERS: Record<
  Exclude<SupportedLocale, 'en'>,
  () => Promise<{ default: Record<string, string> }>
> = {
  zh_CN: () =>
    import('../../../../locales/zh_CN.json') as Promise<{ default: Record<string, string> }>,
  zh_Hant: () =>
    import('../../../../locales/zh_Hant.json') as Promise<{ default: Record<string, string> }>,
  ja: () => import('../../../../locales/ja.json') as Promise<{ default: Record<string, string> }>,
  ko: () => import('../../../../locales/ko.json') as Promise<{ default: Record<string, string> }>,
  es: () => import('../../../../locales/es.json') as Promise<{ default: Record<string, string> }>,
  fr: () => import('../../../../locales/fr.json') as Promise<{ default: Record<string, string> }>,
  ru: () => import('../../../../locales/ru.json') as Promise<{ default: Record<string, string> }>
}

const localeLoadPromises = new Map<SupportedLocale, Promise<void>>()

function ensureMenuLocaleLoaded(locale: SupportedLocale): Promise<void> {
  if (localeResources[locale]) {
    return Promise.resolve()
  }
  let pending = localeLoadPromises.get(locale)
  if (!pending) {
    pending = (async () => {
      const loader = locale === 'en' ? undefined : DEFERRED_LOCALE_LOADERS[locale]
      if (!loader) return
      const mod = await loader()
      localeResources[locale] = mod.default
    })()
    localeLoadPromises.set(locale, pending)
    pending.catch(() => localeLoadPromises.delete(locale))
  }
  return pending
}

function t(locale: SupportedLocale, key: string, vars?: Record<string, string>): string {
  const resources = localeResources[locale] ?? localeResources.en!
  let value = resources[key] ?? localeResources.en![key] ?? key
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      value = value.replace(`{{${k}}}`, v)
    }
  }
  return value
}

type SetupApplicationMenuOptions = {
  appUpdaterService: AppUpdaterService
  getMainWindow: () => BrowserWindow | null
  openOrFocusMainWindow: () => BrowserWindow
}

let currentLocale: SupportedLocale = 'en'
let latestMenuLocaleRequest = 0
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

const PASSTHROUGH_ROLE_ACTIONS: PassthroughRoleActions = {
  toggleDevTools: {
    label: 'Toggle Developer Tools',
    click: (_item, window) => {
      resolveMenuTargetWindow(window)?.webContents.toggleDevTools()
    }
  },
  resetZoom: {
    label: 'Actual Size',
    click: (_item, window) => {
      resolveMenuTargetWindow(window)?.webContents.setZoomLevel(0)
    }
  },
  zoomIn: {
    label: 'Zoom In',
    click: (_item, window) => {
      const target = resolveMenuTargetWindow(window)
      if (target) target.webContents.setZoomLevel(target.webContents.getZoomLevel() + 0.5)
    }
  },
  zoomOut: {
    label: 'Zoom Out',
    click: (_item, window) => {
      const target = resolveMenuTargetWindow(window)
      if (target) target.webContents.setZoomLevel(target.webContents.getZoomLevel() - 0.5)
    }
  },
  togglefullscreen: {
    label: 'Toggle Full Screen',
    click: (_item, window) => {
      const target = resolveMenuTargetWindow(window)
      if (target) target.setFullScreen(!target.isFullScreen())
    }
  },
  minimize: {
    label: 'Minimize',
    click: (_item, window) => {
      resolveMenuTargetWindow(window)?.minimize()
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
                label: t(locale, 'menu.about', { appName }),
                click: () => sendMenuAction('about')
              },
              { type: 'separator' as const },
              {
                label: t(locale, 'menu.settings'),
                accelerator: 'CmdOrCtrl+,' as const,
                // Show ⌘, in the menu but don't register the accelerator — the renderer's
                // command registry owns the binding (so it shows + is rebindable in the
                // keyboard-shortcuts settings page). Clicking the item still works.
                registerAccelerator: false,
                click: () => sendMenuAction('settings')
              },
              {
                label: t(locale, 'menu.checkForUpdates'),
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
      label: t(locale, 'menu.file'),
      submenu: [
        {
          label: t(locale, 'menu.openProject'),
          accelerator: 'CmdOrCtrl+O',
          click: () => sendMenuAction('import-project')
        },
        {
          label: t(locale, 'menu.newSession'),
          accelerator: 'CmdOrCtrl+N',
          click: () => sendMenuAction('new-session')
        },
        {
          label: t(locale, 'menu.close'),
          accelerator: 'CmdOrCtrl+W',
          click: (_item, targetWindow) => handleCloseFocusedTabOrWindow(targetWindow)
        },
        ...(isMac
          ? []
          : [
              { type: 'separator' as const },
              {
                label: t(locale, 'menu.settings'),
                accelerator: 'CmdOrCtrl+,' as const,
                // See the macOS Settings item above — display ⌘, but let the renderer
                // command registry own the binding.
                registerAccelerator: false,
                click: () => sendMenuAction('settings')
              },
              {
                label: t(locale, 'menu.checkForUpdates'),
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
      label: t(locale, 'menu.edit'),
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
                label: 'Speech',
                submenu: [{ role: 'startSpeaking' as const }, { role: 'stopSpeaking' as const }]
              }
            ]
          : [])
      ] as Electron.MenuItemConstructorOptions[]
    },

    // View menu
    {
      label: t(locale, 'menu.view'),
      submenu: [
        {
          label: t(locale, 'menu.reload'),
          accelerator: 'CmdOrCtrl+R',
          click: (_item, window) => {
            if (window instanceof BrowserWindow) requestRendererReload(window)
          }
        },
        {
          label: t(locale, 'menu.forceReload'),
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
      label: t(locale, 'menu.window'),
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
                label: t(locale, 'menu.closeWindow'),
                click: (_item: Electron.MenuItem, target?: Electron.BaseWindow) =>
                  (target ?? BrowserWindow.getFocusedWindow())?.close()
              }
            ])
      ] as Electron.MenuItemConstructorOptions[]
    },

    // Help menu
    {
      label: t(locale, 'menu.help'),
      role: 'help' as const,
      submenu: [
        {
          label: t(locale, 'menu.documentation'),
          click: () => {
            void shell.openExternal(`https://lody.ai${toSiteLocalePrefix(locale)}/docs`)
          }
        },
        {
          label: t(locale, 'menu.feedback'),
          click: () => {
            void shell.openExternal('https://feedback.lody.ai')
          }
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
  const normalTemplate = buildMenuTemplate(menuOptions, currentLocale)
  cachedNormalMenu = Menu.buildFromTemplate(normalTemplate)
  cachedPassthroughMenu = Menu.buildFromTemplate(
    toPassthroughMenuTemplate(normalTemplate, PASSTHROUGH_ROLE_ACTIONS)
  )
  applyApplicationMenuMode(windowShortcuts.getActiveMenuMode(), true)
}

export function setupApplicationMenu(options: SetupApplicationMenuOptions): void {
  menuOptions = options
  if (!menuModeSubscriptionInstalled) {
    menuModeSubscriptionInstalled = true
    windowShortcuts.subscribeActiveMenuMode((mode) => applyApplicationMenuMode(mode))
  }
  buildAndSetMenu()
}

/**
 * Translate into the product language the menus are currently drawn in. Exposed
 * so the window context menu (`context-menu.ts`) speaks that same language
 * without owning a second copy of the locale state.
 */
export function translateMenu(key: string, fallback: string): string {
  const resources = localeResources[currentLocale] ?? localeResources.en!
  return resources[key] ?? localeResources.en![key] ?? fallback
}

export function setMenuLanguage(locale: string): void {
  const requestId = ++latestMenuLocaleRequest
  const nextLocale = normalizeSupportedLanguage(locale) ?? 'en'
  currentLocale = nextLocale
  if (localeResources[nextLocale]) {
    buildAndSetMenu()
    return
  }
  buildAndSetMenu()
  void ensureMenuLocaleLoaded(nextLocale)
    .then(() => {
      if (requestId === latestMenuLocaleRequest) {
        buildAndSetMenu()
      }
    })
    .catch((error: unknown) => {
      console.warn(`[menu] Failed to load locale ${nextLocale}:`, error)
    })
}

export function translateAppText(key: string): string {
  return t(currentLocale, key)
}
