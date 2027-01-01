import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  REQUIRED_SELFTEST_FEATURES,
  resolveSelftestArtifactPaths,
  verifySelftestProfileStamp,
  writeSelftestProfileStamp
} from '../../cli-rs/scripts/selftest-profile-stamp.mjs'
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

function populateFakeSelftestArtifacts(targetDir, electronDir, profile, tag = profile) {
  const paths = resolveSelftestArtifactPaths({ targetDir, profile, electronDir })
  for (const [key, artifactPath] of Object.entries(paths)) {
    mkdirSync(path.dirname(artifactPath), { recursive: true })
    writeFileSync(artifactPath, `${tag}:${key}\n`, 'utf8')
    if (key === 'appServerBin' || key === 'rustCliBin') {
      chmodSync(artifactPath, 0o755)
    }
  }
  return paths
}

void test('selftest profile stamp blocks profile mixing, target mismatch, artifact tampering, and dev-custody', () => {
  const root = makeTempDir('lody-selftest-stamp-')
  try {
    const debugTarget = path.join(root, 'target-debug')
    const releaseTarget = path.join(root, 'target-release')
    const electronDir = path.join(root, 'electron')
    const stampPath = path.join(electronDir, '.cache', 'cloud-next-selftest-profile.json')

    // Missing stamp fails LODY_SKIP_BUILD=1 verification.
    assert.throws(
      () =>
        verifySelftestProfileStamp({
          stampPath,
          expectedProfile: 'debug',
          expectedTargetDir: debugTarget,
          electronDir
        }),
      /selftest build stamp is missing/u
    )

    // Populate both debug and release binaries on disk while Electron/Wasm is stamped as release.
    populateFakeSelftestArtifacts(debugTarget, electronDir, 'debug', 'debug-v1')
    const releasePaths = populateFakeSelftestArtifacts(
      releaseTarget,
      electronDir,
      'release',
      'release-v1'
    )

    // dev-custody must always be rejected.
    assert.throws(
      () =>
        writeSelftestProfileStamp({
          stampPath,
          profile: 'release',
          targetDir: releaseTarget,
          electronDir,
          features: `${REQUIRED_SELFTEST_FEATURES},lody-app-server/dev-custody`
        }),
      /dev-custody/u
    )

    writeSelftestProfileStamp({
      stampPath,
      profile: 'release',
      targetDir: releaseTarget,
      electronDir
    })

    // Matching release verification succeeds.
    const verified = verifySelftestProfileStamp({
      stampPath,
      expectedProfile: 'release',
      expectedTargetDir: releaseTarget,
      electronDir
    })
    assert.equal(verified.profile, 'release')
    assert.equal(verified.devCustody, false)

    // Requesting debug with LODY_SKIP_BUILD=1 fails even though debug binaries exist on disk.
    assert.throws(
      () =>
        verifySelftestProfileStamp({
          stampPath,
          expectedProfile: 'debug',
          expectedTargetDir: debugTarget,
          electronDir
        }),
      /profile mismatch.*requested LODY_SELFTEST_PROFILE='debug'.*profile 'release'/u
    )

    // Requesting a different CARGO_TARGET_DIR with the same profile fails.
    assert.throws(
      () =>
        verifySelftestProfileStamp({
          stampPath,
          expectedProfile: 'release',
          expectedTargetDir: path.join(root, 'other-target'),
          electronDir
        }),
      /CARGO_TARGET_DIR mismatch/u
    )

    // Overwriting shared wasm bundle (e.g., from another script/profile) invalidates the stamp.
    writeFileSync(releasePaths.wasmBundleBg, 'overwritten-debug-wasm\n', 'utf8')
    assert.throws(
      () =>
        verifySelftestProfileStamp({
          stampPath,
          expectedProfile: 'release',
          expectedTargetDir: releaseTarget,
          electronDir
        }),
      /artifact 'wasmBundleBg'.*modified/u
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

void test('start-cloud-next-selftest.sh defaults to release and supports explicit debug override', () => {
  if (process.platform === 'win32') return
  const scriptPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../cli-rs/scripts/start-cloud-next-selftest.sh'
  )
  const root = makeTempDir('lody-selftest-default-profile-')
  try {
    const baseEnv = {
      ...process.env,
      HOME: path.join(root, 'home'),
      LODY_SELFTEST_ROOT: path.join(root, 'selftest-root'),
      VITE_CONVEX_DEPLOY_URL: 'http://127.0.0.1:19443',
      VITE_CONVEX_SITE_URL: 'http://127.0.0.1:19443',
      VITE_SERVER_URL: 'http://127.0.0.1:19443',
      VITE_SITE_URL: 'http://127.0.0.1:19443',
      LODY_SKIP_BUILD: '1'
    }
    delete baseEnv.LODY_SELFTEST_PROFILE

    // Invalid profile is rejected before building or checking stamps.
    const invalid = spawnSync('bash', [scriptPath], {
      encoding: 'utf8',
      env: { ...baseEnv, LODY_SELFTEST_PROFILE: 'invalid-profile' }
    })
    assert.notEqual(invalid.status, 0)
    assert.match(invalid.stderr, /Invalid LODY_SELFTEST_PROFILE='invalid-profile'/u)

    // Unset LODY_SELFTEST_PROFILE defaults to release.
    const defaultRun = spawnSync('bash', [scriptPath], {
      encoding: 'utf8',
      env: { ...baseEnv, CARGO_TARGET_DIR: path.join(root, 'target-default') }
    })
    assert.notEqual(defaultRun.status, 0)
    assert.match(
      defaultRun.stderr,
      /requested LODY_SELFTEST_PROFILE='release'|build 'release' artifacts|CARGO_TARGET_DIR mismatch/u
    )

    // Explicit LODY_SELFTEST_PROFILE=debug still selects debug.
    const debugRun = spawnSync('bash', [scriptPath], {
      encoding: 'utf8',
      env: {
        ...baseEnv,
        LODY_SELFTEST_PROFILE: 'debug',
        CARGO_TARGET_DIR: path.join(root, 'target-debug')
      }
    })
    assert.notEqual(debugRun.status, 0)
    assert.match(
      debugRun.stderr,
      /requested LODY_SELFTEST_PROFILE='debug'|build 'debug' artifacts|CARGO_TARGET_DIR mismatch/u
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
