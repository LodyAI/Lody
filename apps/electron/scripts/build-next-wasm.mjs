import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const defaultRepoRoot = path.resolve(__dirname, '../../..')
export const CANONICAL_WASM_FILES = Object.freeze(['lody_next_wasm.js', 'lody_next_wasm_bg.wasm'])
export const CANONICAL_WASM_SOURCE_CRATES = Object.freeze([
  'lody-app-protocol',
  'lody-app-service',
  'lody-client-sdk',
  'lody-next-wasm',
  'ports'
])

const USAGE =
  'Usage: node scripts/build-next-wasm.mjs [--force] [--release] [--require] [--out-dir <dir>]'

function isTruthyFlag(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return normalized === '1' || normalized === 'true' || normalized === 'yes'
}

function isNonEmptyFile(filePath, fsImpl = fs) {
  try {
    const stat = fsImpl.statSync(filePath)
    return stat.isFile() && stat.size > 0
  } catch {
    return false
  }
}

export function defaultCanonicalWasmOutDir(repoRoot = defaultRepoRoot) {
  return path.join(
    repoRoot,
    'apps',
    'electron',
    'src',
    'renderer',
    'src',
    'generated',
    'lody-next-wasm'
  )
}

export function hasCanonicalWasmBundle(outDir, fsImpl = fs) {
  return CANONICAL_WASM_FILES.every((name) => isNonEmptyFile(path.join(outDir, name), fsImpl))
}

function statFileMtimeMs(filePath, fsImpl) {
  try {
    const stat = fsImpl.statSync(filePath)
    return stat.isFile() ? stat.mtimeMs : null
  } catch {
    return null
  }
}

function newestRsMtimeMsInDir(dirPath, fsImpl) {
  let entries
  try {
    entries = fsImpl.readdirSync(dirPath, { withFileTypes: true })
  } catch {
    return null
  }
  let newest = null
  for (const entry of entries) {
    const entryPath = path.join(dirPath, entry.name)
    let mtime = null
    if (entry.isDirectory()) {
      mtime = newestRsMtimeMsInDir(entryPath, fsImpl)
    } else if (entry.isFile() && entry.name.endsWith('.rs')) {
      mtime = statFileMtimeMs(entryPath, fsImpl)
    }
    if (mtime !== null && (newest === null || mtime > newest)) {
      newest = mtime
    }
  }
  return newest
}

/**
 * Returns true when the canonical Wasm bundle under `outDir` is missing, empty,
 * or older than any tracked Rust workspace manifest or source file.
 * When none of the tracked source paths exist under `repoRoot` (for example in
 * synthetic temp-dir tests), returns false so an existing bundle is reused.
 */
export function isCanonicalWasmStale(
  repoRoot = defaultRepoRoot,
  outDir = defaultCanonicalWasmOutDir(repoRoot),
  fsImpl = fs
) {
  let oldestBundleMtimeMs = Infinity
  for (const name of CANONICAL_WASM_FILES) {
    try {
      const stat = fsImpl.statSync(path.join(outDir, name))
      if (!stat.isFile() || stat.size <= 0) return true
      if (stat.mtimeMs < oldestBundleMtimeMs) oldestBundleMtimeMs = stat.mtimeMs
    } catch {
      return true
    }
  }

  const cliRsDir = path.join(repoRoot, 'apps', 'cli-rs')
  let newestSourceMtimeMs = null
  const record = (mtime) => {
    if (mtime !== null && (newestSourceMtimeMs === null || mtime > newestSourceMtimeMs)) {
      newestSourceMtimeMs = mtime
    }
  }

  record(statFileMtimeMs(path.join(cliRsDir, 'Cargo.toml'), fsImpl))
  record(statFileMtimeMs(path.join(cliRsDir, 'Cargo.lock'), fsImpl))
  for (const crate of CANONICAL_WASM_SOURCE_CRATES) {
    const crateDir = path.join(cliRsDir, 'crates', crate)
    record(statFileMtimeMs(path.join(crateDir, 'Cargo.toml'), fsImpl))
    record(newestRsMtimeMsInDir(path.join(crateDir, 'src'), fsImpl))
  }

  if (newestSourceMtimeMs === null) {
    return false
  }
  return newestSourceMtimeMs > oldestBundleMtimeMs
}

function formatSpawnFailure(step, result) {
  if (result.error) return `${step}: ${result.error.message}`
  const detail = (result.stderr ?? '').trim() || (result.stdout ?? '').trim()
  if (detail) return `${step} (exit ${String(result.status)}): ${detail}`
  return `${step} exited with status ${String(result.status)}`
}

