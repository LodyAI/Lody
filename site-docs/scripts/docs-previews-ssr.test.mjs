import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as stylexRuntime from '@stylexjs/stylex';
import stylex from '@stylexjs/unplugin';
import {
  RouterContextProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router';
import react from '@vitejs/plugin-react';
import { ThemeProvider } from 'next-themes';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { stylexOptions } from '../../packages/ui/stylex-options.ts';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const generatedViewsI18n = path.join(packageRoot, 'lib', 'views-i18n.generated.ts');

const SETTINGS_SPOTLIGHT_TARGETS = [
  'ai-providers',
  'projects',
  'git-github',
  'git-gitlab',
  'machines',
  'machines-share',
  'mcp',
  'roles',
  'prompts',
  'members',
  'notifications',
  'this-computer',
  'shortcuts',
];

const SESSION_ACTION_TARGETS = [
  'terminal',
  'browser',
  'auto-delivery',
  'share',
  'create-pr',
  'open-in',
  'today',
];

const MENTION_KINDS = ['file', 'session', 'role', 'issue', 'skill'];
const NOTIFICATION_VARIANTS = ['browser', 'mobile'];
const LOCALES = ['en', 'zh'];

function createSsrRouter() {
  const rootRoute = createRootRoute();
  return createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ['/docs'] }),
  });
}

function renderPreview(router, Component, props, label) {
  const html = renderToStaticMarkup(
    React.createElement(
      RouterContextProvider,
      { router },
      React.createElement(
        ThemeProvider,
        { attribute: 'class', defaultTheme: 'light', enableSystem: false },
        React.createElement(Component, props)
      )
    )
  );
  assert.ok(html.length > 50, `${label}: expected non-empty SSR HTML, got ${html.length} chars`);
  assert.equal(html.includes('[object Object]'), false, `${label}: leaked [object Object] in SSR`);
  assert.equal(/\bNaN\b/u.test(html), false, `${label}: leaked NaN in SSR`);
  return html;
}

test('every docs-previews export renders cleanly under StyleX + Vite SSR without browser globals', async () => {
  if (!existsSync(generatedViewsI18n)) {
    execFileSync(process.execPath, [path.join(packageRoot, 'scripts', 'generate-views-i18n.mjs')], {
      cwd: packageRoot,
      stdio: 'pipe',
    });
  }

  // In middlewareMode without an httpServer, @stylexjs/unplugin's configureServer
  // starts an HMR polling interval that has no close hook to clear it.
  const stylexPlugin = {
    ...stylex.vite({ ...stylexOptions }),
    configureServer: undefined,
  };

  const vite = await createServer({
    root: packageRoot,
    configFile: false,
    logLevel: 'error',
    server: { middlewareMode: true, ws: false, watch: null },
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
    resolve: {
      alias: [
        {
          find: /^use-sync-external-store\/shim(?:\/index\.js)?$/u,
          replacement: path.resolve(packageRoot, 'lib/use-sync-external-store-shim.ts'),
        },
        {
          find: /^use-sync-external-store\/shim\/with-selector(?:\.js)?$/u,
          replacement: path.resolve(
            packageRoot,
            'lib/use-sync-external-store-with-selector-shim.ts'
          ),
        },
        { find: '@site', replacement: packageRoot },
      ],
    },
    plugins: [stylexPlugin, react()],
    ssr: {
      noExternal: ['@lody/ui', '@lody/views'],
    },
  });

  try {
    const [previews, uiTheme] = await Promise.all([
      vite.ssrLoadModule('/components/docs-previews.ts'),
      vite.ssrLoadModule('@lody/ui/theme'),
    ]);
    const expectedPaletteClasses = (
      stylexRuntime.props(...uiTheme.componentPaletteThemes).className ?? ''
    )
      .split(/\s+/u)
      .filter(Boolean);
    assert.ok(
      expectedPaletteClasses.length > 0,
      'Expected @lody/ui componentPaletteThemes to compile to StyleX classes'
    );

    const router = createSsrRouter();
    const exportNames = Object.keys(previews).sort();
    assert.ok(exportNames.length > 0, 'docs-previews.ts must export preview components');

    const variantsFor = (name) => {
      if (name === 'SettingsSpotlightPreview') {
        return SETTINGS_SPOTLIGHT_TARGETS.map((target) => ({ target }));
      }
      if (name === 'SessionActionSpotlightPreview') {
        return SESSION_ACTION_TARGETS.map((target) => ({ target }));
      }
      if (name === 'MentionPreview') {
        return MENTION_KINDS.map((kind) => ({ kind }));
      }
      if (name === 'NotificationPreview') {
        return NOTIFICATION_VARIANTS.map((variant) => ({ variant }));
      }
      return [{}];
    };

    let renderedCount = 0;
    let scopedPreviewCount = 0;

    for (const name of exportNames) {
      const Component = previews[name];
      assert.equal(typeof Component, 'function', `Expected ${name} to be a React component`);
      const variants = variantsFor(name);

      for (const locale of LOCALES) {
        for (const variantProps of variants) {
          const label = `${name}(${JSON.stringify({ locale, ...variantProps })})`;
          const html = renderPreview(router, Component, { locale, ...variantProps }, label);
          assert.ok(
            html.includes('lody-app-preview'),
            `${label}: expected preview to emit .lody-app-preview wrapper`
          );
          if (html.includes('lody-app-preview not-prose')) {
            scopedPreviewCount += 1;
            for (const cls of expectedPaletteClasses) {
              assert.ok(
                html.includes(cls),
                `${label}: missing @lody/ui component palette theme class "${cls}" in SiteViewsPreviewScope SSR output`
              );
            }
          }
          renderedCount += 1;
        }
      }
    }

    assert.ok(renderedCount >= exportNames.length * LOCALES.length);
    assert.ok(
      scopedPreviewCount > 0,
      'Expected SiteViewsPreviewScope previews to emit @lody/ui component palette themes'
    );
  } finally {
    await vite.close();
  }
});
