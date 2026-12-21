import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  LINUX_GLIBC_FLOOR,
  assertLinuxGlibcFloor,
  defaultRepoRoot,
  defaultStagedCliDir,
  isTruthyFlag,
  normalizeTargetPlatform,
  resolveRustBuildTargets,
  rustTargetTripleFor
} from './rust-cli-packaging.mjs'

/**
 * `lody-app-server` powers the experimental Lody Rust Engine switch, which only
 * exists on these desktop channels and platforms. Stable, Next, Staging and local
 * builds never carry the binary. Windows is excluded until the app-server is built
 * and exercised there in CI.
 */
export const APP_SERVER_PACKAGING_CHANNELS = Object.freeze(['nightly', 'canary'])
export const APP_SERVER_PACKAGING_PLATFORMS = Object.freeze(['darwin', 'linux'])

export function appServerBinaryName(platform = process.platform) {
  return normalizeTargetPlatform(platform) === 'win32' ? 'lody-app-server.exe' : 'lody-app-server'
}

export function isAppServerPackaged({ channel, platform }) {
  return (
    APP_SERVER_PACKAGING_CHANNELS.includes(channel) &&
    APP_SERVER_PACKAGING_PLATFORMS.includes(normalizeTargetPlatform(platform))
  )
}

/**
 * How a package without the binary is reported: a GitHub annotation in CI so the omission
 * shows on the run, a plain line elsewhere.
 */
export function appServerMissingNotice({ platform, arch, env = process.env }) {
  const message =
    `lody-app-server was not built for ${platform}-${arch}; this Nightly package ships ` +
    'without it and its Lody Rust Engine switch stays hidden'
  return isTruthyFlag(env.GITHUB_ACTIONS)
    ? `::warning title=lody-app-server missing::${message}`
    : `[app-server] WARNING: ${message}`
}

/** The first non-empty `lody-app-server` under the stage directory (`<platform>-<arch>/`). */
function findStagedAppServerBinary(stageDir, fsImpl = fs) {
  if (!fsImpl.existsSync(stageDir)) return null
  for (const entry of fsImpl.readdirSync(stageDir, { withFileTypes: true })) {
    const candidate = path.join(stageDir, entry.name)
    if (entry.isDirectory()) {
      const nested = findStagedAppServerBinary(candidate, fsImpl)
      if (nested) return nested
    } else if (
      (entry.name === 'lody-app-server' || entry.name === 'lody-app-server.exe') &&
      isNonEmptyRegularFile(candidate, fsImpl)
    ) {
      return candidate
    }
  }
  return null
}

/**
 * Decides what CI leaves staged for packaging once the build steps have finished. Only a
 * binary from a build step that succeeded stays: a build that failed, timed out or was
 * cancelled can leave a partial file, and packaging that would fail afterPack and block the
 * whole platform's release. Anything else clears the stage so the platform ships without it.
 */
export function finalizeAppServerStage({ stageDir, target, outcomes, fsImpl = fs }) {
  if (outcomes.build === 'success' && findStagedAppServerBinary(stageDir, fsImpl)) {
    return { staged: true, notice: null }
  }
  fsImpl.rmSync(stageDir, { recursive: true, force: true })
  return {
    staged: false,
    notice:
      `::warning title=lody-app-server not built::${target} ships without lody-app-server and its ` +
      `Lody Rust Engine switch (toolchain: ${outcomes.toolchain}, fetch: ${outcomes.fetch}, build: ${outcomes.build})`
  }
}

/**
 * Only an explicit `LODY_REQUIRE_APP_SERVER` makes a missing binary fatal (local and manual
 * packs that want the guarantee). CI deliberately leaves it unset: the Rust build must never
 * block a Nightly desktop release, so a platform whose build failed ships without it.
 */
export function isAppServerPackagingRequired(env = process.env) {
  return isTruthyFlag(env.LODY_REQUIRE_APP_SERVER)
}

/**
 * The release channel electron-builder was configured with. Only Nightly profiles
 * write `extraMetadata.lodyBuild`; every other build reads as `stable`, which never
 * packages the app-server. A build that declares `LODY_RELEASE_CHANNEL=nightly` but
 * whose configuration lacks the Nightly profile fails instead of quietly shipping
 * without the binary.
 */
export function resolveBuilderReleaseChannel(packagerConfig, env = process.env) {
  const channel = packagerConfig?.extraMetadata?.lodyBuild?.channel
  const resolved = typeof channel === 'string' && channel ? channel : 'stable'
  if (env.LODY_RELEASE_CHANNEL === 'nightly' && resolved !== 'nightly') {
    throw new Error(
      `[app-server] LODY_RELEASE_CHANNEL=nightly but electron-builder is configured for ${resolved}; the Nightly profile is missing from its extraMetadata`
    )
  }
  return resolved
}

