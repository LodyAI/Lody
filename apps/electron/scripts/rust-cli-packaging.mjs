import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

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

function compareVersions(a, b) {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/**
 * Fails when an ELF binary requires a glibc or libstdc++ symbol version above the Linux
 * floor. Reads the dynamic version-needs table with `readelf`, which handles every ELF
 * architecture regardless of the host.
 */
export function assertLinuxGlibcFloor(
  binaryPath,
  { spawn = spawnSync, glibcFloor = LINUX_GLIBC_FLOOR, glibcxxFloor = LINUX_GLIBCXX_FLOOR } = {}
) {
  const res = spawn('readelf', ['--version-info', '--wide', binaryPath], { encoding: 'utf8' })
  if (res.error || res.status !== 0) {
    throw new Error(
      `[rust-cli] readelf failed for ${binaryPath}: ${res.error?.message ?? res.stderr ?? `exit ${String(res.status)}`}`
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
        `[rust-cli] ${binaryPath} requires ${name}_${required[name]}, above the Linux floor ${name}_${floor}`
      )
    }
  }
  return { glibc: required.GLIBC, glibcxx: required.GLIBCXX }
}

export function isTruthyFlag(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return normalized === '1' || normalized === 'true' || normalized === 'yes'
}

export function normalizeTargetPlatform(platform) {
  return platform === 'mas' ? 'darwin' : platform
}

export function rustCliBinaryName(platform = process.platform) {
  return normalizeTargetPlatform(platform) === 'win32' ? 'lody.exe' : 'lody'
}

export function rustTargetTripleFor(platform, arch) {
  return RUST_TARGET_TRIPLES.get(`${normalizeTargetPlatform(platform)}:${arch}`) ?? null
}

