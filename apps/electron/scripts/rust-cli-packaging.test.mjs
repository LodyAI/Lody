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
    assert.equal(result.rustResult.staged, true)
    assert.equal(existsSync(path.join(destDir, rustBinName)), true)
    if (process.platform !== 'win32') {
      assert.equal(statSync(path.join(destDir, rustBinName)).mode & 0o777, 0o755)
    }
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