function isNonEmptyRegularFile(filePath, fsImpl = fs) {
  try {
    const stat = fsImpl.statSync(filePath)
    return stat.isFile() && stat.size > 0
  } catch {
    return false
  }
}

export function resolveAppServerBinarySource({
  platform,
  arch,
  env = process.env,
  repoRoot = defaultRepoRoot,
  hostPlatform = process.platform,
  hostArch = process.arch,
  fsImpl = fs
}) {
  const normalized = normalizeTargetPlatform(platform)
  const binName = appServerBinaryName(normalized)
  const triple = rustTargetTripleFor(normalized, arch)
  const candidates = []

  const stageDir = env.LODY_APP_SERVER_STAGE_DIR?.trim()
  if (stageDir) {
    candidates.push(
      path.join(path.resolve(stageDir), `${normalized}-${arch}`, binName),
      path.join(path.resolve(stageDir), arch, binName)
    )
  }

  const explicitBin = env.LODY_APP_SERVER_BIN?.trim()
  if (explicitBin) candidates.push(path.resolve(explicitBin))

  if (!stageDir) {
    if (triple) {
      candidates.push(path.join(repoRoot, 'apps', 'cli-rs', 'target', triple, 'release', binName))
    }
    if (normalized === hostPlatform && arch === hostArch) {
      candidates.push(path.join(repoRoot, 'apps', 'cli-rs', 'target', 'release', binName))
    }
  }

  const found = candidates.find((candidate) => isNonEmptyRegularFile(candidate, fsImpl)) ?? null
  return { found, searched: candidates, binaryName: binName, triple }
}

/**
 * Stages `lody-app-server` into `resources/cli/` next to the bundled `lody` for the
 * packaging target. A channel or platform that does not ship it only has any stale
 * copy removed, so a Nightly staging left on disk cannot leak into another build.
 */
export function stageAppServerBinaryForTarget({
  platform,
  arch,
  channel,
  destDir = defaultStagedCliDir,
  env = process.env,
  repoRoot = defaultRepoRoot,
  hostPlatform = process.platform,
  hostArch = process.arch,
  required = isAppServerPackagingRequired(env),
  fsImpl = fs
}) {
  const normalized = normalizeTargetPlatform(platform)
  const binName = appServerBinaryName(normalized)

  for (const staleName of ['lody-app-server', 'lody-app-server.exe']) {
    const stalePath = path.join(destDir, staleName)
    if (fsImpl.existsSync(stalePath)) fsImpl.rmSync(stalePath, { force: true })
  }

  if (!isAppServerPackaged({ channel, platform: normalized })) {
    return { staged: false, binaryName: binName, sourcePath: null, destPath: null }
  }

  const resolution = resolveAppServerBinarySource({
    platform: normalized,
    arch,
    env,
    repoRoot,
    hostPlatform,
    hostArch,
    fsImpl
  })
  if (!resolution.found) {
    if (required) {
      throw new Error(
        `[app-server] Missing lody-app-server binary (${binName}) for ${normalized}-${arch}` +
          `${resolution.triple ? ` (${resolution.triple})` : ''}. Searched: ${resolution.searched.join(', ')}`
      )
    }
    return { staged: false, missing: true, binaryName: binName, sourcePath: null, destPath: null }
  }

  fsImpl.mkdirSync(destDir, { recursive: true })
  const destPath = path.join(destDir, binName)
  fsImpl.copyFileSync(resolution.found, destPath)
  if (normalized !== 'win32') fsImpl.chmodSync(destPath, 0o755)
  return { staged: true, binaryName: binName, sourcePath: resolution.found, destPath }
}

/**
 * Verifies the unpacked `lody-app-server` in `app.asar.unpacked/resources/cli`.
 * Channels and platforms that do not ship it must not contain it at all.
 */
