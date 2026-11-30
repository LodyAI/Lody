import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import stylex from '@stylexjs/unplugin';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import mdx from 'fumadocs-mdx/vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeRequest, sendNodeResponse } from 'srvx/node';
import type { DevEnvironment, Plugin, RunnableDevEnvironment } from 'vite';
import { defineConfig } from 'vite';
import { resolveModulePreloadDependencies } from './lib/module-preload';
import { stylexOptions } from '../packages/ui/stylex-options';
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

/**
 * StyleX must transform `@lody/ui` in every environment so SSR and client class
 * names agree, but only the client may emit CSS. With no `index-*.css` in the
 * SSR bundle the plugin appends its rules to the first sheet it finds there
 * (`legal-*.css`), changing that sheet's hash, and prerendered pages would then
 * link a file the client build never wrote.
 */
function stylexForClientCss(): Plugin {
  const plugin = stylex.vite(stylexOptions) as Plugin;
  const clientOnly = <T extends (...args: never[]) => unknown>(hook: T | undefined) =>
    hook
      ? (function (this: { environment?: { name: string } }, ...args: Parameters<T>) {
          if (this.environment && this.environment.name !== 'client') return;
          return hook.apply(this, args);
        } as unknown as T)
      : undefined;
  return {
    ...plugin,
    generateBundle: clientOnly(plugin.generateBundle as (...args: never[]) => unknown),
    writeBundle: clientOnly(plugin.writeBundle as (...args: never[]) => unknown),
  } as Plugin;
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

export default defineConfig({
  server: {
    host: '127.0.0.1',
    port: 3002,
  },
  preview: {
    host: '127.0.0.1',
  },
  resolve: {
    alias,
    dedupe: ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'next-themes'],
    tsconfigPaths: true,
  },
  plugins: [
    tanstackStart({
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
    // `@lody/ui` primitives (the landing stage's controls) are StyleX; their
    // rules land in the initial `index-*.css`, never a lazy chunk.
    stylexForClientCss(),
    tailwindcss(),
    react(),
  ],
  ssr: {
    // Bundle React-peer packages into the SSR build so they render with the
    // same React instance as the app.
    noExternal: [
      '@tanstack/router-core',
      'next-themes',
      '@number-flow/react',
      /^@number-flow\//,
      /^@radix-ui\//,
      /^@floating-ui\//,
      '@lody/ui',
      /^@lody\/ui\//,
      /^@base-ui\//,
    ],
  },
  optimizeDeps: {
    include: [
      'next-themes',
      '@number-flow/react',
      '@pierre/diffs',
      '@pierre/diffs/react',
      'clsx',
      'lucide-react',
      'tailwind-merge',
    ],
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
