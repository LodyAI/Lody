import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'

import {
  LINUX_GLIBC_FLOOR,
  LINUX_GLIBCXX_FLOOR,
  assertLinuxGlibcFloor,
  assertPackagedRustBinary,
  buildAndStageRustBinaryForMatrix,
  clearStaleRustBinaryFiles,
  copyStagedRustBinary,
  defaultElectronRoot,
  defaultInheritEntitlementsPath,
  defaultRepoRoot,
  defaultStagedCliDir,
  isTruthyFlag,
  normalizeTargetPlatform,
  parseBuildStageCliArgs,
  resolveRustBinarySource,
  resolveRustBinaryStagePath,
  resolveRustBuildTargets,
  rustBinaryName,
  rustTargetTripleFor
} from './rust-binary-packaging-core.mjs'

export {
  LINUX_GLIBC_FLOOR,
  LINUX_GLIBCXX_FLOOR,
  assertLinuxGlibcFloor,
  defaultElectronRoot,
  defaultInheritEntitlementsPath,
  defaultRepoRoot,
  defaultStagedCliDir,
  isTruthyFlag,
  normalizeTargetPlatform,
  resolveRustBuildTargets,
  rustTargetTripleFor
}

export function rustCliBinaryName(platform = process.platform) {
  return rustBinaryName('lody', platform)
}

export function isRustCliPackagingRequired(env = process.env) {
  return isTruthyFlag(env.LODY_REQUIRE_RUST_CLI) || Boolean(env.LODY_RUST_CLI_STAGE_DIR?.trim())
}

export function resolveRustCliStagePath({ stageDir, platform, arch }) {
  return resolveRustBinaryStagePath({ stageDir, baseName: 'lody', platform, arch })
}

/**
 * Resolves the source Rust `lody` binary for `{ platform, arch }` using deterministic precedence.
 */
export function resolveRustCliBinarySource(options) {
  return resolveRustBinarySource({
    allowDebugFallback: false,
    ...options,
    baseName: 'lody',
    stageDirEnvVar: 'LODY_RUST_CLI_STAGE_DIR',
    explicitBinEnvVar: 'LODY_RUST_CLI_BIN'
  })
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
  fsImpl = fs
}) {
  const normalized = normalizeTargetPlatform(platform)
  const binName = rustCliBinaryName(normalized)

  clearStaleRustBinaryFiles({ destDir, baseName: 'lody', fsImpl })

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

  const { destPath, stripError } = copyStagedRustBinary({
    sourcePath: resolution.found,
    destDir,
    platform: normalized,
    binaryName: binName,
    stripDebug,
    spawn,
    fsImpl
  })

  return {
    staged: true,
    binaryName: binName,
    sourcePath: resolution.found,
    destPath,
    stripError
  }
}

/**
 * Verifies the unpacked Rust `lody` binary in `app.asar.unpacked/resources/cli`
 * (and rejects split copies under `<resourcesDir>/resources/cli`).
 */
export function assertPackagedRustCliBinary({
  required = isRustCliPackagingRequired(process.env),
  ...options
}) {
  const { present, binaryPath } = assertPackagedRustBinary({
    ...options,
    baseName: 'lody',
    label: 'Rust CLI',
    logPrefix: 'embedded-cli',
    required
  })
  return { present, binaryPath }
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
export function buildAndStageRustCliForMatrix(options) {
  return buildAndStageRustBinaryForMatrix({
    ...options,
    baseName: 'lody',
    features: 'connected',
    logPrefix: 'rust-cli'
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { target, buildScript, stageDir } = parseBuildStageCliArgs(process.argv.slice(2), {
    usage:
      'Usage: node rust-cli-packaging.mjs build-stage --target <target> --build-script <script> --stage-dir <dir>',
    stageDirEnvVar: 'LODY_RUST_CLI_STAGE_DIR'
  })
  buildAndStageRustCliForMatrix({ target, buildScript, stageDir })
}
