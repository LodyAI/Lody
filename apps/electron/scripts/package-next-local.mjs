import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolvePnpmRunner } from '../../cli/pnpm-runner.mjs'
import { nightlyVersionBase, resolveNightlyBuildProfile } from '../nightly-version.mjs'
import { NEXT_TEST_CHANNEL, resolveNextTestBuildProfile } from '../next-test-identity.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const defaultElectronDir = path.resolve(__dirname, '..')
export const defaultRepoRoot = path.resolve(defaultElectronDir, '../..')

const REQUIRED_CLOUD_ENDPOINT_ENV_KEYS = Object.freeze([
  'VITE_CONVEX_DEPLOY_URL',
  'VITE_CONVEX_SITE_URL',
  'VITE_SERVER_URL',
  'VITE_SITE_URL'
])

const TARGET_TO_BUILDER_ARGS = Object.freeze({
  'mac-arm64': ['--mac', '--arm64'],
  linux: ['--linux', '--x64'],
  'linux-arm64': ['--linux', '--arm64']
})

const USAGE =
  'Usage: node scripts/package-next-local.mjs [--test-identity] [--target <mac-arm64|linux|linux-arm64>] ' +
  '[--stage-dir <dir>] [--skip-rust] [--skip-cli] [--dir] [<extra electron-builder args...>]'

export function resolveDefaultLocalNextTarget({
  platform = process.platform,
  arch = process.arch
} = {}) {
  if (platform === 'darwin' && arch === 'arm64') return 'mac-arm64'
  if (platform === 'linux' && arch === 'x64') return 'linux'
  if (platform === 'linux' && arch === 'arm64') return 'linux-arm64'
  throw new Error(
    `[package-next-local] Unsupported host target ${platform}-${arch}; Lody Next local packaging supports mac-arm64, linux, and linux-arm64`
  )
}

export function parseLocalNextPackagingArgs(argv) {
  const options = {
    testIdentity: false,
    target: undefined,
    stageDir: undefined,
    skipRust: false,
    skipCli: false,
    builderArgs: []
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '--test-identity') {
      options.testIdentity = true
    } else if (arg === '--target') {
      const value = argv[i + 1]
      if (!value) throw new Error(`Missing value for --target\n${USAGE}`)
      options.target = value.trim()
      i += 1
    } else if (arg === '--stage-dir') {
      const value = argv[i + 1]
      if (!value) throw new Error(`Missing value for --stage-dir\n${USAGE}`)
      options.stageDir = path.resolve(value)
      i += 1
    } else if (arg === '--skip-rust') {
      options.skipRust = true
    } else if (arg === '--skip-cli') {
      options.skipCli = true
    } else {
      options.builderArgs.push(arg)
    }
  }
  return options
}

function readGitHeadSha(repoRoot) {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    if (/^[0-9a-f]{40}$/iu.test(sha)) return sha
  } catch {
    // Fallback below for non-git synthetic test directories.
  }
  return '0'.repeat(40)
}

/**
 * Builds the deterministic environment and step plan for local Lody Next packaging.
 * Requires explicit cloud endpoints (never fabricates loopback or production URLs),
 * populates local Nightly profile metadata when omitted, and enforces fail-closed
 * `lody-app-server` + release `lody-next-wasm` packaging.
 */
