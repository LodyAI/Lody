import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const defaultElectronRoot = path.resolve(__dirname, '..')
export const defaultRepoRoot = path.resolve(__dirname, '../../..')
export const defaultStagedCliDir = path.join(defaultElectronRoot, 'resources', 'cli')
export const defaultInheritEntitlementsPath = path.join(
  defaultElectronRoot,
  'build',
  'entitlements.mac.inherit.plist'
)

const RUST_TARGET_TRIPLES = new Map([
  ['darwin:arm64', 'aarch64-apple-darwin'],
  ['darwin:x64', 'x86_64-apple-darwin'],
  ['linux:x64', 'x86_64-unknown-linux-gnu'],
  ['linux:arm64', 'aarch64-unknown-linux-gnu'],
  ['win32:x64', 'x86_64-pc-windows-msvc'],
  ['win32:arm64', 'aarch64-pc-windows-msvc']
])

export const LINUX_GLIBC_FLOOR = '2.28'
export const LINUX_GLIBCXX_FLOOR = '3.4.25'
const VERSION_SMOKE_TIMEOUT_MS = 120_000

function compareVersions(a, b) {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

export function isTruthyFlag(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return normalized === '1' || normalized === 'true' || normalized === 'yes'
}

export function normalizeTargetPlatform(platform) {
  return platform === 'mas' ? 'darwin' : platform
}

export function rustBinaryName(baseName, platform = process.platform) {
  return normalizeTargetPlatform(platform) === 'win32' ? `${baseName}.exe` : baseName
}

export function rustTargetTripleFor(platform, arch) {
  return RUST_TARGET_TRIPLES.get(`${normalizeTargetPlatform(platform)}:${arch}`) ?? null
}

export function isNonEmptyRegularFile(filePath, fsImpl = fs) {
  try {
    const stat = fsImpl.statSync(filePath)
    return stat.isFile() && stat.size > 0
  } catch {
    return false
  }
}

/**
 * Fails when an ELF binary requires a glibc or libstdc++ symbol version above the Linux
 * floor. Reads the dynamic version-needs table with `readelf`, which handles every ELF
 * architecture regardless of the host.
 */
export function assertLinuxGlibcFloor(
  binaryPath,
  {
    spawn = spawnSync,
    glibcFloor = LINUX_GLIBC_FLOOR,
    glibcxxFloor = LINUX_GLIBCXX_FLOOR,
    logPrefix = 'rust-cli'
  } = {}
) {
  const res = spawn('readelf', ['--version-info', '--wide', binaryPath], { encoding: 'utf8' })
  if (res.error || res.status !== 0) {
    throw new Error(
      `[${logPrefix}] readelf failed for ${binaryPath}: ${res.error?.message ?? res.stderr ?? `exit ${String(res.status)}`}`
    )
  }
  const required = { GLIBC: '0', GLIBCXX: '0' }
  for (const [, name, version] of (res.stdout ?? '').matchAll(/Name: (GLIBCXX|GLIBC)_([0-9.]+)/g)) {
    if (compareVersions(version, required[name]) > 0) required[name] = version
  }
  for (const [name, floor] of [
    ['GLIBC', glibcFloor],
    ['GLIBCXX', glibcxxFloor]
  ]) {
    if (compareVersions(required[name], floor) > 0) {
      throw new Error(
        `[${logPrefix}] ${binaryPath} requires ${name}_${required[name]}, above the Linux floor ${name}_${floor}`
      )
    }
  }
  return { glibc: required.GLIBC, glibcxx: required.GLIBCXX }
}

/**
 * Resolves the Rust target descriptors for a CI Electron matrix entry.
 */
export function resolveRustBuildTargets({ target, buildScript, hostArch = process.arch } = {}) {
  const normalizedHostArch = hostArch === 'x64' ? 'x64' : 'arm64'
  if (target === 'mac-arm64' || buildScript === 'build:mac:arm64:release') {
    return [{ platform: 'darwin', arch: 'arm64', triple: 'aarch64-apple-darwin' }]
  }
  if (target === 'mac-x64' || buildScript === 'build:mac:x64:release') {
    return [{ platform: 'darwin', arch: 'x64', triple: 'x86_64-apple-darwin' }]
  }
  if (target === 'mac' && buildScript === 'build:mac:release') {
    return [
      { platform: 'darwin', arch: 'arm64', triple: 'aarch64-apple-darwin' },
      { platform: 'darwin', arch: 'x64', triple: 'x86_64-apple-darwin' }
    ]
  }
  if (target === 'mac' && buildScript === 'build:mac:staging') {
    return [
      {
        platform: 'darwin',
        arch: normalizedHostArch,
        triple: rustTargetTripleFor('darwin', normalizedHostArch)
      }
    ]
  }
  if (target === 'win' || buildScript === 'build:win:release') {
    return [{ platform: 'win32', arch: 'x64', triple: 'x86_64-pc-windows-msvc' }]
  }
  if (target === 'linux' || buildScript === 'build:linux:release') {
    return [{ platform: 'linux', arch: 'x64', triple: 'x86_64-unknown-linux-gnu' }]
  }
  if (target === 'linux-arm64' || buildScript === 'build:linux:arm64:release') {
    return [{ platform: 'linux', arch: 'arm64', triple: 'aarch64-unknown-linux-gnu' }]
  }
  throw new Error(
    `[rust-cli] Unsupported Electron build target/script: target=${String(target)} buildScript=${String(buildScript)}`
  )
}

export function resolveRustBinaryStagePath({ stageDir, baseName, platform, arch }) {
  const normalized = normalizeTargetPlatform(platform)
  return path.join(stageDir, `${normalized}-${arch}`, rustBinaryName(baseName, normalized))
}

/**
 * Resolves the source Rust binary for `{ platform, arch }` using deterministic precedence:
 * prebuilt stage dir > explicit binary override > local cargo target outputs.
 */
export function resolveRustBinarySource({
  baseName,
  stageDirEnvVar,
  explicitBinEnvVar,
  platform,
  arch,
  env = process.env,
  repoRoot = defaultRepoRoot,
  hostPlatform = process.platform,
  hostArch = process.arch,
  allowDebugFallback = false,
  fsImpl = fs
}) {
  const normalized = normalizeTargetPlatform(platform)
  const binName = rustBinaryName(baseName, normalized)
  const triple = rustTargetTripleFor(normalized, arch)
  const candidates = []

  const stageDir = stageDirEnvVar ? env[stageDirEnvVar]?.trim() : ''
  if (stageDir) {
    candidates.push(
      path.join(path.resolve(stageDir), `${normalized}-${arch}`, binName),
      path.join(path.resolve(stageDir), arch, binName)
    )
  }

  const explicitBin = explicitBinEnvVar ? env[explicitBinEnvVar]?.trim() : ''
  if (explicitBin) {
    candidates.push(path.resolve(explicitBin))
  }

  if (!stageDir) {
    if (triple) {
      candidates.push(path.join(repoRoot, 'apps', 'cli-rs', 'target', triple, 'release', binName))
    }
    if (normalized === hostPlatform && arch === hostArch) {
      candidates.push(path.join(repoRoot, 'apps', 'cli-rs', 'target', 'release', binName))
      if (allowDebugFallback) {
        candidates.push(path.join(repoRoot, 'apps', 'cli-rs', 'target', 'debug', binName))
      }
    }
  }

  const found = candidates.find((candidate) => isNonEmptyRegularFile(candidate, fsImpl)) ?? null
  return { found, searched: candidates, binaryName: binName, triple }
}

/**
 * Drops DWARF from a Linux binary in place while keeping symbol names for backtraces.
 * Returns why it failed, if it did: size is not worth blocking a release.
 */
function stripLinuxDebugSymbols(binaryPath, spawn) {
  const res = spawn('strip', ['--strip-debug', binaryPath], { encoding: 'utf8' })
  if (!res.error && res.status === 0) return undefined
  return res.error?.message ?? (res.stderr?.trim() || `exit ${String(res.status)}`)
}

export function clearStaleRustBinaryFiles({ destDir, baseName, extraNames = [], fsImpl = fs }) {
  for (const staleName of [baseName, `${baseName}.exe`, ...extraNames]) {
    const stalePath = path.join(destDir, staleName)
    if (fsImpl.existsSync(stalePath)) {
      fsImpl.rmSync(stalePath, { force: true })
    }
  }
}

/**
 * Copies a resolved Rust binary into `destDir` with Unix `0o755` executable mode.
 * When `stripDebug` is enabled on Linux, strips DWARF from the copied file only, never
 * touching the source/stage directory; a missing or failing `strip` returns `stripError`
 * instead of throwing.
 */
export function copyStagedRustBinary({
  sourcePath,
  destDir,
  platform,
  binaryName,
  stripDebug = false,
  spawn = spawnSync,
  fsImpl = fs
}) {
  const normalized = normalizeTargetPlatform(platform)
  fsImpl.mkdirSync(destDir, { recursive: true })
  const destPath = path.join(destDir, binaryName)
  fsImpl.copyFileSync(sourcePath, destPath)
  if (normalized !== 'win32') {
    fsImpl.chmodSync(destPath, 0o755)
  }
  const stripError =
    stripDebug && normalized === 'linux' ? stripLinuxDebugSymbols(destPath, spawn) : undefined
  return { destPath, stripError }
}

/**
 * Runs the fatal `--version` smoke check against a packaged Rust binary.
 */
export function assertRustBinaryVersion(
  binaryPath,
  { logPrefix = 'rust-cli-smoke', label = 'Rust binary', env = process.env, spawn = spawnSync } = {}
) {
  const smoke = spawn(binaryPath, ['--version'], {
    env: { ...env, LODY_DISABLE_SHELL_ENV: '1' },
    encoding: 'utf8',
    timeout: VERSION_SMOKE_TIMEOUT_MS,
    windowsHide: true
  })
  if (smoke.error || smoke.status !== 0) {
    const detail = [smoke.error?.message, smoke.stderr, smoke.stdout]
      .filter(Boolean)
      .join('\n')
      .slice(-4000)
    throw new Error(
      `[${logPrefix}] packaged ${label} failed --version (exit ${String(smoke.status)}).\n${detail}`
    )
  }
  return (smoke.stdout ?? '').trim()
}

/**
 * Verifies an unpacked Rust binary in `app.asar.unpacked/resources/cli`: rejects wrong-platform
 * or forbidden files, split copies under `<resourcesDir>/resources/cli`, empty/non-executable
 * files, and macOS architecture mismatches. Optionally runs the fatal `--version` smoke check.
 */
export function assertPackagedRustBinary({
  baseName,
  label = baseName,
  logPrefix = baseName,
  packedCliDir,
  resourcesDir,
  platform,
  arch,
  required = false,
  shipped = true,
  extraForbiddenNames = [],
  unexpectedMessage,
  verifyVersion = false,
  env = process.env,
  hostPlatform = process.platform,
  fsImpl = fs,
  spawn = spawnSync
}) {
  const normalized = normalizeTargetPlatform(platform)
  const binName = rustBinaryName(baseName, normalized)
  const otherBinName = binName.endsWith('.exe') ? baseName : `${baseName}.exe`
  const packedBinPath = path.join(packedCliDir, binName)

  const forbidden = shipped ? [otherBinName] : [binName, otherBinName, ...extraForbiddenNames]
  for (const name of forbidden) {
    const wrongPath = path.join(packedCliDir, name)
    if (fsImpl.existsSync(wrongPath)) {
      throw new Error(
        unexpectedMessage
          ? unexpectedMessage(wrongPath, normalized)
          : `[${logPrefix}] unexpected wrong-platform ${label} binary packaged: ${wrongPath}`
      )
    }
  }

  if (resourcesDir) {
    for (const candidateName of [binName, otherBinName, ...extraForbiddenNames]) {
      const splitCopy = path.join(resourcesDir, 'resources', 'cli', candidateName)
      if (fsImpl.existsSync(splitCopy)) {
        throw new Error(
          `[${logPrefix}] split ${label} binary outside app.asar.unpacked: ${splitCopy}`
        )
      }
    }
  }

  if (!shipped) {
    return { present: false, shipped: false, binaryPath: packedBinPath }
  }

  if (!fsImpl.existsSync(packedBinPath)) {
    if (required) {
      throw new Error(
        `[${logPrefix}] missing packaged ${label} binary at expected asarUnpack path: ${packedBinPath}`
      )
    }
    return { present: false, shipped: true, binaryPath: packedBinPath }
  }

  if (!isNonEmptyRegularFile(packedBinPath, fsImpl)) {
    throw new Error(
      `[${logPrefix}] packaged ${label} binary is empty or not a file: ${packedBinPath}`
    )
  }

  if (normalized !== 'win32') {
    fsImpl.chmodSync(packedBinPath, 0o755)
    const mode = fsImpl.statSync(packedBinPath).mode
    if ((mode & 0o111) === 0) {
      throw new Error(
        `[${logPrefix}] packaged ${label} binary is not executable (mode ${mode.toString(8)}): ${packedBinPath}`
      )
    }
  }

  if (
    normalized === 'darwin' &&
    hostPlatform === 'darwin' &&
    (arch === 'arm64' || arch === 'x64')
  ) {
    const machoArch = arch === 'x64' ? 'x86_64' : 'arm64'
    const lipoResult = spawn('lipo', [packedBinPath, '-verify_arch', machoArch], {
      encoding: 'utf8'
    })
    if (lipoResult.error) {
      throw new Error(
        `[${logPrefix}] failed to verify macOS architecture (${machoArch}) for ${packedBinPath}: ${lipoResult.error.message}`
      )
    }
    if (lipoResult.status !== 0) {
      throw new Error(
        `[${logPrefix}] packaged ${label} binary architecture mismatch (expected ${machoArch}) at ${packedBinPath}`
      )
    }
  }

  if (verifyVersion) {
    assertRustBinaryVersion(packedBinPath, { logPrefix: `${logPrefix}-smoke`, label, env, spawn })
  }

  return { present: true, shipped: true, binaryPath: packedBinPath }
}

function assertRustBuildToolchain({ targets, logPrefix, env, spawn }) {
  for (const [tool, label] of [
    ['cargo', 'Cargo toolchain'],
    ['rustup', 'rustup']
  ]) {
    const check = spawn(tool, ['--version'], { encoding: 'utf8', env })
    if (check.error || check.status !== 0) {
      throw new Error(
        `[${logPrefix}] ${label} is unavailable: ${check.error?.message ?? check.stderr ?? `missing ${tool}`}`
      )
    }
  }
  const installedRes = spawn('rustup', ['target', 'list', '--installed'], {
    encoding: 'utf8',
    env
  })
  if (installedRes.error || installedRes.status !== 0) {
    throw new Error(
      `[${logPrefix}] failed to query installed rustup targets: ${installedRes.error?.message ?? installedRes.stderr}`
    )
  }
  const installedTargets = new Set(
    (installedRes.stdout ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  )
  if (targets.some((entry) => entry.platform === 'linux')) {
    const zigbuild = spawn('cargo-zigbuild', ['--version'], { encoding: 'utf8', env })
    if (zigbuild.error || zigbuild.status !== 0) {
      throw new Error(
        `[${logPrefix}] cargo-zigbuild is required to build Linux binaries for glibc ${LINUX_GLIBC_FLOOR}: ${zigbuild.error?.message ?? zigbuild.stderr ?? 'missing cargo-zigbuild'}`
      )
    }
  }
  return installedTargets
}

/**
 * Builds a Rust binary from `apps/cli-rs` for the CI Electron matrix targets, verifies the
 * Linux glibc floor, runs optional post-build processing (such as symbol stripping), and
 * stages each output under `<stageDir>/<platform>-<arch>/<binary>`.
 */
export function buildAndStageRustBinaryForMatrix({
  target,
  buildScript,
  stageDir,
  baseName,
  cargoPackage,
  features,
  logPrefix,
  platforms,
  manifestPath,
  locked = true,
  targetDir,
  extraBuildEnv = {},
  afterBuild,
  repoRoot = defaultRepoRoot,
  env = process.env,
  spawn = spawnSync,
  fsImpl = fs
}) {
  if (!stageDir?.trim()) {
    throw new Error(`[${logPrefix}] stageDir is required`)
  }
  const allTargets = resolveRustBuildTargets({ target, buildScript, hostArch: process.arch })
  const targets = platforms
    ? allTargets.filter((entry) => platforms.includes(entry.platform))
    : allTargets
  if (targets.length === 0) {
    console.log(`[${logPrefix}] ${String(target)} does not ship ${baseName}; nothing to build`)
    return []
  }

  const installedTargets = assertRustBuildToolchain({ targets, logPrefix, env, spawn })
  const defaultManifestPath = path.join(repoRoot, 'apps', 'cli-rs', 'Cargo.toml')
  const resolvedManifestPath = manifestPath ?? defaultManifestPath
  const defaultTargetDir = path.join(repoRoot, 'apps', 'cli-rs', 'target')
  const resolvedTargetDir = env.CARGO_TARGET_DIR?.trim()
    ? path.resolve(env.CARGO_TARGET_DIR.trim())
    : (targetDir ?? defaultTargetDir)
  const staged = []

  for (const entry of targets) {
    if (!entry.triple) {
      throw new Error(
        `[${logPrefix}] missing Rust target triple for ${entry.platform}-${entry.arch}`
      )
    }
    if (!installedTargets.has(entry.triple)) {
      console.log(`[${logPrefix}] installing rustup target ${entry.triple}`)
      const addTarget = spawn('rustup', ['target', 'add', entry.triple], {
        stdio: 'inherit',
        env
      })
      if (addTarget.error || addTarget.status !== 0) {
        throw new Error(
          `[${logPrefix}] failed to install Rust target ${entry.triple} (exit ${String(addTarget.status)})`
        )
      }
      installedTargets.add(entry.triple)
    }

    console.log(
      `[${logPrefix}] building ${baseName} (--features ${features}) for ${entry.platform}-${entry.arch} (${entry.triple})`
    )
    const linux = entry.platform === 'linux'
    const buildEnv = {
      ...env,
      ...extraBuildEnv,
      ...(resolvedManifestPath !== defaultManifestPath && !env.CARGO_TARGET_DIR?.trim()
        ? { CARGO_TARGET_DIR: resolvedTargetDir }
        : {}),
      CARGO_NET_GIT_FETCH_WITH_CLI: env.CARGO_NET_GIT_FETCH_WITH_CLI || 'true',
      GIT_TERMINAL_PROMPT: env.GIT_TERMINAL_PROMPT || '0'
    }
    const build = spawn(
      'cargo',
      [
        linux ? 'zigbuild' : 'build',
        '--manifest-path',
        resolvedManifestPath,
        ...(locked ? ['--locked'] : []),
        '--release',
        ...(cargoPackage ? ['-p', cargoPackage] : []),
        '--bin',
        baseName,
        '--features',
        features,
        '--target',
        linux ? `${entry.triple}.${LINUX_GLIBC_FLOOR}` : entry.triple
      ],
      {
        cwd: repoRoot,
        stdio: 'inherit',
        env: buildEnv
      }
    )
    if (build.error || build.status !== 0) {
      throw new Error(
        `[${logPrefix}] cargo build failed for ${entry.triple} (exit ${String(build.status)})`
      )
    }

    const binName = rustBinaryName(baseName, entry.platform)
    const builtBinary = path.join(resolvedTargetDir, entry.triple, 'release', binName)
    if (!isNonEmptyRegularFile(builtBinary, fsImpl)) {
      throw new Error(`[${logPrefix}] expected built binary missing or empty: ${builtBinary}`)
    }
    if (linux) {
      const required = assertLinuxGlibcFloor(builtBinary, { spawn, logPrefix })
      console.log(
        `[${logPrefix}] ${entry.triple} requires GLIBC_${required.glibc} (floor ${LINUX_GLIBC_FLOOR})`
      )
    }
    if (afterBuild) {
      afterBuild({ entry, builtBinary, spawn, fsImpl })
    }

    const { destPath: stagedBinary } = copyStagedRustBinary({
      sourcePath: builtBinary,
      destDir: path.join(
        path.resolve(stageDir),
        `${normalizeTargetPlatform(entry.platform)}-${entry.arch}`
      ),
      platform: entry.platform,
      binaryName: binName,
      spawn,
      fsImpl
    })
    staged.push({ ...entry, builtBinary, stagedBinary })
    console.log(`[${logPrefix}] staged ${entry.platform}-${entry.arch} binary to ${stagedBinary}`)
  }

  return staged
}

export function parseBuildStageCliArgs(
  argv,
  { usage, stageDirEnvVar, includeVersion = false, env = process.env }
) {
  const getArg = (flag) => {
    const idx = argv.indexOf(flag)
    return idx !== -1 ? argv[idx + 1] : undefined
  }
  if (argv[0] !== 'build-stage') {
    throw new Error(usage)
  }
  const parsed = {
    target: getArg('--target'),
    buildScript: getArg('--build-script'),
    stageDir: getArg('--stage-dir') ?? (stageDirEnvVar ? env[stageDirEnvVar] : undefined)
  }
  if (includeVersion) {
    parsed.version = getArg('--version')
  }
  return parsed
}
