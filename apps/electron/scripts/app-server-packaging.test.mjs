import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  appServerMissingNotice,
  assertPackagedAppServerBinary,
  buildAndStageAppServerForMatrix,
  finalizeAppServerStage,
  isAppServerPackaged,
  isAppServerPackagingRequired,
  resolveBuilderReleaseChannel,
  stageAppServerBinaryForTarget
} from './app-server-packaging.mjs'
import {
  prepareAndVerifyPackagedAppServer,
  prepareAndVerifyPackagedRustCli
} from './eb-after-pack.mjs'
import { defaultInheritEntitlementsPath } from './rust-cli-packaging.mjs'
import { createElectronBuilderConfig } from '../update-changelog.mjs'

const electronRoot = fileURLToPath(new URL('..', import.meta.url))
const repoRoot = path.resolve(electronRoot, '..', '..')

function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

function writeBinaryFile(filePath, content = 'synthetic-app-server', mode = 0o755) {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
  chmodSync(filePath, mode)
  return filePath
}

/** The electron-builder configuration the cloud packager generates for one release profile. */
function builderConfigFor(releaseProfile) {
  return createElectronBuilderConfig({
    baseConfigPath: path.join(electronRoot, 'electron-builder.cloud.yml'),
    repoRoot,
    version: releaseProfile.version,
    includeReleaseInfo: false,
    updateBaseUrl: 'https://updates.example.test',
    updateChannel: releaseProfile.channel === 'nightly' ? 'nightly' : 'latest',
    releaseProfile
  })
}

const NIGHTLY_PROFILE = {
  channel: 'nightly',
  version: '1.2.3-nightly.4',
  buildNumber: '4',
  nativeVersion: '1.0.4',
  sourceSha: 'a'.repeat(40),
  builtAt: '2026-12-21T00:00:00.000Z',
  runId: '1'
}

void test('only Nightly/Canary builds on macOS and Linux package lody-app-server', () => {
  const nightly = resolveBuilderReleaseChannel(builderConfigFor(NIGHTLY_PROFILE))
  const stable = resolveBuilderReleaseChannel(
    builderConfigFor({ channel: 'stable', version: '1.2.3' })
  )
  const staging = resolveBuilderReleaseChannel(
    builderConfigFor({ channel: 'staging', version: '1.2.3-next.1' })
  )
  assert.deepEqual([nightly, stable, staging], ['nightly', 'stable', 'stable'])
  // A Nightly build whose builder configuration lost its profile must not ship without the binary.
  assert.throws(
    () =>
      resolveBuilderReleaseChannel(builderConfigFor({ channel: 'stable', version: '1.2.3' }), {
        LODY_RELEASE_CHANNEL: 'nightly'
      }),
    /LODY_RELEASE_CHANNEL=nightly but electron-builder is configured for stable/
  )
  assert.equal(
    resolveBuilderReleaseChannel(builderConfigFor(NIGHTLY_PROFILE), {
      LODY_RELEASE_CHANNEL: 'nightly'
    }),
    'nightly'
  )

  for (const platform of ['darwin', 'linux']) {
    assert.equal(isAppServerPackaged({ channel: nightly, platform }), true, `nightly ${platform}`)
    assert.equal(isAppServerPackaged({ channel: 'canary', platform }), true, `canary ${platform}`)
    for (const channel of [stable, staging, 'local']) {
      assert.equal(isAppServerPackaged({ channel, platform }), false, `${channel} ${platform}`)
    }
  }
  assert.equal(isAppServerPackaged({ channel: 'nightly', platform: 'win32' }), false)
  assert.equal(isAppServerPackaged({ channel: 'nightly', platform: 'mas' }), true)
})

