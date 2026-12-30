import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const electronDir = path.resolve(__dirname, '..')
const ossRoot = path.resolve(electronDir, '../..')
const cliDir = path.join(ossRoot, 'apps', 'cli')
const electronViteEntry = path.join(
  electronDir,
  'node_modules',
  'electron-vite',
  'bin',
  'electron-vite.js'
)

const force = process.argv.includes('--force') || process.env.LODY_E2E_FORCE_BUILD === '1'
const platform = process.env.VITE_LODY_PLATFORM?.trim() === 'cloud' ? 'cloud' : 'local'
const lodyNext = process.env.LODY_NEXT?.trim() === '1'
if (lodyNext && platform !== 'local') {
  throw new Error('LODY_NEXT=1 is only supported for local E2E builds')
}
if (lodyNext) {
  const bindings = path.join(electronDir, 'src/renderer/src/next/generated')
  for (const name of ['lody_next_wasm.js', 'lody_next_wasm_bg.wasm']) {
    if (!fs.existsSync(path.join(bindings, name))) {
      throw new Error(
        'Missing Next SDK. Run bash apps/cli-rs/scripts/check-next-desktop.sh from the repository root.'
      )
    }
  }
}
const electronMode = platform === 'cloud' ? process.env.LODY_ENV || 'production' : 'oss'
const cachePath = path.join(electronDir, '.cache', 'e2e-build-stamp.json')

if (
  platform === 'cloud' &&
  (process.env.LODY_E2E_SELFHOST_URL !== undefined ||
    !['VITE_CONVEX_DEPLOY_URL', 'VITE_CONVEX_SITE_URL', 'VITE_SITE_URL', 'VITE_SERVER_URL'].some(
      (key) => key in process.env
    ))
) {
  const origin = 'http://127.0.0.1:18443'
  const nightly = process.env.LODY_RELEASE_CHANNEL === 'nightly'
  Object.assign(process.env, {
    VITE_CONVEX_DEPLOY_URL: origin,
    VITE_CONVEX_SITE_URL: origin,
    VITE_SERVER_URL: origin,
    VITE_SITE_URL: origin,
    VITE_LORO_STREAMS_BASE_URL: origin,
    VITE_SESSION_SHARE_ORIGIN: origin,
    VITE_ELECTRON_UPDATE_URL: `${origin}/${electronMode}${nightly ? '/nightly' : ''}`,
    VITE_ELECTRON_UPDATE_CHANNEL: nightly
      ? 'nightly'
      : electronMode === 'staging'
        ? 'next'
        : 'latest',
    VITE_LORO_STREAMS_WS_ENABLED: process.env.VITE_LORO_STREAMS_WS_ENABLED ?? '1'
  })
}

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-dev',
  'out',
  '.cache',
  '.turbo',
  'artifacts',
  'coverage',
  '__tests__',
  'stories'
])

function isIgnoredFile(name, includeMarkdown) {
  return (
    name.endsWith('.test.ts') ||
    name.endsWith('.test.tsx') ||
    name.endsWith('.test.mjs') ||
    name.endsWith('.spec.ts') ||
    name.endsWith('.stories.tsx') ||
    (!includeMarkdown && name.endsWith('.md')) ||
    name.endsWith('.map')
  )
}

function hashTree(paths, extra = '', { includeMarkdown = false } = {}) {
  const hash = createHash('sha256')
  hash.update(extra)
  function addFile(file) {
    const bytes = fs.readFileSync(file)
    hash.update(path.relative(ossRoot, file)).update(`\0${bytes.length}\0`).update(bytes)
  }

  function walk(target) {
    const entries = fs.readdirSync(target, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const file = path.join(target, entry.name)
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) walk(file)
      } else if (
        !isIgnoredFile(entry.name, includeMarkdown) &&
        (entry.isFile() ||
          (entry.isSymbolicLink() && fs.statSync(file, { throwIfNoEntry: false })?.isFile()))
      ) {
        addFile(file)
      }
    }
  }

  for (const target of paths) {
    const stat = fs.statSync(target, { throwIfNoEntry: false })
    if (stat?.isFile()) addFile(target)
    else if (stat?.isDirectory()) walk(target)
  }
  return hash.digest('hex')
}

