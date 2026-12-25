import type { PluginThemeTokens } from '@lody/plugin-sdk/client';
import {
  getActivePluginPalette,
  subscribePluginPalette,
  resetPluginPalette,
} from './plugins/appearance';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { ThemeProvider as NextThemesProvider, useTheme as useNextTheme } from 'next-themes';
import { getIpcServices, onIpcEvent } from '@/lib/electron-ipc-client';
import {
  DEFAULT_VSCODE_THEME_SELECTION,
  applyVSCodeThemeCssVariables,
  beginThemeTransitionSuppression,
  cancelThemeTransitionSuppression,
  createLodyVSCodeShikiThemeName,
  getBundledVSCodeThemeByIdSync,
  getCachedBundledVSCodeThemes,
  getRegisteredLodyVSCodeThemeForDiffs,
  isSelectableBundledVSCodeThemeId,
  resolveBundledVSCodeThemes,
  registerLodyVSCodeThemeForDiffs,
  type LodyResolvedVSCodeTheme,
} from '@/lib/vscode-theme';

import * as stylex from '@stylexjs/stylex';
import {
  darkShadowTheme,
  darkSheenTheme,
  lightShadowTheme,
  lightSheenTheme,
} from '@lody/ui/tokens/colors.stylex';
import { productDarkPalette, productLightPalette } from '@/lib/vscode-theme/lody-ui-palette.stylex';
import {
  scrollbarPaletteTheme,
  scrollbarNativeTheme,
} from '@lody/ui/scroll-area/scroll-area.tokens.stylex';

export type Theme = 'dark' | 'light' | 'system';

/**
 * Theme paints travel as documented root custom properties. Components read
 * them through their token groups; no theme stylesheet reaches host DOM.
 * Typography is a theme fallback beneath the user's interface-font choice.
 */
