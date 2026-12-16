import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

import { stageRustCli, verifyPackedRustCli } from './cli-rust-binary.mjs'

const host = { platform: process.platform, arch: process.arch }
const mac = { platform: 'darwin', arch: 'arm64' }
const otherArch = process.arch === 'arm64' ? 'x64' : 'arm64'

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-rust-pack-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const appPath = path.join(root, 'apps', 'electron')
  const resourcesPath = path.join(root, 'Contents', 'Resources')
  const dir = path.join(appPath, 'resources', 'cli')
  const packed = path.join(resourcesPath, 'app.asar.unpacked', 'resources', 'cli')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), '')
  const source = path.join(root, 'prebuilt cli')
  return {
    root,
    dir,
    packed,
    appPath,
    resourcesPath,
    source,
    env: { LODY_BUNDLE_RUST_CLI_BIN: source }
  }
}

function header(platform, arch) {
  const arm = arch === 'arm64'
  const data = Buffer.alloc(256)
  if (platform === 'darwin') {
    data.writeUInt32LE(0xfeedfacf)
    data.writeUInt32LE(arm ? 0x0100000c : 0x01000007, 4)
    data.writeUInt32LE(2, 12)
  } else if (platform === 'linux') {
    data.set([0x7f, 69, 76, 70, 2, 1])
    data.writeUInt16LE(3, 16)
    data.writeUInt16LE(arm ? 183 : 62, 18)
  } else {
    data.write('MZ')
    data.writeUInt32LE(128, 0x3c)
    data.write('PE', 128)
    data.writeUInt16LE(arm ? 0xaa64 : 0x8664, 132)
    data.writeUInt16LE(2, 150)
    data.writeUInt16LE(0x20b, 152)
  }
  return data
}

function loadResolver(platform) {
  const require = createRequire(import.meta.url)
  const source = fs.readFileSync(
    new URL('../src/main/services/cli-service.ts', import.meta.url),
    'utf8'
  )
  const { outputText } = ts.transpileModule(source.replaceAll('import.meta.env', '{}'), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true
    }
  })
  const exports = {}
  runInNewContext(outputText, {
    exports,
    process: { platform },
    require(id) {
      if (id.startsWith('node:') || id === 'effect') return require(id)
      return {
        getLodyDataDir: os.tmpdir,
        getLocalDaemonRunFilePath: os.tmpdir,
        getLocalCliHostEndpoint: os.tmpdir
      }
    }
  })
  return exports.resolveBundledRustCliBinary
}

for (const platform of ['darwin', 'linux', 'win32']) {
  test(`${platform} staging and unpacked layout agree with resolveBundledRustCliBinary`, (t) => {
    const { dir, packed, appPath, resourcesPath, source, env } = fixture(t)
    const target = { platform, arch: otherArch }
    const name = platform === 'win32' ? 'lody.exe' : 'lody'
    fs.writeFileSync(source, header(platform, otherArch), { mode: 0o644 })
    stageRustCli(target, { dir, env })
    const resolve = loadResolver(platform)
    const options = { appPath, resourcesPath, env: { LODY_CLI_RUNTIME: 'rust-strict' } }
    assert.equal(resolve(options), path.join(dir, name))
    fs.cpSync(dir, packed, { recursive: true })
    assert.equal(resolve(options), path.join(packed, name))
    assert.equal(resolve({ ...options, env: {} }), null)
    if (process.platform === 'win32' && platform !== 'win32') return
    verifyPackedRustCli(packed, target, env)
    fs.writeFileSync(path.join(packed, name), header(platform, host.arch))
    assert.throws(() => verifyPackedRustCli(packed, target, env), /wrong architecture/)
  })

  test(`${platform} switches binaries between passes and rejects incorrect and truncated inputs`, (t) => {
    const { dir, root, source, env } = fixture(t)
    const name = platform === 'win32' ? 'lody.exe' : 'lody'
    const arm = path.join(root, 'arm')
    fs.writeFileSync(arm, header(platform, 'arm64'))
    fs.writeFileSync(source, header(platform, 'x64'))
    for (const arch of ['arm64', 'x64']) {
      const target = { platform, arch }
      stageRustCli(target, { dir, env: { ...env, LODY_BUNDLE_RUST_CLI_BIN_ARM64: arm } })
      assert.deepEqual(fs.readFileSync(path.join(dir, name)), header(platform, arch))
      const wrong = arch === 'arm64' ? source : arm
      assert.throws(
        () => stageRustCli(target, { dir, env: { LODY_BUNDLE_RUST_CLI_BIN: wrong } }),
        /wrong architecture/
      )
    }
    fs.writeFileSync(source, header(platform === 'linux' ? 'darwin' : 'linux', 'arm64'))
    assert.throws(
      () => stageRustCli({ platform, arch: 'arm64' }, { dir, env }),
      /wrong architecture/
    )
    fs.truncateSync(source, 4)
    assert.throws(() => stageRustCli({ platform, arch: 'arm64' }, { dir, env }), /truncated/)
  })
}

