import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const defaultRepoRoot = path.resolve(__dirname, '../../..')
export const CANONICAL_WASM_FILES = Object.freeze(['lody_next_wasm.js', 'lody_next_wasm_bg.wasm'])
export const CANONICAL_WASM_REQUIRED_CHANNELS = Object.freeze(['nightly', 'canary', 'next-test'])
export const CANONICAL_WASM_SOURCE_CRATES = Object.freeze([
  'lody-app-protocol',
  'lody-app-service',
  'lody-client-sdk',
  'lody-next-wasm',
  'ports'
])
const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d])
const MAX_WASM_URL_WRAPPER_BYTES = 4096
const WASM_JS_ASSET_RE = /^lody_next_wasm(?:-[A-Za-z0-9_-]+)?\.js$/u
const WASM_BG_ASSET_RE = /^lody_next_wasm_bg(?:-[A-Za-z0-9_-]+)?\.wasm$/u
const WASM_ANY_BINARY_RE = /^lody_next_wasm.*\.wasm$/u
const WASM_BG_WRAPPER_JS_RE = /^lody_next_wasm_bg(?:-[A-Za-z0-9_-]+)?\.js$/u

const USAGE =
  'Usage: node scripts/build-next-wasm.mjs [--force] [--release] [--require] [--out-dir <dir>]'

function isTruthyFlag(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return normalized === '1' || normalized === 'true' || normalized === 'yes'
}

export function isCanonicalWasmRequiredForChannel(channel) {
  const normalized = typeof channel === 'string' ? channel.trim().toLowerCase() : ''
  return CANONICAL_WASM_REQUIRED_CHANNELS.includes(normalized)
}

export function isCanonicalWasmRequiredForBuild({ channel, env = process.env } = {}) {
  const effectiveChannel = channel ?? env.LODY_RELEASE_CHANNEL
  return (
    isTruthyFlag(env.LODY_REQUIRE_CANONICAL_WASM) ||
    isTruthyFlag(env.LODY_NEXT_PACKAGE) ||
    isCanonicalWasmRequiredForChannel(effectiveChannel)
  )
}

export function resolveCanonicalWasmReleaseProfile({ channel, env = process.env } = {}) {
  if (typeof env.LODY_RELEASE_WASM === 'string' && env.LODY_RELEASE_WASM.trim() !== '') {
    return isTruthyFlag(env.LODY_RELEASE_WASM)
  }
  const effectiveChannel = channel ?? env.LODY_RELEASE_CHANNEL
  return isCanonicalWasmRequiredForChannel(effectiveChannel) || isTruthyFlag(env.LODY_NEXT_PACKAGE)
}

