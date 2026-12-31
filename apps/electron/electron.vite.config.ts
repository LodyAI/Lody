import cloudConfig from './electron.cloud.config'
import { execSync } from 'node:child_process'
import fs from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'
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

const NEXT_CSP_BUILD =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' blob:; font-src 'self' data:;"
const NEXT_CSP_SERVE =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' blob: http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*; font-src 'self' data:;"

function lodyNextEntryPlugin(isServe: boolean, isCloud = false): Plugin {
  const entrySrc = isCloud ? 'src="/src/next/CloudEntry.tsx"' : 'src="/src/next/index.tsx"'
  return {
    name: 'lody-next-entry',
    transformIndexHtml: {
      order: 'pre',
      handler(html, context) {
        if (context?.filename?.endsWith('/recovery.html') || context?.path === '/recovery.html') {
          return html
        }
        if (!html.includes('src="/src/main.tsx"')) {
          throw new Error('LODY_NEXT=1 expected /src/main.tsx in src/renderer/index.html')
        }
        const csp = isServe ? NEXT_CSP_SERVE : NEXT_CSP_BUILD
        const nextHtml = html
          .replace('src="/src/main.tsx"', entrySrc)
          .replace('<!-- lody:boot-shell-head -->', '')
          .replace('<!-- lody:boot-shell -->', '')
          .replace(
            /(<meta\b[^>]*\bhttp-equiv="Content-Security-Policy"[^>]*\bcontent=")[^"]*(")/i,
            `$1${csp}$2`
          )
        if (!nextHtml.includes(csp)) {
          throw new Error('LODY_NEXT=1 expected a Content-Security-Policy meta tag in index.html')
        }
        return nextHtml
      }
    }
  }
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
  const lodyNext = process.env.LODY_NEXT?.trim() === '1'
  const requireCanonicalWasmDefine = {
    __LODY_REQUIRE_CANONICAL_WASM__: JSON.stringify(
      isTruthyFlag(process.env.LODY_REQUIRE_CANONICAL_WASM)
    )
  }
  if (!['local', 'cloud'].includes(platform))
    throw new Error(`Unsupported VITE_LODY_PLATFORM: ${platform}`)
  if (platform === 'cloud') {
    const cloud = cloudConfig(context)
    if (!lodyNext) {
      return {
        ...cloud,
        renderer: {
          ...cloud.renderer,
          define: { ...cloud.renderer?.define, ...requireCanonicalWasmDefine }
        }
      }
    }
    const nextDefines = {
      __LODY_NEXT_BUILD__: JSON.stringify(true),
      __LODY_NEXT_CLOUD_BUILD__: JSON.stringify(true)
    }
    return {
      ...cloud,
      main: {
        ...cloud.main,
        define: { ...cloud.main?.define, ...nextDefines }
      },
      preload: {
        ...cloud.preload,
        define: { ...cloud.preload?.define, ...nextDefines }
      },
      renderer: {
        ...cloud.renderer,
        define: { ...cloud.renderer?.define, ...requireCanonicalWasmDefine },
        build: {
          ...cloud.renderer?.build,
          rollupOptions: {
            ...cloud.renderer?.build?.rollupOptions,
            input: {
              index: resolve(__dirname, 'src/renderer/index.html'),
              recovery: resolve(__dirname, 'src/renderer/recovery.html')
            }
          }
        },
        plugins: [lodyNextEntryPlugin(context.command === 'serve', true), react(), wasm()]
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
        __LODY_NEXT_BUILD__: JSON.stringify(lodyNext),
        __LODY_NEXT_CLOUD_BUILD__: JSON.stringify(false)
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
        __LODY_NEXT_BUILD__: JSON.stringify(lodyNext),
        __LODY_NEXT_CLOUD_BUILD__: JSON.stringify(false)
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
            ...(lodyNext
              ? {}
              : {
                  devbar: resolve(__dirname, 'src/renderer/devbar.html'),
                  prImage: resolve(__dirname, 'src/renderer/pr-image.html')
                }),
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
      plugins: lodyNext
        ? [lodyNextEntryPlugin(context.command === 'serve'), react(), wasm()]
        : [
            stylex.vite({
              ...componentsStylexOptions,
              cssInjectionTarget: (fileName: string) => /(^|\/)main(?:-[^/]+)?\.css$/.test(fileName)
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
