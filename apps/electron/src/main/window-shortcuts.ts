import type { BrowserWindow, MenuItemConstructorOptions } from 'electron'

export type WindowShortcutMode = 'normal' | 'passthrough'

export type WindowShortcutInput = {
  type: string
  key: string
  code: string
  meta: boolean
  control: boolean
  alt: boolean
  shift: boolean
  isAutoRepeat: boolean
}

export type WindowInputAction =
  | { readonly kind: 'passthrough' }
  | { readonly kind: 'exit-docked-focus' }
  | { readonly kind: 'toggle-devtools' }
  | { readonly kind: 'reload'; readonly ignoreCache: boolean }

export type DockedFocusLease = {
  readonly release: () => void
}

type WindowShortcutState =
  | { readonly kind: 'passthrough-window' }
  | {
      readonly kind: 'docked'
      rendererFocused: boolean
      readonly publicBrowsers: Map<string, () => void>
    }

type InputEventLike = { preventDefault: () => void }

type WebContentsLike = {
  isDestroyed: () => boolean
  toggleDevTools: () => void
  on(
    event: 'before-input-event',
    listener: (event: InputEventLike, input: WindowShortcutInput) => void
  ): unknown
  on(event: 'render-process-gone', listener: () => void): unknown
  on(
    event: 'did-start-navigation',
    listener: (_event: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean) => void
  ): unknown
}

export type ShortcutWindowLike = {
  isDestroyed: () => boolean
  webContents: WebContentsLike
  once(event: 'closed', listener: () => void): unknown
}

export type ShortcutAppLike<W extends ShortcutWindowLike> = {
  on(event: 'browser-window-created', listener: (_event: unknown, window: W) => void): unknown
  on(event: 'browser-window-focus', listener: (_event: unknown, window: W) => void): unknown
  on(event: 'browser-window-blur', listener: () => void): unknown
}

function isPlainEscapeKeyDown(input: WindowShortcutInput): boolean {
  return (
    input.type === 'keyDown' &&
    input.key === 'Escape' &&
    !input.meta &&
    !input.control &&
    !input.alt &&
    !input.shift &&
    !input.isAutoRepeat
  )
}

function isDevToolsF12KeyDown(input: WindowShortcutInput): boolean {
  return (
    input.type === 'keyDown' &&
    input.code === 'F12' &&
    !input.meta &&
    !input.control &&
    !input.alt &&
    !input.shift &&
    !input.isAutoRepeat
  )
}

function isReloadKeyDown(input: WindowShortcutInput, platform: NodeJS.Platform): boolean {
  const primaryModifier = platform === 'darwin' ? input.meta : input.control
  const secondaryModifier = platform === 'darwin' ? input.control : input.meta
  return (
    input.type === 'keyDown' &&
    input.code === 'KeyR' &&
    primaryModifier &&
    !secondaryModifier &&
    !input.alt &&
    !input.isAutoRepeat
  )
}

function hasDockedFocus(state: WindowShortcutState | undefined): boolean {
  return Boolean(
    state?.kind === 'docked' && (state.rendererFocused || state.publicBrowsers.size > 0)
  )
}

export function classifyWindowInput(
  state: WindowShortcutState | undefined,
  input: WindowShortcutInput,
  env: { readonly isDev: boolean; readonly platform: NodeJS.Platform }
): WindowInputAction {
  if (hasDockedFocus(state)) {
    return isPlainEscapeKeyDown(input) ? { kind: 'exit-docked-focus' } : { kind: 'passthrough' }
  }
  if (state?.kind === 'passthrough-window') {
    return { kind: 'passthrough' }
  }
  if (env.isDev && isDevToolsF12KeyDown(input)) {
    return { kind: 'toggle-devtools' }
  }
  if (isReloadKeyDown(input, env.platform)) {
    return { kind: 'reload', ignoreCache: input.shift }
  }
  return { kind: 'passthrough' }
}