void test('staging puts lody-app-server beside lody for Nightly and never for Stable or Next', () => {
  const root = makeTempDir('lody-app-server-stage-')
  try {
    const stageDir = path.join(root, 'stage')
    const destDir = path.join(root, 'resources-cli')
    const env = { LODY_APP_SERVER_STAGE_DIR: stageDir, LODY_REQUIRE_APP_SERVER: '1' }
    const arm = writeBinaryFile(
      path.join(stageDir, 'darwin-arm64', 'lody-app-server'),
      'arm',
      0o644
    )
    writeBinaryFile(path.join(stageDir, 'linux-x64', 'lody-app-server'), 'linux')
    mkdirSync(destDir, { recursive: true })

    const nightly = resolveBuilderReleaseChannel(builderConfigFor(NIGHTLY_PROFILE))
    const staged = stageAppServerBinaryForTarget({
      platform: 'darwin',
      arch: 'arm64',
      channel: nightly,
      destDir,
      env
    })
    assert.equal(staged.staged, true)
    assert.equal(staged.sourcePath, arm)
    assert.equal(staged.destPath, path.join(destDir, 'lody-app-server'))
    assert.equal(readFileSync(staged.destPath, 'utf8'), 'arm')
    assert.equal(statSync(staged.destPath).mode & 0o777, 0o755)

    // A Stable/Next package after a Nightly one must not inherit the staged binary, even
    // though the stage directory still holds one for the same target.
    for (const profile of [
      { channel: 'stable', version: '1.2.3' },
      { channel: 'staging', version: '1.2.3-next.1' }
    ]) {
      const result = stageAppServerBinaryForTarget({
        platform: 'darwin',
        arch: 'arm64',
        channel: resolveBuilderReleaseChannel(builderConfigFor(profile)),
        destDir,
        env
      })
      assert.equal(result.staged, false, profile.channel)
      assert.equal(existsSync(path.join(destDir, 'lody-app-server')), false, profile.channel)
    }

    // Windows has no app-server binary even on Nightly.
    const windows = stageAppServerBinaryForTarget({
      platform: 'win32',
      arch: 'x64',
      channel: 'nightly',
      destDir,
      env
    })
    assert.equal(windows.staged, false)
    assert.equal(existsSync(path.join(destDir, 'lody-app-server.exe')), false)

    // A Nightly package that should carry the binary fails instead of shipping without it.
    assert.throws(
      () =>
        stageAppServerBinaryForTarget({
          platform: 'linux',
          arch: 'arm64',
          channel: 'nightly',
          destDir,
          env
        }),
      /Missing lody-app-server binary \(lody-app-server\) for linux-arm64/
    )
    assert.equal(
      stageAppServerBinaryForTarget({
        platform: 'linux',
        arch: 'arm64',
        channel: 'nightly',
        destDir,
        env: {},
        repoRoot: root
      }).staged,
      false
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

void test('a Nightly whose lody-app-server did not build still packages, without the binary, and says so', () => {
  const root = makeTempDir('lody-app-server-missing-')
  try {
    const stageDir = path.join(root, 'stage')
    const destDir = path.join(root, 'resources-cli')
    mkdirSync(stageDir, { recursive: true })
    mkdirSync(destDir, { recursive: true })
    // CI sets the stage directory for every target; a failed build leaves it empty.
    const env = { LODY_APP_SERVER_STAGE_DIR: stageDir }
    assert.equal(isAppServerPackagingRequired(env), false)
    assert.equal(isAppServerPackagingRequired({ ...env, LODY_REQUIRE_APP_SERVER: '1' }), true)

    const result = stageAppServerBinaryForTarget({
      platform: 'linux',
      arch: 'x64',
      channel: 'nightly',
      destDir,
      env,
      repoRoot: root
    })
    assert.equal(result.staged, false)
    assert.equal(result.missing, true)
    assert.equal(existsSync(path.join(destDir, 'lody-app-server')), false)

    // Packages that never carry it are not reported as missing it.
    for (const channel of ['stable', 'staging']) {
      const other = stageAppServerBinaryForTarget({
        platform: 'linux',
        arch: 'x64',
        channel,
        destDir,
        env,
        repoRoot: root
      })
      assert.equal(other.missing ?? false, false, channel)
    }

    // afterPack accepts the absence where the build was not required to produce it.
    const resourcesDir = path.join(root, 'Resources')
    const packedCliDir = path.join(resourcesDir, 'app.asar.unpacked', 'resources', 'cli')
    mkdirSync(packedCliDir, { recursive: true })
    const check = assertPackagedAppServerBinary({
      packedCliDir,
      resourcesDir,
      platform: 'linux',
      arch: 'x64',
      channel: 'nightly',
      required: false
    })
    assert.equal(check.present, false)
    assert.equal(check.shipped, true)

    // The omission is visible in the CI run, not just in a log line.
    const notice = appServerMissingNotice({
      platform: 'linux',
      arch: 'x64',
      env: { GITHUB_ACTIONS: 'true' }
    })
    assert.match(notice, /^::warning title=lody-app-server missing::.*linux-x64/u)
    assert.doesNotMatch(
      appServerMissingNotice({ platform: 'linux', arch: 'x64', env: {} }),
      /^::warning/u
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

void test('only a binary from a successful build stays staged; any other outcome clears the stage and warns', () => {
  const root = makeTempDir('lody-app-server-finalize-')
  try {
    const stageDir = path.join(root, 'stage')
    const binary = path.join(stageDir, 'linux-x64', 'lody-app-server')
    const done = { toolchain: 'success', fetch: 'success', build: 'success' }

    // A finished build keeps its binary and says nothing.
    writeBinaryFile(binary)
    const kept = finalizeAppServerStage({ stageDir, target: 'linux', outcomes: done })
    assert.equal(kept.staged, true)
    assert.equal(kept.notice, null)
    assert.equal(existsSync(binary), true)

    // A build that failed, timed out or was cancelled can leave a partial file behind. Packaging
    // it would fail afterPack and block the whole platform's release, so it is cleared instead.
    for (const build of ['failure', 'cancelled', 'skipped']) {
      writeBinaryFile(binary, 'partial')
      const result = finalizeAppServerStage({
        stageDir,
        target: 'linux',
        outcomes: { ...done, build }
      })
      assert.equal(result.staged, false, build)
      assert.equal(existsSync(stageDir), false, build)
      assert.match(
        result.notice,
        new RegExp(`^::warning title=lody-app-server not built::linux .*build: ${build}\\)`, 'u')
      )
      // Packaging then proceeds without it, rather than picking the partial file up.
      assert.equal(
        stageAppServerBinaryForTarget({
          platform: 'linux',
          arch: 'x64',
          channel: 'nightly',
          destDir: path.join(root, 'resources-cli'),
          env: { LODY_APP_SERVER_STAGE_DIR: stageDir },
          repoRoot: root
        }).missing,
        true,
        build
      )
    }

    // A successful build must still have produced a non-empty binary.
    writeBinaryFile(binary, '')
    assert.equal(
      finalizeAppServerStage({ stageDir, target: 'linux', outcomes: done }).staged,
      false
    )

    // An earlier step failed and nothing was staged at all: no stage directory is not an error.
    const early = finalizeAppServerStage({
      stageDir,
      target: 'mac-arm64',
      outcomes: { toolchain: 'success', fetch: 'failure', build: 'skipped' }
    })
    assert.equal(early.staged, false)
    assert.match(early.notice, /mac-arm64 ships without lody-app-server.*fetch: failure/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

void test('the packaged check rejects a lody-app-server in a build that must not carry one', () => {
  const root = makeTempDir('lody-app-server-assert-')
  try {
    const resourcesDir = path.join(root, 'Resources')
    const packedCliDir = path.join(resourcesDir, 'app.asar.unpacked', 'resources', 'cli')
    const packed = writeBinaryFile(path.join(packedCliDir, 'lody-app-server'))
    const common = { packedCliDir, resourcesDir, platform: 'linux', arch: 'x64', required: true }

    assert.throws(
      () => assertPackagedAppServerBinary({ ...common, channel: 'stable' }),
      /unexpected lody-app-server in a stable linux build/
    )
    assert.equal(assertPackagedAppServerBinary({ ...common, channel: 'nightly' }).present, true)

    rmSync(packed)
    assert.deepEqual(
      {
        ...assertPackagedAppServerBinary({ ...common, channel: 'stable' }),
        binaryPath: undefined
      },
      { present: false, shipped: false, binaryPath: undefined }
    )
    assert.throws(
      () => assertPackagedAppServerBinary({ ...common, channel: 'nightly' }),
      /missing packaged lody-app-server at expected asarUnpack path/
    )

    writeBinaryFile(path.join(resourcesDir, 'resources', 'cli', 'lody-app-server'))
    assert.throws(
      () => assertPackagedAppServerBinary({ ...common, channel: 'nightly' }),
      /split lody-app-server binary outside app\.asar\.unpacked/
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

void test('macOS signs lody-app-server exactly like the bundled lody', () => {
  const root = makeTempDir('lody-app-server-sign-')
  try {
    const packedCliDir = path.join(root, 'Resources', 'app.asar.unpacked', 'resources', 'cli')
    const lody = writeBinaryFile(path.join(packedCliDir, 'lody'))
    const appServer = writeBinaryFile(path.join(packedCliDir, 'lody-app-server'))
    const calls = []
    const spawn = (command, args) => {
      calls.push([command, args])
      return { status: 0, stdout: 'flags=0x10000(runtime)', stderr: '' }
    }
    const shared = {
      packedCliDir,
      resourcesDir: path.join(root, 'Resources'),
      platform: 'darwin',
      archName: 'arm64',
      hostPlatform: 'darwin',
      hasSigningCredentials: false,
      env: { LODY_REQUIRE_RUST_CLI: '1', LODY_REQUIRE_APP_SERVER: '1' },
      spawn
    }
    prepareAndVerifyPackagedRustCli(shared)
    const lodyCalls = calls.splice(0).filter(([command]) => command === 'codesign')
    prepareAndVerifyPackagedAppServer({ ...shared, channel: 'nightly' })
    const appServerCalls = calls.splice(0).filter(([command]) => command === 'codesign')

    const normalize = (list, binary) =>
      list.map(([command, args]) => [
        command,
        args.map((arg) => (arg === binary ? '<binary>' : arg))
      ])
    assert.deepEqual(normalize(appServerCalls, appServer), normalize(lodyCalls, lody))
    const [signCommand, signArgs] = appServerCalls[0]
    assert.equal(signCommand, 'codesign')
    assert.deepEqual(signArgs.slice(0, 4), ['--force', '--options', 'runtime', '--entitlements'])
    assert.equal(signArgs[4], defaultInheritEntitlementsPath)

    // Nothing is signed for a build that must not carry the binary.
    prepareAndVerifyPackagedAppServer({ ...shared, channel: 'stable', packedCliDir: root })
    assert.deepEqual(calls, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/** A toolchain stand-in: cargo writes a binary with symbols, strip shrinks it. */
function fakeToolchain(repo, { glibc = '2.17' } = {}) {
  const invoked = []
  const spawn = (command, args = []) => {
    invoked.push([command, args])
    if (command === 'rustup' && args[0] === 'target') {
      return {
        status: 0,
        stdout: 'aarch64-apple-darwin\nx86_64-unknown-linux-gnu\naarch64-unknown-linux-gnu\n'
      }
    }
    if (command === 'cargo' && (args[0] === 'build' || args[0] === 'zigbuild')) {
      const triple = args[args.indexOf('--target') + 1].replace(/\.2\.28$/, '')
      writeBinaryFile(
        path.join(repo, 'apps', 'cli-rs', 'target', triple, 'release', 'lody-app-server'),
        'binary-with-symbols'
      )
      return { status: 0 }
    }
    if (command === 'readelf') {
      return { status: 0, stdout: `Name: GLIBC_${glibc}\nName: GLIBCXX_3.4.20\n` }
    }
    if (command === 'strip') {
      writeFileSync(args.at(-1), 'stripped')
      return { status: 0 }
    }
    return { status: 0, stdout: '' }
  }
  return { spawn, invoked }
}

void test('the build stages a stripped connected lody-app-server per target', () => {
  const repo = makeTempDir('lody-app-server-build-')
  try {
    const stageDir = path.join(repo, 'stage')
    const { spawn, invoked } = fakeToolchain(repo)

    const mac = buildAndStageAppServerForMatrix({
      target: 'mac-arm64',
      stageDir,
      repoRoot: repo,
      env: {},
      spawn
    })
    assert.equal(mac.length, 1)
    assert.equal(
      readFileSync(path.join(stageDir, 'darwin-arm64', 'lody-app-server'), 'utf8'),
      'stripped'
    )
    assert.equal(
      statSync(path.join(stageDir, 'darwin-arm64', 'lody-app-server')).mode & 0o777,
      0o755
    )

    const linux = buildAndStageAppServerForMatrix({
      target: 'linux-arm64',
      stageDir,
      repoRoot: repo,
      env: {},
      spawn
    })
    assert.equal(linux.length, 1)
    assert.equal(
      readFileSync(path.join(stageDir, 'linux-arm64', 'lody-app-server'), 'utf8'),
      'stripped'
    )

    const cargoBuilds = invoked.filter(
      ([command, args]) => command === 'cargo' && ['build', 'zigbuild'].includes(args[0])
    )
    assert.deepEqual(
      cargoBuilds.map(([, args]) => args[0]),
      ['build', 'zigbuild']
    )
    for (const [, args] of cargoBuilds) {
      assert.deepEqual(args.slice(args.indexOf('-p'), args.indexOf('-p') + 2), [
        '-p',
        'lody-app-server'
      ])
      assert.equal(args[args.indexOf('--features') + 1], 'connected')
      assert.ok(args.includes('--release') && args.includes('--locked'))
    }
    // macOS and Linux each use their native symbol stripper.
    assert.deepEqual(
      invoked.filter(([command]) => command === 'strip').map(([, args]) => args.slice(0, -1)),
      [['-x'], ['--strip-all']]
    )
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

void test('the build refuses a Linux binary above the glibc floor and skips Windows', () => {
  const repo = makeTempDir('lody-app-server-floor-')
  try {
    const stageDir = path.join(repo, 'stage')
    assert.throws(
      () =>
        buildAndStageAppServerForMatrix({
          target: 'linux',
          stageDir,
          repoRoot: repo,
          env: {},
          spawn: fakeToolchain(repo, { glibc: '2.35' }).spawn
        }),
      /requires GLIBC_2\.35, above the Linux floor GLIBC_2\.28/
    )
    assert.equal(existsSync(path.join(stageDir, 'linux-x64', 'lody-app-server')), false)

    const { spawn, invoked } = fakeToolchain(repo)
    assert.deepEqual(
      buildAndStageAppServerForMatrix({ target: 'win', stageDir, repoRoot: repo, env: {}, spawn }),
      []
    )
    assert.deepEqual(invoked, [])
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