export function assertPackagedAppServerBinary({
  packedCliDir,
  resourcesDir,
  platform,
  arch,
  channel,
  required = isAppServerPackagingRequired(process.env),
  hostPlatform = process.platform,
  fsImpl = fs,
  spawn = spawnSync
}) {
  const normalized = normalizeTargetPlatform(platform)
  const binName = appServerBinaryName(normalized)
  const otherBinName = binName === 'lody-app-server.exe' ? 'lody-app-server' : 'lody-app-server.exe'
  const packedBinPath = path.join(packedCliDir, binName)
  const shipped = isAppServerPackaged({ channel, platform: normalized })

  for (const name of shipped ? [otherBinName] : [binName, otherBinName]) {
    const wrongPath = path.join(packedCliDir, name)
    if (fsImpl.existsSync(wrongPath)) {
      throw new Error(
        `[app-server] unexpected lody-app-server in a ${channel} ${normalized} build: ${wrongPath}`
      )
    }
  }
  if (resourcesDir) {
    for (const name of [binName, otherBinName]) {
      const splitCopy = path.join(resourcesDir, 'resources', 'cli', name)
      if (fsImpl.existsSync(splitCopy)) {
        throw new Error(
          `[app-server] split lody-app-server binary outside app.asar.unpacked: ${splitCopy}`
        )
      }
    }
  }
  if (!shipped) return { present: false, shipped, binaryPath: packedBinPath }

  if (!fsImpl.existsSync(packedBinPath)) {
    if (required) {
      throw new Error(
        `[app-server] missing packaged lody-app-server at expected asarUnpack path: ${packedBinPath}`
      )
    }
    return { present: false, shipped, binaryPath: packedBinPath }
  }
  if (!isNonEmptyRegularFile(packedBinPath, fsImpl)) {
    throw new Error(
      `[app-server] packaged lody-app-server is empty or not a file: ${packedBinPath}`
    )
  }
  if (normalized !== 'win32') {
    fsImpl.chmodSync(packedBinPath, 0o755)
    const mode = fsImpl.statSync(packedBinPath).mode
    if ((mode & 0o111) === 0) {
      throw new Error(
        `[app-server] packaged lody-app-server is not executable (mode ${mode.toString(8)}): ${packedBinPath}`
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
    if (lipoResult.error || lipoResult.status !== 0) {
      throw new Error(
        `[app-server] packaged lody-app-server is not a ${machoArch} Mach-O binary: ${packedBinPath}`
      )
    }
  }
  return { present: true, shipped, binaryPath: packedBinPath }
}

/**
 * Removes the symbol table from a built binary. The release profile keeps symbols so
 * crash tooling can capture them; the shipped copy does not need them. The host's
 * `strip` must understand the target format, which the native CI runners satisfy.
 */
export function stripAppServerBinary({ platform, binaryPath, spawn = spawnSync }) {
  const normalized = normalizeTargetPlatform(platform)
  if (normalized === 'win32') return { stripped: false }
  const args = normalized === 'darwin' ? ['-x', binaryPath] : ['--strip-all', binaryPath]
  const result = spawn('strip', args, { encoding: 'utf8' })
  if (result.error || result.status !== 0) {
    throw new Error(
      `[app-server] failed to strip ${binaryPath}: ${result.error?.message ?? result.stderr ?? `exit ${String(result.status)}`}`
    )
  }
  return { stripped: true }
}

function resolveAppServerStagePath({ stageDir, platform, arch }) {
  const normalized = normalizeTargetPlatform(platform)
  return path.join(stageDir, `${normalized}-${arch}`, appServerBinaryName(normalized))
}

/**
 * Builds `lody-app-server` (`--features connected`) for the Electron matrix entry,
 * strips it, and stages it under `<stageDir>/<platform>-<arch>/lody-app-server`.
 * Matrix entries on a platform that does not ship it build nothing.
 */
export function buildAndStageAppServerForMatrix({
  target,
  buildScript,
  stageDir,
  repoRoot = defaultRepoRoot,
  env = process.env,
  spawn = spawnSync,
  fsImpl = fs
}) {
  if (!stageDir?.trim()) throw new Error('[app-server] stageDir is required')
  const targets = resolveRustBuildTargets({ target, buildScript, hostArch: process.arch }).filter(
    (entry) => APP_SERVER_PACKAGING_PLATFORMS.includes(entry.platform)
  )
  if (targets.length === 0) {
    console.log(`[app-server] ${String(target)} does not ship lody-app-server; nothing to build`)
    return []
  }

  for (const [tool, label] of [
    ['cargo', 'Cargo toolchain'],
    ['rustup', 'rustup']
  ]) {
    const check = spawn(tool, ['--version'], { encoding: 'utf8', env })
    if (check.error || check.status !== 0) {
      throw new Error(
        `[app-server] ${label} is unavailable: ${check.error?.message ?? check.stderr ?? `missing ${tool}`}`
      )
    }
  }
  const installedRes = spawn('rustup', ['target', 'list', '--installed'], {
    encoding: 'utf8',
    env
  })
  if (installedRes.error || installedRes.status !== 0) {
    throw new Error(
      `[app-server] failed to query installed rustup targets: ${installedRes.error?.message ?? installedRes.stderr}`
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
        `[app-server] cargo-zigbuild is required to build Linux binaries for glibc ${LINUX_GLIBC_FLOOR}: ${zigbuild.error?.message ?? zigbuild.stderr ?? 'missing cargo-zigbuild'}`
      )
    }
  }

  const manifestPath = path.join(repoRoot, 'apps', 'cli-rs', 'Cargo.toml')
  const staged = []
  for (const entry of targets) {
    if (!entry.triple) {
      throw new Error(`[app-server] missing Rust target triple for ${entry.platform}-${entry.arch}`)
    }
    if (!installedTargets.has(entry.triple)) {
      console.log(`[app-server] installing rustup target ${entry.triple}`)
      const addTarget = spawn('rustup', ['target', 'add', entry.triple], { stdio: 'inherit', env })
      if (addTarget.error || addTarget.status !== 0) {
        throw new Error(
          `[app-server] failed to install Rust target ${entry.triple} (exit ${String(addTarget.status)})`
        )
      }
      installedTargets.add(entry.triple)
    }

    console.log(
      `[app-server] building lody-app-server (--features connected) for ${entry.platform}-${entry.arch} (${entry.triple})`
    )
    const linux = entry.platform === 'linux'
    const build = spawn(
      'cargo',
      [
        linux ? 'zigbuild' : 'build',
        '--manifest-path',
        manifestPath,
        '--locked',
        '--release',
        '-p',
        'lody-app-server',
        '--bin',
        'lody-app-server',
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
    if (build.error || build.status !== 0) {
      throw new Error(
        `[app-server] cargo build failed for ${entry.triple} (exit ${String(build.status)})`
      )
    }

    const builtBinary = path.join(
      repoRoot,
      'apps',
      'cli-rs',
      'target',
      entry.triple,
      'release',
      appServerBinaryName(entry.platform)
    )
    if (!isNonEmptyRegularFile(builtBinary, fsImpl)) {
      throw new Error(`[app-server] expected built binary missing or empty: ${builtBinary}`)
    }
    if (linux) {
      const required = assertLinuxGlibcFloor(builtBinary, { spawn })
      console.log(
        `[app-server] ${entry.triple} requires GLIBC_${required.glibc} (floor ${LINUX_GLIBC_FLOOR})`
      )
    }
    stripAppServerBinary({ platform: entry.platform, binaryPath: builtBinary, spawn })

    const stagedBinary = resolveAppServerStagePath({
      stageDir: path.resolve(stageDir),
      platform: entry.platform,
      arch: entry.arch
    })
    fsImpl.mkdirSync(path.dirname(stagedBinary), { recursive: true })
    fsImpl.copyFileSync(builtBinary, stagedBinary)
    fsImpl.chmodSync(stagedBinary, 0o755)
    staged.push({ ...entry, builtBinary, stagedBinary })
    console.log(`[app-server] staged ${entry.platform}-${entry.arch} binary to ${stagedBinary}`)
  }
  return staged
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const getArg = (flag) => {
    const idx = args.indexOf(flag)
    return idx !== -1 ? args[idx + 1] : undefined
  }
  if (args[0] === 'build-stage') {
    buildAndStageAppServerForMatrix({
      target: getArg('--target'),
      buildScript: getArg('--build-script'),
      stageDir: getArg('--stage-dir') ?? process.env.LODY_APP_SERVER_STAGE_DIR
    })
  } else if (args[0] === 'finalize') {
    const stageDir = getArg('--stage-dir') ?? process.env.LODY_APP_SERVER_STAGE_DIR
    if (!stageDir?.trim()) throw new Error('[app-server] --stage-dir is required')
    const result = finalizeAppServerStage({
      stageDir,
      target: getArg('--target') ?? 'this platform',
      outcomes: {
        toolchain: getArg('--toolchain') ?? 'unknown',
        fetch: getArg('--fetch') ?? 'unknown',
        build: getArg('--build') ?? 'unknown'
      }
    })
    console.log(result.notice ?? `[app-server] lody-app-server staged for ${getArg('--target')}`)
  } else {
    throw new Error(
      'Usage: node app-server-packaging.mjs build-stage --target <target> --build-script <script> --stage-dir <dir>\n' +
        '       node app-server-packaging.mjs finalize --target <target> --stage-dir <dir> --toolchain <outcome> --fetch <outcome> --build <outcome>'
    )
  }
}