export function isRustCliPackagingRequired(env = process.env) {
  return isTruthyFlag(env.LODY_REQUIRE_RUST_CLI) || Boolean(env.LODY_RUST_CLI_STAGE_DIR?.trim())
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

export function resolveRustCliStagePath({ stageDir, platform, arch }) {
  const normalized = normalizeTargetPlatform(platform)
  return path.join(stageDir, `${normalized}-${arch}`, rustCliBinaryName(normalized))
}

function isNonEmptyRegularFile(filePath, fsImpl = fs) {
  try {
    const stat = fsImpl.statSync(filePath)
    return stat.isFile() && stat.size > 0
  } catch {
    return false
  }
}

const ELF64_HEADER_BYTES = 64
const ELF64_SECTION_HEADER_BYTES = 64
const ELF_TABLE_LIMIT_BYTES = 16 * 1024 * 1024
// Rust adds `.debug_gdb_scripts`, a 34-byte allocated marker naming gdb's pretty-printer script.
// It is not DWARF and every `strip` mode keeps it, so it does not count as debug info.
const ELF_DEBUG_SECTION = /^\.z?debug_(?!gdb_scripts$)/

/**
 * Names of the DWARF sections in an ELF64 little-endian binary (every Linux target we ship
 * is one). Reads only the header, section table and section-name table, so a 340 MiB
 * unstripped binary is never loaded and the check needs no binutils.
 */
function listElfDebugSections(binaryPath, fsImpl = fs) {
  const fd = fsImpl.openSync(binaryPath, 'r')
  try {
    const fileSize = fsImpl.fstatSync(fd).size
    const notElf = (why) =>
      new Error(`${binaryPath} is not a readable ELF64 little-endian binary (${why})`)
    const readAt = (position, length, what) => {
      if (length > ELF_TABLE_LIMIT_BYTES || position + length > fileSize) throw notElf(what)
      const buffer = Buffer.alloc(length)
      if (length > 0 && fsImpl.readSync(fd, buffer, 0, length, position) !== length) {
        throw notElf(what)
      }
      return buffer
    }

    const header = readAt(0, ELF64_HEADER_BYTES, 'ELF header')
    if (header.readUInt32BE(0) !== 0x7f454c46 || header[4] !== 2 || header[5] !== 1) {
      throw notElf('bad ELF identification')
    }
    const tableOffset = Number(header.readBigUInt64LE(0x28))
    const entrySize = header.readUInt16LE(0x3a)
    let count = header.readUInt16LE(0x3c)
    let namesIndex = header.readUInt16LE(0x3e)
    // No section table at all (fully stripped, e.g. sstrip): no debug sections either.
    if (tableOffset === 0) return []
    if (entrySize < ELF64_SECTION_HEADER_BYTES) throw notElf('section header size')

    if (count === 0 || namesIndex === 0xffff) {
      // Extended numbering: the real values live in section header 0.
      const first = readAt(tableOffset, ELF64_SECTION_HEADER_BYTES, 'section header 0')
      if (count === 0) count = Number(first.readBigUInt64LE(0x20))
      if (namesIndex === 0xffff) namesIndex = first.readUInt32LE(0x28)
    }
    if (count === 0) return []
    if (namesIndex >= count) throw notElf('section name table index')

    const table = readAt(tableOffset, count * entrySize, 'section header table')
    const namesHeader = table.subarray(namesIndex * entrySize)
    const names = readAt(
      Number(namesHeader.readBigUInt64LE(0x18)),
      Number(namesHeader.readBigUInt64LE(0x20)),
      'section name table'
    )

    const debugSections = []
    for (let index = 0; index < count; index += 1) {
      const nameStart = table.readUInt32LE(index * entrySize)
      if (nameStart >= names.length) throw notElf('section name offset')
      const nameEnd = names.indexOf(0, nameStart)
      const name = names.toString('latin1', nameStart, nameEnd === -1 ? names.length : nameEnd)
      if (ELF_DEBUG_SECTION.test(name)) debugSections.push(name)
    }
    return debugSections
  } finally {
    fsImpl.closeSync(fd)
  }
}

function escapeWorkflowCommand(message) {
  return message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
}

/**
 * Stripping is a size optimization, so a problem with it is reported loudly and the pack goes
 * on: it must never block a release. Under GitHub Actions the message is also a `::warning::`
 * annotation on the run.
 */
export function warnRustCliPackaging(
  message,
  { env = process.env, stderr = console.warn, stdout = console.log } = {}
) {
  stderr(`[rust-cli] WARNING: ${message}`)
  if (isTruthyFlag(env.GITHUB_ACTIONS)) {
    stdout(`::warning title=Linux lody is not stripped::${escapeWorkflowCommand(message)}`)
  }
}

/** Whether a Linux `lody` is stripped, carries DWARF, or cannot be read as ELF64. */
function inspectRustCliDebugInfo(binaryPath, fsImpl) {
  try {
    const debugSections = listElfDebugSections(binaryPath, fsImpl)
    if (debugSections.length === 0) return { status: 'stripped' }
    return {
      status: 'debug',
      message:
        `${binaryPath} still carries debug sections (${[...new Set(debugSections)].join(', ')}); ` +
        'the Linux package ships hundreds of MiB heavier than a stripped lody'
    }
  } catch (error) {
    return {
      status: 'unreadable',
      message: `${error.message}; cannot confirm the Linux lody is stripped`
    }
  }
}

/**
 * Linux `lody` ships without DWARF: an unstripped release binary is ~340 MiB, ~270 MiB of it
 * debug info. Mach-O keeps DWARF in object files (dSYM is separate) and MSVC in PDBs, so only
 * the Linux ELF needs this. Symbol names stay (`.symtab`), as in the macOS binary and the
 * remote daemon build, so `RUST_BACKTRACE` output still names functions. A binary that is not
 * (or cannot be shown to be) stripped is a warning, not a failure; the `--version` smoke test
 * is what decides whether the binary is usable.
 */
export function warnIfRustCliBinaryUnstripped({
  platform,
  binaryPath,
  fsImpl = fs,
  warn = warnRustCliPackaging
}) {
  if (normalizeTargetPlatform(platform) !== 'linux') return { stripped: true }
  const inspected = inspectRustCliDebugInfo(binaryPath, fsImpl)
  if (inspected.status !== 'stripped') warn(inspected.message)
  return { stripped: inspected.status === 'stripped' }
}

/**
 * Removes DWARF from a Linux `lody` in place and verifies the result. Other platforms and an
 * already stripped binary are left untouched. When `strip` is missing, fails or leaves DWARF
 * behind, it warns and the binary ships as it is. Run it only on the packaged copy, never on
 * the CI stage directory or a developer's cargo target.
 */
export function stripRustCliBinary({
  platform,
  binaryPath,
  spawn = spawnSync,
  fsImpl = fs,
  warn = warnRustCliPackaging
}) {
  if (normalizeTargetPlatform(platform) !== 'linux') return { stripped: false }
  const before = inspectRustCliDebugInfo(binaryPath, fsImpl)
  if (before.status === 'stripped') return { stripped: false }
  if (before.status === 'unreadable') {
    warn(before.message)
    return { stripped: false }
  }
  const bytesBefore = fsImpl.statSync(binaryPath).size
  const res = spawn('strip', ['--strip-debug', binaryPath], { encoding: 'utf8' })
  if (res.error || res.status !== 0) {
    const reason = res.error?.message ?? (res.stderr?.trim() || `exit ${String(res.status)}`)
    warn(
      `strip failed for ${binaryPath}: ${reason}. Shipping the unstripped lody; ` +
        'the Linux packing host needs binutils `strip` for the target architecture'
    )
    return { stripped: false }
  }
  const after = inspectRustCliDebugInfo(binaryPath, fsImpl)
  if (after.status !== 'stripped') {
    warn(after.message)
    return { stripped: false }
  }
  return { stripped: true, bytesBefore, bytesAfter: fsImpl.statSync(binaryPath).size }
}

/**
 * Resolves the source Rust `lody` binary for `{ platform, arch }` using deterministic precedence.
 */
export function resolveRustCliBinarySource({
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
  const binName = rustCliBinaryName(normalized)
  const triple = rustTargetTripleFor(normalized, arch)
  const candidates = []

  const stageDir = env.LODY_RUST_CLI_STAGE_DIR?.trim()
  if (stageDir) {
    candidates.push(
      path.join(path.resolve(stageDir), `${normalized}-${arch}`, binName),
      path.join(path.resolve(stageDir), arch, binName)
    )
  }

  const explicitBin = env.LODY_RUST_CLI_BIN?.trim()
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
 * Stages the target Rust `lody` binary into `resources/cli/` (clears stale binaries first)
 * and enforces Unix `0o755` executable mode. A Linux binary is stripped of DWARF in the staged
 * copy (`stripDebug`, on by default because this is the packaging path); the source file keeps
 * its bytes.
 */
export function stageRustCliBinaryForTarget({
  platform,
  arch,
  destDir = defaultStagedCliDir,
  env = process.env,
  repoRoot = defaultRepoRoot,
  hostPlatform = process.platform,
  hostArch = process.arch,
  required = isRustCliPackagingRequired(env),
  allowDebugFallback = false,
  stripDebug = true,
  spawn = spawnSync,
  warn = warnRustCliPackaging,
  fsImpl = fs
}) {
  const normalized = normalizeTargetPlatform(platform)
  const binName = rustCliBinaryName(normalized)

  for (const staleName of ['lody', 'lody.exe']) {
    const stalePath = path.join(destDir, staleName)
    if (fsImpl.existsSync(stalePath)) {
      fsImpl.rmSync(stalePath, { force: true })
    }
  }

  const resolution = resolveRustCliBinarySource({
    platform: normalized,
    arch,
    env,
    repoRoot,
    hostPlatform,
    hostArch,
    allowDebugFallback,
    fsImpl
  })

  if (!resolution.found) {
    if (required) {
      throw new Error(
        `[rust-cli] Missing Rust CLI binary (${binName}) for ${normalized}-${arch}` +
          `${resolution.triple ? ` (${resolution.triple})` : ''}. Searched: ${resolution.searched.join(', ')}`
      )
    }
    return {
      staged: false,
      binaryName: binName,
      sourcePath: null,
      destPath: null
    }
  }

  fsImpl.mkdirSync(destDir, { recursive: true })
  const destPath = path.join(destDir, binName)
  fsImpl.copyFileSync(resolution.found, destPath)
  if (normalized !== 'win32') {
    fsImpl.chmodSync(destPath, 0o755)
  }
  const strip = stripDebug
    ? stripRustCliBinary({ platform: normalized, binaryPath: destPath, spawn, fsImpl, warn })
    : { stripped: false }

  return {
    staged: true,
    binaryName: binName,
    sourcePath: resolution.found,
    destPath,
    strip
  }
}

/**
 * Verifies the unpacked Rust `lody` binary in `app.asar.unpacked/resources/cli`
 * (and rejects split copies under `<resourcesDir>/resources/cli`).
 */
export function assertPackagedRustCliBinary({
  packedCliDir,
  resourcesDir,
  platform,
  arch,
  required = isRustCliPackagingRequired(process.env),
  hostPlatform = process.platform,
  fsImpl = fs,
  spawn = spawnSync,
  warn = warnRustCliPackaging
}) {
  const normalized = normalizeTargetPlatform(platform)
  const binName = rustCliBinaryName(normalized)
  const otherBinName = binName === 'lody.exe' ? 'lody' : 'lody.exe'
  const packedBinPath = path.join(packedCliDir, binName)
  const wrongPlatformPath = path.join(packedCliDir, otherBinName)

  if (fsImpl.existsSync(wrongPlatformPath)) {
    throw new Error(
      `[embedded-cli] unexpected wrong-platform Rust CLI binary packaged: ${wrongPlatformPath}`
    )
  }

  if (resourcesDir) {
    for (const candidateName of [binName, otherBinName]) {
      const splitCopy = path.join(resourcesDir, 'resources', 'cli', candidateName)
      if (fsImpl.existsSync(splitCopy)) {
        throw new Error(
          `[embedded-cli] split Rust CLI binary outside app.asar.unpacked: ${splitCopy}`
        )
      }
    }
  }

  if (!fsImpl.existsSync(packedBinPath)) {
    if (required) {
      throw new Error(
        `[embedded-cli] missing packaged Rust CLI binary at expected asarUnpack path: ${packedBinPath}`
      )
    }
    return { present: false, binaryPath: packedBinPath }
  }

  if (!isNonEmptyRegularFile(packedBinPath, fsImpl)) {
    throw new Error(
      `[embedded-cli] packaged Rust CLI binary is empty or not a file: ${packedBinPath}`
    )
  }

  if (normalized !== 'win32') {
    fsImpl.chmodSync(packedBinPath, 0o755)
    const mode = fsImpl.statSync(packedBinPath).mode
    if ((mode & 0o111) === 0) {
      throw new Error(
        `[embedded-cli] packaged Rust CLI binary is not executable (mode ${mode.toString(8)}): ${packedBinPath}`
      )
    }
  }

  warnIfRustCliBinaryUnstripped({ platform: normalized, binaryPath: packedBinPath, fsImpl, warn })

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
        `[embedded-cli] failed to verify macOS architecture (${machoArch}) for ${packedBinPath}: ${lipoResult.error.message}`
      )
    }
    if (lipoResult.status !== 0) {
      throw new Error(
        `[embedded-cli] packaged Rust CLI binary architecture mismatch (expected ${machoArch}) at ${packedBinPath}`
      )
    }
  }

  return { present: true, binaryPath: packedBinPath }
}

