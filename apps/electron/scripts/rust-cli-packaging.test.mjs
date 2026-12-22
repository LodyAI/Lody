import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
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
  stageRustCliBinaryForTarget,
  warnRustCliPackaging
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

/**
 * A minimal ELF64 little-endian file with `.text`, Rust's allocated `.debug_gdb_scripts` marker
 * (which `strip` keeps), an optional `.debug_info`, and `.shstrtab`. `debugBytes` stands in for
 * the DWARF that makes an unstripped Linux release `lody` ~340 MiB.
 */
function makeElf64({ debugBytes = 0, machine = 0x3e } = {}) {
  const text = Buffer.alloc(16, 0x90)
  const debug = Buffer.alloc(debugBytes, 0xd1)
  const names = [
    '',
    '.text',
    '.debug_gdb_scripts',
    ...(debugBytes ? ['.debug_info'] : []),
    '.shstrtab'
  ]
  const nameOffsets = []
  let strtab = Buffer.alloc(0)
  for (const name of names) {
    nameOffsets.push(strtab.length)
    strtab = Buffer.concat([strtab, Buffer.from(`${name}\0`)])
  }
  const sections = [{ nameIndex: 0, type: 0, offset: 0, size: 0, flags: 0 }]
  let offset = 64
  const body = []
  const addSection = (nameIndex, type, flags, data) => {
    sections.push({ nameIndex, type, flags, offset, size: data.length })
    body.push(data)
    offset += data.length
  }
  addSection(1, 1, 6, text)
  addSection(2, 1, 0x32, Buffer.from('\x01gdb_load_rust_pretty_printers.py\0'))
  if (debugBytes) addSection(3, 1, 0, debug)
  addSection(names.length - 1, 3, 0, strtab)
  const shoff = Math.ceil(offset / 8) * 8
  const header = Buffer.alloc(64)
  header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0)
  header.writeUInt16LE(3, 16)
  header.writeUInt16LE(machine, 18)
  header.writeUInt32LE(1, 20)
  header.writeBigUInt64LE(BigInt(shoff), 40)
  header.writeUInt16LE(64, 52)
  header.writeUInt16LE(64, 58)
  header.writeUInt16LE(sections.length, 60)
  header.writeUInt16LE(sections.length - 1, 62)
  const table = Buffer.alloc(sections.length * 64)
  sections.forEach((section, index) => {
    const at = index * 64
    table.writeUInt32LE(index === 0 ? 0 : nameOffsets[section.nameIndex], at)
    table.writeUInt32LE(section.type, at + 4)
    table.writeBigUInt64LE(BigInt(section.flags), at + 8)
    table.writeBigUInt64LE(BigInt(section.offset), at + 24)
    table.writeBigUInt64LE(BigInt(section.size), at + 32)
    table.writeBigUInt64LE(1n, at + 48)
  })
  return Buffer.concat([header, ...body, Buffer.alloc(shoff - offset), table])
}

function writeElf(filePath, options) {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, makeElf64(options))
  chmodSync(filePath, 0o755)
  return filePath
}

/** Section names as GNU readelf reports them: the independent view of what a package ships. */
function elfSectionNames(filePath) {
  const res = spawnSync('readelf', ['--section-headers', '--wide', filePath], { encoding: 'utf8' })
  assert.equal(res.status, 0, `readelf failed: ${res.stderr}`)
  return [...res.stdout.matchAll(/\]\s+(\S+)\s+\w+\s+[0-9a-f]+/g)].map((match) => match[1])
}

const hasReadelf = spawnSync('readelf', ['--version']).status === 0
const hasGnuStrip =
  process.platform === 'linux' && hasReadelf && spawnSync('strip', ['--version']).status === 0

const EM_X86_64 = 62
const EM_AARCH64 = 183

/**
 * The target a real, host-native GNU `strip` can read: it understands only its own architecture,
 * so the fixture's `e_machine` and the staged `arch` must follow the host (an arm64 runner cannot
 * strip an x86_64 file).
 */
function elfFixtureTargetFor(hostArch) {
  if (hostArch === 'x64') return { arch: 'x64', machine: EM_X86_64 }
  if (hostArch === 'arm64') return { arch: 'arm64', machine: EM_AARCH64 }
  return null
}

