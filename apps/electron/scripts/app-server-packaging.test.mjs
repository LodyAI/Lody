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
  assertPackagedAppServerBinary,
  buildAndStageAppServerForMatrix,
  isAppServerPackaged,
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
    const env = { LODY_APP_SERVER_STAGE_DIR: stageDir }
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
      version: NIGHTLY_PROFILE.version,
      destDir,
      env
    })
    assert.equal(staged.staged, true)
    assert.equal(staged.sourcePath, arm)
    assert.equal(staged.destPath, path.join(destDir, 'lody-app-server'))
    assert.equal(readFileSync(staged.destPath, 'utf8'), 'arm')
    assert.equal(statSync(staged.destPath).mode & 0o777, 0o755)
    assert.equal(
      readFileSync(path.join(destDir, 'lody-app-server.version'), 'utf8').trim(),
      NIGHTLY_PROFILE.version
    )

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
      assert.equal(
        existsSync(path.join(destDir, 'lody-app-server.version')),
        false,
        profile.channel
      )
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
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

void test('a Nightly whose lody-app-server is missing fails loudly in both beforePack staging and afterPack verification', () => {
  const root = makeTempDir('lody-app-server-missing-')
  try {
    const stageDir = path.join(root, 'stage')
    const destDir = path.join(root, 'resources-cli')
    mkdirSync(stageDir, { recursive: true })
    mkdirSync(destDir, { recursive: true })
    // CI sets the stage directory for every target; a failed build leaves it empty.
    const env = { LODY_APP_SERVER_STAGE_DIR: stageDir }
    assert.throws(
      () =>
        stageAppServerBinaryForTarget({
          platform: 'linux',
          arch: 'x64',
          channel: 'nightly',
          destDir,
          env,
          repoRoot: root
        }),
      /\[app-server\] Missing required lody-app-server binary \(lody-app-server\) for nightly linux-x64/
    )
    assert.throws(
      () =>
        stageAppServerBinaryForTarget({
          platform: 'darwin',
          arch: 'arm64',
          channel: 'nightly',
          destDir,
          env,
          repoRoot: root
        }),
      /\[app-server\] Missing required lody-app-server binary \(lody-app-server\) for nightly darwin-arm64/
    )
    assert.equal(existsSync(path.join(destDir, 'lody-app-server')), false)

    // Packages that never carry it (Stable, Staging, Local, Windows) are unaffected and do not fail.
    for (const [channel, platform] of [
      ['stable', 'linux'],
      ['staging', 'darwin'],
      ['local', 'darwin'],
      ['nightly', 'win32']
    ]) {
      const other = stageAppServerBinaryForTarget({
        platform,
        arch: 'x64',
        channel,
        destDir,
        env,
        repoRoot: root
      })
      assert.equal(other.staged, false, `${channel}/${platform}`)
      assert.equal(other.missing ?? false, false, `${channel}/${platform}`)
    }

    // afterPack fails loudly when Nightly macOS/Linux is missing lody-app-server.
    const resourcesDir = path.join(root, 'Resources')
    const packedCliDir = path.join(resourcesDir, 'app.asar.unpacked', 'resources', 'cli')
    mkdirSync(packedCliDir, { recursive: true })
    assert.throws(
      () =>
        assertPackagedAppServerBinary({
          packedCliDir,
          resourcesDir,
          platform: 'linux',
          arch: 'x64',
          channel: 'nightly'
        }),
      /\[app-server\] missing packaged lody-app-server binary at expected asarUnpack path/
    )
    // Windows Nightly does not ship lody-app-server and remains unaffected.
    const winCheck = assertPackagedAppServerBinary({
      packedCliDir,
      resourcesDir,
      platform: 'win32',
      arch: 'x64',
      channel: 'nightly'
    })
    assert.equal(winCheck.present, false)
    assert.equal(winCheck.shipped, false)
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
    const common = { packedCliDir, resourcesDir, platform: 'linux', arch: 'x64' }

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
      env: { LODY_REQUIRE_RUST_CLI: '1' },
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
  const spawn = (command, args = [], options = {}) => {
    invoked.push([command, args, options])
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

void test('the build stages a stripped connected+embedded-js+desktop-next lody-app-server with version, enforces glibc floor, and skips Windows', () => {
  const repo = makeTempDir('lody-app-server-build-')
  try {
    const stageDir = path.join(repo, 'stage')
    const { spawn, invoked } = fakeToolchain(repo)

    const mac = buildAndStageAppServerForMatrix({
      target: 'mac-arm64',
      stageDir,
      version: '0.113.1-nightly.10',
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
      env: { LODY_NIGHTLY_VERSION: '0.113.1-nightly.11' },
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
    assert.deepEqual(
      cargoBuilds.map(([, , options]) => options?.env?.LODY_APP_SERVER_VERSION),
      ['0.113.1-nightly.10', '0.113.1-nightly.11']
    )
    for (const [, args] of cargoBuilds) {
      assert.deepEqual(args.slice(args.indexOf('-p'), args.indexOf('-p') + 2), [
        '-p',
        'lody-app-server'
      ])
      assert.equal(args[args.indexOf('--features') + 1], 'connected,embedded-js,desktop-next')
      assert.ok(args.includes('--release') && args.includes('--locked'))
    }
    // macOS and Linux each use their native symbol stripper.
    assert.deepEqual(
      invoked.filter(([command]) => command === 'strip').map(([, args]) => args.slice(0, -1)),
      [['-x'], ['--strip-all']]
    )

    const floorStageDir = path.join(repo, 'floor-stage')
    assert.throws(
      () =>
        buildAndStageAppServerForMatrix({
          target: 'linux',
          stageDir: floorStageDir,
          repoRoot: repo,
          env: {},
          spawn: fakeToolchain(repo, { glibc: '2.35' }).spawn
        }),
      /requires GLIBC_2\.35, above the Linux floor GLIBC_2\.28/
    )
    assert.equal(existsSync(path.join(floorStageDir, 'linux-x64', 'lody-app-server')), false)

    const win = fakeToolchain(repo)
    assert.deepEqual(
      buildAndStageAppServerForMatrix({
        target: 'win',
        stageDir,
        repoRoot: repo,
        env: {},
        spawn: win.spawn
      }),
      []
    )
    assert.deepEqual(win.invoked, [])
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

void test('when streams-pilot stage.py exists, build stages via deterministic target overlay for Cargo cache reuse and supports clean/opt-out modes', () => {
  const repo = makeTempDir('lody-app-server-pilot-')
  const reusableOutDir = path.join(repo, 'apps', 'cli-rs', 'target', 'streams-pilot-stage', 'cli')
  const reusableWorkspace = path.join(reusableOutDir, 'apps', 'cli-rs')
  mkdirSync(reusableWorkspace, { recursive: true })
  const pilotRoot = makeTempDir('lody-pilot-staged-')
  const cleanWorkspace = path.join(pilotRoot, 'apps', 'cli-rs')
  mkdirSync(cleanWorkspace, { recursive: true })
  try {
    const stageScript = path.join(repo, 'scripts', 'streams-pilot', 'rust', 'stage.py')
    mkdirSync(path.dirname(stageScript), { recursive: true })
    writeFileSync(stageScript, '# synthetic stage script\n', 'utf8')

    // Default mode stages into deterministic `<targetDir>/streams-pilot-stage/cli` and keeps it for incremental rebuilds.
    const stageDir = path.join(repo, 'stage')
    const base = fakeToolchain(repo)
    const spawn = (command, args = [], options = {}) => {
      if (command === 'python3') {
        base.invoked.push([command, args, options])
        return { status: 0, stdout: `${reusableWorkspace}\n`, stderr: '' }
      }
      return base.spawn(command, args, options)
    }

    const staged = buildAndStageAppServerForMatrix({
      target: 'mac-arm64',
      stageDir,
      version: '0.113.1-nightly.12',
      repoRoot: repo,
      env: {},
      spawn
    })
    assert.equal(staged.length, 1)
    assert.equal(
      existsSync(reusableOutDir),
      true,
      'deterministic streams-pilot stage dir inside target/ must be preserved for Cargo cache reuse'
    )

    const pythonCall = base.invoked.find(([command]) => command === 'python3')
    assert.deepEqual(pythonCall?.slice(0, 2), [
      'python3',
      [stageScript, 'cli', '--out', reusableOutDir]
    ])

    const cargoBuild = base.invoked.find(
      ([command, args]) => command === 'cargo' && args[0] === 'build'
    )
    assert.ok(cargoBuild)
    const [, cargoArgs, cargoOpts] = cargoBuild
    assert.equal(
      cargoArgs[cargoArgs.indexOf('--manifest-path') + 1],
      path.join(reusableWorkspace, 'Cargo.toml')
    )
    assert.equal(cargoArgs.includes('--locked'), false)
    assert.equal(cargoOpts.env.CARGO_TARGET_DIR, path.join(repo, 'apps', 'cli-rs', 'target'))

    // LODY_STREAMS_PILOT_CLEAN=1 stages into a throwaway temp dir and cleans it up.
    const cleanBase = fakeToolchain(repo)
    const cleanSpawn = (command, args = [], options = {}) => {
      if (command === 'python3') {
        cleanBase.invoked.push([command, args, options])
        return { status: 0, stdout: `${cleanWorkspace}\n`, stderr: '' }
      }
      return cleanBase.spawn(command, args, options)
    }
    buildAndStageAppServerForMatrix({
      target: 'mac-arm64',
      stageDir: path.join(repo, 'stage-clean'),
      version: '0.113.1-nightly.12',
      repoRoot: repo,
      env: { LODY_STREAMS_PILOT_CLEAN: '1' },
      spawn: cleanSpawn
    })
    const cleanPythonCall = cleanBase.invoked.find(([command]) => command === 'python3')
    assert.deepEqual(cleanPythonCall?.slice(0, 2), ['python3', [stageScript, 'cli']])
    assert.equal(
      existsSync(pilotRoot),
      false,
      'throwaway streams-pilot temp dir must be cleaned up when LODY_STREAMS_PILOT_CLEAN=1'
    )

    // LODY_STREAMS_PILOT=0 opts out and builds directly from the repository manifest with --locked.
    const direct = fakeToolchain(repo)
    buildAndStageAppServerForMatrix({
      target: 'mac-arm64',
      stageDir: path.join(repo, 'stage-direct'),
      repoRoot: repo,
      env: { LODY_STREAMS_PILOT: '0' },
      spawn: direct.spawn
    })
    assert.equal(
      direct.invoked.some(([command]) => command === 'python3'),
      false
    )
    const directCargo = direct.invoked.find(
      ([command, args]) => command === 'cargo' && args[0] === 'build'
    )
    assert.equal(directCargo[1].includes('--locked'), true)
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(pilotRoot, { recursive: true, force: true })
  }
})