function resolveKeychainSigningIdentity(cscName, spawn) {
  const trimmed = cscName?.trim()
  if (!trimmed) return null
  const result = spawn('security', ['find-identity', '-v', '-p', 'codesigning'], {
    encoding: 'utf8'
  })
  if (result.error || result.status !== 0 || !result.stdout) return null
  for (const line of result.stdout.split('\n')) {
    if (!line.includes(trimmed)) continue
    const match = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"/.exec(line)
    if (match) {
      return match[1]
    }
  }
  return null
}

/**
 * Hardened-runtime codesigns the embedded macOS Rust `lody` binary with the same
 * `entitlements.mac.inherit.plist` used by `Lody Helper` / Node / ACP binaries.
 */
export function signMacPackagedRustCliBinary({
  binaryPath,
  entitlementsPath = defaultInheritEntitlementsPath,
  hasSigningCredentials = false,
  env = process.env,
  fsImpl = fs,
  spawn = spawnSync
}) {
  if (!fsImpl.existsSync(binaryPath)) {
    throw new Error(`[codesign] missing macOS Rust CLI binary: ${binaryPath}`)
  }
  if (!fsImpl.existsSync(entitlementsPath)) {
    throw new Error(`[codesign] missing inherit entitlements plist: ${entitlementsPath}`)
  }

  const keychainIdentity = hasSigningCredentials
    ? resolveKeychainSigningIdentity(env.CSC_NAME, spawn)
    : null
  const signIdentity = keychainIdentity ?? '-'
  const signArgs = [
    '--force',
    '--options',
    'runtime',
    '--entitlements',
    entitlementsPath,
    ...(keychainIdentity ? ['--timestamp'] : []),
    '--sign',
    signIdentity,
    binaryPath
  ]

  const signResult = spawn('codesign', signArgs, { encoding: 'utf8' })
  if (signResult.error || signResult.status !== 0) {
    const detail = [signResult.error?.message, signResult.stderr, signResult.stdout]
      .filter(Boolean)
      .join('\n')
    throw new Error(`[codesign] failed to sign embedded Rust CLI (${binaryPath}): ${detail}`)
  }

  const verifyResult = spawn('codesign', ['--verify', '--strict', '--verbose=2', binaryPath], {
    encoding: 'utf8'
  })
  if (verifyResult.error || verifyResult.status !== 0) {
    const detail = [verifyResult.error?.message, verifyResult.stderr, verifyResult.stdout]
      .filter(Boolean)
      .join('\n')
    throw new Error(`[codesign] failed to verify embedded Rust CLI (${binaryPath}): ${detail}`)
  }

  const inspectResult = spawn('codesign', ['-dvv', binaryPath], { encoding: 'utf8' })
  const inspectText = `${inspectResult.stdout ?? ''}\n${inspectResult.stderr ?? ''}`
  if (inspectResult.error || inspectResult.status !== 0 || !/\bruntime\b/i.test(inspectText)) {
    throw new Error(
      `[codesign] embedded Rust CLI missing hardened runtime flag after signing (${binaryPath}):\n${inspectText}`
    )
  }

  return {
    identity: signIdentity,
    hardenedRuntime: true
  }
}

