import stylex from '@stylexjs/unplugin';
import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import mdx from 'fumadocs-mdx/vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeRequest, sendNodeResponse } from 'srvx/node';
import type { DevEnvironment, Plugin, RunnableDevEnvironment } from 'vite';
import { defineConfig } from 'vite';
import { DEFAULT_RUNTIME_ARTIFACTS_BASE_URL } from '../packages/platform/src/runtime-artifacts';
import { stylexOptions } from '../packages/ui/stylex-options';
import { resolveModulePreloadDependencies } from './lib/module-preload';
import { collectSitePaths } from './scripts/site-paths.mjs';

const dirname = path.dirname(fileURLToPath(import.meta.url));
const siteSrc = dirname;

const isStructurallyRunnableEnvironment = (
  environment: DevEnvironment | undefined
): environment is RunnableDevEnvironment => environment !== undefined && 'runner' in environment;

/**
 * TanStack Start normally adds this handler itself. In this workspace pnpm
 * loads its Vite helper through a different module instance, so its
 * `isRunnableDevEnvironment` check fails and it never registers the handler.
 * Registering it against this app's Vite instance keeps dev SSR working; when
 * the upstream plugin does register first, this middleware is never reached.
 */
function installStartDevServerMiddleware(): Plugin {
  return {
    name: 'site-docs-start-dev-server-middleware',
    configureServer(viteDevServer) {
      return () => {
        const ssrEnvironment = viteDevServer.environments.ssr;
        if (!isStructurallyRunnableEnvironment(ssrEnvironment)) {
          throw new Error('TanStack Start SSR environment is unavailable.');
        }

        viteDevServer.middlewares.use((req, res, next) => {
          if (res.writableEnded) return;
          if (req.originalUrl) req.url = req.originalUrl;

          void (async () => {
            const serverEntry = await ssrEnvironment.runner.import(
              'virtual:tanstack-start-server-entry'
            );
            const response = await serverEntry.default.fetch(new NodeRequest({ req, res }));
            return sendNodeResponse(res, response);
          })().catch(next);
        });
      };
    },
  };
}

const alias = [
  // Base UI and TanStack Router import the CJS `use-sync-external-store` shims;
  // serve React 19's built-in hook as ESM instead.
  {
    find: /^use-sync-external-store\/shim(?:\/index\.js)?$/,
    replacement: path.resolve(dirname, 'lib/use-sync-external-store-shim.ts'),
  },
  {
    find: /^use-sync-external-store\/shim\/with-selector(?:\.js)?$/,
    replacement: path.resolve(dirname, 'lib/use-sync-external-store-with-selector-shim.ts'),
  },
  { find: '@site', replacement: siteSrc },
];

const productStyles: Plugin = stylex.vite({
  ...stylexOptions,
  cssInjectionTarget: (fileName: string) =>
    /(^|\/)(?:index|global)(?:-[^/]+)?\.css$/.test(fileName),
});

// One optional snapshot for both prerender and hydration. Never pin an installer
// to an old build here: only availability and the display fields are embedded.
async function releaseSnapshot() {
  try {
    const response = await fetch('https://updates.lody.ai/production/version.json', {
      signal: AbortSignal.timeout(4500),
    });
    if (!response.ok) return {};
    const { version, releaseDate, downloads } = await response.json();
    if (
      typeof version !== 'string' ||
      !/^\d+\.\d+\.\d+$/u.test(version) ||
      typeof releaseDate !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/u.test(releaseDate)
    )
      return {};
    const files = [
      'Lody-latest-arm64.AppImage',
      'Lody-latest-arm64.deb',
      'Lody-latest-x64.deb',
      'Lody-latest-x64.AppImage',
    ];
    return {
      version,
      releaseDate,
      downloads: Object.fromEntries(
        files
          .filter((file) => typeof downloads?.[file] === 'string' && downloads[file])
          .map((file) => [file, file])
      ),
    };
  } catch {
    // Offline builds keep working stable aliases and load the version in the browser.
    return {};
  }
}

export default defineConfig({
  define: {
    'import.meta.env.LODY_INSTALL_URL': JSON.stringify(
      new URL('/install.sh', DEFAULT_RUNTIME_ARTIFACTS_BASE_URL).href
    ),
  },
  server: {
    host: '127.0.0.1',
    port: 3002,
  },
  preview: {
    host: '127.0.0.1',
  },
  environments: {
    client: {
      build: {
        rolldownOptions: {
          output: {
            // Shared imports of the client entry otherwise become dozens of
            // small, serially discovered requests. Leave lazy routes separate.
            codeSplitting: {
              groups: [
                { name: 'legal', test: /[\\/]app[\\/]legal\.css$/, priority: 1 },
                { name: 'pricing', test: /[\\/]app[\\/]pricing\.css$/, priority: 1 },
                { name: 'site-runtime', tags: ['$initial'], minShareCount: 2 },
              ],
            },
          },
        },
      },
    },
  },
  resolve: {
    alias,
    dedupe: [
      'react',
      'react-dom',
      'react/jsx-runtime',
      'react/jsx-dev-runtime',
      'next-themes',
      'i18next',
      'react-i18next',
    ],
    tsconfigPaths: true,
  },
  plugins: [
    {
      name: 'lody-release-snapshot',
      async config(_, { command }) {
        const release = command === 'build' ? await releaseSnapshot() : {};
        return { define: { 'import.meta.env.LODY_STABLE_RELEASE': JSON.stringify(release) } };
      },
    },
    {
      ...productStyles,
      applyToEnvironment({ name }) {
        // Both builds transform views. Only the client publishes CSS. Rehashing
        // a second copy during SSR rewrites the manifest to an unpublished URL.
        if (name === 'client') return true;
        return { ...productStyles, generateBundle: undefined, writeBundle: undefined };
      },
    },
    tanstackStart({
      // Article loaders import the MDX collection. Only bring them in on a matching route.
      router: {
        codeSplittingOptions: {
          defaultBehavior: [
            ['loader', 'component'],
            ['pendingComponent'],
            ['errorComponent'],
            ['notFoundComponent'],
          ],
        },
      },
      prerender: {
        enabled: true,
        autoStaticPathsDiscovery: false,
        crawlLinks: false,
        failOnError: true,
      },
      pages: collectSitePaths(dirname).map((sitePath) => ({
        path: sitePath,
        prerender:
          sitePath === '/404'
            ? { enabled: true, outputPath: '/404.html', autoSubfolderIndex: false }
            : { enabled: true },
      })),
    }),
    installStartDevServerMiddleware(),
    mdx(),
    tailwindcss(),
    react(),
  ],
  ssr: {
    // Bundle React-peer packages into the SSR build so they render with the
    // same React instance as the app.
    noExternal: [
      '@lody/ui',
      '@lody/views',
      '@base-ui/react',
      '@tanstack/router-core',
      'next-themes',
      'i18next',
      'react-i18next',
      '@number-flow/react',
      /^@number-flow\//,
      /^@radix-ui\//,
      /^@floating-ui\//,
    ],
  },
  optimizeDeps: {
    include: ['next-themes', '@number-flow/react'],
  },
  build: {
    outDir: 'out',
    emptyOutDir: true,
    // HTML hosts: do not modulepreload every route chunk. JS hosts keep
    // the lazy-import graph, including extracted route CSS, so client
    // navigation to /price or legal pages is not unstyled. Post-prerender
    // HTML finalize strips any leftover HTML preloads TanStack injects.
    modulePreload: {
      polyfill: false,
      resolveDependencies: resolveModulePreloadDependencies,
    },
  },
});
