import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  assertPackagedRustBinary,
  buildAndStageRustBinaryForMatrix,
  clearStaleRustBinaryFiles,
  copyStagedRustBinary,
  defaultRepoRoot,
  defaultStagedCliDir,
  normalizeTargetPlatform,
  parseBuildStageCliArgs,
  resolveRustBuildTargets,
  resolveRustBinarySource,
  rustBinaryName
} from './rust-binary-packaging-core.mjs'

/**
 * `lody-app-server` powers the experimental Lody Rust Engine switch, which only
 * exists on these desktop channels and platforms. Stable, Next, Staging and local
 * builds never carry the binary. Windows is excluded until the app-server is built
 * and exercised there in CI.
 */
export const APP_SERVER_PACKAGING_CHANNELS = Object.freeze(['nightly', 'canary', 'next-test'])
export const APP_SERVER_PACKAGING_PLATFORMS = Object.freeze(['darwin', 'linux'])
export const APP_SERVER_VERSION_FILE = 'lody-app-server.version'

export function resolveAppServerVersion({
  version,
  env = process.env,
  repoRoot = defaultRepoRoot,
  fsImpl = fs
} = {}) {
  const explicit =
    version?.trim() ||
    env.LODY_APP_SERVER_VERSION?.trim() ||
    env.LODY_NEXT_TEST_VERSION?.trim() ||
    env.LODY_NIGHTLY_VERSION?.trim() ||
    env.LODY_DAEMON_VERSION?.trim()
  if (explicit) return explicit
  const pkgPath = path.join(repoRoot, 'apps', 'electron', 'package.json')
  if (fsImpl.existsSync(pkgPath)) {
    const pkg = JSON.parse(fsImpl.readFileSync(pkgPath, 'utf8'))
    if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim()
  }
  return null
}

export function appServerBinaryName(platform = process.platform) {
  return rustBinaryName('lody-app-server', platform)
}

export function isAppServerPackaged({ channel, platform }) {
  return (
    APP_SERVER_PACKAGING_CHANNELS.includes(channel) &&
    APP_SERVER_PACKAGING_PLATFORMS.includes(normalizeTargetPlatform(platform))
  )
}

/**
 * Nightly/Canary macOS and Linux builds require `lody-app-server` for Lody Next;
 * missing binaries fail packaging loudly instead of shipping a degraded package.
 * Stable, Staging, Local OSS, and Windows builds never require or carry it.
 */
export function isAppServerPackagingRequired({ channel, platform }) {
  return isAppServerPackaged({ channel, platform })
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
  if (
    (env.LODY_RELEASE_CHANNEL === 'nightly' || env.LODY_RELEASE_CHANNEL === 'next-test') &&
    resolved !== env.LODY_RELEASE_CHANNEL
  ) {
    throw new Error(
      `[app-server] LODY_RELEASE_CHANNEL=${env.LODY_RELEASE_CHANNEL} but electron-builder is configured for ${resolved}; the build profile is missing from its extraMetadata`
    )
  }
  return resolved
}

export function resolveAppServerBinarySource(options) {
  return resolveRustBinarySource({
    ...options,
    baseName: 'lody-app-server',
    stageDirEnvVar: 'LODY_APP_SERVER_STAGE_DIR',
    explicitBinEnvVar: 'LODY_APP_SERVER_BIN',
    allowDebugFallback: false
  })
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
  version,
  destDir = defaultStagedCliDir,
  env = process.env,
  repoRoot = defaultRepoRoot,
  hostPlatform = process.platform,
  hostArch = process.arch,
  required,
  fsImpl = fs
}) {
  const normalized = normalizeTargetPlatform(platform)
  const binName = appServerBinaryName(normalized)

  clearStaleRustBinaryFiles({
    destDir,
    baseName: 'lody-app-server',
    extraNames: [APP_SERVER_VERSION_FILE],
    fsImpl
  })

  if (!isAppServerPackaged({ channel, platform: normalized })) {
    return { staged: false, binaryName: binName, sourcePath: null, destPath: null }
  }

  const isRequired = required ?? isAppServerPackagingRequired({ channel, platform: normalized })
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
    if (isRequired) {
      throw new Error(
        `[app-server] Missing required lody-app-server binary (${binName}) for ${channel} ${normalized}-${arch}` +
          `${resolution.triple ? ` (${resolution.triple})` : ''}. Searched: ${resolution.searched.join(', ')}. ` +
          'Build and stage it via: node apps/electron/scripts/app-server-packaging.mjs build-stage ' +
          '--target <target> --stage-dir <dir>'
      )
    }
    return { staged: false, missing: true, binaryName: binName, sourcePath: null, destPath: null }
  }

  const { destPath } = copyStagedRustBinary({
    sourcePath: resolution.found,
    destDir,
    platform: normalized,
    binaryName: binName,
    fsImpl
  })
  const resolvedVersion = resolveAppServerVersion({ version, env, repoRoot, fsImpl })
  let versionPath = null
  if (resolvedVersion) {
    versionPath = path.join(destDir, APP_SERVER_VERSION_FILE)
    fsImpl.writeFileSync(versionPath, `${resolvedVersion}\n`, 'utf8')
  }
  return { staged: true, binaryName: binName, sourcePath: resolution.found, destPath, versionPath }
}

/**
 * Verifies the unpacked `lody-app-server` in `app.asar.unpacked/resources/cli`.
 * Channels and platforms that do not ship it must not contain it at all.
 */
