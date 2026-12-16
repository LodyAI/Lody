import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { stagedCliDir } from './cli-native-deps.mjs'

const cargoTargetDir = path.resolve(import.meta.dirname, '../../cli-rs/target')
const rustOs = { darwin: 'apple-darwin', linux: 'unknown-linux-gnu', win32: 'pc-windows-msvc' }
const cpu = {
  arm64: { rust: 'aarch64', macho: 0x0100000c, elf: 183, pe: 0xaa64 },
  x64: { rust: 'x86_64', macho: 0x01000007, elf: 62, pe: 0x8664 }
}

function binaryName(platform) {
  return platform === 'win32' ? 'lody.exe' : 'lody'
}

function requested(env) {
  return (
    env.LODY_BUNDLE_RUST_CLI?.trim() === '1' ||
    env.LODY_BUNDLE_RUST_CLI_BIN?.trim() ||
    env.LODY_BUNDLE_RUST_CLI_BIN_ARM64?.trim() ||
    env.LODY_BUNDLE_RUST_CLI_BIN_X64?.trim()
  )
}

function matchesHost({ platform, arch }) {
  return platform === process.platform && arch === process.arch
}

function matchesMachO(read, fileSize, machine) {
  const MH_EXECUTE = 2
  function matchesSlice(offset) {
    const header = read(offset, 32)
    return (
      header.readUInt32LE(0) === 0xfeedfacf &&
      header.readUInt32LE(4) === machine &&
      header.readUInt32LE(12) === MH_EXECUTE
    )
  }

  const header = read(0, 8)
  const magic = header.readUInt32BE(0)
  if (magic !== 0xcafebabe && magic !== 0xcafebabf) return matchesSlice(0)

  const wide = magic === 0xcafebabf
  const stride = wide ? 32 : 20
  const count = header.readUInt32BE(4)
  const tableEnd = 8 + count * stride
  if (tableEnd > fileSize || count > 64) return false
  for (let i = 0; i < count; i++) {
    const entry = read(8 + i * stride, stride)
    if (entry.readUInt32BE(0) !== machine) continue
    const offset = wide ? Number(entry.readBigUInt64BE(8)) : entry.readUInt32BE(8)
    const size = wide ? Number(entry.readBigUInt64BE(16)) : entry.readUInt32BE(12)
    return offset >= tableEnd && size >= 32 && offset + size <= fileSize && matchesSlice(offset)
  }
  return false
}

function matchesTarget(fd, fileSize, { platform, arch }) {
  function read(offset, length) {
    const data = Buffer.alloc(length)
    if (fs.readSync(fd, data, 0, length, offset) !== length) throw new Error('truncated header')
    return data
  }

  if (platform === 'darwin') return matchesMachO(read, fileSize, cpu[arch].macho)
  const header = read(0, 64)
  if (platform === 'linux') {
    const ET_EXEC = 2
    const ET_DYN = 3
    return (
      header.readUInt32BE(0) === 0x7f454c46 &&
      header[4] === 2 &&
      header[5] === 1 && // ELF64, little endian
      [ET_EXEC, ET_DYN].includes(header.readUInt16LE(16)) &&
      header.readUInt16LE(18) === cpu[arch].elf
    )
  }
  if (platform !== 'win32' || header.readUInt16LE(0) !== 0x5a4d) return false
  const pe = read(header.readUInt32LE(0x3c), 26)
  const characteristics = pe.readUInt16LE(22)
  const IMAGE_FILE_EXECUTABLE_IMAGE = 0x0002
  const IMAGE_FILE_DLL = 0x2000
  const PE32_PLUS = 0x20b
  return (
    pe.readUInt32LE(0) === 0x4550 &&
    pe.readUInt16LE(4) === cpu[arch].pe &&
    (characteristics & IMAGE_FILE_EXECUTABLE_IMAGE) !== 0 &&
    (characteristics & IMAGE_FILE_DLL) === 0 &&
    pe.readUInt16LE(24) === PE32_PLUS
  )
}