/**
 * Ensures the generated `lody-next-wasm` web bundle exists under `outDir`.
 * Reuses an existing non-empty, up-to-date bundle unless `force` is true or
 * tracked Rust sources are newer than the bundle.
 * Throws an actionable error when the build fails or outputs remain missing.
 */
export function ensureCanonicalNextWasm({
  repoRoot = defaultRepoRoot,
  outDir = defaultCanonicalWasmOutDir(repoRoot),
  force = false,
  release,
  require: required,
  env = process.env,
  spawn = spawnSync,
  fsImpl = fs,
  stdio = 'pipe'
} = {}) {
  const useRelease = release ?? isTruthyFlag(env.LODY_RELEASE_WASM)
  const isRequired = required ?? isTruthyFlag(env.LODY_REQUIRE_CANONICAL_WASM)
  const prefix = isRequired ? '[next-wasm] (required) ' : '[next-wasm] '

  if (
    !force &&
    hasCanonicalWasmBundle(outDir, fsImpl) &&
    !isCanonicalWasmStale(repoRoot, outDir, fsImpl)
  ) {
    return { built: false, present: true, outDir }
  }

  const cliRsDir = path.join(repoRoot, 'apps', 'cli-rs')
  const targetDir = env.CARGO_TARGET_DIR?.trim()
    ? path.resolve(cliRsDir, env.CARGO_TARGET_DIR.trim())
    : path.join(cliRsDir, 'target')
  const profile = useRelease ? 'release' : 'debug'
  const cargoArgs = [
    'build',
    '--locked',
    '-p',
    'lody-next-wasm',
    '--target',
    'wasm32-unknown-unknown',
    ...(useRelease ? ['--release'] : [])
  ]
  const cargoResult = spawn('cargo', cargoArgs, {
    cwd: cliRsDir,
    env,
    encoding: 'utf8',
    stdio
  })
  if (cargoResult.error || cargoResult.status !== 0) {
    throw new Error(
      `${prefix}${formatSpawnFailure('cargo build lody-next-wasm failed', cargoResult)}. ` +
        'Ensure rustc/cargo and the wasm32-unknown-unknown target are installed (rustup target add wasm32-unknown-unknown).'
    )
  }

  const wasmPath = path.join(targetDir, 'wasm32-unknown-unknown', profile, 'lody_next_wasm.wasm')
  if (!isNonEmptyFile(wasmPath, fsImpl)) {
    throw new Error(
      `${prefix}expected built Wasm artifact at ${wasmPath}, but it is missing or empty.`
    )
  }

  fsImpl.mkdirSync(outDir, { recursive: true })
  const bindgenArgs = [wasmPath, '--out-dir', outDir, '--target', 'web']
  const bindgenResult = spawn('wasm-bindgen', bindgenArgs, {
    cwd: cliRsDir,
    env,
    encoding: 'utf8',
    stdio
  })
  if (bindgenResult.error || bindgenResult.status !== 0) {
    throw new Error(
      `${prefix}${formatSpawnFailure('wasm-bindgen failed', bindgenResult)}. ` +
        'Install wasm-bindgen-cli matching apps/cli-rs/Cargo.lock (cargo install wasm-bindgen-cli).'
    )
  }

  if (!hasCanonicalWasmBundle(outDir, fsImpl)) {
    throw new Error(
      `${prefix}canonical Wasm bundle is missing or empty in ${outDir} after wasm-bindgen. ` +
        `Expected: ${CANONICAL_WASM_FILES.join(', ')}.`
    )
  }

  return { built: true, present: true, outDir }
}

export function parseBuildNextWasmArgs(argv) {
  const options = {
    force: false,
    release: undefined,
    require: undefined,
    outDir: undefined
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') {
      continue
    } else if (arg === '--force') {
      options.force = true
    } else if (arg === '--release') {
      options.release = true
    } else if (arg === '--require') {
      options.require = true
    } else if (arg === '--out-dir') {
      const value = argv[i + 1]
      if (!value) throw new Error(`Missing value for --out-dir\n${USAGE}`)
      options.outDir = path.resolve(value)
      i += 1
    } else {
      throw new Error(`Unknown option: ${arg}\n${USAGE}`)
    }
  }
  return options
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cliOptions = parseBuildNextWasmArgs(process.argv.slice(2))
  ensureCanonicalNextWasm({
    ...cliOptions,
    stdio: 'inherit'
  })
}
