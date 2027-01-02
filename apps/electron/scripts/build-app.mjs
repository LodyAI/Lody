import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  ensureCanonicalNextWasm,
  isCanonicalWasmRequiredForBuild,
  resolveCanonicalWasmReleaseProfile
} from './build-next-wasm.mjs'

const electronDir = fileURLToPath(new URL('../', import.meta.url))
const electronViteEntry = fileURLToPath(
  new URL('../node_modules/electron-vite/bin/electron-vite.js', import.meta.url)
)
const inheritedNodeOptions = process.env.NODE_OPTIONS?.trim() ?? ''
const nodeOptions = /--max[-_]old[-_]space[-_]size(?:=|\s|$)/u.test(inheritedNodeOptions)
  ? inheritedNodeOptions
  : `${inheritedNodeOptions} --max-old-space-size=8192`.trim()

function isTruthyFlag(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return normalized === '1' || normalized === 'true' || normalized === 'yes'
}

/**
 * Resolves whether `build-app.mjs` must build/require `lody-next-wasm`.
 * Local OSS, Cloud Stable, and Cloud Staging leave canonical Wasm off unless
 * explicitly opted in via `LODY_BUILD_CANONICAL_WASM=1` or `LODY_REQUIRE_CANONICAL_WASM=1`.
 * Cloud Nightly/Canary (and explicit `LODY_NEXT_PACKAGE=1`) build and require release Wasm.
 */
export function resolveBuildAppWasmPlan(env = process.env) {
  const platform = env.VITE_LODY_PLATFORM?.trim() === 'cloud' ? 'cloud' : 'local'
  const channel = platform === 'cloud' ? env.LODY_RELEASE_CHANNEL?.trim().toLowerCase() : undefined
  const required =
    isTruthyFlag(env.LODY_REQUIRE_CANONICAL_WASM) ||
    isTruthyFlag(env.LODY_NEXT_PACKAGE) ||
    (platform === 'cloud' && isCanonicalWasmRequiredForBuild({ channel, env }))
  const shouldBuild = required || isTruthyFlag(env.LODY_BUILD_CANONICAL_WASM)
  const release = resolveCanonicalWasmReleaseProfile({ channel, env })
  return { platform, channel: channel || null, shouldBuild, required, release }
}

function run(entry, args, extraEnv = {}) {
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd: electronDir,
    env: {
      ...process.env,
      ...extraEnv,
      NODE_OPTIONS: nodeOptions
    },
    stdio: 'inherit'
  })

  if (result.error) {
    throw result.error
  }

  if (result.signal) {
    throw new Error(`Electron application build terminated by ${result.signal}`)
  }

  if (result.status !== 0) process.exit(result.status ?? 1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const wasmPlan = resolveBuildAppWasmPlan(process.env)
  if (wasmPlan.shouldBuild) {
    ensureCanonicalNextWasm({
      release: wasmPlan.release,
      require: wasmPlan.required,
      stdio: 'inherit'
    })
  }

  run(
    electronViteEntry,
    [
      'build',
      '--mode',
      process.env.VITE_LODY_PLATFORM === 'cloud' ? process.env.LODY_ENV || 'production' : 'oss'
    ],
    wasmPlan.required ? { LODY_REQUIRE_CANONICAL_WASM: '1' } : {}
  )
}
