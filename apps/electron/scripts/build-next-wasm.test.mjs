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
  assertPackagedCanonicalNextWasm,
  defaultCanonicalWasmOutDir,
  ensureCanonicalNextWasm,
  isCanonicalWasmStale,
  parseBuildNextWasmArgs,
  readAsarArchiveIndex
} from './build-next-wasm.mjs'
import { resolveBuildAppWasmPlan } from './build-app.mjs'
import { prepareAndVerifyPackagedNextWasm } from './eb-after-pack.mjs'
import { createLocalNextPackagingPlan } from './package-next-local.mjs'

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

/** Writes a minimal valid Electron ASAR file containing `out/renderer/assets/<name>`. */
function writeSyntheticAppAsar(asarPath, assetBuffers) {
  const entries = {}
  const chunks = []
  let offset = 0
  for (const [name, data] of Object.entries(assetBuffers)) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')
    entries[name] = { size: buf.length, offset: String(offset) }
    chunks.push(buf)
    offset += buf.length
  }
  const headerJson = JSON.stringify({
    files: {
      out: {
        files: {
          renderer: {
            files: {
              assets: { files: entries }
            }
          }
        }
      }
    }
  })
  const jsonBuf = Buffer.from(headerJson, 'utf8')
  const paddedLen = Math.ceil(jsonBuf.length / 4) * 4
  const headerPayloadSize = 4 + paddedLen
  const headerPickleSize = 4 + headerPayloadSize
  const headerBuf = Buffer.alloc(16 + paddedLen)
  headerBuf.writeUInt32LE(4, 0)
  headerBuf.writeUInt32LE(headerPickleSize, 4)
  headerBuf.writeUInt32LE(headerPayloadSize, 8)
  headerBuf.writeUInt32LE(jsonBuf.length, 12)
  jsonBuf.copy(headerBuf, 16)
  mkdirSync(path.dirname(asarPath), { recursive: true })
  writeFileSync(asarPath, Buffer.concat([headerBuf, ...chunks]))
}

const VALID_WASM_BYTES = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])

void test('resolveBuildAppWasmPlan enables release canonical Wasm for cloud nightly and leaves local/stable/staging untouched', () => {
  assert.deepEqual(resolveBuildAppWasmPlan({}), {
    platform: 'local',
    channel: null,
    shouldBuild: false,
    required: false,
    release: false
  })
  assert.deepEqual(
    resolveBuildAppWasmPlan({ VITE_LODY_PLATFORM: 'cloud', LODY_ENV: 'production' }),
    {
      platform: 'cloud',
      channel: null,
      shouldBuild: false,
      required: false,
      release: false
    }
  )
  assert.deepEqual(resolveBuildAppWasmPlan({ VITE_LODY_PLATFORM: 'cloud', LODY_ENV: 'staging' }), {
    platform: 'cloud',
    channel: null,
    shouldBuild: false,
    required: false,
    release: false
  })
  assert.deepEqual(
    resolveBuildAppWasmPlan({
      VITE_LODY_PLATFORM: 'cloud',
      LODY_ENV: 'production',
      LODY_RELEASE_CHANNEL: 'nightly'
    }),
    {
      platform: 'cloud',
      channel: 'nightly',
      shouldBuild: true,
      required: true,
      release: true
    }
  )
  assert.deepEqual(resolveBuildAppWasmPlan({ LODY_BUILD_CANONICAL_WASM: '1' }), {
    platform: 'local',
    channel: null,
    shouldBuild: true,
    required: false,
    release: false
  })
})

