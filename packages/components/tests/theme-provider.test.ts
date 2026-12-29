// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import {
  ThemeProvider,
  useActiveVSCodeThemeId,
  useResolvedTheme,
  useTheme,
} from '../src/theme-provider';
import {
  THEME_TRANSITION_GUARD_ATTR,
  applyVSCodeThemeCssVariables,
  beginThemeTransitionSuppression,
  cancelThemeTransitionSuppression,
  getBundledVSCodeThemeByIdSync,
} from '../src/lib/vscode-theme';

import {
  activatePluginTheme,
  createPluginAppearance,
  deactivatePluginTheme,
  isPluginThemeActive,
} from '../src/plugins/appearance';
import { builtinClientCatalog } from '../src/plugins/builtins/catalog';
import { WorkspaceClientPlugins } from '../src/plugins/client-host-provider';
import { WorkspacePluginReads } from '../src/plugins/workspace-client';
import { createWorkspacePluginRegistry } from '../src/plugins/workspace-plugin-registry';
const FIXED_LIGHT_THEME_ID = 'lody-light';
const FIXED_DARK_THEME_ID = 'vesper';
const THEME_TRANSITION_GUARD_SELECTOR = `style[${THEME_TRANSITION_GUARD_ATTR}="true"]`;

function installAnimationFrameMock() {
  const originalRaf = window.requestAnimationFrame;
  const originalCancelRaf = window.cancelAnimationFrame;
  let nextRafId = 1;
  const pendingFrames = new Map<number, FrameRequestCallback>();

  window.requestAnimationFrame = (callback: FrameRequestCallback) => {
    const id = nextRafId++;
    pendingFrames.set(id, callback);
    return id;
  };
  window.cancelAnimationFrame = (id: number) => {
    pendingFrames.delete(id);
  };

  return {
    pendingCount: () => pendingFrames.size,
    flush: () => {
      for (const [id, callback] of [...pendingFrames]) {
        pendingFrames.delete(id);
        callback(16);
      }
    },
    restore: () => {
      window.requestAnimationFrame = originalRaf;
      window.cancelAnimationFrame = originalCancelRaf;
    },
  };
}

function ThemeProbe() {
  const { theme, previewTheme, setTheme } = useTheme();
  const resolvedTheme = useResolvedTheme();
  const activeVSCodeThemeId = useActiveVSCodeThemeId();

  return React.createElement(
    'div',
    {
      id: 'theme-probe',
      'data-theme': theme,
      'data-resolved-theme': resolvedTheme,
      'data-active-vscode-theme-id': activeVSCodeThemeId ?? '',
    },
    React.createElement('button', { id: 'set-dark-theme', onClick: () => setTheme('dark') }),
    React.createElement('button', { id: 'set-light-theme', onClick: () => setTheme('light') }),
    React.createElement('button', { id: 'set-system-theme', onClick: () => setTheme('system') }),
    React.createElement('button', { id: 'preview-dark-theme', onClick: () => previewTheme('dark') })
  );
}

const COLOR_SCHEME_QUERY = '(prefers-color-scheme: dark)';
const originalMatchMediaDescriptor = Object.getOwnPropertyDescriptor(window, 'matchMedia');

type MediaQueryChangeListener = (this: MediaQueryList, event: MediaQueryListEvent) => void;