function readCache() {
  if (force || !fs.existsSync(cachePath)) return {}
  try {
    return JSON.parse(fs.readFileSync(cachePath, 'utf8'))
  } catch {
    return {}
  }
}

function writeCache(data) {
  fs.mkdirSync(path.dirname(cachePath), { recursive: true })
  fs.writeFileSync(cachePath, `${JSON.stringify(data, null, 2)}\n`)
}

function runAsync(command, args, { cwd, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: 'inherit' })
    child.on('error', reject)
    child.on('exit', (code, signal) => {
      if (signal) {
        reject(new Error(`${command} ${args.join(' ')} terminated by ${signal}`))
        return
      }
      if (code !== 0) {
        reject(new Error(`${command} ${args.join(' ')} exited with code ${code ?? 1}`))
        return
      }
      resolve()
    })
  })
}

function withMinHeapBudget(env, minMb) {
  const inherited = env.NODE_OPTIONS?.trim() ?? ''
  const pattern = /--max[-_]old[-_]space[-_]size(?:=|\s+)(\d+)/gu
  let maxFound = 0
  let match
  while ((match = pattern.exec(inherited)) !== null) {
    maxFound = Math.max(maxFound, Number(match[1]))
  }
  if (maxFound >= minMb) return env
  const cleaned = inherited.replace(/--max[-_]old[-_]space[-_]size(?:=|\s+)\d+/gu, '').trim()
  return { ...env, NODE_OPTIONS: `${cleaned} --max-old-space-size=${minMb}`.trim() }
}

const startedAt = Date.now()
const previous = readCache()
const cache =
  previous.platform === platform && Boolean(previous.lodyNext) === lodyNext ? previous : {}
const nextCache = { ...cache, platform, lodyNext }
const timings = []

const workspaceManifestInputs = [
  fileURLToPath(import.meta.url),
  path.join(ossRoot, 'package.json'),
  path.join(ossRoot, 'pnpm-workspace.yaml'),
  path.join(ossRoot, 'pnpm-lock.yaml'),
  path.join(ossRoot, 'patches'),
  path.resolve(ossRoot, '../pnpm-workspace.yaml'),
  path.resolve(ossRoot, '../pnpm-lock.yaml')
]

const pluginSdkStamp = hashTree([
  ...workspaceManifestInputs,
  path.join(ossRoot, 'packages/plugin-sdk/src'),
  path.join(ossRoot, 'packages/plugin-sdk/package.json')
])
const pluginSdkBuilt = fs.existsSync(path.join(ossRoot, 'packages/plugin-sdk/dist/index.js'))

const acpAdapterRoots = [
  'packages/acp-extension-core',
  'packages/acp-extension-claude',
  'packages/acp-extension-codex',
  'packages/acp-extension-devin',
  'packages/acp-extension-dsh',
  'packages/acp-extension-grok',
  'packages/acp-extension-minimax-code'
].map((p) => path.join(ossRoot, p))
const acpAdaptersStamp = hashTree([...workspaceManifestInputs, ...acpAdapterRoots])
const acpAdaptersBuilt =
  fs.existsSync(path.join(ossRoot, 'packages/acp-extension-claude/dist/index.js')) &&
  fs.existsSync(path.join(ossRoot, 'packages/acp-extension-codex/dist/index.js'))

