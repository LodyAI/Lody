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
const electronMode = platform === 'cloud' ? process.env.LODY_ENV || 'production' : 'oss'
const cachePath = path.join(electronDir, '.cache', 'e2e-build-stamp.json')

const IGNORED_DIRS = new Set([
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

function isIgnoredFile(name) {
  return (
    name.endsWith('.test.ts') ||
    name.endsWith('.test.tsx') ||
    name.endsWith('.test.mjs') ||
    name.endsWith('.spec.ts') ||
    name.endsWith('.stories.tsx') ||
    name.endsWith('.md') ||
    name.endsWith('.map')
  )
}

function hashTree(paths, extra = '') {
  const hash = createHash('sha256')
  hash.update(extra)
  const files = []

  function walk(target) {
    if (!fs.existsSync(target)) return
    const stat = fs.statSync(target)
    if (stat.isFile()) {
      files.push([path.relative(ossRoot, target), stat.size, Math.trunc(stat.mtimeMs)])
      return
    }
    if (!stat.isDirectory()) return
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue
        walk(path.join(target, entry.name))
      } else if (entry.isFile()) {
        if (isIgnoredFile(entry.name)) continue
        const fullPath = path.join(target, entry.name)
        const fileStat = fs.statSync(fullPath)
        files.push([path.relative(ossRoot, fullPath), fileStat.size, Math.trunc(fileStat.mtimeMs)])
      }
    }
  }

  for (const target of paths) walk(target)
  files.sort((a, b) => a[0].localeCompare(b[0]))
  for (const [rel, size, mtime] of files) {
    hash.update(`${rel}:${size}:${mtime}\n`)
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

function withHeapBudget(env, mb) {
  const inherited = env.NODE_OPTIONS?.trim() ?? ''
  if (/--max[-_]old[-_]space[-_]size(?:=|\s|$)/u.test(inherited)) return env
  return { ...env, NODE_OPTIONS: `${inherited} --max-old-space-size=${mb}`.trim() }
}

const startedAt = Date.now()
const cache = readCache()
const nextCache = { ...cache }
const timings = []

const pluginSdkStamp = hashTree([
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
  'packages/acp-extension-grok'
].map((p) => path.join(ossRoot, p))
const acpAdaptersStamp = hashTree(acpAdapterRoots)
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
    if (!runner) throw new Error('Unable to build @lody/plugin-sdk')
    await runAsync(process.execPath, [runner, '--filter', '@lody/plugin-sdk', 'build'], {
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
  ws: process.env.LODY_LORO_STREAMS_WS_ENABLED ?? '',
  daemonLoss: process.env.LODY_E2E_DAEMON_LOSS_BUILD ?? ''
})
const cliStamp = hashTree(
  [
    path.join(cliDir, 'src'),
    path.join(cliDir, 'package.json'),
    path.join(cliDir, 'scripts/dev-build.mjs'),
    path.join(ossRoot, 'packages/shared/src'),
    path.join(ossRoot, 'packages/platform/src'),
    path.join(ossRoot, 'packages/cli-supervisor/src'),
    path.join(ossRoot, 'packages/cloud-api/src'),
    path.join(ossRoot, 'packages/e2ee-core/src'),
    path.join(ossRoot, 'packages/e2ee-machine-sharing/src'),
    path.join(ossRoot, 'packages/iroh-native/src'),
    path.join(ossRoot, 'packages/loro-streams-rpc/src'),
    path.join(ossRoot, 'packages/turn-diff-store/src'),
    path.join(electronDir, 'scripts/sync-cli-dev-dist.mjs'),
    path.join(electronDir, 'scripts/cli-native-deps.mjs')
  ],
  cliEnvKey
)
const cliOutputsReady =
  fs.existsSync(path.join(electronDir, 'resources/cli/index.js')) &&
  fs.existsSync(path.join(electronDir, 'resources/cli/node_modules'))

const cloudViteEnv =
  platform === 'cloud'
    ? Object.fromEntries(
        Object.entries(process.env)
          .filter(([k]) => k.startsWith('VITE_') || k === 'LODY_ENV')
          .sort(([a], [b]) => a.localeCompare(b))
      )
    : {}
const electronEnvKey = JSON.stringify({ platform, electronMode, cloudViteEnv })
const sharedConfigInputs = [
  path.join(electronDir, 'package.json'),
  path.join(electronDir, 'electron.vite.config.ts'),
  path.join(electronDir, 'electron.cloud.config.ts'),
  path.join(electronDir, 'scripts/electron.vite.e2e.config.ts')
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
    path.join(ossRoot, 'packages/e2ee-core/src'),
    path.join(ossRoot, 'packages/e2ee-client/src'),
    path.join(ossRoot, 'packages/e2ee-machine-sharing/src'),
    path.join(ossRoot, 'packages/iroh-native/src'),
    path.join(ossRoot, 'packages/loro-streams-rpc/src')
  ],
  electronEnvKey
)
const rendererStamp = hashTree(
  [
    ...sharedConfigInputs,
    path.join(electronDir, 'src/renderer'),
    path.join(ossRoot, 'packages/components/src'),
    path.join(ossRoot, 'packages/ui/src'),
    path.join(ossRoot, 'packages/shared/src'),
    path.join(ossRoot, 'packages/platform/src'),
    path.join(ossRoot, 'packages/configs'),
    path.join(ossRoot, 'packages/cloud-api/src'),
    path.join(ossRoot, 'packages/e2ee-core/src'),
    path.join(ossRoot, 'packages/e2ee-client/src'),
    path.join(ossRoot, 'packages/e2ee-machine-sharing/src'),
    path.join(ossRoot, 'packages/iroh-native/src'),
    path.join(ossRoot, 'packages/loro-streams-rpc/src')
  ],
  electronEnvKey
)
const mainPreloadReady =
  fs.existsSync(path.join(electronDir, 'out/main/index.js')) &&
  fs.existsSync(path.join(electronDir, 'out/preload/index.js'))
const rendererReady = fs.existsSync(path.join(electronDir, 'out/renderer/index.html'))

const needCli = force || !cliOutputsReady || cache.cli !== cliStamp
const needMainPreload = force || !mainPreloadReady || cache.mainPreload !== mainPreloadStamp
const skipRendererForDevServer = Boolean(process.env.LODY_E2E_RENDERER_URL?.trim())
const needRenderer =
  !skipRendererForDevServer && (force || !rendererReady || cache.renderer !== rendererStamp)

const tasks = []

if (needCli) {
  tasks.push(
    (async () => {
      const tCli = Date.now()
      const cliEnv = {
        ...process.env,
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
            ...withHeapBudget(process.env, 8192),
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