function checkBinary(file, target, packed = false) {
  const { platform, arch } = target
  try {
    const stat = packed ? fs.lstatSync(file) : fs.statSync(file)
    if (!stat.isFile()) throw new Error('expected a regular file')
    if (packed && platform !== 'win32' && (stat.mode & 0o7777) !== 0o755) {
      throw new Error('expected executable mode 0755')
    }
    const fd = fs.openSync(file, 'r')
    try {
      if (!matchesTarget(fd, stat.size, target)) throw new Error('wrong architecture or format')
    } finally {
      fs.closeSync(fd)
    }
  } catch (error) {
    throw new Error(`[rust-cli] invalid ${platform}-${arch} binary at ${file}: ${error.message}`, {
      cause: error
    })
  }
}

/**
 * Stage an optional prebuilt CLI. An architecture override takes precedence over
 * LODY_BUNDLE_RUST_CLI_BIN, then LODY_BUNDLE_RUST_CLI=1 selects a Cargo release.
 * @param {{platform: string, arch: string}} target
 * @param {{env?: NodeJS.ProcessEnv, dir?: string, hostSync?: boolean}} options
 * Only host sync may defer a foreign override until the target's beforePack.
 */
export function stageRustCli(
  target,
  { env = process.env, dir = stagedCliDir, hostSync = false } = {}
) {
  const { platform, arch } = target
  const name = binaryName(platform)
  const dest = path.join(dir, name)
  const clearStage = (keep) => {
    for (const file of ['lody', 'lody.exe']) {
      if (file !== keep) fs.rmSync(path.join(dir, file), { force: true })
    }
  }
  if (!requested(env)) return clearStage()
  if (!cpu[arch] || !rustOs[platform])
    throw new Error(`[rust-cli] unsupported target ${platform}-${arch}`)

  const key = `LODY_BUNDLE_RUST_CLI_BIN_${arch.toUpperCase()}`
  let source = env[key]?.trim() || env.LODY_BUNDLE_RUST_CLI_BIN?.trim()
  if (!source && env.LODY_BUNDLE_RUST_CLI?.trim() === '1') {
    const root = path.resolve(env.CARGO_TARGET_DIR?.trim() || cargoTargetDir)
    const triple = `${cpu[arch].rust}-${rustOs[platform]}`
    source = path.join(root, triple, 'release', name)
    if (matchesHost(target) && !fs.existsSync(source)) source = path.join(root, 'release', name)
  }
  if (!source && hostSync) return clearStage()
  if (!source) throw new Error(`[rust-cli] missing ${key} for ${platform}-${arch}`)
  checkBinary(source, target)
  fs.mkdirSync(dir, { recursive: true })
  const temp = fs.mkdtempSync(path.join(dir, '.rust-cli-'))
  try {
    const copy = path.join(temp, name)
    fs.copyFileSync(source, copy)
    if (platform !== 'win32') fs.chmodSync(copy, 0o755)
    fs.renameSync(copy, dest)
    clearStage(name)
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
  console.log(`[rust-cli] staged ${platform}-${arch} at ${dest}`)
}

/**
 * Verify the actual asarUnpack output before signing, including both entry
 * points when the target can run on this host.
 * @param {string} packedCliDir
 * @param {{platform: string, arch: string}} target
 */
export function verifyPackedRustCli(packedCliDir, target, env = process.env) {
  if (!requested(env)) return
  const file = path.join(packedCliDir, binaryName(target.platform))
  checkBinary(file, target, true)
  if (!matchesHost(target)) {
    console.log(`[rust-cli] checked ${target.platform}-${target.arch} headers only (cross-build)`)
    return
  }

  for (const [arg, output] of [
    ['--version', /^lody \d+\./],
    ['--help', /Usage: lody\b/]
  ]) {
    const result = spawnSync(file, [arg], {
      encoding: 'utf8',
      timeout: 30_000,
      killSignal: 'SIGKILL',
      windowsHide: true
    })
    if (result.error || result.status !== 0 || !output.test(result.stdout)) {
      const detail = [result.error?.message, result.stderr, result.stdout]
        .filter(Boolean)
        .join('\n')
      throw new Error(
        `[rust-cli] ${file} ${arg} failed (exit ${result.status}): ${detail.slice(-2000)}`
      )
    }
    console.log(`[rust-cli] packaged ${arg} OK (${result.stdout.trim().split('\n')[0]})`)
  }
}