if (force || !pluginSdkBuilt || cache.pluginSdk !== pluginSdkStamp) {
  const t = Date.now()
  await runAsync(
    process.execPath,
    [
      path.join(ossRoot, 'packages/plugin-sdk/node_modules/typescript/bin/tsc'),
      '-p',
      'tsconfig.json'
    ],
    { cwd: path.join(ossRoot, 'packages/plugin-sdk'), env: process.env }
  ).catch(async () => {
    const runner = process.env.npm_execpath
    if (runner && /\.(?:cjs|mjs|js)$/iu.test(runner)) {
      await runAsync(process.execPath, [runner, '--filter', '@lody/plugin-sdk', 'build'], {
        cwd: ossRoot,
        env: process.env
      })
      return
    }
    const pnpmBin = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
    await runAsync(pnpmBin, ['--filter', '@lody/plugin-sdk', 'build'], {
      cwd: ossRoot,
      env: process.env
    })
  })
  nextCache.pluginSdk = pluginSdkStamp
  timings.push(`plugin-sdk=${((Date.now() - t) / 1000).toFixed(2)}s`)
}

if (force || !acpAdaptersBuilt || cache.acpAdapters !== acpAdaptersStamp) {
  const t = Date.now()
  await runAsync(process.execPath, [path.join(ossRoot, 'scripts/prepare-acp-adapters.mjs')], {
    cwd: cliDir,
    env: process.env
  })
  nextCache.acpAdapters = acpAdaptersStamp
  timings.push(`acp-adapters=${((Date.now() - t) / 1000).toFixed(2)}s`)
}

const cliEnvKey = JSON.stringify({
  platform,
  runtimeEnv: platform === 'cloud' ? (process.env.LODY_ENV ?? '') : '',
  releaseChannel: process.env.LODY_RELEASE_CHANNEL ?? '',
  ws: process.env.LODY_LORO_STREAMS_WS_ENABLED ?? '',
  daemonLoss: process.env.LODY_E2E_DAEMON_LOSS_BUILD ?? ''
})
const cliStamp = hashTree(
  [
    ...workspaceManifestInputs,
    ...acpAdapterRoots,
    path.join(cliDir, 'src'),
    path.join(cliDir, 'package.json'),
    path.join(cliDir, 'scripts/dev-build.mjs'),
    path.join(ossRoot, 'packages/shared/src'),
    path.join(ossRoot, 'packages/shared/package.json'),
    path.join(ossRoot, 'packages/platform/src'),
    path.join(ossRoot, 'packages/platform/package.json'),
    path.join(ossRoot, 'packages/cli-supervisor/src'),
    path.join(ossRoot, 'packages/cli-supervisor/package.json'),
    path.join(ossRoot, 'packages/cloud-api/src'),
    path.join(ossRoot, 'packages/cloud-api/package.json'),
    path.join(ossRoot, 'packages/client-e2ee/src'),
    path.join(ossRoot, 'packages/client-e2ee/package.json'),
    path.join(ossRoot, 'packages/e2ee-core/src'),
    path.join(ossRoot, 'packages/e2ee-core/package.json'),
    path.join(ossRoot, 'packages/e2ee-client/src'),
    path.join(ossRoot, 'packages/e2ee-client/package.json'),
    path.join(ossRoot, 'packages/e2ee-machine-sharing/src'),
    path.join(ossRoot, 'packages/e2ee-machine-sharing/package.json'),
    path.join(ossRoot, 'packages/ignore/src'),
    path.join(ossRoot, 'packages/ignore/package.json'),
    path.join(ossRoot, 'packages/iroh-native/src'),
    path.join(ossRoot, 'packages/iroh-native/package.json'),
    path.join(ossRoot, 'packages/loro-streams-rpc/src'),
    path.join(ossRoot, 'packages/loro-streams-rpc/package.json'),
    path.join(ossRoot, 'packages/plugin-sdk/src'),
    path.join(ossRoot, 'packages/plugin-sdk/package.json'),
    path.join(ossRoot, 'packages/turn-diff-store/src'),
    path.join(ossRoot, 'packages/turn-diff-store/package.json'),
    path.join(ossRoot, 'packages/code-review-helper/src'),
    path.join(ossRoot, 'packages/code-review-helper/package.json'),
    path.join(ossRoot, 'packages/code-review-viewer/src'),
    path.join(ossRoot, 'packages/code-review-viewer/package.json'),
    path.join(electronDir, 'scripts/sync-cli-dev-dist.mjs'),
    path.join(electronDir, 'scripts/cli-native-deps.mjs')
  ],
  cliEnvKey,
  { includeMarkdown: true }
)
const cliOutputsReady =
  fs.existsSync(path.join(electronDir, 'resources/cli/index.js')) &&
  fs.existsSync(path.join(electronDir, 'resources/cli/node_modules'))