export function createLocalNextPackagingPlan({
  argv = [],
  env = process.env,
  repoRoot = defaultRepoRoot,
  electronDir = defaultElectronDir,
  platform = process.platform,
  arch = process.arch,
  gitHeadSha,
  now = new Date(),
  fsImpl = fs
} = {}) {
  const parsed = parseLocalNextPackagingArgs(argv)
  const target = parsed.target ?? resolveDefaultLocalNextTarget({ platform, arch })
  const targetBuilderArgs = TARGET_TO_BUILDER_ARGS[target]
  if (!targetBuilderArgs) {
    throw new Error(
      `[package-next-local] Unsupported target ${JSON.stringify(target)}. Expected one of: ${Object.keys(TARGET_TO_BUILDER_ARGS).join(', ')}`
    )
  }

  for (const key of REQUIRED_CLOUD_ENDPOINT_ENV_KEYS) {
    if (!env[key]?.trim()) {
      throw new Error(
        `[package-next-local] Cloud Next packaging requires explicit ${key} (never inferred from defaults or .env files)`
      )
    }
  }

  const pkg = JSON.parse(fsImpl.readFileSync(path.join(electronDir, 'package.json'), 'utf8'))
  const baseVersion =
    typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : ''
  if (!baseVersion) {
    throw new Error('[package-next-local] apps/electron/package.json must contain a version')
  }

  const isTestIdentity = parsed.testIdentity
  let existingCliBuild = null
  if (parsed.skipCli) {
    const cliBuildPath = path.join(electronDir, 'resources', 'cli', 'lody-desktop-build.json')
    if (fsImpl.existsSync(cliBuildPath)) {
      try {
        const candidate = JSON.parse(fsImpl.readFileSync(cliBuildPath, 'utf8'))
        const expectedChannel = isTestIdentity ? NEXT_TEST_CHANNEL : 'nightly'
        if (candidate?.channel === expectedChannel) {
          existingCliBuild = candidate
        }
      } catch {
        // Ignore unreadable existing provenance; validation below handles mismatches.
      }
    }
  }
  const buildNumber = isTestIdentity
    ? env.LODY_NEXT_TEST_BUILD_NUMBER?.trim() || existingCliBuild?.buildNumber || '1'
    : env.LODY_NIGHTLY_BUILD_NUMBER?.trim() || existingCliBuild?.buildNumber || '1'
  const sourceSha =
    env.LODY_SOURCE_SHA?.trim() ||
    existingCliBuild?.sourceSha ||
    gitHeadSha ||
    readGitHeadSha(repoRoot)
  const builtAt = env.LODY_BUILD_TIMESTAMP?.trim() || existingCliBuild?.builtAt || now.toISOString()
  const runId = env.LODY_BUILD_RUN_ID?.trim() || existingCliBuild?.runId || '1'
  const nightlyVersion =
    env.LODY_NIGHTLY_VERSION?.trim() || `${nightlyVersionBase(baseVersion)}-nightly.${buildNumber}`
  const nextTestVersion =
    env.LODY_NEXT_TEST_VERSION?.trim() ||
    `${nightlyVersionBase(baseVersion)}-${NEXT_TEST_CHANNEL}.${buildNumber}`
  const siteOrigin = env.VITE_SITE_URL.trim().replace(/\/+$/u, '')
  const stageRoot =
    parsed.stageDir ??
    path.join(
      electronDir,
      '.cache',
      isTestIdentity ? 'next-test-local-package-stage' : 'next-local-package-stage',
      target
    )
  const rustCliStageDir = env.LODY_RUST_CLI_STAGE_DIR?.trim()
    ? path.resolve(env.LODY_RUST_CLI_STAGE_DIR.trim())
    : path.join(stageRoot, 'rust-cli')
  const appServerStageDir = env.LODY_APP_SERVER_STAGE_DIR?.trim()
    ? path.resolve(env.LODY_APP_SERVER_STAGE_DIR.trim())
    : path.join(stageRoot, 'app-server')

  const nextEnv = {
    ...env,
    VITE_LODY_PLATFORM: 'cloud',
    LODY_PLATFORM: 'cloud',
    LODY_ENV: 'production',
    VITE_LODY_ENV: 'production',
    LODY_RELEASE_CHANNEL: isTestIdentity ? NEXT_TEST_CHANNEL : 'nightly',
    ...(isTestIdentity
      ? {
          LODY_LOCAL_TEST_BUILD: '1',
          LODY_NEXT_TEST_VERSION: nextTestVersion,
          LODY_NEXT_TEST_BUILD_NUMBER: buildNumber
        }
      : {
          LODY_NIGHTLY_VERSION: nightlyVersion,
          LODY_NIGHTLY_BUILD_NUMBER: buildNumber,
          VITE_ELECTRON_UPDATE_CHANNEL: env.VITE_ELECTRON_UPDATE_CHANNEL?.trim() || 'nightly',
          VITE_ELECTRON_UPDATE_URL:
            env.VITE_ELECTRON_UPDATE_URL?.trim() || `${siteOrigin}/production/nightly`
        }),
    LODY_SOURCE_SHA: sourceSha,
    LODY_BUILD_TIMESTAMP: builtAt,
    LODY_BUILD_RUN_ID: runId,
    LODY_LORO_STREAMS_WS_ENABLED: env.LODY_LORO_STREAMS_WS_ENABLED ?? '1',
    LODY_NEXT_PACKAGE: '1',
    LODY_REQUIRE_CANONICAL_WASM: '1',
    LODY_RELEASE_WASM: env.LODY_RELEASE_WASM ?? '1',
    LODY_REQUIRE_RUST_CLI: '1',
    LODY_RUST_CLI_STAGE_DIR: rustCliStageDir,
    LODY_APP_SERVER_STAGE_DIR: appServerStageDir,
    CSC_IDENTITY_AUTO_DISCOVERY: env.CSC_IDENTITY_AUTO_DISCOVERY ?? 'false'
  }
  if (isTestIdentity) {
    delete nextEnv.VITE_ELECTRON_UPDATE_URL
    delete nextEnv.VITE_ELECTRON_UPDATE_CHANNEL
    delete nextEnv.LODY_NIGHTLY_VERSION
    delete nextEnv.LODY_NIGHTLY_BUILD_NUMBER
    delete nextEnv.SPARKLE_APPCAST_URL
    delete nextEnv.SPARKLE_ED_PUBLIC_KEY
  }

  // Validate the resolved profile before starting expensive Rust/Electron builds.
  const profile = isTestIdentity
    ? resolveNextTestBuildProfile(nextEnv, baseVersion)
    : resolveNightlyBuildProfile(nextEnv)
  const extraArgs = parsed.builderArgs.length > 0 ? [...parsed.builderArgs] : ['--dir']
  const packageArgs = ['--production', ...targetBuilderArgs, '--publish', 'never', ...extraArgs]

  return {
    testIdentity: isTestIdentity,
    target,
    packageArgs,
    profile,
    stageRoot,
    rustCliStageDir,
    appServerStageDir,
    skipRust: parsed.skipRust,
    skipCli: parsed.skipCli,
    builderArgs: extraArgs,
    env: nextEnv
  }
}

