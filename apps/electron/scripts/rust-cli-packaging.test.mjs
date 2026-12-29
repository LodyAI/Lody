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

import { prepareAndVerifyPackagedRustCli } from './eb-after-pack.mjs'
import {
  assertPackagedRustBinary,
  buildAndStageRustBinaryForMatrix,
  parseBuildStageCliArgs,
  resolveRustBinarySource
} from './rust-binary-packaging-core.mjs'
import {
  assertLinuxGlibcFloor,
  assertPackagedRustCliBinary,
  defaultInheritEntitlementsPath,
  resolveRustBuildTargets,
  signMacPackagedRustCliBinary,
  stageRustCliBinaryForTarget
} from './rust-cli-packaging.mjs'
import { syncCliDist } from './sync-cli-dist.mjs'

function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

function writeBinaryFile(filePath, content = 'synthetic-rust-cli-binary', mode = 0o644) {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
  if (process.platform !== 'win32') {
    chmodSync(filePath, mode)
  }
  return filePath
}

void test('resolveRustBuildTargets maps all CI Electron matrix targets and fails closed on unknown ones', () => {
  assert.deepEqual(resolveRustBuildTargets({ target: 'mac', buildScript: 'build:mac:release' }), [
    { platform: 'darwin', arch: 'arm64', triple: 'aarch64-apple-darwin' },
    { platform: 'darwin', arch: 'x64', triple: 'x86_64-apple-darwin' }
  ])
  assert.deepEqual(
    resolveRustBuildTargets({
      target: 'mac',
      buildScript: 'build:mac:staging',
      hostArch: 'x64'
    }),
    [{ platform: 'darwin', arch: 'x64', triple: 'x86_64-apple-darwin' }]
  )
  assert.deepEqual(resolveRustBuildTargets({ target: 'mac-arm64' }), [
    { platform: 'darwin', arch: 'arm64', triple: 'aarch64-apple-darwin' }
  ])
  assert.deepEqual(resolveRustBuildTargets({ target: 'mac-x64' }), [
    { platform: 'darwin', arch: 'x64', triple: 'x86_64-apple-darwin' }
  ])
  assert.deepEqual(resolveRustBuildTargets({ target: 'win', buildScript: 'build:win:release' }), [
    { platform: 'win32', arch: 'x64', triple: 'x86_64-pc-windows-msvc' }
  ])
  assert.deepEqual(
    resolveRustBuildTargets({ target: 'linux', buildScript: 'build:linux:release' }),
    [{ platform: 'linux', arch: 'x64', triple: 'x86_64-unknown-linux-gnu' }]
  )
  assert.deepEqual(
    resolveRustBuildTargets({ target: 'linux-arm64', buildScript: 'build:linux:arm64:release' }),
    [{ platform: 'linux', arch: 'arm64', triple: 'aarch64-unknown-linux-gnu' }]
  )
  assert.throws(
    () => resolveRustBuildTargets({ target: 'freebsd', buildScript: 'build:freebsd' }),
    /Unsupported Electron build target/
  )
})

void test(
  'assertLinuxGlibcFloor rejects a real ELF binary whose glibc requirement exceeds the floor',
  { skip: process.platform !== 'linux' && 'readelf/ELF only on Linux' },
  () => {
    const binary = '/bin/sh'
    const { glibc } = assertLinuxGlibcFloor(binary, { glibcFloor: '99', glibcxxFloor: '99' })
    assert.match(glibc, /^2\.\d+$/)
    assert.deepEqual(
      assertLinuxGlibcFloor(binary, { glibcFloor: glibc, glibcxxFloor: '99' }).glibc,
      glibc
    )
    const [major, minor] = glibc.split('.').map(Number)
    assert.throws(
      () =>
        assertLinuxGlibcFloor(binary, { glibcFloor: `${major}.${minor - 1}`, glibcxxFloor: '99' }),
      new RegExp(
        `requires GLIBC_${glibc.replace('.', '\\.')}, above the Linux floor GLIBC_${major}\\.${minor - 1}`
      )
    )
  }
)

