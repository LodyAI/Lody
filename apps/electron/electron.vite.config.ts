import cloudConfig from './electron.cloud.config'
import { execSync } from 'node:child_process'
import fs from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import wasm from 'vite-plugin-wasm'
import stylex from '@stylexjs/unplugin'
import {
  loroCrdtBundlerAlias,
  loroCrdtWasmUrlWorkaround
} from '../../packages/components/vite-wasm-workarounds'
import { mermaidLazyBoundaryGuardPlugin } from '../../packages/components/vite-mermaid-lazy-boundary-guard'
import {
  isMermaidRuntimeDependency,
  rendererBundleAliases
} from '../../packages/components/vite-renderer-bundle-aliases'
import { componentsStylexOptions } from '../../packages/components/stylex-options'
import { emojibaseAssetsPlugin } from '../../packages/components/vite-emojibase-assets'
import { bootShellPlugin } from '../../packages/components/vite-boot-shell'
import { preservePdfWorkerExports } from '../../packages/components/vite-pdf-worker'

const electronWorkspaceDeps = Object.keys(
  (
    JSON.parse(fs.readFileSync(resolve(__dirname, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
  ).dependencies ?? {}
).filter((dep) => dep.startsWith('@lody/'))

function isTruthyFlag(value: string | undefined): boolean {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return normalized === '1' || normalized === 'true' || normalized === 'yes'
}

function getGitCommitHash(): string {
  try {
    return execSync('git rev-parse HEAD').toString().trim().slice(0, 8)
  } catch {
    return 'unknown'
  }
}

function getAppVersion(): string {
  try {
    const manifest = JSON.parse(fs.readFileSync(resolve(__dirname, 'package.json'), 'utf8')) as {
      version?: string
    }
    return manifest.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

const OSS_BUILD_MODE = 'oss'
const OSS_BUILD_ENV: Record<string, string> = {
  VITE_LODY_PLATFORM: 'local'
}

function applyEnvToProcess(env: Record<string, string>): void {
  // Bun may pre-inject local .env values into process.env. Reset VITE_* first.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('VITE_')) {
      delete process.env[key]
    }
  }

  for (const [key, value] of Object.entries(env)) {
    process.env[key] = value
  }
}

function buildViteEnvDefine(env: Record<string, string>): Record<string, string> {
  const define: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith('VITE_')) continue
    define[`import.meta.env.${key}`] = JSON.stringify(value)
  }
  return define
}

export default defineConfig((context) => {
  const platform = process.env.VITE_LODY_PLATFORM?.trim() || 'local'
  if (process.env.LODY_NEXT?.trim() === '1') {
    throw new Error(
      'Parallel LODY_NEXT renderer shell has been retired; build standard main.tsx Desktop with LODY_REQUIRE_CANONICAL_WASM=1 instead'
    )
  }
  const retiredNextDefines = {
    __LODY_NEXT_BUILD__: JSON.stringify(false),
    __LODY_NEXT_CLOUD_BUILD__: JSON.stringify(false)
  }
  const releaseChannel = process.env.LODY_RELEASE_CHANNEL?.trim().toLowerCase() ?? ''
  const requireCanonicalWasm =
    isTruthyFlag(process.env.LODY_REQUIRE_CANONICAL_WASM) ||
    isTruthyFlag(process.env.LODY_NEXT_PACKAGE) ||
    (platform === 'cloud' &&
      (releaseChannel === 'nightly' ||
        releaseChannel === 'canary' ||
        releaseChannel === 'next-test'))
  const requireCanonicalWasmDefine = {
    __LODY_REQUIRE_CANONICAL_WASM__: JSON.stringify(requireCanonicalWasm)
  }
  if (!['local', 'cloud'].includes(platform))
    throw new Error(`Unsupported VITE_LODY_PLATFORM: ${platform}`)
  if (platform === 'cloud') {
    const cloud = cloudConfig(context)
    return {
      ...cloud,
      main: {
        ...cloud.main,
        define: { ...cloud.main?.define, ...retiredNextDefines }
      },
      preload: {
        ...cloud.preload,
        define: { ...cloud.preload?.define, ...retiredNextDefines }
      },
      renderer: {
        ...cloud.renderer,
        define: { ...cloud.renderer?.define, ...requireCanonicalWasmDefine }
      }
    }
  }
  const { mode } = context
  const buildMode = mode || OSS_BUILD_MODE
  if (buildMode !== OSS_BUILD_MODE) {
    throw new Error(`The public Electron workspace only supports --mode ${OSS_BUILD_MODE}`)
  }

  const buildEnv = { ...OSS_BUILD_ENV }
  const viteEnvDefine = {
    ...buildViteEnvDefine(buildEnv)
  }

  // Build and preview are deterministic: do not inherit cloud or telemetry
  // VITE_* values from a developer shell or an untracked environment file.
  applyEnvToProcess(buildEnv)

  const rendererDefine = {
    ...viteEnvDefine,
    __LODY_ELECTRON_RENDERER__: 'true',
    __BUILD_DATE__: JSON.stringify(new Date().toISOString()),
    __GIT_COMMIT__: JSON.stringify(getGitCommitHash()),
    __APP_VERSION__: JSON.stringify(getAppVersion()),
    ...requireCanonicalWasmDefine
  }

  return {
    main: {
      envDir: false,
      envPrefix: '__LodyPublicBuildOnlyPrefix__',
      define: {
        ...viteEnvDefine,
        __LODY_E2E_CLOCK_BUILD__: 'false',
        ...retiredNextDefines
      },
      build: {
        lib: {
          entry: {
            index: resolve(__dirname, 'src/main/index.ts'),
            'native-storage-smoke': resolve(__dirname, 'src/main/native-storage-smoke.mts'),
            'app-server-bridge': resolve(__dirname, 'src/main/app-server-bridge.ts')
          }
        },
        externalizeDeps: {
          // E2EE's Node SQLite adapter cannot inline its dynamic addon loader.
          include: ['better-sqlite3'],
          exclude: [
            '@devframes/agentic',
            '@devframes/hub',
            '@devframes/json-render',
            ...electronWorkspaceDeps,
            '@lody/platform',
            'devframe',
            'effect'
          ]
        }
      }
    },
    preload: {
      envDir: false,
      envPrefix: '__LodyPublicBuildOnlyPrefix__',
      define: {
        ...viteEnvDefine,
        ...retiredNextDefines
      },
      build: {
        externalizeDeps: {
          exclude: ['@lody/shared', ...electronWorkspaceDeps]
        }
      }
    },
    renderer: {
      envDir: false,
      envPrefix: '__LodyPublicBuildOnlyPrefix__',
      define: rendererDefine,
      resolve: {
        // Monorepo + source-aliasing can cause multiple React copies (invalid hook call).
        // Force all React imports (including from workspace packages) to resolve to the renderer's React.
        // Also dedupe `convex` to ensure hooks (useQuery/useMutation/etc.) see the same provider context.
        dedupe: ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'convex'],
        alias: [
          // Production browser-conditioned resolution would pick loro-crdt's
          // browser entry, which sync-compiles WASM (and trips the guard in
          // loroCrdtWasmUrlWorkaround). Force the bundler entry like web/mobile.
          ...loroCrdtBundlerAlias(),
          ...rendererBundleAliases(),
          {
            find: '@renderer',
            replacement: resolve(__dirname, 'src/renderer/src')
          },
          {
            find: '@lody/components',
            replacement: resolve(__dirname, '../../packages/components/src')
          },
          {
            find: '@/',
            replacement: `${resolve(__dirname, '../../packages/components/src')}/`
          }
        ]
      },
      worker: {
        format: 'es',
        plugins: () => [preservePdfWorkerExports(), loroCrdtWasmUrlWorkaround(), wasm()]
      },
      optimizeDeps: {
        exclude: ['@loro-dev/streams-crdt', '@loro-dev/streams-crdt/zstd']
      },
      build: {
        minify: true,
        cssMinify: true,
        sourcemap: false,
        rollupOptions: {
          // The recovery page is independent of the main renderer so it can
          // load after a crash. PR images use a separate sandboxed document to
          // avoid relaxing the main renderer's image policy.
          input: {
            index: resolve(__dirname, 'src/renderer/index.html'),
            devbar: resolve(__dirname, 'src/renderer/devbar.html'),
            prImage: resolve(__dirname, 'src/renderer/pr-image.html'),
            recovery: resolve(__dirname, 'src/renderer/recovery.html')
          },
          output: {
            onlyExplicitManualChunks: true,
            manualChunks(id) {
              if (id.replaceAll('\\', '/').includes('/node_modules/decimal.js-light/')) {
                return 'decimal'
              }
              // Keep the Pele diagram runtime in one guarded chunk.
              // Rejected: letting Rollup freely hoist these deps can mix
              // diagram-only runtime into ordinary renderer chunks.
              if (isMermaidRuntimeDependency(id)) {
                return 'mermaid-deps'
              }
              return undefined
            }
          }
        }
      },
      plugins: [
        stylex.vite({
          ...componentsStylexOptions,
          cssInjectionTarget: (fileName: string) =>
            /(^|\/)(?:main|__vite-browser-external)(?:-[^/]+)?\.css$/.test(fileName)
        }),
        loroCrdtWasmUrlWorkaround(),
        react(),
        wasm(),
        // The desktop app must work with no network, so the emoji picker's
        // dataset ships in the bundle instead of being fetched from a CDN.
        emojibaseAssetsPlugin(),
        mermaidLazyBoundaryGuardPlugin(),
        // Paints the window's first frame before the renderer bundle has run.
        bootShellPlugin()
      ]
    }
  }
})