function resolveLocalPnpmRunner(env = process.env) {
  const npmExecPath = env.npm_execpath
  if (npmExecPath) {
    return resolvePnpmRunner({ npmExecPath })
  }
  const probe = spawnSync('pnpm', ['--version'], { encoding: 'utf8', env })
  if (!probe.error && probe.status === 0) {
    return { command: 'pnpm', args: [], shell: false }
  }
  return resolvePnpmRunner({ npmExecPath })
}

function runStep(label, command, args, { cwd, env, shell = false }) {
  console.log(`\n[package-next-local] ${label}`)
  const result = spawnSync(command, args, { cwd, env, shell, stdio: 'inherit' })
  if (result.error) {
    throw new Error(`[package-next-local] ${label} failed to spawn: ${result.error.message}`)
  }
  if (result.signal) {
    throw new Error(`[package-next-local] ${label} terminated by ${result.signal}`)
  }
  if (result.status !== 0) {
    throw new Error(`[package-next-local] ${label} exited with code ${String(result.status)}`)
  }
}

export function runLocalNextPackaging(argv = process.argv.slice(2)) {
  const plan = createLocalNextPackagingPlan({ argv })
  const pnpm = resolveLocalPnpmRunner(plan.env)

  if (!plan.skipRust) {
    runStep(
      'Building embedded JS assets for Rust binaries',
      pnpm.command,
      [...pnpm.args, '--dir', 'apps/cli', 'run', 'build:rust-assets'],
      { cwd: defaultRepoRoot, env: plan.env, shell: pnpm.shell }
    )

    runStep(
      `Building and staging Rust lody CLI (${plan.target})`,
      process.execPath,
      [
        path.join(defaultElectronDir, 'scripts', 'rust-cli-packaging.mjs'),
        'build-stage',
        '--target',
        plan.target,
        '--stage-dir',
        plan.rustCliStageDir
      ],
      { cwd: defaultRepoRoot, env: plan.env }
    )

    runStep(
      `Building and staging Rust lody-app-server (${plan.target}, ${plan.profile.version})`,
      process.execPath,
      [
        path.join(defaultElectronDir, 'scripts', 'app-server-packaging.mjs'),
        'build-stage',
        '--target',
        plan.target,
        '--stage-dir',
        plan.appServerStageDir,
        '--version',
        plan.profile.version
      ],
      { cwd: defaultRepoRoot, env: plan.env }
    )
  }

  if (!plan.skipCli) {
    runStep(
      'Building and syncing embedded CLI',
      pnpm.command,
      [...pnpm.args, '--dir', 'apps/electron', 'run', 'build:cli'],
      { cwd: defaultRepoRoot, env: plan.env, shell: pnpm.shell }
    )

    runStep(
      'Syncing embedded CLI resources',
      pnpm.command,
      [...pnpm.args, '--dir', 'apps/electron', 'run', 'sync:cli'],
      { cwd: defaultRepoRoot, env: plan.env, shell: pnpm.shell }
    )
  }

  runStep(
    'Building Electron app with required release lody-next-wasm',
    pnpm.command,
    [...pnpm.args, '--dir', 'apps/electron', 'run', 'build:app'],
    { cwd: defaultRepoRoot, env: plan.env, shell: pnpm.shell }
  )

  runStep(
    `Packaging Lody Next (package -- ${plan.packageArgs.join(' ')})`,
    pnpm.command,
    [...pnpm.args, '--dir', 'apps/electron', 'run', 'package', '--', ...plan.packageArgs],
    { cwd: defaultRepoRoot, env: plan.env, shell: pnpm.shell }
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runLocalNextPackaging()
}
