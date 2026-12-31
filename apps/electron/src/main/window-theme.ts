export type ResolvedWindowTheme = 'light' | 'dark'
export type NativeWindowThemeSource = ResolvedWindowTheme | 'system'

export function isNativeWindowThemeSource(value: unknown): value is NativeWindowThemeSource {
  return value === 'light' || value === 'dark' || value === 'system'
}

/**
 * The `nativeTheme.themeSource` a freshly created window starts from.
 *
 * Onboarding is pinned to Light before its first renderer paint. Every other
 * window follows the theme the renderer last committed (mirrored into the main
 * process by `theme-settings.ts`), because the window's background color and
 * caption overlay are chosen here, long before React can apply the user's
 * choice. `system` stays the fallback for a first launch, where nothing has
 * been committed yet.
 */
export function getInitialMainWindowThemeSource(
  initialPath: '/' | '/onboarding' = '/',
  storedThemeSource: NativeWindowThemeSource | null = null
): NativeWindowThemeSource {
  if (initialPath === '/onboarding') {
    return 'light'
  }
  return storedThemeSource ?? 'system'
}

const WINDOW_BACKGROUND_COLORS: Record<ResolvedWindowTheme, string> = {
  light: '#FFFFFF',
  dark: '#131416'
}

export const MAIN_WINDOW_TITLE_BAR_OVERLAY_HEIGHT = 36

// Keep the native caption background transparent so renderer backdrops also
// dim the area beneath the Windows controls. Glyphs still follow the theme.
const TITLE_BAR_OVERLAY_COLORS: Record<
  ResolvedWindowTheme,
  { color: string; symbolColor: string }
> = {
  light: { color: '#00000000', symbolColor: '#3C4048' },
  dark: { color: '#00000000', symbolColor: '#7A7D82' }
}

export function getMainWindowBackgroundColor(theme: ResolvedWindowTheme): string {
  return WINDOW_BACKGROUND_COLORS[theme]
}

export function getMainWindowTitleBarOverlay(theme: ResolvedWindowTheme): {
  color: string
  symbolColor: string
  height: number
} {
  return {
    ...TITLE_BAR_OVERLAY_COLORS[theme],
    height: MAIN_WINDOW_TITLE_BAR_OVERLAY_HEIGHT
  }
}

export function resolveNativeWindowTheme(shouldUseDarkColors: boolean): ResolvedWindowTheme {
  return shouldUseDarkColors ? 'dark' : 'light'
}

export type NativeWindowAppearanceTarget = {
  setBackgroundColor: (color: string) => void
  setTitleBarOverlay?: (overlay: { color: string; symbolColor: string; height: number }) => void
}

export function applyResolvedWindowTheme(
  window: NativeWindowAppearanceTarget,
  theme: ResolvedWindowTheme,
  platform: NodeJS.Platform
): void {
  window.setBackgroundColor(getMainWindowBackgroundColor(theme))
  if (platform === 'win32') {
    window.setTitleBarOverlay?.(getMainWindowTitleBarOverlay(theme))
  }
}

// Three 14pt buttons, two 4pt gaps and 8pt side insets fill the 66pt rail.
// Keep window controls above the content header, independent of the list state.
export function getMacWindowButtonPosition(withRail: boolean) {
  return withRail ? { x: 8, y: 10 } : { x: 16, y: 16 }
}

export function getBaseWindowChromeOptions(theme: ResolvedWindowTheme, platform: NodeJS.Platform) {
  return {
    show: false,
    backgroundColor: getMainWindowBackgroundColor(theme),
    autoHideMenuBar: true,
    ...(platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: getMacWindowButtonPosition(false)
        }
      : {}),
    // Windows: hide the native title bar and retain OS-drawn caption buttons
    // over a transparent background, with glyphs tinted to match the theme.
    ...(platform === 'win32'
      ? {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: getMainWindowTitleBarOverlay(theme)
        }
      : {})
  }
}