const cloudViteEnv =
  platform === 'cloud'
    ? Object.fromEntries(
        Object.entries(process.env)
          .filter(
            ([k]) =>
              k.startsWith('VITE_') ||
              k === 'LODY_ENV' ||
              k === 'LODY_LORO_STREAMS_WS_ENABLED' ||
              k === 'LODY_RELEASE_CHANNEL'
          )
          .sort(([a], [b]) => a.localeCompare(b))
      )
    : {}
const electronEnvKey = JSON.stringify({ platform, electronMode, lodyNext, cloudViteEnv })
const sharedConfigInputs = [
  ...workspaceManifestInputs,
  path.join(electronDir, 'package.json'),
  path.join(electronDir, 'electron.vite.config.ts'),
  path.join(electronDir, 'electron.cloud.config.ts'),
  path.join(electronDir, 'renderer-csp.ts'),
  path.join(electronDir, 'release-profile.mjs'),
  path.join(electronDir, 'sparkle-packaging.mjs'),
  path.join(electronDir, 'scripts/electron.vite.e2e.config.ts'),
  path.join(ossRoot, 'scripts/session-share-origin.mjs')
]
const mainPreloadStamp = hashTree(
  [
    ...sharedConfigInputs,
    path.join(electronDir, 'src/main'),
    path.join(electronDir, 'src/preload'),
    path.join(electronDir, 'src/system-language-argument.ts'),
    path.join(ossRoot, 'packages/shared/src'),
    path.join(ossRoot, 'packages/platform/src'),
    path.join(ossRoot, 'packages/cli-supervisor/src'),
    path.join(ossRoot, 'packages/cloud-api/src'),
    path.join(ossRoot, 'packages/client-e2ee/src'),
    path.join(ossRoot, 'packages/e2ee-core/src'),
    path.join(ossRoot, 'packages/e2ee-client/src'),
    path.join(ossRoot, 'packages/e2ee-machine-sharing/src'),
    path.join(ossRoot, 'packages/iroh-native/src'),
    path.join(ossRoot, 'packages/loro-streams-rpc/src')
  ],
  electronEnvKey
)
const componentsViteConfigs = fs
  .readdirSync(path.join(ossRoot, 'packages/components'))
  .filter(
    (name) => name === 'package.json' || name === 'stylex-options.ts' || name.startsWith('vite-')
  )
  .map((name) => path.join(ossRoot, 'packages/components', name))
const rendererInputs = lodyNext
  ? [
      ...sharedConfigInputs,
      path.join(electronDir, 'src/renderer'),
      path.join(ossRoot, 'packages/shared/src')
    ]
  : [
      ...sharedConfigInputs,
      ...componentsViteConfigs,
      path.join(electronDir, 'src/renderer'),
      path.join(ossRoot, 'locales'),
      path.join(ossRoot, 'packages/components/src'),
      path.join(ossRoot, 'packages/views/src'),
      path.join(ossRoot, 'packages/views/package.json'),
      path.join(ossRoot, 'packages/ui/src'),
      path.join(ossRoot, 'packages/ui/stylex-options.ts'),
      path.join(ossRoot, 'packages/shared/src'),
      path.join(ossRoot, 'packages/platform/src'),
      path.join(ossRoot, 'packages/configs'),
      path.join(ossRoot, 'packages/cloud-api/src'),
      path.join(ossRoot, 'packages/client-e2ee/src'),
      path.join(ossRoot, 'packages/e2ee-core/src'),
      path.join(ossRoot, 'packages/e2ee-client/src'),
      path.join(ossRoot, 'packages/e2ee-machine-sharing/src'),
      path.join(ossRoot, 'packages/genui/src'),
      path.join(ossRoot, 'packages/code-review-helper/src'),
      path.join(ossRoot, 'packages/iroh-native/src'),
      path.join(ossRoot, 'packages/loro-streams-rpc/src')
    ]