const tokenCssVariable = (prefix: string, name: string) =>
  `--lody-${prefix}-${name.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`)}`;

function themeTokenCssVariables(tokens: PluginThemeTokens | undefined) {
  const variables: Array<[string, string]> = [];
  if (tokens?.fontSans) variables.push(['--lody-theme-font-sans', tokens.fontSans]);
  if (tokens?.fontMono) variables.push(['--lody-theme-font-mono', tokens.fontMono]);
  for (const [name, value] of Object.entries(tokens?.geometry ?? {})) {
    if (value) variables.push([tokenCssVariable('geometry', name), value]);
  }
  for (const [name, value] of Object.entries(tokens?.paint ?? {})) {
    if (value) variables.push([tokenCssVariable('paint', name), value]);
  }
  return variables;
}

/**
 * `@lody/ui`'s palette on the root, in the app's resolved mode: its colours
 * read the VS Code theme's variables (`lody-ui-palette.stylex.ts`), and its
 * shadows and sheens follow the app's light/dark rather than the OS's.
 */
const uiPaletteClassNames = (mode: 'light' | 'dark'): string[] =>
  (
    (mode === 'dark'
      ? stylex.props(
          productDarkPalette,
          darkShadowTheme,
          darkSheenTheme,
          scrollbarPaletteTheme,
          scrollbarNativeTheme
        )
      : stylex.props(
          productLightPalette,
          lightShadowTheme,
          lightSheenTheme,
          scrollbarPaletteTheme,
          scrollbarNativeTheme
        )
    ).className ?? ''
  )
    .split(' ')
    .filter(Boolean);

const UI_PALETTE_CLASSES = [...uiPaletteClassNames('light'), ...uiPaletteClassNames('dark')];
export type ResolvedTheme = 'light' | 'dark';

/**
 * Installed by a native shell (`window.__LODY_STARTUP_THEME__`) so the theme the
 * user COMMITTED reaches the process that paints before this code runs.
 *
 * On mobile that is the splash and the WebView background, which the shell
 * has to color from its own storage at launch; the renderer's `localStorage`
 * is not readable there. Electron gets the same value over IPC instead. A
 * preview never travels this way — only a committed choice says how the next
 * launch should look.
 */
export type LodyStartupThemeBridge = {
  persist: (theme: Theme) => Promise<void>;
};

export const THEME_CYCLE_ORDER: readonly Theme[] = ['light', 'dark', 'system'];

export function nextCycledTheme(current: Theme): Theme {
  const index = THEME_CYCLE_ORDER.indexOf(current);
  return THEME_CYCLE_ORDER[(index + 1) % THEME_CYCLE_ORDER.length];
}

// Plugin selection is installation-scoped; only the built-in mode persists across launches.
const FIXED_VSCODE_THEME_SELECTION = DEFAULT_VSCODE_THEME_SELECTION;

type ThemeProviderProps = {
  children: React.ReactNode;
  defaultTheme?: Theme;
  storageKey?: string;
};

type ThemeProviderState = {
  theme: Theme;
  resolvedTheme: ResolvedTheme;
  setTheme: (theme: Theme) => void;
  /** Apply theme visually without persisting to localStorage. */
  previewTheme: (theme: Theme) => void;
};

const initialState: ThemeProviderState = {
  theme: 'system',
  resolvedTheme: 'light',
  setTheme: () => null,
  previewTheme: () => null,
};

const ThemeProviderContext = createContext<ThemeProviderState>(initialState);
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

function parseStoredTheme(value: string | null): Theme | null {
  if (value === 'dark' || value === 'light' || value === 'system') {
    return value;
  }
  return null;
}

const getActiveVSCodeThemeId = (resolvedTheme: ResolvedTheme): string | undefined => {
  return resolvedTheme === 'dark'
    ? FIXED_VSCODE_THEME_SELECTION.darkThemeId
    : FIXED_VSCODE_THEME_SELECTION.lightThemeId;
};

export function ThemeProvider({
  children,
  defaultTheme = 'system',
  storageKey = 'vite-ui-theme',
}: ThemeProviderProps) {
  const [previewedTheme, setPreviewedTheme] = useState<Theme>();
  const isElectron = typeof window !== 'undefined' && window.__LODY_ELECTRON__ === true;

  return (
    <NextThemesProvider
      attribute="class"
      defaultTheme={defaultTheme}
      enableColorScheme={false}
      enableSystem
      forcedTheme={previewedTheme}
      storageKey={storageKey}
      themes={['light', 'dark']}
      // Electron's CSP rejects inline scripts, so next-themes' blocking
      // pre-paint script is neutered here. Its job is done by the CSP-hashed
      // boot script in `index.html` (`lib/boot-shell-script.ts`) instead, and
      // the native-theme bridge supplies OS appearance changes after mount.
      scriptProps={isElectron ? { type: 'application/json' } : undefined}
    >
      <LodyThemeProvider
        defaultTheme={defaultTheme}
        previewedTheme={previewedTheme}
        setPreviewedTheme={setPreviewedTheme}
      >
        {children}
      </LodyThemeProvider>
    </NextThemesProvider>
  );
}

type LodyThemeProviderProps = {
  children: React.ReactNode;
  defaultTheme: Theme;
  previewedTheme: Theme | undefined;
  setPreviewedTheme: (theme: Theme | undefined) => void;
};

function LodyThemeProvider({
  children,
  defaultTheme,
  previewedTheme,
  setPreviewedTheme,
}: LodyThemeProviderProps) {
  const {
    theme: storedThemeValue,
    systemTheme: browserSystemTheme,
    setTheme: setStoredTheme,
  } = useNextTheme();
  const storedTheme = parseStoredTheme(storedThemeValue ?? null) ?? defaultTheme;
  const theme = previewedTheme ?? storedTheme;
  const [nativeSystemTheme, setNativeSystemTheme] = useState<ResolvedTheme>();

  const browserResolvedTheme: ResolvedTheme = browserSystemTheme === 'dark' ? 'dark' : 'light';
  const palette = useSyncExternalStore(
    subscribePluginPalette,
    getActivePluginPalette,
    () => undefined
  );
  const resolvedTheme = palette
    ? palette.theme.type === 'dark'
      ? 'dark'
      : 'light'
    : theme === 'system'
      ? (nativeSystemTheme ?? browserResolvedTheme)
      : theme;

  const lastAppliedThemeRef = useRef<{
    resolvedTheme: ResolvedTheme;
    palette: typeof palette;
  } | null>(null);
  const followsBrowserSystemThemeRef = useRef(false);

  useIsomorphicLayoutEffect(() => {
    followsBrowserSystemThemeRef.current = !palette && theme === 'system';
  }, [palette, theme]);

  useEffect(() => {
    return onIpcEvent('app.nativeTheme', (resolved) => {
      setNativeSystemTheme(resolved);
    });
  }, []);

  // Register on mount (before parent `NextThemesProvider`'s `useEffect`) so
  // OS color-scheme changes install the transition guard synchronously before
  // `next-themes`'s own `matchMedia` listener mutates `.dark` on `<html>`.
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') {
      return undefined;
    }
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handleColorSchemeChange = () => {
      if (!followsBrowserSystemThemeRef.current) return;
      const finish = beginThemeTransitionSuppression(window.document.documentElement);
      finish({ flush: false });
    };
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', handleColorSchemeChange);
      return () => {
        mediaQuery.removeEventListener('change', handleColorSchemeChange);
      };
    }
    if (typeof mediaQuery.addListener === 'function') {
      mediaQuery.addListener(handleColorSchemeChange);
      return () => {
        mediaQuery.removeListener(handleColorSchemeChange);
      };
    }
    return undefined;
  }, []);

  useEffect(() => {
    return () => {
      cancelThemeTransitionSuppression(window.document.documentElement);
    };
  }, []);

  // On Electron, keep the OS-drawn window chrome (notably the Windows title bar)
  // matching the in-app theme. Preserve `system` as the native source. This
  // follows the preview too, so hovering a theme in Settings retints the frame.
  useEffect(() => {
    void getIpcServices()?.app.setNativeTheme(theme);
  }, [theme]);

  // Mirror the COMMITTED choice into whichever host paints before this code
  // runs: Electron main (window background, win32 caption overlay) over IPC,
  // and a native mobile shell (splash, WebView background) through its
  // bridge. Both keep it in their own storage because the renderer's
  // `localStorage` is not readable from there. A preview is excluded on
  // purpose: it says nothing about how the app should open.
  useEffect(() => {
    void getIpcServices()?.app.setStartupThemeSource(storedTheme);
    // Local cast, like `native-platform.ts`: host typecheck programs that pull
    // this file in by path do not include `window-globals.d.ts`.
    const shell = (window as Window & { __LODY_STARTUP_THEME__?: LodyStartupThemeBridge })
      .__LODY_STARTUP_THEME__;
    shell?.persist(storedTheme).catch((error: unknown) => {
      console.warn('[theme] Failed to persist the startup theme to the native shell', error);
    });
  }, [storedTheme]);

  useIsomorphicLayoutEffect(() => {
    const root = window.document.documentElement;
    const lastApplied = lastAppliedThemeRef.current;
    const shouldSuppressTransitions =
      lastApplied !== null &&
      (lastApplied.resolvedTheme !== resolvedTheme || lastApplied.palette !== palette);
    const finishTransitionSuppression = shouldSuppressTransitions
      ? beginThemeTransitionSuppression(root)
      : undefined;
    lastAppliedThemeRef.current = { resolvedTheme, palette };

    let application: ReturnType<typeof applyVSCodeThemeCssVariables> | undefined;
    const previous = new Map<string, string>();

    try {
      root.classList.remove('light', 'dark', ...UI_PALETTE_CLASSES);
      root.classList.add(resolvedTheme, ...uiPaletteClassNames(resolvedTheme));

      const activeThemeId = getActiveVSCodeThemeId(resolvedTheme);
      const activeTheme =
        palette?.theme ??
        (activeThemeId ? getBundledVSCodeThemeByIdSync(activeThemeId) : undefined);

      if (activeTheme) {
        application = applyVSCodeThemeCssVariables(root, activeTheme);
      }

      for (const [name, value] of themeTokenCssVariables(palette?.tokens)) {
        previous.set(name, root.style.getPropertyValue(name));
        root.style.setProperty(name, value);
      }
    } finally {
      finishTransitionSuppression?.();
    }

    return () => {
      for (const [name, value] of previous) {
        if (value) root.style.setProperty(name, value);
        else root.style.removeProperty(name);
      }
      application?.dispose();
    };
  }, [resolvedTheme, palette]);

  useIsomorphicLayoutEffect(() => {
    const root = window.document.documentElement;
    root.style.colorScheme = !palette && theme === 'system' ? 'light dark' : resolvedTheme;
  }, [palette, resolvedTheme, theme]);

  const setTheme = useCallback(
    (nextTheme: Theme) => {
      resetPluginPalette();
      setPreviewedTheme(undefined);
      setStoredTheme(nextTheme);
    },
    [setPreviewedTheme, setStoredTheme]
  );
  const previewTheme = useCallback(
    (nextTheme: Theme) => {
      setPreviewedTheme(nextTheme);
    },
    [setPreviewedTheme]
  );

  const value = useMemo<ThemeProviderState>(
    () => ({
      theme,
      resolvedTheme,
      setTheme,
      previewTheme,
    }),
    [previewTheme, resolvedTheme, setTheme, theme]
  );

  return <ThemeProviderContext.Provider value={value}>{children}</ThemeProviderContext.Provider>;
}

export const useTheme = () => useContext(ThemeProviderContext);

export const useResolvedTheme = (): ResolvedTheme => {
  return useTheme().resolvedTheme;
};

export const useActiveVSCodeThemeId = (): string | undefined => {
  const resolvedTheme = useResolvedTheme();
  const palette = useSyncExternalStore(
    subscribePluginPalette,
    getActivePluginPalette,
    () => undefined
  );
  return palette?.theme.id ?? getActiveVSCodeThemeId(resolvedTheme);
};

export const useActiveVSCodeTheme = (): LodyResolvedVSCodeTheme | undefined => {
  const activeThemeId = useActiveVSCodeThemeId();
  const palette = useSyncExternalStore(
    subscribePluginPalette,
    getActivePluginPalette,
    () => undefined
  );
  return useMemo(
    () =>
      palette?.theme ?? (activeThemeId ? getBundledVSCodeThemeByIdSync(activeThemeId) : undefined),
    [activeThemeId, palette]
  );
};

export const useBundledVSCodeThemes = (): LodyResolvedVSCodeTheme[] => {
  const [loaded, setLoaded] = useState(() => getCachedBundledVSCodeThemes() !== undefined);
  const [themes, setThemes] = useState<LodyResolvedVSCodeTheme[]>(() => [
    ...(getCachedBundledVSCodeThemes() ?? []),
  ]);

  useEffect(() => {
    if (loaded) {
      return undefined;
    }

    let cancelled = false;

    void resolveBundledVSCodeThemes()
      .then((bundledThemes) => {
        if (!cancelled) {
          setThemes(bundledThemes);
          setLoaded(true);
        }
      })
      .catch((error: unknown) => {
        console.warn('[vscode-theme] Failed to load bundled themes', error);
        if (!cancelled) {
          setLoaded(true);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [loaded]);

  return themes;
};

export const useSelectableBundledVSCodeThemes = (): LodyResolvedVSCodeTheme[] => {
  const themes = useBundledVSCodeThemes();
  return useMemo(
    () => themes.filter((theme) => isSelectableBundledVSCodeThemeId(theme.id)),
    [themes]
  );
};

export const useActiveVSCodeDiffThemeName = (): string | undefined => {
  // The diff registry has no unregister. Do not retain plugin palettes after their owner closes.
  const mode = useResolvedTheme();
  const bundledId = getActiveVSCodeThemeId(mode);
  const activeTheme = bundledId ? getBundledVSCodeThemeByIdSync(bundledId) : undefined;
  const activeDiffThemeName = activeTheme ? createLodyVSCodeShikiThemeName(activeTheme) : undefined;
  const [registeredDiffThemeName, setRegisteredDiffThemeName] = useState<string | undefined>(() =>
    activeTheme ? getRegisteredLodyVSCodeThemeForDiffs(activeTheme) : undefined
  );

  useIsomorphicLayoutEffect(() => {
    if (!activeTheme) {
      setRegisteredDiffThemeName(undefined);
      return undefined;
    }

    const registeredName = getRegisteredLodyVSCodeThemeForDiffs(activeTheme);
    setRegisteredDiffThemeName(registeredName);
    if (registeredName) {
      return undefined;
    }

    let cancelled = false;
    void registerLodyVSCodeThemeForDiffs(activeTheme).then((name) => {
      if (!cancelled) {
        setRegisteredDiffThemeName(name);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [activeTheme]);

  const cachedRegisteredName = activeTheme
    ? getRegisteredLodyVSCodeThemeForDiffs(activeTheme)
    : undefined;
  return (
    cachedRegisteredName ??
    (registeredDiffThemeName === activeDiffThemeName ? registeredDiffThemeName : undefined)
  );
};