test('universal Mach-O requires a matching executable slice within the file', (t) => {
  const { dir, source, env } = fixture(t)
  for (const wide of [false, true]) {
    const fat = Buffer.alloc(768)
    fat.writeUInt32BE(wide ? 0xcafebabf : 0xcafebabe)
    fat.writeUInt32BE(2, 4)
    for (const [i, arch] of ['x64', 'arm64'].entries()) {
      const entry = 8 + i * (wide ? 32 : 20)
      const slice = header('darwin', arch)
      const offset = (i + 1) * 256
      fat.writeUInt32BE(slice.readUInt32LE(4), entry)
      fat.writeUInt32BE(offset, entry + (wide ? 12 : 8))
      fat.writeUInt32BE(slice.length, entry + (wide ? 20 : 12))
      slice.copy(fat, offset)
    }
    fs.writeFileSync(source, fat)
    for (const arch of ['x64', 'arm64']) {
      stageRustCli({ platform: 'darwin', arch }, { dir, env })
      assert.deepEqual(fs.readFileSync(path.join(dir, 'lody')), fat)
    }
    header('darwin', 'x64').copy(fat, 512)
    fs.writeFileSync(source, fat)
    assert.throws(() => stageRustCli(mac, { dir, env }), /wrong architecture/)
    fs.truncateSync(source, 512)
    assert.throws(() => stageRustCli(mac, { dir, env }), /wrong architecture/)
  }
})

test('release discovery prefers the target triple and never reuses a host build across targets', (t) => {
  const { dir, root } = fixture(t)
  const env = { LODY_BUNDLE_RUST_CLI: '1', CARGO_TARGET_DIR: root }
  const name = host.platform === 'win32' ? 'lody.exe' : 'lody'
  fs.mkdirSync(path.join(root, 'release'))
  fs.writeFileSync(path.join(root, 'release', name), header(host.platform, host.arch))
  stageRustCli(host, { dir, env })
  assert.deepEqual(fs.readFileSync(path.join(dir, name)), header(host.platform, host.arch))
  const target = { platform: 'linux', arch: otherArch }
  assert.throws(() => stageRustCli(target, { dir, env }), /unknown-linux-gnu/)
  const triple = otherArch === 'x64' ? 'x86_64-unknown-linux-gnu' : 'aarch64-unknown-linux-gnu'
  const release = path.join(root, triple, 'release')
  fs.mkdirSync(release, { recursive: true })
  fs.writeFileSync(path.join(release, 'lody'), header('linux', otherArch))
  stageRustCli(target, { dir, env })
  assert.deepEqual(fs.readFileSync(path.join(dir, 'lody')), header('linux', otherArch))
})

test('Node-only packaging clears stale binaries and ignores runtime selection', (t) => {
  const { dir, packed } = fixture(t)
  for (const name of ['lody', 'lody.exe', 'index.js']) fs.writeFileSync(path.join(dir, name), 'old')
  const env = { LODY_RUST_CLI_BIN: 'runtime-only', LODY_CLI_RUNTIME: 'rust' }
  stageRustCli(host, { dir, env })
  verifyPackedRustCli(packed, host, env)
  assert.deepEqual(fs.readdirSync(dir), ['index.js'])
  assert.equal(fs.readFileSync(path.join(dir, 'index.js'), 'utf8'), 'old')
})

test('only host sync may defer a foreign override, and requested files must survive packing', (t) => {
  const { dir, packed, source, env } = fixture(t)
  const foreign = { LODY_BUNDLE_RUST_CLI_BIN_X64: source }
  stageRustCli(mac, { dir, env: foreign, hostSync: true })
  assert.deepEqual(fs.readdirSync(dir), [])
  assert.throws(() => stageRustCli(mac, { dir, env: foreign }), /LODY_BUNDLE_RUST_CLI_BIN_ARM64/)
  assert.throws(() => stageRustCli(mac, { dir, env }), /ENOENT/)
  fs.writeFileSync(source, header('darwin', 'x64'))
  stageRustCli({ platform: 'darwin', arch: 'x64' }, { dir, env: foreign })
  assert.deepEqual(fs.readFileSync(path.join(dir, 'lody')), header('darwin', 'x64'))
  fs.writeFileSync(source, header('darwin', 'arm64'))
  stageRustCli(mac, { dir, env })
  assert.throws(() => verifyPackedRustCli(packed, mac, env), /ENOENT/)
  if (process.platform !== 'win32') {
    fs.cpSync(dir, packed, { recursive: true })
    fs.chmodSync(path.join(packed, 'lody'), 0o644)
    assert.throws(() => verifyPackedRustCli(packed, mac, env), /0755/)
  }
})

test(
  'macOS rejects a native executable with a working version but broken help',
  { skip: host.platform !== 'darwin' },
  (t) => {
    const { dir, packed, source, env } = fixture(t)
    const arch = host.arch === 'arm64' ? 'arm64' : 'x86_64'
    execFileSync('cc', ['-arch', arch, '-x', 'c', '-', '-o', source], {
      input: `#include <stdio.h>
        #include <string.h>
        int main(int argc, char **argv) {
          puts("lody 1.0.0");
          return argc == 2 && strcmp(argv[1], "--version") == 0 ? 0 : 7;
        }`
    })
    stageRustCli(host, { dir, env })
    fs.cpSync(dir, packed, { recursive: true })
    assert.throws(() => verifyPackedRustCli(packed, host, env), /--help failed \(exit 7\)/)
  }
)

test(
  'real Rust CLI passes both afterPack probes from the unpacked copy',
  {
    skip:
      !process.env.LODY_BUNDLE_RUST_CLI_BIN && 'set LODY_BUNDLE_RUST_CLI_BIN to a host lody build'
  },
  (t) => {
    const { dir, packed } = fixture(t)
    const env = { LODY_BUNDLE_RUST_CLI_BIN: process.env.LODY_BUNDLE_RUST_CLI_BIN }
    stageRustCli(host, { dir, env, hostSync: true })
    fs.cpSync(dir, packed, { recursive: true })
    fs.rmSync(dir, { recursive: true })
    verifyPackedRustCli(packed, host, env)
  }
)