const rendererStamp = hashTree(rendererInputs, electronEnvKey)
const mainPreloadReady =
  fs.existsSync(path.join(electronDir, 'out/main/index.js')) &&
  fs.existsSync(path.join(electronDir, 'out/preload/index.js'))
const rendererReady = fs.existsSync(path.join(electronDir, 'out/renderer/index.html'))

const needCli = force || !cliOutputsReady || cache.cli !== cliStamp
const needMainPreload = force || !mainPreloadReady || cache.mainPreload !== mainPreloadStamp
const skipRendererForDevServer = Boolean(process.env.LODY_E2E_RENDERER_URL?.trim())
const needRenderer =
  !skipRendererForDevServer && (force || !rendererReady || cache.renderer !== rendererStamp)

if (needCli) delete nextCache.cli
if (needMainPreload) delete nextCache.mainPreload
if (needRenderer) delete nextCache.renderer
if (needCli || needMainPreload || needRenderer) writeCache(nextCache)

const tasks = []

if (needCli) {
  tasks.push(
    (async () => {
      const tCli = Date.now()
      const cliEnv = {
        ...withMinHeapBudget(process.env, 2048),
        LODY_PLATFORM: platform,
        LODY_CLI_INLINE_DEPLOY_ENV: '0',
        LODY_CLI_DEV_SOURCEMAP: '0'
      }
      await runAsync(process.execPath, [path.join(cliDir, 'scripts/dev-build.mjs')], {
        cwd: cliDir,
        env: cliEnv
      })
      const tSync = Date.now()
      await runAsync(process.execPath, [path.join(electronDir, 'scripts/sync-cli-dev-dist.mjs')], {
        cwd: electronDir,
        env: cliEnv
      })
      nextCache.cli = cliStamp
      writeCache(nextCache)
      timings.push(
        `cli=${((tSync - tCli) / 1000).toFixed(2)}s`,
        `sync=${((Date.now() - tSync) / 1000).toFixed(2)}s`
      )
    })()
  )
}

if (needMainPreload || needRenderer) {
  const targets = [
    ...(needMainPreload ? ['main', 'preload'] : []),
    ...(needRenderer ? ['renderer'] : [])
  ]
  tasks.push(
    (async () => {
      const tElectron = Date.now()
      await runAsync(
        process.execPath,
        [
          electronViteEntry,
          'build',
          '--mode',
          electronMode,
          '--config',
          'scripts/electron.vite.e2e.config.ts'
        ],
        {
          cwd: electronDir,
          env: {
            ...withMinHeapBudget(process.env, 8192),
            LODY_NEXT: lodyNext ? '1' : '',
            LODY_E2E_ELECTRON_TARGETS: targets.join(',')
          }
        }
      )
      if (needMainPreload) nextCache.mainPreload = mainPreloadStamp
      if (needRenderer) nextCache.renderer = rendererStamp
      timings.push(
        `electron(${targets.join(',')})=${((Date.now() - tElectron) / 1000).toFixed(2)}s`
      )
    })()
  )
}

await Promise.all(tasks)
writeCache(nextCache)

const totalSeconds = ((Date.now() - startedAt) / 1000).toFixed(2)
if (timings.length === 0) {
  console.log(`[e2e:build] up-to-date (${totalSeconds}s)`)
} else {
  console.log(`[e2e:build] ${timings.join(' ')} total=${totalSeconds}s`)
}
