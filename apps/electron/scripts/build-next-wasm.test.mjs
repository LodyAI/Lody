import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  defaultCanonicalWasmOutDir,
  ensureCanonicalNextWasm,
  isCanonicalWasmStale,
  parseBuildNextWasmArgs
} from './build-next-wasm.mjs'

function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

function writeFileWithMtime(filePath, content, mtimeSeconds) {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
  const time = new Date(mtimeSeconds * 1000)
  utimesSync(filePath, time, time)
}

function writeBundleWithMtime(outDir, mtimeSeconds) {
  writeFileWithMtime(
    path.join(outDir, 'lody_next_wasm.js'),
    'export default function init() {}',
    mtimeSeconds
  )
  writeFileWithMtime(path.join(outDir, 'lody_next_wasm_bg.wasm'), 'wasm-bytes', mtimeSeconds)
}

void test('parseBuildNextWasmArgs skips standalone -- separator forwarded by pnpm run', () => {
  assert.deepEqual(parseBuildNextWasmArgs(['--', '--force']), {
    force: true,
    release: undefined,
    require: undefined,
    outDir: undefined
  })
  assert.deepEqual(parseBuildNextWasmArgs(['--']), {
    force: false,
    release: undefined,
    require: undefined,
    outDir: undefined
  })
  assert.deepEqual(parseBuildNextWasmArgs(['--force', '--', '--release']), {
    force: true,
    release: true,
    require: undefined,
    outDir: undefined
  })
})

void test('isCanonicalWasmStale compares tracked Rust sources against the oldest bundle file', () => {
  const repo = makeTempDir('lody-next-wasm-stale-')
  try {
    const outDir = defaultCanonicalWasmOutDir(repo)
    assert.equal(isCanonicalWasmStale(repo, outDir), true)

    // Bundle without any Rust sources under repoRoot is not considered stale.
    writeBundleWithMtime(outDir, 1_700_000_100)
    assert.equal(isCanonicalWasmStale(repo, outDir), false)

    // Sources older than the bundle keep it fresh.
    writeFileWithMtime(
      path.join(repo, 'apps', 'cli-rs', 'Cargo.toml'),
      '[workspace]\n',
      1_700_000_050
    )
    writeFileWithMtime(
      path.join(repo, 'apps', 'cli-rs', 'Cargo.lock'),
      'version = 4\n',
      1_700_000_060
    )
    const protocolRs = path.join(
      repo,
      'apps',
      'cli-rs',
      'crates',
      'lody-app-protocol',
      'src',
      'nested',
      'lib.rs'
    )
    writeFileWithMtime(protocolRs, 'pub fn ok() {}\n', 1_700_000_090)
    assert.equal(isCanonicalWasmStale(repo, outDir), false)

    // Updating a tracked .rs file newer than lody_next_wasm_bg.wasm marks the bundle stale.
    writeFileWithMtime(protocolRs, 'pub fn updated() {}\n', 1_700_000_200)
    assert.equal(isCanonicalWasmStale(repo, outDir), true)

    // If only lody_next_wasm_bg.wasm is newer, an older lody_next_wasm.js still counts as stale.
    const newerBg = new Date(1_700_000_300 * 1000)
    utimesSync(path.join(outDir, 'lody_next_wasm_bg.wasm'), newerBg, newerBg)
    assert.equal(isCanonicalWasmStale(repo, outDir), true)

    // Updating lody_next_wasm.js past the newest source restores freshness.
    const newerJs = new Date(1_700_000_300 * 1000)
    utimesSync(path.join(outDir, 'lody_next_wasm.js'), newerJs, newerJs)
    assert.equal(isCanonicalWasmStale(repo, outDir), false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

void test('ensureCanonicalNextWasm rebuilds automatically without force when Rust sources are newer', () => {
  const repo = makeTempDir('lody-next-wasm-rebuild-')
  try {
    const outDir = defaultCanonicalWasmOutDir(repo)
    const protocolRs = path.join(
      repo,
      'apps',
      'cli-rs',
      'crates',
      'lody-app-protocol',
      'src',
      'lib.rs'
    )
    writeFileWithMtime(protocolRs, 'pub fn v1() {}\n', 1_700_000_100)
    writeBundleWithMtime(outDir, 1_700_000_200)

    const skippedCalls = []
    const skipped = ensureCanonicalNextWasm({
      repoRoot: repo,
      outDir,
      env: {},
      spawn: (cmd, args) => {
        skippedCalls.push([cmd, args])
        return { status: 0 }
      }
    })
    assert.deepEqual(skipped, { built: false, present: true, outDir })
    assert.deepEqual(skippedCalls, [])

    // Touch the Rust source past the bundle mtime; rebuild must run with force=false.
    writeFileWithMtime(protocolRs, 'pub fn v2() {}\n', 1_700_000_300)
    const builtWasmPath = path.join(
      repo,
      'apps',
      'cli-rs',
      'target',
      'wasm32-unknown-unknown',
      'debug',
      'lody_next_wasm.wasm'
    )
    const rebuildCalls = []
    const rebuilt = ensureCanonicalNextWasm({
      repoRoot: repo,
      outDir,
      force: false,
      env: {},
      spawn: (cmd, args) => {
        rebuildCalls.push({ cmd, args })
        if (cmd === 'cargo') {
          writeFileWithMtime(builtWasmPath, 'built-wasm-v2', 1_700_000_400)
          return { status: 0 }
        }
        if (cmd === 'wasm-bindgen') {
          writeBundleWithMtime(outDir, 1_700_000_400)
          return { status: 0 }
        }
        return { status: 1, stderr: 'unexpected command' }
      }
    })
    assert.deepEqual(rebuilt, { built: true, present: true, outDir })
    assert.deepEqual(
      rebuildCalls.map((call) => call.cmd),
      ['cargo', 'wasm-bindgen']
    )
    assert.equal(isCanonicalWasmStale(repo, outDir), false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