/**
 * Builds `lody` (`--features connected`) for all targets required by a CI matrix entry
 * and stages each binary under `<stageDir>/<platform>-<arch>/lody(.exe)`.
 */
export function buildAndStageRustCliForMatrix({
  target,
  buildScript,
  stageDir,
  repoRoot = defaultRepoRoot,
  env = process.env,
  spawn = spawnSync,
  fsImpl = fs
}) {
  if (!stageDir?.trim()) {
    throw new Error('[rust-cli] stageDir is required')
  }
  const targets = resolveRustBuildTargets({ target, buildScript, hostArch: process.arch })

  const cargoCheck = spawn('cargo', ['--version'], { encoding: 'utf8', env })
  if (cargoCheck.error || cargoCheck.status !== 0) {
    throw new Error(
      `[rust-cli] Cargo toolchain is unavailable: ${cargoCheck.error?.message ?? cargoCheck.stderr ?? 'missing cargo'}`
    )
  }
  const rustupCheck = spawn('rustup', ['--version'], { encoding: 'utf8', env })
  if (rustupCheck.error || rustupCheck.status !== 0) {
    throw new Error(
      `[rust-cli] rustup is unavailable: ${rustupCheck.error?.message ?? rustupCheck.stderr ?? 'missing rustup'}`
    )
  }

  const installedTargetsRes = spawn('rustup', ['target', 'list', '--installed'], {
    encoding: 'utf8',
    env
  })
  if (installedTargetsRes.error || installedTargetsRes.status !== 0) {
    throw new Error(
      `[rust-cli] failed to query installed rustup targets: ${installedTargetsRes.error?.message ?? installedTargetsRes.stderr}`
    )
  }
  const installedTargets = new Set(
    (installedTargetsRes.stdout ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  )

  if (targets.some((entry) => entry.platform === 'linux')) {
    const zigbuildCheck = spawn('cargo-zigbuild', ['--version'], { encoding: 'utf8', env })
    if (zigbuildCheck.error || zigbuildCheck.status !== 0) {
      throw new Error(
        `[rust-cli] cargo-zigbuild is required to build Linux binaries for glibc ${LINUX_GLIBC_FLOOR}: ${zigbuildCheck.error?.message ?? zigbuildCheck.stderr ?? 'missing cargo-zigbuild'}`
      )
    }
  }

  const manifestPath = path.join(repoRoot, 'apps', 'cli-rs', 'Cargo.toml')
  const stagedResults = []

  for (const entry of targets) {
    if (!entry.triple) {
      throw new Error(`[rust-cli] missing Rust target triple for ${entry.platform}-${entry.arch}`)
    }
    if (!installedTargets.has(entry.triple)) {
      console.log(`[rust-cli] installing rustup target ${entry.triple}`)
      const addTarget = spawn('rustup', ['target', 'add', entry.triple], {
        stdio: 'inherit',
        env
      })
      if (addTarget.error || addTarget.status !== 0) {
        throw new Error(
          `[rust-cli] failed to install Rust target ${entry.triple} (exit ${String(addTarget.status)})`
        )
      }
      installedTargets.add(entry.triple)
    }

    console.log(
      `[rust-cli] building lody (--features connected) for ${entry.platform}-${entry.arch} (${entry.triple})`
    )
    const linux = entry.platform === 'linux'
    const buildRes = spawn(
      'cargo',
      [
        linux ? 'zigbuild' : 'build',
        '--manifest-path',
        manifestPath,
        '--locked',
        '--release',
        '--bin',
        'lody',
        '--features',
        'connected',
        '--target',
        linux ? `${entry.triple}.${LINUX_GLIBC_FLOOR}` : entry.triple
      ],
      {
        cwd: repoRoot,
        stdio: 'inherit',
        env: {
          ...env,
          CARGO_NET_GIT_FETCH_WITH_CLI: env.CARGO_NET_GIT_FETCH_WITH_CLI || 'true',
          GIT_TERMINAL_PROMPT: env.GIT_TERMINAL_PROMPT || '0'
        }
      }
    )
    if (buildRes.error || buildRes.status !== 0) {
      throw new Error(
        `[rust-cli] cargo build failed for ${entry.triple} (exit ${String(buildRes.status)})`
      )
    }

    const binName = rustCliBinaryName(entry.platform)
    const builtBinary = path.join(
      repoRoot,
      'apps',
      'cli-rs',
      'target',
      entry.triple,
      'release',
      binName
    )
    if (!isNonEmptyRegularFile(builtBinary, fsImpl)) {
      throw new Error(`[rust-cli] expected built binary missing or empty: ${builtBinary}`)
    }
    if (linux) {
      const required = assertLinuxGlibcFloor(builtBinary, { spawn })
      console.log(
        `[rust-cli] ${entry.triple} requires GLIBC_${required.glibc} (floor ${LINUX_GLIBC_FLOOR})`
      )
    }

    const stagedBinary = resolveRustCliStagePath({
      stageDir: path.resolve(stageDir),
      platform: entry.platform,
      arch: entry.arch
    })
    fsImpl.mkdirSync(path.dirname(stagedBinary), { recursive: true })
    fsImpl.copyFileSync(builtBinary, stagedBinary)
    if (entry.platform !== 'win32') {
      fsImpl.chmodSync(stagedBinary, 0o755)
    }
    stagedResults.push({ ...entry, builtBinary, stagedBinary })
    console.log(`[rust-cli] staged ${entry.platform}-${entry.arch} binary to ${stagedBinary}`)
  }

  return stagedResults
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const getArg = (flag) => {
    const idx = args.indexOf(flag)
    return idx !== -1 ? args[idx + 1] : undefined
  }
  const command = args[0]
  if (command !== 'build-stage') {
    throw new Error(
      'Usage: node rust-cli-packaging.mjs build-stage --target <target> --build-script <script> --stage-dir <dir>'
    )
  }
  buildAndStageRustCliForMatrix({
    target: getArg('--target'),
    buildScript: getArg('--build-script'),
    stageDir: getArg('--stage-dir') ?? process.env.LODY_RUST_CLI_STAGE_DIR
  })
}