function installMatchMediaMock(initialMatches: boolean) {
  let matches = initialMatches;
  const listeners = new Set<MediaQueryChangeListener>();
  const legacyListeners = new Set<MediaQueryChangeListener>();

  const mediaQueryList = {
    media: COLOR_SCHEME_QUERY,
    get matches() {
      return matches;
    },
    onchange: null,
    addEventListener: (eventName: string, listener: EventListenerOrEventListenerObject | null) => {
      if (eventName === 'change' && typeof listener === 'function') {
        listeners.add(listener as MediaQueryChangeListener);
      }
    },
    removeEventListener: (
      eventName: string,
      listener: EventListenerOrEventListenerObject | null
    ) => {
      if (eventName === 'change' && typeof listener === 'function') {
        listeners.delete(listener as MediaQueryChangeListener);
      }
    },
    addListener: (listener: MediaQueryChangeListener | null) => {
      if (listener) {
        legacyListeners.add(listener);
      }
    },
    removeListener: (listener: MediaQueryChangeListener | null) => {
      if (listener) {
        legacyListeners.delete(listener);
      }
    },
    dispatchEvent: () => true,
  } as MediaQueryList;

  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => {
      if (query !== COLOR_SCHEME_QUERY) {
        throw new Error(`Unexpected matchMedia query: ${query}`);
      }
      return mediaQueryList;
    },
  });

  return {
    setMatches(nextMatches: boolean, notify = true) {
      if (matches === nextMatches) {
        return;
      }

      matches = nextMatches;
      if (!notify) {
        return;
      }
      const event = { matches, media: COLOR_SCHEME_QUERY } as MediaQueryListEvent;

      for (const listener of listeners) {
        listener.call(mediaQueryList, event);
      }
      for (const listener of legacyListeners) {
        listener.call(mediaQueryList, event);
      }
      if (typeof mediaQueryList.onchange === 'function') {
        mediaQueryList.onchange.call(mediaQueryList, event);
      }
    },
  };
}

