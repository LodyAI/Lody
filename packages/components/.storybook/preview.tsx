import type { Preview } from '@storybook/react-vite';
import React, { useEffect, useLayoutEffect } from 'react';
import * as stylex from '@stylexjs/stylex';
import {
  Outlet,
  RouterContextProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router';
import { ConvexProvider, ConvexReactClient } from 'convex/react';
import '../src/style/index.css';
import {
  AuthenticatedConvexContext,
  type AuthenticatedConvexContextValue,
} from '../src/hooks/use-authenticated-convex';
import { ThemeProvider, useTheme, type Theme } from '../src/theme-provider';
import { Tooltip } from '@lody/ui/tooltip';
import { installFocusModality } from '@lody/ui/focus-modality';
import { installScrollbarPresence } from '@lody/ui/scrollbar-presence';
import { I18nextProvider } from 'react-i18next';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import { resources, defaultNS, ensureLanguageResources } from '../src/i18n';

const styles = stylex.create({
  canvas: {
    height: '100%',
    backgroundColor: 'hsl(var(--background) / 1)',
    color: 'hsl(var(--foreground) / 1)',
  },
});

function StorybookThemeMode({ theme, children }: { theme: Theme; children: React.ReactNode }) {
  const { previewTheme } = useTheme();

  useLayoutEffect(() => {
    previewTheme(theme);
  }, [previewTheme, theme]);

  return children;
}

function RouterOutlet() {
  return <Outlet />;
}

function EmptyRouteComponent() {
  return null;
}

const rootRoute = createRootRoute({
  component: RouterOutlet,
});

const workspaceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '$workspaceName',
  component: RouterOutlet,
});

const settingsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'settings',
  component: RouterOutlet,
});

const settingsGeneralRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: 'general',
  component: EmptyRouteComponent,
});

const settingsIntegrationsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: 'integrations',
  component: EmptyRouteComponent,
});

const chatRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'chat',
  component: EmptyRouteComponent,
});

const sessionsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'sessions',
  component: RouterOutlet,
});

const sessionsActiveRoute = createRoute({
  getParentRoute: () => sessionsRoute,
  path: 'active',
  component: EmptyRouteComponent,
});

const machinesRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'machines',
  component: EmptyRouteComponent,
});

const routeTree = rootRoute.addChildren([
  workspaceRoute.addChildren([
    chatRoute,
    sessionsRoute.addChildren([sessionsActiveRoute]),
    machinesRoute,
    settingsRoute.addChildren([settingsGeneralRoute, settingsIntegrationsRoute]),
  ]),
]);

const storybookRouter = createRouter({
  routeTree,
  history: createMemoryHistory({ initialEntries: ['/storybook/chat'] }),
  context: {},
});

const storybookConvexUrl = (import.meta.env as unknown as { VITE_CONVEX_DEPLOY_URL?: string })
  .VITE_CONVEX_DEPLOY_URL;

const storybookConvexClient = new ConvexReactClient(
  storybookConvexUrl && storybookConvexUrl.length > 0 ? storybookConvexUrl : 'http://127.0.0.1:3210'
);

// Stories have no auth backend; report a settled signed-out state so hooks
// gated on useAuthenticatedConvex render their offline path instead of throwing.
const storybookAuthValue: AuthenticatedConvexContextValue = {
  authSessionId: null,
  isAuthenticated: false,
  isLoading: false,
  isRecovering: false,
  confirmedUnauthenticated: true,
  claimAutomaticCommand: () => false,
  requestAuthRecovery: () => {},
};

// Initialize i18n
void i18next.use(initReactI18next).init({
  lng: 'en',
  fallbackLng: 'en',
  defaultNS,
  ns: [defaultNS],
  // Flat dotted keys, as the app's i18n reads them (`src/i18n`).
  keySeparator: false,
  debug: false,
  resources,
  interpolation: {
    escapeValue: false,
  },
});

// The app installs this in AppInitializer; stories render outside it.
installFocusModality();
installScrollbarPresence();

const preview: Preview = {
  decorators: [
    (Story, context) => {
      const theme = context.globals.theme || 'light';
      const locale = context.globals.locale || 'en';
      /* The app keeps its language in `languageAtom` (local storage) and shows it
         in Preferences › Language; keep that the story's locale too. */
      if (typeof window !== 'undefined') {
        window.localStorage.setItem('lody-language', JSON.stringify(locale));
      }

      useEffect(() => {
        /* zh_CN is lazy-loaded; switching before its bundle arrives falls
           back to English (see `setAppLanguage`). */
        let cancelled = false;
        ensureLanguageResources(locale).then(
          () => {
            if (!cancelled) void i18next.changeLanguage(locale);
          },
          (error: unknown) => {
            /* Surface the failed bundle instead of silently staying in English. */
            console.error(`Storybook could not load the ${locale} locale bundle`, error);
          }
        );
        return () => {
          cancelled = true;
        };
      }, [locale]);

      return (
        <ConvexProvider client={storybookConvexClient}>
          <AuthenticatedConvexContext.Provider value={storybookAuthValue}>
            <RouterContextProvider router={storybookRouter}>
              <I18nextProvider i18n={i18next}>
                <ThemeProvider
                  key={`storybook-theme-${theme}`}
                  defaultTheme={theme}
                  storageKey="storybook-theme"
                >
                  <StorybookThemeMode theme={theme}>
                    <Tooltip.Provider>
                      <div {...stylex.props(styles.canvas)}>
                        <Story />
                      </div>
                    </Tooltip.Provider>
                  </StorybookThemeMode>
                </ThemeProvider>
              </I18nextProvider>
            </RouterContextProvider>
          </AuthenticatedConvexContext.Provider>
        </ConvexProvider>
      );
    },
  ],
  globalTypes: {
    theme: {
      name: 'Theme',
      description: 'Global theme for components',
      defaultValue: 'light',
      toolbar: {
        icon: 'circlehollow',
        items: [
          { value: 'light', icon: 'sun', title: 'Light' },
          { value: 'dark', icon: 'moon', title: 'Dark' },
          { value: 'system', icon: 'browser', title: 'System' },
        ],
        showName: true,
      },
    },
    locale: {
      name: 'Locale',
      description: 'Internationalization locale',
      defaultValue: 'en',
      toolbar: {
        icon: 'globe',
        items: [
          { value: 'en', right: '🇺🇸', title: 'English' },
          { value: 'zh_CN', right: '🇨🇳', title: 'Chinese' },
        ],
        showName: true,
      },
    },
  },
  parameters: {
    controls: {
      matchers: {
        color: /(background|color)$/i,
        date: /Date$/i,
      },
    },
  },
};

export default preview;
