import { execSync } from 'node:child_process';
import fs from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import wasm from 'vite-plugin-wasm';
import stylex from '@stylexjs/unplugin';
import {
  loroCrdtBundlerAlias,
  loroCrdtWasmUrlWorkaround,
} from '../../packages/components/vite-wasm-workarounds';
import { mermaidLazyBoundaryGuardPlugin } from '../../packages/components/vite-mermaid-lazy-boundary-guard';
import {
  isMermaidRuntimeDependency,
  rendererBundleAliases,
} from '../../packages/components/vite-renderer-bundle-aliases';
import { componentsStylexOptions } from '../../packages/components/stylex-options';
import { emojibaseAssetsPlugin } from '../../packages/components/vite-emojibase-assets';
import { bootShellPlugin } from '../../packages/components/vite-boot-shell';
import { preservePdfWorkerExports } from '../../packages/components/vite-pdf-worker';

function getGitCommitHash(): string {
  try {
    return execSync('git rev-parse HEAD').toString().trim().slice(0, 8);
  } catch {
    return 'unknown';
  }
}

function getAppVersion(): string {
  try {
    const manifest = JSON.parse(fs.readFileSync(resolve(__dirname, 'package.json'), 'utf8')) as {
      version?: string;
    };
    return manifest.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const LOCAL_WEB_ENV: Record<string, string> = {
  VITE_LODY_PLATFORM: 'local',
};

function sanitizeLocalEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('VITE_')) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(LOCAL_WEB_ENV)) {
    process.env[key] = value;
  }
}

export default defineConfig(() => {
  // Deterministic local-only build: never inherit cloud or telemetry VITE_* values.
  sanitizeLocalEnv();
  const bridgeTarget = process.env.LODY_WEB_SERVER_URL?.trim() || 'http://127.0.0.1:3456';

  return {
    envDir: false,
    envPrefix: '__LodyLocalWebOnlyPrefix__',
    base: '/',
    define: {
      'import.meta.env.VITE_LODY_PLATFORM': JSON.stringify('local'),
      __LODY_ELECTRON_RENDERER__: 'false',
      __BUILD_DATE__: JSON.stringify(new Date().toISOString()),
      __GIT_COMMIT__: JSON.stringify(getGitCommitHash()),
      __APP_VERSION__: JSON.stringify(getAppVersion()),
    },
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: false,
      proxy: {
        '/api': {
          target: bridgeTarget,
          changeOrigin: false,
        },
        '/ws/ipc': {
          target: bridgeTarget,
          ws: true,
          changeOrigin: false,
        },
      },
    },
    resolve: {
      dedupe: ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'convex'],
      alias: [
        ...loroCrdtBundlerAlias(),
        ...rendererBundleAliases(),
        {
          find: '@lody/components',
          replacement: resolve(__dirname, '../../packages/components/src'),
        },
        {
          find: '@/',
          replacement: `${resolve(__dirname, '../../packages/components/src')}/`,
        },
      ],
    },
    worker: {
      format: 'es',
      plugins: () => [preservePdfWorkerExports(), loroCrdtWasmUrlWorkaround(), wasm()],
    },
    optimizeDeps: {
      exclude: ['@loro-dev/streams-crdt', '@loro-dev/streams-crdt/zstd'],
    },
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      minify: true,
      cssMinify: true,
      sourcemap: false,
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'index.html'),
        },
        output: {
          onlyExplicitManualChunks: true,
          manualChunks(id) {
            if (id.replaceAll('\\', '/').includes('/node_modules/decimal.js-light/')) {
              return 'decimal';
            }
            if (isMermaidRuntimeDependency(id)) {
              return 'mermaid-deps';
            }
            return undefined;
          },
        },
      },
    },
    plugins: [
      stylex.vite({
        ...componentsStylexOptions,
        cssInjectionTarget: (fileName: string) => /(^|\/)(?:main|index)(?:-[^/]+)?\.css$/.test(fileName),
      }),
      loroCrdtWasmUrlWorkaround(),
      react(),
      wasm(),
      emojibaseAssetsPlugin(),
      mermaidLazyBoundaryGuardPlugin(),
      bootShellPlugin(),
    ],
  };
});