const hostElfTarget = elfFixtureTargetFor(process.arch)
const realStripSkip = !hasGnuStrip
  ? 'needs Linux with GNU strip and readelf'
  : hostElfTarget
    ? false
    : `no ELF fixture for host architecture ${process.arch}`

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

void test(
  'Linux desktop packages ship a stripped lody: staging removes DWARF from the packed copy only',
  { skip: realStripSkip },
  () => {
    const root = makeTempDir('lody-rust-strip-')
    try {
      const { arch, machine } = hostElfTarget
      const stageDir = path.join(root, 'stage')
      const destDir = path.join(root, 'resources-cli')
      const source = writeElf(path.join(stageDir, `linux-${arch}`, 'lody'), {
        debugBytes: 2 * 1024 * 1024,
        machine
      })
      const sourceBytes = readFileSync(source)

      const result = stageRustCliBinaryForTarget({
        platform: 'linux',
        arch,
        destDir,
        env: { LODY_RUST_CLI_STAGE_DIR: stageDir, LODY_REQUIRE_RUST_CLI: '1' }
      })

      assert.equal(result.staged, true)
      assert.deepEqual(
        // Rust's 34-byte gdb marker is allocated, not DWARF, and GNU strip keeps it.
        elfSectionNames(result.destPath).filter((name) => /^\.z?debug_(?!gdb_scripts$)/.test(name)),
        [],
        'the staged Linux lody still carries DWARF sections'
      )
      assert.equal(result.strip.stripped, true)
      assert.ok(statSync(result.destPath).size < sourceBytes.length / 2)
      assert.equal(statSync(result.destPath).mode & 0o777, 0o755)
      // The CI stage directory (and a developer's cargo target) keep their original bytes.
      assert.deepEqual(readFileSync(source), sourceBytes)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
)

void test(
  'the real-strip fixture follows the host architecture, with the e_machine readelf reports',
  { skip: hasReadelf ? false : 'needs readelf' },
  () => {
    assert.deepEqual(elfFixtureTargetFor('x64'), { arch: 'x64', machine: EM_X86_64 })
    assert.deepEqual(elfFixtureTargetFor('arm64'), { arch: 'arm64', machine: EM_AARCH64 })
    for (const unsupported of ['ia32', 'arm', 'riscv64', 'ppc64']) {
      assert.equal(elfFixtureTargetFor(unsupported), null)
    }

    const root = makeTempDir('lody-elf-machine-')
    try {
      for (const [hostArch, reported] of [
        ['x64', /Machine:\s+Advanced Micro Devices X86-64/],
        ['arm64', /Machine:\s+AArch64/]
      ]) {
        const { machine } = elfFixtureTargetFor(hostArch)
        const file = writeElf(path.join(root, `${hostArch}.elf`), { debugBytes: 16, machine })
        const header = spawnSync('readelf', ['--file-header', file], { encoding: 'utf8' })
        assert.equal(header.status, 0, header.stderr)
        assert.match(header.stdout, reported)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
)

void test('Linux desktop packages ship a stripped lody: afterPack warns, and still packs, when a packed lody has DWARF', () => {
  const root = makeTempDir('lody-assert-stripped-')
  try {
    const resourcesDir = path.join(root, 'resources')
    const packedCliDir = path.join(resourcesDir, 'app.asar.unpacked', 'resources', 'cli')
    const packedBin = writeElf(path.join(packedCliDir, 'lody'), { debugBytes: 4096 })
    const warnings = []
    const warn = (message) => warnings.push(message)

    for (const verify of [
      () =>
        assertPackagedRustCliBinary({
          packedCliDir,
          resourcesDir,
          platform: 'linux',
          arch: 'x64',
          required: true,
          warn
        }),
      () =>
        prepareAndVerifyPackagedRustCli({
          packedCliDir,
          resourcesDir,
          platform: 'linux',
          archName: 'x64',
          hasSigningCredentials: false,
          env: {},
          warn
        })
    ]) {
      warnings.length = 0
      const checked = verify()
      // The package is still produced (and still goes on to the --version smoke test).
      assert.equal(checked.present, true)
      assert.equal(checked.binaryPath, packedBin)
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], /still carries debug sections \(\.debug_info\)/)
    }

    // A stripped lody, and one that is not a readable ELF at all, pack without a fatal error.
    warnings.length = 0
    writeElf(packedBin, {})
    assert.equal(
      assertPackagedRustCliBinary({
        packedCliDir,
        resourcesDir,
        platform: 'linux',
        arch: 'x64',
        required: true,
        warn
      }).present,
      true
    )
    assert.deepEqual(warnings, [])
    writeBinaryFile(packedBin, 'not-an-elf')
    assert.equal(
      assertPackagedRustCliBinary({
        packedCliDir,
        resourcesDir,
        platform: 'linux',
        arch: 'x64',
        required: true,
        warn
      }).present,
      true
    )
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /not a readable ELF64 little-endian binary/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

void test('a failing strip never blocks a package: staging ships the unstripped lody and warns', () => {
  const root = makeTempDir('lody-rust-strip-best-effort-')
  try {
    const stageDir = path.join(root, 'stage')
    const destDir = path.join(root, 'resources-cli')
    const env = { LODY_RUST_CLI_STAGE_DIR: stageDir, LODY_REQUIRE_RUST_CLI: '1' }
    const warnings = []
    const stage = (spawn) => {
      warnings.length = 0
      return stageRustCliBinaryForTarget({
        platform: 'linux',
        arch: 'x64',
        destDir,
        env,
        spawn,
        warn: (message) => warnings.push(message)
      })
    }

    const source = writeElf(path.join(stageDir, 'linux-x64', 'lody'), { debugBytes: 4096 })
    const unstripped = readFileSync(source)
    const expectUnstrippedPack = (staged, expectedWarning) => {
      assert.equal(staged.staged, true)
      assert.equal(staged.strip.stripped, false)
      assert.deepEqual(readFileSync(staged.destPath), unstripped)
      assert.equal(statSync(staged.destPath).mode & 0o777, 0o755)
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], expectedWarning)
    }

    expectUnstrippedPack(
      stage(() => ({ status: 1, stdout: '', stderr: 'strip: format not recognized' })),
      /strip failed for .*format not recognized/
    )
    expectUnstrippedPack(
      stage(() => ({ status: null, error: new Error('spawnSync strip ENOENT') })),
      /strip failed for .*ENOENT/
    )
    // A strip that reports success but leaves DWARF behind is reported, not trusted.
    expectUnstrippedPack(
      stage(() => ({ status: 0, stdout: '', stderr: '' })),
      /still carries debug sections \(\.debug_info\)/
    )
    // A Linux lody that is not an ELF64 binary is staged as is; the --version smoke test judges it.
    writeBinaryFile(source, 'not-an-elf')
    const placeholder = stage(() => ({ status: 0 }))
    assert.equal(placeholder.staged, true)
    assert.equal(readFileSync(placeholder.destPath, 'utf8'), 'not-an-elf')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /not a readable ELF64 little-endian binary/)

    // A binary that is already stripped is staged as is, without needing binutils or a warning.
    writeElf(source, {})
    const staged = stage(() => {
      throw new Error('strip must not run on an already stripped binary')
    })
    assert.deepEqual(staged.strip, { stripped: false })
    assert.deepEqual(readFileSync(staged.destPath), makeElf64())
    assert.deepEqual(warnings, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

void test('a strip warning is loud in the log and an annotation on the CI run', () => {
  const emit = (env) => {
    const stderr = []
    const stdout = []
    warnRustCliPackaging('strip failed\nfor 100% of it', {
      env,
      stderr: (line) => stderr.push(line),
      stdout: (line) => stdout.push(line)
    })
    return { stderr, stdout }
  }
  const local = emit({})
  assert.deepEqual(local.stderr, ['[rust-cli] WARNING: strip failed\nfor 100% of it'])
  assert.deepEqual(local.stdout, [])

  const ci = emit({ GITHUB_ACTIONS: 'true' })
  assert.equal(ci.stderr.length, 1)
  assert.deepEqual(ci.stdout, [
    '::warning title=Linux lody is not stripped::strip failed%0Afor 100%25 of it'
  ])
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