export function readCargoLockWasmBindgenVersion(repoRoot = defaultRepoRoot, fsImpl = fs) {
  const lockPath = path.join(repoRoot, 'apps', 'cli-rs', 'Cargo.lock')
  try {
    const content = fsImpl.readFileSync(lockPath, 'utf8')
    const match = /\[\[package\]\]\s+name = "wasm-bindgen"\s+version = "([^"]+)"/u.exec(content)
    return match?.[1] ?? null
  } catch {
    return null
  }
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
    const pinnedVersion = readCargoLockWasmBindgenVersion(repoRoot, fsImpl)
    const installHint = pinnedVersion
      ? `Install wasm-bindgen-cli ${pinnedVersion} matching apps/cli-rs/Cargo.lock (cargo install --locked wasm-bindgen-cli --version ${pinnedVersion}).`
      : 'Install wasm-bindgen-cli matching apps/cli-rs/Cargo.lock (cargo install wasm-bindgen-cli).'
    throw new Error(
      `${prefix}${formatSpawnFailure('wasm-bindgen failed', bindgenResult)}. ${installHint}`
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

/**
 * Reads an Electron ASAR archive's Chromium Pickle header JSON and file data offset.
 */
export function readAsarArchiveIndex(asarPath, fsImpl = fs) {
  const fd = fsImpl.openSync(asarPath, 'r')
  try {
    const prefix = Buffer.alloc(16)
    const readPrefix = fsImpl.readSync(fd, prefix, 0, 16, 0)
    if (readPrefix < 16) {
      throw new Error(`[next-wasm] invalid ASAR archive (truncated header): ${asarPath}`)
    }
    const headerPickleSize = prefix.readUInt32LE(4)
    const jsonByteLen = prefix.readUInt32LE(12)
    if (headerPickleSize < 8 || jsonByteLen === 0 || jsonByteLen > headerPickleSize) {
      throw new Error(`[next-wasm] invalid ASAR pickle header sizes in ${asarPath}`)
    }
    const headerBuf = Buffer.alloc(jsonByteLen)
    const readHeader = fsImpl.readSync(fd, headerBuf, 0, jsonByteLen, 16)
    if (readHeader < jsonByteLen) {
      throw new Error(`[next-wasm] truncated ASAR JSON header in ${asarPath}`)
    }
    const header = JSON.parse(headerBuf.toString('utf8'))
    return { header, baseOffset: 8 + headerPickleSize }
  } finally {
    fsImpl.closeSync(fd)
  }
}

function resolveAsarNode(header, segments) {
  let node = header
  for (const segment of segments) {
    node = node?.files?.[segment]
    if (!node) return null
  }
  return node
}

function readAsarEntryBuffer(asarPath, baseOffset, entry, relativeSegments, fsImpl = fs) {
  if (entry.unpacked) {
    const unpackedPath = path.join(`${asarPath}.unpacked`, ...relativeSegments)
    return fsImpl.readFileSync(unpackedPath)
  }
  const offset = Number(entry.offset)
  const size = Number(entry.size)
  if (!Number.isFinite(offset) || !Number.isFinite(size) || offset < 0 || size < 0) {
    throw new Error(`[next-wasm] malformed ASAR entry metadata for ${relativeSegments.join('/')}`)
  }
  const buf = Buffer.alloc(size)
  if (size === 0) return buf
  const fd = fsImpl.openSync(asarPath, 'r')
  try {
    const bytesRead = fsImpl.readSync(fd, buf, 0, size, baseOffset + offset)
    if (bytesRead < size) {
      throw new Error(
        `[next-wasm] truncated ASAR entry ${relativeSegments.join('/')} in ${asarPath}`
      )
    }
    return buf
  } finally {
    fsImpl.closeSync(fd)
  }
}

function loadRendererAssetsReader({ resourcesDir, assetsDir, fsImpl = fs }) {
  if (assetsDir) {
    if (!fsImpl.existsSync(assetsDir)) {
      return { location: assetsDir, names: [], readBuffer: () => null }
    }
    const names = fsImpl
      .readdirSync(assetsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort()
    return {
      location: assetsDir,
      names,
      readBuffer: (name) => fsImpl.readFileSync(path.join(assetsDir, name))
    }
  }
  const asarPath = path.join(resourcesDir, 'app.asar')
  if (!fsImpl.existsSync(asarPath)) {
    throw new Error(`[next-wasm] missing packaged app.asar at ${asarPath}`)
  }
  const { header, baseOffset } = readAsarArchiveIndex(asarPath, fsImpl)
  const assetsNode = resolveAsarNode(header, ['out', 'renderer', 'assets'])
  const filesMap = assetsNode?.files ?? {}
  const names = Object.keys(filesMap)
    .filter((name) => typeof filesMap[name]?.size === 'number')
    .sort()
  return {
    location: `${asarPath}:out/renderer/assets`,
    names,
    readBuffer: (name) =>
      readAsarEntryBuffer(
        asarPath,
        baseOffset,
        filesMap[name],
        ['out', 'renderer', 'assets', name],
        fsImpl
      )
  }
}

/**
 * Verifies packaged (or built) renderer assets for `lody-next-wasm`:
 * - Fails when required and missing;
 * - Rejects partial bundles, invalid WASM headers, duplicate `.wasm` payloads, or
 *   base64-inlined `lody_next_wasm_bg-*.js` duplicates;
 * - Verifies `lody_next_wasm-*.js` and renderer loader chunks wire the packaged `.wasm`.
 */
export function assertPackagedCanonicalNextWasm({
  resourcesDir,
  assetsDir,
  channel,
  required,
  env = process.env,
  fsImpl = fs
}) {
  const isRequired = required ?? isCanonicalWasmRequiredForBuild({ channel, env })
  const reader = loadRendererAssetsReader({ resourcesDir, assetsDir, fsImpl })
  const jsFiles = reader.names.filter((name) => WASM_JS_ASSET_RE.test(name))
  const wasmFiles = reader.names.filter((name) => WASM_BG_ASSET_RE.test(name))
  const allWasmBinaries = reader.names.filter((name) => WASM_ANY_BINARY_RE.test(name))
  const bgWrapperJsFiles = reader.names.filter((name) => WASM_BG_WRAPPER_JS_RE.test(name))

  const hasAny =
    jsFiles.length > 0 ||
    wasmFiles.length > 0 ||
    allWasmBinaries.length > 0 ||
    bgWrapperJsFiles.length > 0

  if (!hasAny) {
    if (isRequired) {
      throw new Error(
        `[next-wasm] missing packaged lody-next-wasm bundle in ${reader.location} ` +
          '(expected 1 lody_next_wasm-*.js and 1 lody_next_wasm_bg-*.wasm). ' +
          'Rebuild renderer with LODY_REQUIRE_CANONICAL_WASM=1 (or pnpm --dir apps/electron run build:next-wasm -- --release --require).'
      )
    }
    return {
      present: false,
      required: false,
      jsFileName: null,
      wasmFileName: null,
      bgUrlJsFileName: null,
      wasmByteLength: 0
    }
  }

  if (jsFiles.length !== 1) {
    throw new Error(
      `[next-wasm] expected exactly 1 lody_next_wasm JS module in ${reader.location}, found ${jsFiles.length}: [${jsFiles.join(', ')}]`
    )
  }
  if (allWasmBinaries.length !== 1 || wasmFiles.length !== 1) {
    throw new Error(
      `[next-wasm] expected exactly 1 lody_next_wasm_bg WASM binary in ${reader.location}, found ${allWasmBinaries.length}: [${allWasmBinaries.join(', ')}]`
    )
  }

  const jsFileName = jsFiles[0]
  const wasmFileName = wasmFiles[0]
  const wasmBuf = reader.readBuffer(wasmFileName)
  if (!wasmBuf || wasmBuf.length < 8 || !wasmBuf.subarray(0, 4).equals(WASM_MAGIC)) {
    throw new Error(
      `[next-wasm] invalid or empty WASM binary ${wasmFileName} in ${reader.location} (${wasmBuf?.length ?? 0} bytes)`
    )
  }

  const jsSource = reader.readBuffer(jsFileName).toString('utf8')
  if (!jsSource.trim()) {
    throw new Error(`[next-wasm] empty JS glue module ${jsFileName} in ${reader.location}`)
  }
  if (!jsSource.includes(wasmFileName)) {
    throw new Error(
      `[next-wasm] JS glue module ${jsFileName} does not reference packaged binary ${wasmFileName} in ${reader.location}`
    )
  }

  if (bgWrapperJsFiles.length > 1) {
    throw new Error(
      `[next-wasm] expected at most 1 lody_next_wasm_bg URL wrapper in ${reader.location}, found ${bgWrapperJsFiles.length}: [${bgWrapperJsFiles.join(', ')}]`
    )
  }
  const bgUrlJsFileName = bgWrapperJsFiles[0] ?? null
  if (bgUrlJsFileName) {
    const bgWrapperBuf = reader.readBuffer(bgUrlJsFileName)
    const bgWrapperText = bgWrapperBuf.toString('utf8')
    if (
      bgWrapperText.includes('data:application/wasm;base64') ||
      bgWrapperBuf.length > MAX_WASM_URL_WRAPPER_BYTES
    ) {
      throw new Error(
        `[next-wasm] duplicate base64-inlined WASM detected in ${bgUrlJsFileName} (${bgWrapperBuf.length} bytes) alongside ${wasmFileName} in ${reader.location}. ` +
          'Keep app-server-wasm-loader.ts on ?url (not ?url&inline) so app.asar carries only one WASM binary.'
      )
    }
    if (!bgWrapperText.includes(wasmFileName)) {
      throw new Error(
        `[next-wasm] URL wrapper ${bgUrlJsFileName} does not reference packaged binary ${wasmFileName} in ${reader.location}`
      )
    }
  }

  // Confirm Vite wired the dynamic import glob (non-empty) rather than leaving an orphan asset.
  const otherJsFiles = reader.names.filter(
    (name) => name.endsWith('.js') && name !== jsFileName && name !== bgUrlJsFileName
  )
  if (otherJsFiles.length > 0) {
    const referencesJs = otherJsFiles.some((name) =>
      reader.readBuffer(name).toString('utf8').includes(jsFileName)
    )
    if (!referencesJs) {
      throw new Error(
        `[next-wasm] no renderer bundle chunk in ${reader.location} references ${jsFileName} (import.meta.glob may have compiled empty)`
      )
    }
  }

  return {
    present: true,
    required: isRequired,
    jsFileName,
    wasmFileName,
    bgUrlJsFileName,
    wasmByteLength: wasmBuf.length
  }
}

/**
 * Loads and instantiates the packaged `lody-next-wasm` JS+WASM directly from
 * `<resourcesDir>/app.asar/out/renderer/assets` via the packaged Electron runtime
 * (`ELECTRON_RUN_AS_NODE=1`) without launching any GUI window.
 */
export function probePackagedCanonicalNextWasm({
  cliRuntimePath,
  resourcesDir,
  jsFileName,
  wasmFileName,
  bgUrlJsFileName = null,
  timeoutMs = 120_000,
  env = process.env,
  spawn = spawnSync
}) {
  const asarAssetsDir = path.join(resourcesDir, 'app.asar', 'out', 'renderer', 'assets')
  const probeScript = [
    `const fs = require('node:fs');`,
    `const path = require('node:path');`,
    `const { pathToFileURL } = require('node:url');`,
    `(async () => {`,
    `  const assetsDir = ${JSON.stringify(asarAssetsDir)};`,
    `  const jsPath = path.join(assetsDir, ${JSON.stringify(jsFileName)});`,
    `  const wasmPath = path.join(assetsDir, ${JSON.stringify(wasmFileName)});`,
    `  const bgUrlName = ${JSON.stringify(bgUrlJsFileName)};`,
    `  const wasmBytes = fs.readFileSync(wasmPath);`,
    `  if (wasmBytes.length < 8 || wasmBytes[0] !== 0x00 || wasmBytes[1] !== 0x61 || wasmBytes[2] !== 0x73 || wasmBytes[3] !== 0x6d) {`,
    `    throw new Error('packaged lody-next-wasm bytes missing WASM magic header');`,
    `  }`,
    `  if (bgUrlName) {`,
    `    const bgText = fs.readFileSync(path.join(assetsDir, bgUrlName), 'utf8');`,
    `    if (bgText.includes('data:application/wasm;base64')) throw new Error('duplicate base64 wasm in wrapper');`,
    `    if (!bgText.includes(${JSON.stringify(wasmFileName)})) throw new Error('wrapper does not reference packaged wasm');`,
    `  }`,
    `  let mod;`,
    `  try {`,
    `    mod = await import(pathToFileURL(jsPath).href);`,
    `  } catch (directErr) {`,
    `    const jsSource = fs.readFileSync(jsPath, 'utf8');`,
    `    mod = await import('data:text/javascript;base64,' + Buffer.from(jsSource, 'utf8').toString('base64'));`,
    `  }`,
    `  await mod.default({ module_or_path: new Uint8Array(wasmBytes.buffer, wasmBytes.byteOffset, wasmBytes.byteLength) });`,
    `  const transport = new mod.NextTransport();`,
    `  const state = transport.state();`,
    `  if (typeof state !== 'string' || !state.length) throw new Error('NextTransport.state() returned empty');`,
    `  transport.free();`,
    `  const client = new mod.NextClient(1, true, true, true);`,
    `  client.free();`,
    `  console.log('next-wasm-ok:' + wasmBytes.length);`,
    `})().catch((err) => { console.error(err); process.exitCode = 1; });`
  ].join('\n')

  const result = spawn(cliRuntimePath, ['-e', probeScript], {
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true
  })
  if (result.error || result.status !== 0 || !(result.stdout ?? '').includes('next-wasm-ok:')) {
    const detail = [result.error?.message, result.stderr, result.stdout]
      .filter(Boolean)
      .join('\n')
      .slice(-4000)
    throw new Error(
      `[next-wasm-smoke] packaged lody-next-wasm failed to load from ${asarAssetsDir} ` +
        `(exit ${String(result.status)}).\n${detail}`
    )
  }
  return { ok: true, output: (result.stdout ?? '').trim() }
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