export function createWindowShortcutController<W extends ShortcutWindowLike = BrowserWindow>() {
  const states = new WeakMap<W, WindowShortcutState>()
  const menuModeListeners = new Set<(mode: WindowShortcutMode) => void>()
  let getFocusedWindow: () => W | null = () => null
  let activeMenuMode: WindowShortcutMode = 'normal'
  let installed = false

  const modeForWindow = (window: W | null | undefined): WindowShortcutMode => {
    if (!window || window.isDestroyed()) return 'normal'
    const state = states.get(window)
    return state?.kind === 'passthrough-window' || hasDockedFocus(state) ? 'passthrough' : 'normal'
  }

  const syncActiveMenuMode = (target: W | null = getFocusedWindow()): void => {
    const next = modeForWindow(target)
    if (next === activeMenuMode) return
    activeMenuMode = next
    for (const listener of menuModeListeners) listener(next)
  }

  const ensureDockedState = (
    window: W
  ): Extract<WindowShortcutState, { readonly kind: 'docked' }> | null => {
    const existing = states.get(window)
    if (existing?.kind === 'passthrough-window') return null
    if (existing) return existing
    const next: Extract<WindowShortcutState, { readonly kind: 'docked' }> = {
      kind: 'docked',
      rendererFocused: false,
      publicBrowsers: new Map()
    }
    states.set(window, next)
    return next
  }

  const pruneIfIdle = (window: W, state: WindowShortcutState | undefined): void => {
    if (state?.kind === 'docked' && !state.rendererFocused && state.publicBrowsers.size === 0) {
      states.delete(window)
    }
  }

  const clearDockedRendererFocus = (window: W): void => {
    const state = states.get(window)
    if (state?.kind !== 'docked' || !state.rendererFocused) return
    state.rendererFocused = false
    pruneIfIdle(window, state)
    syncActiveMenuMode()
  }

  const clearDockedFocus = (window: W): boolean => {
    const state = states.get(window)
    if (state?.kind !== 'docked') return false
    const hadDocked = state.rendererFocused || state.publicBrowsers.size > 0
    const revocations = [...state.publicBrowsers.values()]
    state.rendererFocused = false
    state.publicBrowsers.clear()
    states.delete(window)
    for (const onRevoked of revocations) onRevoked()
    if (hadDocked) syncActiveMenuMode()
    return hadDocked
  }

  const clearWindow = (window: W): void => {
    const state = states.get(window)
    const revocations = state?.kind === 'docked' ? [...state.publicBrowsers.values()] : []
    states.delete(window)
    for (const onRevoked of revocations) onRevoked()
    syncActiveMenuMode()
  }

  return {
    install(
      app: ShortcutAppLike<W>,
      options: {
        readonly getFocusedWindow: () => W | null
        readonly isDev: boolean
        readonly platform: NodeJS.Platform
        readonly onReload: (window: W, reload: { ignoreCache: boolean }) => void
        readonly onDockedFocusExit: (window: W) => void
      }
    ): void {
      if (installed) return
      installed = true
      getFocusedWindow = options.getFocusedWindow
      app.on('browser-window-created', (_event, window) => {
        window.once('closed', () => clearWindow(window))
        window.webContents.on('render-process-gone', () => clearDockedRendererFocus(window))
        window.webContents.on('did-start-navigation', (_navEvent, _url, isInPlace, isMainFrame) => {
          if (isMainFrame && !isInPlace) clearDockedRendererFocus(window)
        })
        window.webContents.on('before-input-event', (event, input) => {
          const action = classifyWindowInput(states.get(window), input, options)
          switch (action.kind) {
            case 'exit-docked-focus':
              event.preventDefault()
              clearDockedFocus(window)
              options.onDockedFocusExit(window)
              return
            case 'toggle-devtools':
              event.preventDefault()
              window.webContents.toggleDevTools()
              return
            case 'reload':
              event.preventDefault()
              options.onReload(window, { ignoreCache: action.ignoreCache })
              return
            case 'passthrough':
              return
          }
        })
      })
      app.on('browser-window-focus', (_event, window) => syncActiveMenuMode(window))
      app.on('browser-window-blur', () => syncActiveMenuMode(getFocusedWindow()))
      syncActiveMenuMode(getFocusedWindow())
    },

    markPassthroughWindow(window: W): void {
      const existing = states.get(window)
      if (existing?.kind === 'passthrough-window') return
      const revocations = existing?.kind === 'docked' ? [...existing.publicBrowsers.values()] : []
      states.set(window, { kind: 'passthrough-window' })
      for (const onRevoked of revocations) onRevoked()
      syncActiveMenuMode()
    },

    setDockedRendererFocus(window: W, focused: boolean): void {
      if (!focused) {
        clearDockedRendererFocus(window)
        return
      }
      const state = ensureDockedState(window)
      if (!state || state.rendererFocused) return
      state.rendererFocused = true
      syncActiveMenuMode()
    },

    acquirePublicBrowserFocus(
      window: W,
      browserId: string,
      onRevoked: () => void
    ): DockedFocusLease | null {
      const state = ensureDockedState(window)
      if (!state) return null
      let released = false
      const revoke = () => {
        if (released) return
        released = true
        onRevoked()
      }
      const prior = state.publicBrowsers.get(browserId)
      state.publicBrowsers.set(browserId, revoke)
      prior?.()
      syncActiveMenuMode()
      return {
        release: () => {
          if (released) return
          released = true
          const current = states.get(window)
          if (current?.kind === 'docked' && current.publicBrowsers.get(browserId) === revoke) {
            current.publicBrowsers.delete(browserId)
            pruneIfIdle(window, current)
            syncActiveMenuMode()
          }
        }
      }
    },

    tryExitDockedFocusOnInput(hostWindow: W, input: WindowShortcutInput): boolean {
      const state = states.get(hostWindow)
      if (state?.kind === 'passthrough-window' || !isPlainEscapeKeyDown(input)) {
        return false
      }
      clearDockedFocus(hostWindow)
      return true
    },

    getActiveMenuMode(): WindowShortcutMode {
      return activeMenuMode
    },

    subscribeActiveMenuMode(listener: (mode: WindowShortcutMode) => void): () => void {
      menuModeListeners.add(listener)
      return () => {
        menuModeListeners.delete(listener)
      }
    }
  }
}