describe('ThemeProvider', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(() => {
    if (root) {
      flushSync(() => {
        root?.unmount();
      });
    }
    root = undefined;
    container?.remove();
    container = undefined;
    window.localStorage.clear();
    document.documentElement.removeAttribute('style');
    delete document.documentElement.dataset.lodyVscodeTheme;
    document.documentElement.classList.remove('light', 'dark');
    Reflect.deleteProperty(window, 'ipc');
    delete window.__LODY_STARTUP_THEME__;
    if (originalMatchMediaDescriptor) {
      Object.defineProperty(window, 'matchMedia', originalMatchMediaDescriptor);
    } else {
      Reflect.deleteProperty(window, 'matchMedia');
    }
  });

  it('restores the host palette and removes managed styles after every plugin replacement', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() =>
      root?.render(
        React.createElement(ThemeProvider, {
          defaultTheme: 'light',
          children: React.createElement(ThemeProbe),
        })
      )
    );
    const key = { workspaceId: 'w', sourceKey: 'machine:m', pluginId: 'example' };
    const spec = {
      id: 'saffron',
      label: 'Saffron',
      appearance: 'dark' as const,
      seed: { bg: '#102030', fg: '#eeddaa', accent: '#fff' },
      tokens: {
        fontSans: "'Lucida Grande', sans-serif",
        geometry: { buttonRadiusSmall: '999px' },
        paint: { buttonPrimaryBackground: 'linear-gradient(#102030, #304050)' },
      },
    };
    const manifest = {
      id: 'example',
      title: 'Example',
      sdk: '^1.0.0' as const,
      version: '1.0.0',
      themes: [spec],
      styles: ['panel.css'],
    };
    const rootStyle = document.documentElement.style;
    const previousColor = rootStyle.getPropertyValue('--vscode-editor-background');
    for (let n = 0; n < 20; n++) {
      const owner = new AbortController();
      try {
        const appearance = createPluginAppearance(
          key,
          manifest,
          () => new TextEncoder().encode('.panel { padding: 1em }'),
          owner.signal
        );
        appearance.styles.add({ id: 'extra', css: '.extra {}' });
        expect(document.querySelectorAll('style[data-lody-plugin="example"]')).toHaveLength(2);
        flushSync(() => activatePluginTheme(key, 'saffron'));
        expect(rootStyle.getPropertyValue('--vscode-editor-background').toLowerCase()).toBe(
          '#102030'
        );
        expect(rootStyle.getPropertyValue('--lody-theme-font-sans')).toContain('Lucida Grande');
        expect(rootStyle.getPropertyValue('--font-sans')).toBe('');
        expect(rootStyle.getPropertyValue('--lody-paint-button-primary-background')).toBe(
          'linear-gradient(#102030, #304050)'
        );
        expect(rootStyle.getPropertyValue('--lody-geometry-button-radius-small')).toBe('999px');
        expect(rootStyle.getPropertyValue('--radius')).toBe('');
        // A theme paints through token variables; it never mounts host CSS.
        expect(document.querySelectorAll('style[data-lody-plugin="example"]')).toHaveLength(2);
        expect(isPluginThemeActive(key, 'saffron')).toBe(true);
        expect(isPluginThemeActive({ ...key, sourceKey: 'workspace' }, 'saffron')).toBe(false);
        flushSync(() => deactivatePluginTheme({ ...key, pluginId: 'other' }, 'saffron'));
        expect(rootStyle.getPropertyValue('--lody-paint-button-primary-background')).toBe(
          'linear-gradient(#102030, #304050)'
        );
        flushSync(() => deactivatePluginTheme(key, 'saffron'));
        expect(isPluginThemeActive(key, 'saffron')).toBe(false);
        expect(rootStyle.getPropertyValue('--vscode-editor-background')).toBe(previousColor);
        expect(rootStyle.getPropertyValue('--lody-theme-font-sans')).toBe('');
        expect(rootStyle.getPropertyValue('--lody-paint-button-primary-background')).toBe('');
        expect(rootStyle.getPropertyValue('--lody-geometry-button-radius-small')).toBe('');
        expect(document.querySelectorAll('style[data-lody-plugin="example"]')).toHaveLength(2);
        flushSync(() => activatePluginTheme(key, 'saffron'));
      } finally {
        flushSync(() => owner.abort());
      }
      expect(document.querySelectorAll('style[data-lody-plugin="example"]')).toHaveLength(0);
      expect(rootStyle.getPropertyValue('--vscode-editor-background')).toBe(previousColor);
      expect(rootStyle.getPropertyValue('--lody-paint-button-primary-background')).toBe('');
    }
  });

  it('offers bundled Aqua without a machine and releases its material on workspace close', async () => {
    installMatchMediaMock(true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() =>
      root?.render(
        React.createElement(ThemeProvider, {
          defaultTheme: 'system',
          children: React.createElement(ThemeProbe),
        })
      )
    );
    const workspace = new WorkspaceClientPlugins('w', 'local');
    const reads = new WorkspacePluginReads('w');
    const catalog = builtinClientCatalog('w', 'workspace', (entry) =>
      createWorkspacePluginRegistry(entry, reads, workspace)
    );
    const rootStyle = document.documentElement.style;
    try {
      await workspace.update(catalog);
      const entry = workspace.installations().find((e) => e.pluginId === 'aqua')!;
      expect(rootStyle.getPropertyValue('--lody-paint-button-primary-sheen')).toBe('');
      flushSync(() => activatePluginTheme(entry, entry.dev.manifest.themes![0]!.id));
      expect(rootStyle.colorScheme).toBe('light');
      expect(rootStyle.getPropertyValue('--lody-paint-button-primary-sheen')).toContain(
        'linear-gradient'
      );
      expect(rootStyle.getPropertyValue('--lody-paint-button-primary-background')).toBe('#2f7de0');
      expect(document.head.querySelector('style[data-lody-plugin="aqua"]')).toBeNull();
    } finally {
      await workspace.close();
    }
    expect(rootStyle.getPropertyValue('--lody-paint-button-primary-sheen')).toBe('');
  });

  it('pins the fixed VS Code theme per mode and persists the explicit mode', () => {
    const themeStorageKey = 'theme-provider-test-theme';

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    flushSync(() => {
      root?.render(
        React.createElement(
          ThemeProvider,
          {
            defaultTheme: 'light',
            storageKey: themeStorageKey,
          },
          React.createElement(ThemeProbe)
        )
      );
    });

    const probe = container.querySelector<HTMLElement>('#theme-probe');
    const setDarkThemeButton = container.querySelector<HTMLButtonElement>('#set-dark-theme');
    const setLightThemeButton = container.querySelector<HTMLButtonElement>('#set-light-theme');
    const setSystemThemeButton = container.querySelector<HTMLButtonElement>('#set-system-theme');

    // Light mode pins Lody Light.
    expect(probe?.dataset.theme).toBe('light');
    expect(probe?.dataset.resolvedTheme).toBe('light');
    expect(probe?.dataset.activeVscodeThemeId).toBe(FIXED_LIGHT_THEME_ID);
    expect(document.documentElement.dataset.lodyVscodeTheme).toBe(FIXED_LIGHT_THEME_ID);

    flushSync(() => {
      setDarkThemeButton?.click();
    });

    // Dark mode pins Vesper.
    expect(window.localStorage.getItem(themeStorageKey)).toBe('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(probe?.dataset.theme).toBe('dark');
    expect(probe?.dataset.resolvedTheme).toBe('dark');
    expect(probe?.dataset.activeVscodeThemeId).toBe(FIXED_DARK_THEME_ID);
    expect(document.documentElement.dataset.lodyVscodeTheme).toBe(FIXED_DARK_THEME_ID);

    flushSync(() => {
      setLightThemeButton?.click();
    });

    expect(window.localStorage.getItem(themeStorageKey)).toBe('light');
    expect(probe?.dataset.activeVscodeThemeId).toBe(FIXED_LIGHT_THEME_ID);
    expect(document.documentElement.dataset.lodyVscodeTheme).toBe(FIXED_LIGHT_THEME_ID);

    flushSync(() => {
      setSystemThemeButton?.click();
    });

    expect(window.localStorage.getItem(themeStorageKey)).toBe('system');
    expect(probe?.dataset.theme).toBe('system');
    expect(document.documentElement.style.colorScheme).toBe('light dark');
  });

  it('previews a theme without persisting it', () => {
    const themeStorageKey = 'theme-provider-test-theme';
    window.localStorage.setItem(themeStorageKey, 'light');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    flushSync(() => {
      root?.render(
        React.createElement(
          ThemeProvider,
          {
            defaultTheme: 'light',
            storageKey: themeStorageKey,
          },
          React.createElement(ThemeProbe)
        )
      );
    });

    const probe = container.querySelector<HTMLElement>('#theme-probe');
    const previewDarkButton = container.querySelector<HTMLButtonElement>('#preview-dark-theme');
    expect(probe?.dataset.resolvedTheme).toBe('light');

    flushSync(() => {
      previewDarkButton?.click();
    });

    expect(probe?.dataset.resolvedTheme).toBe('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(window.localStorage.getItem(themeStorageKey)).toBe('light');
  });

  it('mirrors a committed theme into the Electron main process, but never a preview', () => {
    installMatchMediaMock(false);
    const startupSources: unknown[] = [];
    const nativeStartupSources: unknown[] = [];
    Object.defineProperty(window, 'ipc', {
      configurable: true,
      value: {
        invoke: async (channel: string, source: unknown) => {
          if (channel === 'app.setStartupThemeSource') startupSources.push(source);
        },
        on: () => () => {},
        send: () => {},
      },
    });
    window.__LODY_STARTUP_THEME__ = {
      persist: async (theme) => {
        nativeStartupSources.push(theme);
      },
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    flushSync(() => {
      root?.render(
        React.createElement(
          ThemeProvider,
          { defaultTheme: 'light', storageKey: 'theme-provider-test-theme' },
          React.createElement(ThemeProbe)
        )
      );
    });
    expect(startupSources).toEqual(['light']);
    expect(nativeStartupSources).toEqual(['light']);

    // A preview retints live native chrome but says nothing about how the app
    // should open, so it must not reach either persisted startup theme.
    flushSync(() => {
      container?.querySelector<HTMLButtonElement>('#preview-dark-theme')?.click();
    });
    expect(startupSources).toEqual(['light']);
    expect(nativeStartupSources).toEqual(['light']);

    flushSync(() => {
      container?.querySelector<HTMLButtonElement>('#set-dark-theme')?.click();
    });
    expect(startupSources).toEqual(['light', 'dark']);
    expect(nativeStartupSources).toEqual(['light', 'dark']);
  });

  it('follows Electron native theme updates while theme mode is system', () => {
    installMatchMediaMock(false);
    const nativeThemeHandlers = new Set<(resolved: 'light' | 'dark') => void>();
    Object.defineProperty(window, 'ipc', {
      configurable: true,
      value: {
        invoke: async () => undefined,
        on: (channel: string, listener: (payload: unknown) => void) => {
          if (channel === 'app.nativeTheme') {
            nativeThemeHandlers.add(listener as (resolved: 'light' | 'dark') => void);
            return () => {
              nativeThemeHandlers.delete(listener as (resolved: 'light' | 'dark') => void);
            };
          }
          return () => {};
        },
        send: () => {},
      },
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    flushSync(() => {
      root?.render(
        React.createElement(
          ThemeProvider,
          {
            defaultTheme: 'system',
            storageKey: 'theme-provider-test-theme',
          },
          React.createElement(ThemeProbe)
        )
      );
    });

    const probe = container.querySelector<HTMLElement>('#theme-probe');
    expect(probe?.dataset.resolvedTheme).toBe('light');
    expect(nativeThemeHandlers.size).toBe(1);

    flushSync(() => {
      for (const handler of nativeThemeHandlers) {
        handler('dark');
      }
    });

    expect(probe?.dataset.theme).toBe('system');
    expect(probe?.dataset.resolvedTheme).toBe('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(document.documentElement.style.colorScheme).toBe('light dark');
  });

  it('suppresses CSS transitions synchronously on committed, preview, and OS system-follow switches and cleans up on the next frame', () => {
    const media = installMatchMediaMock(false);
    const raf = installAnimationFrameMock();

    try {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);

      flushSync(() => {
        root?.render(
          React.createElement(
            React.StrictMode,
            null,
            React.createElement(
              ThemeProvider,
              { defaultTheme: 'light', storageKey: 'theme-provider-transition-guard' },
              React.createElement(ThemeProbe)
            )
          )
        );
      });

      // Initial mount (including React StrictMode double-effect) applies the theme without suppressing transitions.
      expect(document.head.querySelectorAll(THEME_TRANSITION_GUARD_SELECTOR)).toHaveLength(0);
      expect(raf.pendingCount()).toBe(0);

      // Committed light -> dark switch injects one guard style synchronously.
      flushSync(() => {
        container?.querySelector<HTMLButtonElement>('#set-dark-theme')?.click();
      });
      const committedGuards = document.head.querySelectorAll(THEME_TRANSITION_GUARD_SELECTOR);
      expect(committedGuards).toHaveLength(1);
      expect(committedGuards[0]?.textContent).toContain('transition: none !important');
      expect(committedGuards[0]?.textContent).toContain('animation-duration: 0s !important');
      expect(raf.pendingCount()).toBe(1);

      // Rapid switch before the frame fires coalesces onto the same guard node.
      flushSync(() => {
        container?.querySelector<HTMLButtonElement>('#set-light-theme')?.click();
      });
      expect(document.head.querySelectorAll(THEME_TRANSITION_GUARD_SELECTOR)).toHaveLength(1);
      expect(raf.pendingCount()).toBe(1);

      // Running the next animation frame removes the guard.
      raf.flush();
      expect(document.head.querySelectorAll(THEME_TRANSITION_GUARD_SELECTOR)).toHaveLength(0);

      // Switch to system mode (still light) and verify OS dark switch installs the guard
      // before next-themes adds `.dark` to <html>.
      flushSync(() => {
        container?.querySelector<HTMLButtonElement>('#set-system-theme')?.click();
      });
      raf.flush();
      expect(document.head.querySelectorAll(THEME_TRANSITION_GUARD_SELECTOR)).toHaveLength(0);

      const originalClassListAdd = document.documentElement.classList.add.bind(
        document.documentElement.classList
      );
      let guardActiveWhenDarkClassAdded = false;
      document.documentElement.classList.add = (...tokens: string[]) => {
        if (tokens.includes('dark') && !guardActiveWhenDarkClassAdded) {
          guardActiveWhenDarkClassAdded =
            document.head.querySelectorAll(THEME_TRANSITION_GUARD_SELECTOR).length === 1;
        }
        originalClassListAdd(...tokens);
      };
      try {
        flushSync(() => {
          media.setMatches(true);
        });
      } finally {
        document.documentElement.classList.add = originalClassListAdd;
      }
      expect(guardActiveWhenDarkClassAdded).toBe(true);
      expect(document.documentElement.classList.contains('dark')).toBe(true);
      expect(document.head.querySelectorAll(THEME_TRANSITION_GUARD_SELECTOR)).toHaveLength(1);
      expect(raf.pendingCount()).toBe(1);
      raf.flush();
      expect(document.head.querySelectorAll(THEME_TRANSITION_GUARD_SELECTOR)).toHaveLength(0);

      // Preview switches also install the guard and clean up on unmount if a frame is still pending.
      flushSync(() => {
        container?.querySelector<HTMLButtonElement>('#set-light-theme')?.click();
      });
      raf.flush();
      flushSync(() => {
        container?.querySelector<HTMLButtonElement>('#preview-dark-theme')?.click();
      });
      expect(document.head.querySelectorAll(THEME_TRANSITION_GUARD_SELECTOR)).toHaveLength(1);
      expect(raf.pendingCount()).toBe(1);

      flushSync(() => {
        root?.unmount();
      });
      root = undefined;
      expect(document.head.querySelectorAll(THEME_TRANSITION_GUARD_SELECTOR)).toHaveLength(0);
      expect(raf.pendingCount()).toBe(0);
    } finally {
      raf.restore();
    }
  });

  it('guards direct VS Code theme swaps and ignores stale finish calls after cancellation', () => {
    const raf = installAnimationFrameMock();

    try {
      const light = getBundledVSCodeThemeByIdSync(FIXED_LIGHT_THEME_ID)!;
      const dark = getBundledVSCodeThemeByIdSync(FIXED_DARK_THEME_ID)!;

      const first = applyVSCodeThemeCssVariables(document.documentElement, light);
      expect(document.head.querySelectorAll(THEME_TRANSITION_GUARD_SELECTOR)).toHaveLength(0);

      const second = applyVSCodeThemeCssVariables(document.documentElement, dark);
      expect(document.head.querySelectorAll(THEME_TRANSITION_GUARD_SELECTOR)).toHaveLength(1);
      expect(raf.pendingCount()).toBe(1);

      raf.flush();
      expect(document.head.querySelectorAll(THEME_TRANSITION_GUARD_SELECTOR)).toHaveLength(0);

      // Cancelling an open suppression scope leaves no leaked guard or pending rAF when its stale finish runs.
      const finishStale = beginThemeTransitionSuppression(document.documentElement);
      expect(document.head.querySelectorAll(THEME_TRANSITION_GUARD_SELECTOR)).toHaveLength(1);
      cancelThemeTransitionSuppression(document.documentElement);
      expect(document.head.querySelectorAll(THEME_TRANSITION_GUARD_SELECTOR)).toHaveLength(0);
      finishStale();
      expect(document.head.querySelectorAll(THEME_TRANSITION_GUARD_SELECTOR)).toHaveLength(0);
      expect(raf.pendingCount()).toBe(0);

      first.dispose();
      second.dispose();
    } finally {
      raf.restore();
    }
  });
});