export function assertPackagedAppServerBinary({ platform, channel, required, ...options }) {
  const normalized = normalizeTargetPlatform(platform)
  const shipped = isAppServerPackaged({ channel, platform: normalized })
  const isRequired = required ?? isAppServerPackagingRequired({ channel, platform: normalized })
  return assertPackagedRustBinary({
    ...options,
    baseName: 'lody-app-server',
    label: 'lody-app-server',
    logPrefix: 'app-server',
    platform: normalized,
    required: isRequired,
    shipped,
    extraForbiddenNames: [APP_SERVER_VERSION_FILE],
    unexpectedMessage: (wrongPath) =>
      `[app-server] unexpected lody-app-server in a ${channel} ${normalized} build: ${wrongPath}`
  })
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

function stageStreamsPilotWorkspace({
  repoRoot = defaultRepoRoot,
  env = process.env,
  spawn = spawnSync,
  fsImpl = fs
}) {
  const flag = typeof env.LODY_STREAMS_PILOT === 'string' ? env.LODY_STREAMS_PILOT.trim() : ''
  if (flag === '0' || flag.toLowerCase() === 'false') {
    return null
  }
  const stageScript = path.join(repoRoot, 'scripts', 'streams-pilot', 'rust', 'stage.py')
  if (!fsImpl.existsSync(stageScript)) {
    return null
  }
  const cleanMode =
    typeof env.LODY_STREAMS_PILOT_CLEAN === 'string' &&
    ['1', 'true'].includes(env.LODY_STREAMS_PILOT_CLEAN.trim().toLowerCase())
  const targetDir = env.CARGO_TARGET_DIR?.trim()
    ? path.resolve(env.CARGO_TARGET_DIR.trim())
    : path.join(repoRoot, 'apps', 'cli-rs', 'target')
  const reusableOutDir = cleanMode ? null : path.join(targetDir, 'streams-pilot-stage', 'cli')
  const args = reusableOutDir ? [stageScript, 'cli', '--out', reusableOutDir] : [stageScript, 'cli']
  const result = spawn('python3', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    env
  })
  if (result.error || result.status !== 0) {
    throw new Error(
      `[app-server] failed to stage streams-pilot workspace: ${result.error?.message ?? result.stderr ?? `exit ${String(result.status)}`}`
    )
  }
  const stagedWorkspace = (result.stdout ?? '').trim()
  if (!stagedWorkspace) {
    throw new Error('[app-server] streams-pilot staging returned an empty workspace path')
  }
  return {
    manifestPath: path.join(stagedWorkspace, 'Cargo.toml'),
    cleanupDir: cleanMode ? path.dirname(path.dirname(stagedWorkspace)) : null
  }
}

/**
 * Builds `lody-app-server` (`--features connected,embedded-js,desktop-next`) for the Electron matrix entry,
 * strips it, and stages it under `<stageDir>/<platform>-<arch>/lody-app-server`.
 * When `scripts/streams-pilot/rust/stage.py` is present (and not disabled via
 * `LODY_STREAMS_PILOT=0`), builds from the isolated grant-driven streams-pilot overlay so
 * packaged Rust desktop builds match TS desktop's `/readyz` route probing and selection.
 * Matrix entries on a platform that does not ship it build nothing.
 */
export function buildAndStageAppServerForMatrix(options) {
  const repoRoot = options.repoRoot ?? defaultRepoRoot
  const env = options.env ?? process.env
  const spawn = options.spawn ?? spawnSync
  const fsImpl = options.fsImpl ?? fs
  const allTargets = resolveRustBuildTargets({
    target: options.target,
    buildScript: options.buildScript
  })
  const hasPackagedTargets = allTargets.some((entry) =>
    APP_SERVER_PACKAGING_PLATFORMS.includes(entry.platform)
  )
  const appServerVersion = resolveAppServerVersion({
    version: options.version,
    env,
    repoRoot,
    fsImpl
  })
  const pilot = hasPackagedTargets
    ? stageStreamsPilotWorkspace({ repoRoot, env, spawn, fsImpl })
    : null
  try {
    return buildAndStageRustBinaryForMatrix({
      ...options,
      baseName: 'lody-app-server',
      cargoPackage: 'lody-app-server',
      features: 'connected,embedded-js,desktop-next',
      logPrefix: 'app-server',
      platforms: APP_SERVER_PACKAGING_PLATFORMS,
      ...(pilot ? { manifestPath: pilot.manifestPath, locked: false } : {}),
      extraBuildEnv: appServerVersion ? { LODY_APP_SERVER_VERSION: appServerVersion } : {},
      afterBuild: ({ entry, builtBinary, spawn: spawnFn }) => {
        stripAppServerBinary({ platform: entry.platform, binaryPath: builtBinary, spawn: spawnFn })
      }
    })
  } finally {
    if (pilot?.cleanupDir) {
      fsImpl.rmSync(pilot.cleanupDir, { recursive: true, force: true })
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { target, buildScript, stageDir, version } = parseBuildStageCliArgs(process.argv.slice(2), {
    usage:
      'Usage: node app-server-packaging.mjs build-stage --target <target> --build-script <script> --stage-dir <dir> [--version <version>]',
    stageDirEnvVar: 'LODY_APP_SERVER_STAGE_DIR',
    includeVersion: true
  })
  buildAndStageAppServerForMatrix({ target, buildScript, stageDir, version })
}