export type PassthroughReplacedMenuRole =
  | 'toggleDevTools'
  | 'resetZoom'
  | 'zoomIn'
  | 'zoomOut'
  | 'togglefullscreen'
  | 'minimize'

export type PassthroughRoleActions = Record<
  PassthroughReplacedMenuRole,
  {
    readonly label: string
    readonly click: NonNullable<MenuItemConstructorOptions['click']>
  }
>

function isPassthroughReplacedRole(
  role: MenuItemConstructorOptions['role']
): role is PassthroughReplacedMenuRole {
  return (
    role === 'toggleDevTools' ||
    role === 'resetZoom' ||
    role === 'zoomIn' ||
    role === 'zoomOut' ||
    role === 'togglefullscreen' ||
    role === 'minimize'
  )
}

function isPreservedPassthroughAccelerator(accelerator: string | undefined): boolean {
  return typeof accelerator === 'string' && accelerator.toLowerCase() === 'cmdorctrl+w'
}

export function toPassthroughMenuTemplate(
  template: readonly MenuItemConstructorOptions[],
  roleActions: PassthroughRoleActions
): MenuItemConstructorOptions[] {
  return template.map((item) => {
    if (isPassthroughReplacedRole(item.role)) {
      const replacement = roleActions[item.role]
      return { label: item.label ?? replacement.label, click: replacement.click }
    }
    const { accelerator, registerAccelerator, submenu, ...rest } = item
    const next: MenuItemConstructorOptions = { ...rest }
    if (isPreservedPassthroughAccelerator(accelerator)) {
      next.accelerator = accelerator
      if (registerAccelerator !== undefined) {
        next.registerAccelerator = registerAccelerator
      }
    }
    if (Array.isArray(submenu)) {
      next.submenu = toPassthroughMenuTemplate(submenu, roleActions)
    }
    return next
  })
}

export const windowShortcuts = createWindowShortcutController<BrowserWindow>()