void test('stageRustCliBinaryForTarget cleans stale binaries, enforces 0o755, and fails closed when required', () => {
  const root = makeTempDir('lody-rust-stage-')
  try {
    const stageDir = path.join(root, 'stage')
    const destDir = path.join(root, 'resources-cli')
    mkdirSync(destDir, { recursive: true })
    writeBinaryFile(path.join(destDir, 'lody.exe'), 'stale-windows-bin')
    const macSource = writeBinaryFile(
      path.join(stageDir, 'darwin-arm64', 'lody'),
      'macho-arm64-placeholder',
      0o644
    )

    const result = stageRustCliBinaryForTarget({
      platform: 'darwin',
      arch: 'arm64',
      destDir,
      env: { LODY_RUST_CLI_STAGE_DIR: stageDir, LODY_REQUIRE_RUST_CLI: '1' }
    })
    assert.equal(result.staged, true)
    assert.equal(result.binaryName, 'lody')
    assert.equal(result.sourcePath, macSource)
    assert.equal(result.destPath, path.join(destDir, 'lody'))
    assert.equal(existsSync(path.join(destDir, 'lody.exe')), false)
    if (process.platform !== 'win32') {
      assert.equal(statSync(result.destPath).mode & 0o777, 0o755)
    }

    assert.throws(
      () =>
        stageRustCliBinaryForTarget({
          platform: 'win32',
          arch: 'x64',
          destDir,
          env: { LODY_RUST_CLI_STAGE_DIR: stageDir, LODY_REQUIRE_RUST_CLI: '1' }
        }),
      /Missing Rust CLI binary \(lody\.exe\) for win32-x64/
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

void test('a Linux package ships a stripped copy of lody, and a failing strip does not block it', () => {
  const root = makeTempDir('lody-rust-strip-')
  try {
    const source = writeBinaryFile(path.join(root, 'build', 'lody'), 'lody-with-dwarf')
    const stage = (spawn) =>
      stageRustCliBinaryForTarget({
        platform: 'linux',
        arch: 'x64',
        destDir: path.join(root, 'resources-cli'),
        env: { LODY_RUST_CLI_BIN: source },
        spawn
      })

    const stripped = stage((command, args) => {
      assert.deepEqual([command, args[0]], ['strip', '--strip-debug'])
      writeFileSync(args.at(-1), 'stripped')
      return { status: 0 }
    })
    assert.equal(stripped.stripError, undefined)
    assert.equal(readFileSync(stripped.destPath, 'utf8'), 'stripped')
    // The CI stage directory (and a developer's cargo target) keep their original bytes.
    assert.equal(readFileSync(source, 'utf8'), 'lody-with-dwarf')

    const failed = stage(() => ({ status: 1, stderr: 'strip: file format not recognized' }))
    assert.equal(failed.staged, true)
    assert.match(failed.stripError, /file format not recognized/)
    assert.equal(readFileSync(failed.destPath, 'utf8'), 'lody-with-dwarf')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

void test('stripping is Linux-only: macOS and Windows lody are staged and verified byte for byte', () => {
  const root = makeTempDir('lody-rust-strip-other-')
  try {
    for (const [platform, arch, name] of [
      ['darwin', 'arm64', 'lody'],
      ['win32', 'x64', 'lody.exe']
    ]) {
      const stageDir = path.join(root, platform, 'stage')
      const destDir = path.join(root, platform, 'resources-cli')
      writeBinaryFile(path.join(stageDir, `${platform}-${arch}`, name), `${platform}-binary`)
      const staged = stageRustCliBinaryForTarget({
        platform,
        arch,
        destDir,
        env: { LODY_RUST_CLI_STAGE_DIR: stageDir, LODY_REQUIRE_RUST_CLI: '1' },
        spawn: () => {
          throw new Error(`strip must not run for ${platform}`)
        }
      })
      assert.equal(readFileSync(staged.destPath, 'utf8'), `${platform}-binary`)

      const resourcesDir = path.join(root, platform, 'resources')
      const packedCliDir = path.join(resourcesDir, 'app.asar.unpacked', 'resources', 'cli')
      writeBinaryFile(path.join(packedCliDir, name), `${platform}-binary`)
      assert.equal(
        assertPackagedRustCliBinary({
          packedCliDir,
          resourcesDir,
          platform,
          arch,
          required: true,
          hostPlatform: 'linux'
        }).present,
        true
      )
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

void test('syncCliDist stages Node CLI and optional host Rust lody with executable mode', async () => {
  const root = makeTempDir('lody-sync-cli-')
  try {
    const sourceDir = path.join(root, 'cli-dist')
    const destDir = path.join(root, 'resources', 'cli')
    const cliPackagePath = path.join(root, 'cli-package.json')
    const stageDir = path.join(root, 'rust-stage')
    mkdirSync(sourceDir, { recursive: true })
    writeFileSync(path.join(sourceDir, 'index.js'), 'export const ok = true\n')
    writeFileSync(path.join(sourceDir, 'index.js.map'), '{}')
    writeFileSync(cliPackagePath, JSON.stringify({ name: 'lody', version: '1.2.3' }))

    const rustBinName = process.platform === 'win32' ? 'lody.exe' : 'lody'
    writeBinaryFile(
      path.join(stageDir, `${process.platform}-${process.arch}`, rustBinName),
      'rust-cli-bytes',
      0o644
    )

    const result = await syncCliDist({
      sourceDir,
      destDir,
      cliPackagePath,
      env: { LODY_RUST_CLI_STAGE_DIR: stageDir },
      skipNativeDeps: true
    })
    assert.equal(existsSync(path.join(destDir, 'index.js')), true)
    assert.equal(existsSync(path.join(destDir, 'index.js.map')), false)
    assert.equal(existsSync(path.join(destDir, 'package.json')), true)
    assert.equal(
      JSON.parse(readFileSync(path.join(destDir, 'package.json'), 'utf8')).version,
      '1.2.3'
    )
    assert.equal(result.rustResult.staged, true)
    assert.equal(existsSync(path.join(destDir, rustBinName)), true)
    if (process.platform !== 'win32') {
      assert.equal(statSync(path.join(destDir, rustBinName)).mode & 0o777, 0o755)
    }

    // Nightly desktop provenance overrides the fallback apps/cli/package.json version.
    writeFileSync(
      path.join(sourceDir, 'lody-desktop-build.json'),
      JSON.stringify({ channel: 'nightly', version: '0.125.0-nightly.9' })
    )
    await syncCliDist({
      sourceDir,
      destDir,
      cliPackagePath,
      env: {},
      skipNativeDeps: true
    })
    assert.equal(
      JSON.parse(readFileSync(path.join(destDir, 'package.json'), 'utf8')).version,
      '0.125.0-nightly.9'
    )

    writeFileSync(
      path.join(sourceDir, 'lody-desktop-build.json'),
      JSON.stringify({ channel: 'nightly' })
    )
    await assert.rejects(
      () =>
        syncCliDist({
          sourceDir,
          destDir,
          cliPackagePath,
          env: {},
          skipNativeDeps: true
        }),
      /Invalid lody-desktop-build\.json.*missing version/
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

void test('assertPackagedRustCliBinary rejects split resources/cli copy and enforces asarUnpack invariants', () => {
  const root = makeTempDir('lody-assert-packed-')
  try {
    const resourcesDir = path.join(root, 'Contents', 'Resources')
    const packedCliDir = path.join(resourcesDir, 'app.asar.unpacked', 'resources', 'cli')
    const packedBin = writeBinaryFile(path.join(packedCliDir, 'lody'), 'rust-binary', 0o600)

    const splitPath = writeBinaryFile(
      path.join(resourcesDir, 'resources', 'cli', 'lody'),
      'split-duplicate'
    )
    assert.throws(
      () =>
        assertPackagedRustCliBinary({
          packedCliDir,
          resourcesDir,
          platform: 'darwin',
          arch: 'arm64',
          required: true,
          hostPlatform: 'linux'
        }),
      /split Rust CLI binary outside app\.asar\.unpacked/
    )
    rmSync(splitPath, { force: true })

    const lipoCalls = []
    const ok = assertPackagedRustCliBinary({
      packedCliDir,
      resourcesDir,
      platform: 'darwin',
      arch: 'arm64',
      required: true,
      hostPlatform: 'darwin',
      spawn: (cmd, args) => {
        lipoCalls.push([cmd, args])
        return { status: 0, stdout: '', stderr: '' }
      }
    })
    assert.equal(ok.present, true)
    assert.equal(ok.binaryPath, packedBin)
    if (process.platform !== 'win32') {
      assert.equal(statSync(packedBin).mode & 0o777, 0o755)
    }
    assert.deepEqual(lipoCalls, [['lipo', [packedBin, '-verify_arch', 'arm64']]])

    rmSync(packedBin, { force: true })
    assert.throws(
      () =>
        assertPackagedRustCliBinary({
          packedCliDir,
          resourcesDir,
          platform: 'darwin',
          arch: 'arm64',
          required: true,
          hostPlatform: 'darwin'
        }),
      /missing packaged Rust CLI binary at expected asarUnpack path/
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

void test('signMacPackagedRustCliBinary and prepareAndVerifyPackagedRustCli invoke hardened-runtime codesign and verify', () => {
  const root = makeTempDir('lody-codesign-rust-')
  try {
    const resourcesDir = path.join(root, 'Contents', 'Resources')
    const packedCliDir = path.join(resourcesDir, 'app.asar.unpacked', 'resources', 'cli')
    const packedBin = writeBinaryFile(path.join(packedCliDir, 'lody'), 'rust-macho')
    const entitlementsPath = defaultInheritEntitlementsPath
    assert.equal(existsSync(entitlementsPath), true)

    const invocations = []
    const fakeSpawn = (cmd, args) => {
      invocations.push([cmd, args])
      if (cmd === 'security') {
        return {
          status: 0,
          stdout: '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Developer ID Application: Lody"',
          stderr: ''
        }
      }
      if (cmd === 'codesign' && args[0] === '-dvv') {
        return {
          status: 0,
          stdout: '',
          stderr: 'CodeDirectory v=20500 size=1234 flags=0x10000(runtime)'
        }
      }
      return { status: 0, stdout: '', stderr: '' }
    }

    const signed = signMacPackagedRustCliBinary({
      binaryPath: packedBin,
      entitlementsPath,
      hasSigningCredentials: true,
      env: { CSC_NAME: 'Developer ID Application: Lody' },
      spawn: fakeSpawn
    })
    assert.deepEqual(signed, {
      identity: '0123456789ABCDEF0123456789ABCDEF01234567',
      hardenedRuntime: true
    })
    assert.deepEqual(invocations[1], [
      'codesign',
      [
        '--force',
        '--options',
        'runtime',
        '--entitlements',
        entitlementsPath,
        '--timestamp',
        '--sign',
        '0123456789ABCDEF0123456789ABCDEF01234567',
        packedBin
      ]
    ])

    const afterPackCalls = []
    const check = prepareAndVerifyPackagedRustCli({
      packedCliDir,
      resourcesDir,
      platform: 'darwin',
      archName: 'x64',
      entitlementsPath,
      hasSigningCredentials: false,
      hostPlatform: 'darwin',
      env: { LODY_REQUIRE_RUST_CLI: '1' },
      spawn: (cmd, args) => {
        afterPackCalls.push([cmd, args])
        if (cmd === 'codesign' && args[0] === '-dvv') {
          return { status: 0, stdout: '', stderr: 'flags=0x10002(adhoc,runtime)' }
        }
        return { status: 0, stdout: '', stderr: '' }
      }
    })
    assert.equal(check.present, true)
    assert.equal(afterPackCalls[0][0], 'lipo')
    assert.deepEqual(afterPackCalls[1], [
      'codesign',
      [
        '--force',
        '--options',
        'runtime',
        '--entitlements',
        entitlementsPath,
        '--sign',
        '-',
        packedBin
      ]
    ])
    assert.deepEqual(afterPackCalls[2], [
      'codesign',
      ['--verify', '--strict', '--verbose=2', packedBin]
    ])
    assert.deepEqual(afterPackCalls[3], ['codesign', ['-dvv', packedBin]])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

void test('shared core resolves binary source precedence and ignores empty files', () => {
  const root = makeTempDir('lody-rust-core-source-')
  try {
    const stageDir = path.join(root, 'stage')
    const explicit = writeBinaryFile(path.join(root, 'override', 'lody'), 'override')
    const stagedEmpty = writeBinaryFile(path.join(stageDir, 'linux-x64', 'lody'), '')
    const archFallback = writeBinaryFile(path.join(stageDir, 'x64', 'lody'), 'arch-bin')

    const fromStage = resolveRustBinarySource({
      baseName: 'lody',
      stageDirEnvVar: 'TEST_STAGE_DIR',
      explicitBinEnvVar: 'TEST_BIN',
      platform: 'linux',
      arch: 'x64',
      env: { TEST_STAGE_DIR: stageDir, TEST_BIN: explicit },
      repoRoot: root,
      hostPlatform: 'linux',
      hostArch: 'x64'
    })
    assert.equal(fromStage.found, archFallback)
    assert.equal(fromStage.searched[0], stagedEmpty)

    const targetRelease = writeBinaryFile(
      path.join(root, 'apps', 'cli-rs', 'target', 'x86_64-unknown-linux-gnu', 'release', 'lody'),
      'target-release'
    )
    const fromTarget = resolveRustBinarySource({
      baseName: 'lody',
      stageDirEnvVar: 'TEST_STAGE_DIR',
      explicitBinEnvVar: 'TEST_BIN',
      platform: 'linux',
      arch: 'x64',
      env: {},
      repoRoot: root,
      hostPlatform: 'darwin',
      hostArch: 'arm64'
    })
    assert.equal(fromTarget.found, targetRelease)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

void test('shared core matrix build checks toolchain, installs missing targets, enforces glibc floor, and rejects failed cargo', () => {
  const repo = makeTempDir('lody-rust-core-build-')
  try {
    const stageDir = path.join(repo, 'stage')
    assert.throws(
      () =>
        buildAndStageRustBinaryForMatrix({
          target: 'linux',
          stageDir,
          baseName: 'lody',
          features: 'connected',
          logPrefix: 'rust-cli',
          repoRoot: repo,
          env: {},
          spawn: (cmd) =>
            cmd === 'cargo-zigbuild'
              ? { status: 1, stderr: 'not found' }
              : { status: 0, stdout: 'x86_64-unknown-linux-gnu\n' }
        }),
      /cargo-zigbuild is required/
    )

    const makeSpawn = ({ glibc = '2.17', cargoStatus = 0, installed = '' } = {}) => {
      const invoked = []
      const spawn = (cmd, args = []) => {
        invoked.push([cmd, args])
        if (cmd === 'rustup' && args[0] === 'target' && args[1] === 'list') {
          return { status: 0, stdout: installed }
        }
        if (cmd === 'cargo' && (args[0] === 'build' || args[0] === 'zigbuild')) {
          const triple = args[args.indexOf('--target') + 1].replace(/\.2\.28$/, '')
          writeBinaryFile(
            path.join(repo, 'apps', 'cli-rs', 'target', triple, 'release', 'lody'),
            'built-lody'
          )
          return { status: cargoStatus }
        }
        if (cmd === 'readelf') {
          return { status: 0, stdout: `Name: GLIBC_${glibc}\nName: GLIBCXX_3.4.20\n` }
        }
        return { status: 0, stdout: '' }
      }
      return { spawn, invoked }
    }

    const ok = makeSpawn()
    const staged = buildAndStageRustBinaryForMatrix({
      target: 'linux',
      stageDir,
      baseName: 'lody',
      features: 'connected',
      logPrefix: 'rust-cli',
      repoRoot: repo,
      env: {},
      spawn: ok.spawn
    })
    assert.equal(staged.length, 1)
    assert.ok(
      ok.invoked.some(
        ([cmd, args]) =>
          cmd === 'rustup' && args[0] === 'target' && args[2] === 'x86_64-unknown-linux-gnu'
      )
    )
    assert.equal(readFileSync(path.join(stageDir, 'linux-x64', 'lody'), 'utf8'), 'built-lody')

    const failedStageDir = path.join(repo, 'failed-stage')
    assert.throws(
      () =>
        buildAndStageRustBinaryForMatrix({
          target: 'linux',
          stageDir: failedStageDir,
          baseName: 'lody',
          features: 'connected',
          logPrefix: 'rust-cli',
          repoRoot: repo,
          env: {},
          spawn: makeSpawn({ cargoStatus: 101 }).spawn
        }),
      /cargo build failed/
    )
    assert.equal(existsSync(path.join(failedStageDir, 'linux-x64', 'lody')), false)

    assert.throws(
      () =>
        buildAndStageRustBinaryForMatrix({
          target: 'linux',
          stageDir: failedStageDir,
          baseName: 'lody',
          features: 'connected',
          logPrefix: 'rust-cli',
          repoRoot: repo,
          env: {},
          spawn: makeSpawn({ glibc: '2.35' }).spawn
        }),
      /requires GLIBC_2\.35, above the Linux floor GLIBC_2\.28/
    )
    assert.equal(existsSync(path.join(failedStageDir, 'linux-x64', 'lody')), false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

void test('shared core --version smoke check is fatal and CLI parser supports env fallback', () => {
  const root = makeTempDir('lody-rust-core-smoke-')
  try {
    const resourcesDir = path.join(root, 'Resources')
    const packedCliDir = path.join(resourcesDir, 'app.asar.unpacked', 'resources', 'cli')
    writeBinaryFile(path.join(packedCliDir, 'lody'), 'bin')

    assert.throws(
      () =>
        assertPackagedRustBinary({
          baseName: 'lody',
          label: 'Rust CLI',
          logPrefix: 'embedded-cli',
          packedCliDir,
          resourcesDir,
          platform: 'linux',
          arch: 'x64',
          required: true,
          verifyVersion: true,
          hostPlatform: 'linux',
          spawn: () => ({ status: 1, stderr: 'missing libfoo.so' })
        }),
      /failed --version.*missing libfoo\.so/s
    )

    assert.deepEqual(
      parseBuildStageCliArgs(
        [
          'build-stage',
          '--target',
          'linux',
          '--build-script',
          'build:linux:release',
          '--version',
          '1.2.3'
        ],
        {
          usage: 'Usage: test',
          stageDirEnvVar: 'STAGE_DIR',
          includeVersion: true,
          env: { STAGE_DIR: '/tmp/stage' }
        }
      ),
      {
        target: 'linux',
        buildScript: 'build:linux:release',
        stageDir: '/tmp/stage',
        version: '1.2.3'
      }
    )
    assert.throws(
      () => parseBuildStageCliArgs(['invalid'], { usage: 'Usage: test' }),
      /Usage: test/
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