void test('assertPackagedCanonicalNextWasm inspects app.asar, rejects missing/duplicate/corrupt Wasm, and keeps non-Next builds passing', () => {
  const root = makeTempDir('lody-next-asar-check-')
  try {
    const resourcesDir = path.join(root, 'Resources')
    const asarPath = path.join(resourcesDir, 'app.asar')

    // Non-Next build without Wasm passes cleanly; Nightly fails loudly.
    writeSyntheticAppAsar(asarPath, {
      'index-aaa.js': 'console.log("stable")'
    })
    assert.equal(
      readAsarArchiveIndex(asarPath).header.files.out.files.renderer.files.assets.files[
        'index-aaa.js'
      ].size,
      21
    )
    assert.deepEqual(
      assertPackagedCanonicalNextWasm({ resourcesDir, channel: 'stable', env: {} }),
      {
        present: false,
        required: false,
        jsFileName: null,
        wasmFileName: null,
        bgUrlJsFileName: null,
        wasmByteLength: 0
      }
    )
    assert.throws(
      () => assertPackagedCanonicalNextWasm({ resourcesDir, channel: 'nightly', env: {} }),
      /\[next-wasm\] missing packaged lody-next-wasm bundle/u
    )

    // Valid single-copy Wasm bundle in app.asar passes and records exact file names.
    writeSyntheticAppAsar(asarPath, {
      'index-aaa.js': 'import("./lody_next_wasm-111.js");import("./lody_next_wasm_bg-222.js");',
      'lody_next_wasm-111.js':
        'export default function init(){ return new URL("lody_next_wasm_bg-222.wasm", import.meta.url); }',
      'lody_next_wasm_bg-222.js':
        'export default ""+new URL("lody_next_wasm_bg-222.wasm", import.meta.url).href+"";',
      'lody_next_wasm_bg-222.wasm': VALID_WASM_BYTES
    })
    const ok = assertPackagedCanonicalNextWasm({ resourcesDir, channel: 'nightly', env: {} })
    assert.deepEqual(ok, {
      present: true,
      required: true,
      jsFileName: 'lody_next_wasm-111.js',
      wasmFileName: 'lody_next_wasm_bg-222.wasm',
      bgUrlJsFileName: 'lody_next_wasm_bg-222.js',
      wasmByteLength: VALID_WASM_BYTES.length
    })

    // Duplicate base64-inlined Wasm in lody_next_wasm_bg-*.js is rejected even when optional.
    writeSyntheticAppAsar(asarPath, {
      'index-aaa.js': 'import("./lody_next_wasm-111.js");',
      'lody_next_wasm-111.js':
        'export default function init(){ return new URL("lody_next_wasm_bg-222.wasm", import.meta.url); }',
      'lody_next_wasm_bg-222.js': 'export default "data:application/wasm;base64,AGFzbQEAAA==";',
      'lody_next_wasm_bg-222.wasm': VALID_WASM_BYTES
    })
    assert.throws(
      () => assertPackagedCanonicalNextWasm({ resourcesDir, channel: 'stable', env: {} }),
      /duplicate base64-inlined WASM detected/u
    )

    // Two .wasm binaries are rejected.
    writeSyntheticAppAsar(asarPath, {
      'index-aaa.js': 'import("./lody_next_wasm-111.js");',
      'lody_next_wasm-111.js':
        'export default function init(){ return new URL("lody_next_wasm_bg-222.wasm", import.meta.url); }',
      'lody_next_wasm_bg-222.wasm': VALID_WASM_BYTES,
      'lody_next_wasm_bg-333.wasm': VALID_WASM_BYTES
    })
    assert.throws(
      () => assertPackagedCanonicalNextWasm({ resourcesDir, channel: 'nightly', env: {} }),
      /expected exactly 1 lody_next_wasm_bg WASM binary/u
    )

    // Invalid WASM magic bytes are rejected.
    writeSyntheticAppAsar(asarPath, {
      'index-aaa.js': 'import("./lody_next_wasm-111.js");',
      'lody_next_wasm-111.js':
        'export default function init(){ return new URL("lody_next_wasm_bg-222.wasm", import.meta.url); }',
      'lody_next_wasm_bg-222.wasm': Buffer.from('not-a-wasm-binary', 'utf8')
    })
    assert.throws(
      () => assertPackagedCanonicalNextWasm({ resourcesDir, channel: 'nightly', env: {} }),
      /invalid or empty WASM binary/u
    )

    // Unreferenced lody_next_wasm JS (empty import.meta.glob) is rejected.
    writeSyntheticAppAsar(asarPath, {
      'index-aaa.js': 'console.log("glob empty")',
      'lody_next_wasm-111.js':
        'export default function init(){ return new URL("lody_next_wasm_bg-222.wasm", import.meta.url); }',
      'lody_next_wasm_bg-222.wasm': VALID_WASM_BYTES
    })
    assert.throws(
      () => assertPackagedCanonicalNextWasm({ resourcesDir, channel: 'nightly', env: {} }),
      /no renderer bundle chunk.*references lody_next_wasm-111\.js/u
    )

    // prepareAndVerifyPackagedNextWasm invokes runtime probe on matching host and skips on cross-host.
    writeSyntheticAppAsar(asarPath, {
      'index-aaa.js': 'import("./lody_next_wasm-111.js");import("./lody_next_wasm_bg-222.js");',
      'lody_next_wasm-111.js':
        'export default function init(){ return new URL("lody_next_wasm_bg-222.wasm", import.meta.url); }',
      'lody_next_wasm_bg-222.js':
        'export default ""+new URL("lody_next_wasm_bg-222.wasm", import.meta.url).href+"";',
      'lody_next_wasm_bg-222.wasm': VALID_WASM_BYTES
    })
    const probeCalls = []
    const probed = prepareAndVerifyPackagedNextWasm({
      resourcesDir,
      cliRuntimePath: '/fake/Lody Helper',
      platform: 'darwin',
      archName: 'arm64',
      hostPlatform: 'darwin',
      hostArch: 'arm64',
      channel: 'nightly',
      env: {},
      spawn: (cmd, args, opts) => {
        probeCalls.push({ cmd, args, env: opts.env })
        return { status: 0, stdout: 'next-wasm-ok:8\n', stderr: '' }
      }
    })
    assert.equal(probed.probed, true)
    assert.equal(probeCalls.length, 1)
    assert.equal(probeCalls[0].cmd, '/fake/Lody Helper')
    assert.equal(probeCalls[0].env.ELECTRON_RUN_AS_NODE, '1')

    const crossHost = prepareAndVerifyPackagedNextWasm({
      resourcesDir,
      cliRuntimePath: '/fake/Lody Helper',
      platform: 'linux',
      archName: 'x64',
      hostPlatform: 'darwin',
      hostArch: 'arm64',
      channel: 'nightly',
      env: {},
      spawn: () => {
        throw new Error('must not run runtime probe on cross-host build')
      }
    })
    assert.equal(crossHost.present, true)
    assert.equal(crossHost.probed, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

void test('createLocalNextPackagingPlan requires explicit cloud endpoints and configures fail-closed Next packaging', () => {
  assert.throws(
    () => createLocalNextPackagingPlan({ env: {}, platform: 'darwin', arch: 'arm64' }),
    /requires explicit VITE_CONVEX_DEPLOY_URL/u
  )
  const plan = createLocalNextPackagingPlan({
    argv: ['--dir'],
    platform: 'darwin',
    arch: 'arm64',
    gitHeadSha: 'b'.repeat(40),
    now: new Date('2027-01-02T00:00:00.000Z'),
    env: {
      VITE_CONVEX_DEPLOY_URL: 'http://127.0.0.1:18443',
      VITE_CONVEX_SITE_URL: 'http://127.0.0.1:18443',
      VITE_SERVER_URL: 'http://127.0.0.1:18443',
      VITE_SITE_URL: 'http://127.0.0.1:18443'
    }
  })
  assert.equal(plan.target, 'mac-arm64')
  assert.deepEqual(plan.packageArgs, [
    '--production',
    '--mac',
    '--arm64',
    '--publish',
    'never',
    '--dir'
  ])
  assert.equal(plan.env.LODY_RELEASE_CHANNEL, 'nightly')
  assert.equal(plan.env.LODY_REQUIRE_CANONICAL_WASM, '1')
  assert.equal(plan.env.LODY_RELEASE_WASM, '1')
  assert.equal(plan.env.LODY_NEXT_PACKAGE, '1')
  assert.equal(plan.env.CSC_IDENTITY_AUTO_DISCOVERY, 'false')
  assert.equal(plan.profile.channel, 'nightly')
})
