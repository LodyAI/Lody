import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { buildNotificationPermission, buildWindowButtons } from './build-mac-addons.mjs'

import {
  stagedRoostBindingPath,
  stagedRoostDir,
  stagedNodePtyBindingPath,
  stagedNodePtySpawnHelperPath,
  stagedNodeModulesDir,
  stagedSqliteBindingPath
} from './cli-native-deps.mjs'
import {
  hasCodeSigningCredentials,
  shouldAdHocSignSparkleApp,
  shouldInjectSparklePublicKey,
  sparkleInfoPlistPath
} from './sparkle-packaging.mjs'
import {
  assertPackagedAppServerBinary,
  resolveBuilderReleaseChannel
} from './app-server-packaging.mjs'
import {
  assertPackagedCanonicalNextWasm,
  probePackagedCanonicalNextWasm
} from './build-next-wasm.mjs'
import {
  NEXT_TEST_CHANNEL,
  assertPackagedNextTestArtifactIsolation
} from '../next-test-identity.mjs'
import {
  assertPackagedRustCliBinary,
  defaultInheritEntitlementsPath,
  isRustCliPackagingRequired,
  signMacPackagedRustCliBinary
} from './rust-cli-packaging.mjs'

export function prepareAndVerifyPackagedRustCli({
  packedCliDir,
  resourcesDir,
  platform,
  archName,
  entitlementsPath = defaultInheritEntitlementsPath,
  hasSigningCredentials = hasCodeSigningCredentials(process.env),
  hostPlatform = process.platform,
  env = process.env,
  fsImpl = fs,
  spawn = spawnSync
}) {
  const rustCheck = assertPackagedRustCliBinary({
    packedCliDir,
    resourcesDir,
    platform,
    arch: archName,
    required: isRustCliPackagingRequired(env),
    hostPlatform,
    fsImpl,
    spawn
  })
  if (rustCheck.present) {
    console.log(`[rust-cli] verified packaged binary at ${rustCheck.binaryPath}`)
    if ((platform === 'darwin' || platform === 'mas') && hostPlatform === 'darwin') {
      const signInfo = signMacPackagedRustCliBinary({
        binaryPath: rustCheck.binaryPath,
        entitlementsPath,
        hasSigningCredentials,
        env,
        fsImpl,
        spawn
      })
      console.log(
        `[rust-cli] codesigned macOS binary with hardened runtime (identity=${signInfo.identity})`
      )
    }
  } else {
    console.log(
      `[rust-cli] skipped Rust CLI binary verification for ${platform}-${archName} (not staged and LODY_REQUIRE_RUST_CLI is not set)`
    )
  }
  return rustCheck
}

/**
 * `lody-app-server` rides along in Nightly/Canary builds only. Verify it where it ships,
 * sign it like the bundled `lody`, and fail when any other build carries a copy.
 */
export function prepareAndVerifyPackagedAppServer({
  packedCliDir,
  resourcesDir,
  platform,
  archName,
  channel,
  entitlementsPath = defaultInheritEntitlementsPath,
  hasSigningCredentials = hasCodeSigningCredentials(process.env),
  hostPlatform = process.platform,
  env = process.env,
  fsImpl = fs,
  spawn = spawnSync
}) {
  const appServerCheck = assertPackagedAppServerBinary({
    packedCliDir,
    resourcesDir,
    platform,
    arch: archName,
    channel,
    hostPlatform,
    fsImpl,
    spawn
  })
  if (appServerCheck.present) {
    console.log(`[app-server] verified packaged binary at ${appServerCheck.binaryPath}`)
    if ((platform === 'darwin' || platform === 'mas') && hostPlatform === 'darwin') {
      const signInfo = signMacPackagedRustCliBinary({
        binaryPath: appServerCheck.binaryPath,
        entitlementsPath,
        hasSigningCredentials,
        env,
        fsImpl,
        spawn
      })
      console.log(
        `[app-server] codesigned macOS binary with hardened runtime (identity=${signInfo.identity})`
      )
    }
  }
  return appServerCheck
}

/**
 * Verifies packaged `lody-next-wasm` inside `app.asar`: always checks structure
 * (single binary, no duplicate base64-inlined JS chunk, valid WASM magic, wired loader)
 * and, on matching build hosts, loads and instantiates the WASM directly from `app.asar`.
 */
export function prepareAndVerifyPackagedNextWasm({
  resourcesDir,
  cliRuntimePath,
  platform,
  archName,
  channel,
  required,
  hostPlatform = process.platform,
  hostArch = process.arch,
  env = process.env,
  fsImpl = fs,
  spawn = spawnSync
}) {
  const wasmCheck = assertPackagedCanonicalNextWasm({
    resourcesDir,
    channel,
    required,
    env,
    fsImpl
  })
  if (!wasmCheck.present) {
    return { ...wasmCheck, probed: false }
  }
  console.log(
    `[next-wasm] verified packaged app.asar assets: ${wasmCheck.jsFileName} + ${wasmCheck.wasmFileName} (${wasmCheck.wasmByteLength} bytes, no duplicate)`
  )
  if (platform === 'mas' || platform !== hostPlatform || archName !== hostArch || !cliRuntimePath) {
    return { ...wasmCheck, probed: false }
  }
  const probe = probePackagedCanonicalNextWasm({
    cliRuntimePath,
    resourcesDir,
    jsFileName: wasmCheck.jsFileName,
    wasmFileName: wasmCheck.wasmFileName,
    bgUrlJsFileName: wasmCheck.bgUrlJsFileName,
    env,
    spawn
  })
  console.log(
    `[next-wasm-smoke] loaded and instantiated packaged WASM from app.asar (${probe.output})`
  )
  return { ...wasmCheck, probed: true }
}

const ARCH_NAMES = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' }
const SMOKE_TIMEOUT_MS = 120_000
const DEEPSEEK_PACKAGED_ASSETS = [
  'deepseek-acp.js',
  ...['standard', 'ptc', 'minimal', 'cordis'].map((preset) =>
    path.join('deepseek-agent-presets', `${preset}.yml`)
  )
]

function assertPackagedDeepSeekAssets(packedCliDir) {
  const missing = DEEPSEEK_PACKAGED_ASSETS.filter(
    (relativePath) => !fs.existsSync(path.join(packedCliDir, relativePath))
  )
  if (missing.length > 0) {
    throw new Error(
      `[embedded-cli] missing DeepSeek Harness assets after pack: ${missing.join(', ')}`
    )
  }
  console.log('[embedded-cli] DeepSeek Harness adapter and presets are packaged')
}

/**
 * Two jobs, in order, before code signing:
 *
 * 1. Copy the staged resources/cli/node_modules into the packed app next to
 *    the embedded CLI. electron-builder's file collector ignores arbitrary
 *    nested node_modules directories (it only collects node_modules via the
 *    app's dependency graph), so the staging cannot ride along with `files`.
 * 2. Assert provider assets, then launch the packaged CLI runtime in
 *    ELECTRON_RUN_AS_NODE mode against app.asar.unpacked/resources/cli/index.js
 *    exactly like production autostart does, so missing assets or externals and
 *    ABI-mismatched bindings fail the build instead of crash-looping on user
 *    machines. The runtime probe runs only when the target matches the build host.
 */
export default async function afterPack(context) {
  const archName = ARCH_NAMES[context.arch]
  const platform = context.electronPlatformName

  const productFilename = context.packager.appInfo.productFilename
  let binaryPath
  let resourcesDir
  if (platform === 'darwin' || platform === 'mas') {
    const appDir = path.join(context.appOutDir, `${productFilename}.app`)
    binaryPath = path.join(appDir, 'Contents', 'MacOS', productFilename)
    resourcesDir = path.join(appDir, 'Contents', 'Resources')
    // Compile for this target before the app and its nested binaries are signed.
    buildNotificationPermission(resourcesDir, archName)
    buildWindowButtons(resourcesDir, archName)
  } else {
    const executableName =
      context.packager.platformSpecificBuildOptions?.executableName ?? productFilename
    binaryPath = path.join(
      context.appOutDir,
      platform === 'win32' ? `${executableName}.exe` : executableName
    )
    resourcesDir = path.join(context.appOutDir, 'resources')
  }
  const releaseChannel = resolveBuilderReleaseChannel(context.packager.config)
  const publicEdKey = process.env.SPARKLE_ED_PUBLIC_KEY
  if (
    releaseChannel !== NEXT_TEST_CHANNEL &&
    typeof publicEdKey === 'string' &&
    shouldInjectSparklePublicKey({ platform, publicEdKey })
  ) {
    const plistPath = sparkleInfoPlistPath({
      appOutDir: context.appOutDir,
      productFilename
    })
    if (!fs.existsSync(plistPath)) {
      throw new Error(`[sparkle] missing Info.plist: ${plistPath}`)
    }
    const key = publicEdKey.trim()
    // Must run before electron-builder signs: SUPublicEDKey is part of the sealed Info.plist.
    const injectResult = spawnSync(
      'plutil',
      ['-replace', 'SUPublicEDKey', '-string', key, plistPath],
      { encoding: 'utf8' }
    )
    if (injectResult.error || injectResult.status !== 0) {
      throw new Error(
        `[sparkle] failed to inject SUPublicEDKey: ${injectResult.error?.message ?? injectResult.stderr ?? injectResult.stdout}`
      )
    }
  }

  const cliRuntimePath = resolvePackedCliRuntimePath({
    binaryPath,
    productFilename,
    resourcesDir,
    platform
  })

  const packedCliDir = path.join(resourcesDir, 'app.asar.unpacked', 'resources', 'cli')
  const cliEntry = path.join(packedCliDir, 'index.js')
  if (!fs.existsSync(cliEntry)) {
    throw new Error(`[embedded-cli] missing expected path: ${cliEntry}`)
  }
  const packedCliManifest = JSON.parse(
    fs.readFileSync(path.join(packedCliDir, 'package.json'), 'utf8')
  )
  const expectedCliVersion =
    typeof packedCliManifest?.version === 'string' ? packedCliManifest.version.trim() : ''
  const desktopBuildVersion = context.packager.config?.extraMetadata?.lodyBuild?.version
  if (!expectedCliVersion || (desktopBuildVersion && expectedCliVersion !== desktopBuildVersion)) {
    throw new Error(
      `[embedded-cli] packaged package.json version (${expectedCliVersion || 'missing'}) ` +
        `does not match expected desktop build version (${desktopBuildVersion ?? 'non-empty'})`
    )
  }
  assertPackagedDeepSeekAssets(packedCliDir)
  // beforePack staged both native bindings for this exact target, so mirror their
  // staged-relative locations rather than guessing the per-platform file names here.
  const nativeTarget = { platform: platform === 'mas' ? 'darwin' : platform, arch: archName }
  const packedNodeModulesDir = path.join(packedCliDir, 'node_modules')
  const packedFromStaged = (stagedPath) =>
    path.join(packedNodeModulesDir, path.relative(stagedNodeModulesDir, stagedPath))
  const packedBindingPath = packedFromStaged(stagedSqliteBindingPath(nativeTarget))
  const packedNodePtyBindingPath = packedFromStaged(stagedNodePtyBindingPath(nativeTarget))
  fs.cpSync(stagedNodeModulesDir, packedNodeModulesDir, {
    recursive: true,
    force: true
  })
  if (!fs.existsSync(packedBindingPath)) {
    throw new Error(`[embedded-cli] sqlite binding missing after copy: ${packedBindingPath}`)
  }
  if (!fs.existsSync(packedNodePtyBindingPath)) {
    throw new Error(
      `[embedded-cli] node-pty binding missing after copy: ${packedNodePtyBindingPath}`
    )
  }
  if (platform === 'darwin' || platform === 'mas') {
    const packedSpawnHelperPath = packedFromStaged(stagedNodePtySpawnHelperPath(nativeTarget))
    if (!fs.existsSync(packedSpawnHelperPath)) {
      throw new Error(
        `[embedded-cli] node-pty spawn-helper missing after copy: ${packedSpawnHelperPath}`
      )
    }
  }
  const packedRoostDir = packedFromStaged(stagedRoostDir)
  for (const file of ['package.json', 'client.mjs', 'worker.mjs', 'binding.cjs']) {
    if (!fs.existsSync(path.join(packedRoostDir, file))) {
      throw new Error(`[roost] packaged runtime is missing ${file} in ${packedRoostDir}`)
    }
  }
  const packedRoostBinding = packedFromStaged(stagedRoostBindingPath(nativeTarget))
  if (!fs.existsSync(packedRoostBinding)) {
    throw new Error(`[roost] packaged binding missing: ${packedRoostBinding}`)
  }
  const packedSorbetDir = path.join(packedNodeModulesDir, '@sorbetai', 'acp')
  assertPackagedSorbetRuntime(packedSorbetDir, nativeTarget)
  const packedCliAssetsDir = path.join(packedCliDir, 'assets')
  if (fs.existsSync(packedCliAssetsDir)) {
    const duplicateLoroAssets = fs
      .readdirSync(packedCliAssetsDir)
      .filter((name) => name.startsWith('loro-crdt-') && name.endsWith('.wasm'))
    if (duplicateLoroAssets.length > 0) {
      throw new Error(
        `[embedded-cli] duplicate bundled Loro WASM in assets (use node_modules/loro-crdt/nodejs): ${duplicateLoroAssets.join(', ')}`
      )
    }
  }
  // This is the main process's installed package, separate from CLI staging.
  // Keep a cross-host structural gate even when the runtime probe cannot run.
  const mainSqliteDir = path.join(
    resourcesDir,
    'app.asar.unpacked',
    'node_modules',
    'better-sqlite3'
  )
  for (const relativePath of [
    path.join('lib', 'database.js'),
    path.join('prebuilds', path.basename(stagedSqliteBindingPath(nativeTarget)))
  ]) {
    if (!fs.existsSync(path.join(mainSqliteDir, relativePath))) {
      throw new Error(
        `[main-native-storage-smoke] SQLite package missing after unpack: ${relativePath}`
      )
    }
  }
  console.log(`[embedded-cli] copied runtime node_modules into ${packedCliDir}`)

  const rustCheck = prepareAndVerifyPackagedRustCli({
    packedCliDir,
    resourcesDir,
    platform,
    archName
  })
  const appServerCheck = prepareAndVerifyPackagedAppServer({
    packedCliDir,
    resourcesDir,
    platform,
    archName,
    channel: releaseChannel
  })
  const nextWasmCheck = assertPackagedCanonicalNextWasm({
    resourcesDir,
    channel: releaseChannel
  })
  if (nextWasmCheck.present) {
    console.log(
      `[next-wasm] verified packaged app.asar assets: ${nextWasmCheck.jsFileName} + ${nextWasmCheck.wasmFileName} (${nextWasmCheck.wasmByteLength} bytes, no duplicate)`
    )
  }
  if (releaseChannel === NEXT_TEST_CHANNEL) {
    assertPackagedNextTestArtifactIsolation({
      appOutDir: context.appOutDir,
      resourcesDir,
      productFilename,
      platform
    })
    console.log(
      `[next-test] verified isolated packaged artifact (${productFilename}, no URL schemes, no updater)`
    )
  }

  if (
    shouldAdHocSignSparkleApp({
      platform,
      hasCodeSigningCredentials: hasCodeSigningCredentials(process.env)
    })
  ) {
    const { adHocSignAfterPack } = await import('electron-sparkle-updater/builder')
    await adHocSignAfterPack(context)
    if (rustCheck.present && process.platform === 'darwin') {
      const postAdHocVerify = spawnSync(
        'codesign',
        ['--verify', '--strict', rustCheck.binaryPath],
        {
          encoding: 'utf8'
        }
      )
      if (postAdHocVerify.error || postAdHocVerify.status !== 0) {
        throw new Error(
          `[rust-cli] codesign verification failed after ad-hoc app signing: ${postAdHocVerify.error?.message ?? postAdHocVerify.stderr}`
        )
      }
    }
    if (appServerCheck.present && process.platform === 'darwin') {
      const postAdHocVerify = spawnSync(
        'codesign',
        ['--verify', '--strict', appServerCheck.binaryPath],
        { encoding: 'utf8' }
      )
      if (postAdHocVerify.error || postAdHocVerify.status !== 0) {
        throw new Error(
          `[app-server] codesign verification failed after ad-hoc app signing: ${postAdHocVerify.error?.message ?? postAdHocVerify.stderr}`
        )
      }
    }
  }

  // Locale gate (Windows): Chromium loads every UI string from
  // locales/<lang>.pak. If the `electronLanguages` filter leaves the Windows
  // package without the locale the OS resolves to, the renderer fatally crashes
  // (exit -36861) the first time it renders localized UI — e.g. the "Choose
  // File" button of an `<input type=file>` (Electron #45251). Windows .pak files
  // use hyphenated names (en-US.pak), not the macOS underscore form (en_US), so
  // fail the build here instead of shipping a guaranteed crash. Pure fs check,
  // so it runs even for cross-host Windows builds (unlike the CLI smoke test).
  if (platform === 'win32') {
    const localesDir = path.join(context.appOutDir, 'locales')
    const paks = fs.existsSync(localesDir)
      ? fs.readdirSync(localesDir).filter((name) => name.endsWith('.pak'))
      : []
    if (!paks.includes('en-US.pak')) {
      throw new Error(
        `[locales] Windows package is missing locales/en-US.pak (found: ${paks.join(', ') || 'none'}). ` +
          `Chromium would crash the renderer (-36861) on localized UI. Check ` +
          `electronLanguages in electron-builder.yml — Windows .pak files use ` +
          `hyphenated names (en-US), not the macOS underscore form (en_US).`
      )
    }
    console.log(`[locales] Windows package includes ${paks.length} locale .pak file(s)`)
  }

  if (platform === 'mas') return
  if (platform !== process.platform || archName !== process.arch) {
    console.log(
      `[embedded-cli-smoke] skipped for ${platform}-${archName} (build host is ` +
        `${process.platform}-${process.arch})`
    )
    return
  }

  if (!fs.existsSync(cliRuntimePath)) {
    throw new Error(`[embedded-cli-smoke] missing expected runtime path: ${cliRuntimePath}`)
  }

  const result = spawnSync(cliRuntimePath, [cliEntry, '--help'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: SMOKE_TIMEOUT_MS,
    windowsHide: true
  })

  if (result.error || result.status !== 0) {
    const detail = [result.error?.message, result.stderr, result.stdout]
      .filter(Boolean)
      .join('\n')
      .slice(-4000)
    throw new Error(
      `[embedded-cli-smoke] embedded CLI failed to start (exit ${String(result.status)}) — ` +
        `the packaged app would crash-loop on CLI autostart.\n${detail}`
    )
  }

  const versionSmoke = spawnSync(cliRuntimePath, [cliEntry, '--version'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: SMOKE_TIMEOUT_MS,
    windowsHide: true
  })
  const reportedCliVersion = (versionSmoke.stdout ?? '').trim()
  if (
    versionSmoke.error ||
    versionSmoke.status !== 0 ||
    reportedCliVersion !== expectedCliVersion
  ) {
    const detail = [versionSmoke.error?.message, versionSmoke.stderr, versionSmoke.stdout]
      .filter(Boolean)
      .join('\n')
      .slice(-4000)
    throw new Error(
      `[embedded-cli-smoke] embedded CLI --version mismatch or failure ` +
        `(exit ${String(versionSmoke.status)}, reported ${JSON.stringify(reportedCliVersion)}, expected ${JSON.stringify(expectedCliVersion)}).\n${detail}`
    )
  }
  console.log(`[embedded-cli-smoke] packaged CLI --version OK (${reportedCliVersion})`)

  if (rustCheck.present) {
    const rustSmoke = spawnSync(rustCheck.binaryPath, ['--version'], {
      env: { ...process.env, LODY_DISABLE_SHELL_ENV: '1' },
      encoding: 'utf8',
      timeout: SMOKE_TIMEOUT_MS,
      windowsHide: true
    })
    if (rustSmoke.error || rustSmoke.status !== 0) {
      const detail = [rustSmoke.error?.message, rustSmoke.stderr, rustSmoke.stdout]
        .filter(Boolean)
        .join('\n')
        .slice(-4000)
      throw new Error(
        `[rust-cli-smoke] packaged Rust CLI failed --version (exit ${String(rustSmoke.status)}).\n${detail}`
      )
    }
    console.log(`[rust-cli-smoke] packaged Rust CLI --version OK (${rustSmoke.stdout.trim()})`)
  }

  if (appServerCheck.present) {
    const appServerSmoke = spawnSync(appServerCheck.binaryPath, ['--version'], {
      env: { ...process.env, LODY_DISABLE_SHELL_ENV: '1' },
      encoding: 'utf8',
      timeout: SMOKE_TIMEOUT_MS,
      windowsHide: true
    })
    if (appServerSmoke.error || appServerSmoke.status !== 0) {
      const detail = [appServerSmoke.error?.message, appServerSmoke.stderr, appServerSmoke.stdout]
        .filter(Boolean)
        .join('\n')
        .slice(-4000)
      throw new Error(
        `[app-server-smoke] packaged lody-app-server failed --version (exit ${String(appServerSmoke.status)}).\n${detail}`
      )
    }
    console.log(
      `[app-server-smoke] packaged lody-app-server --version OK (${appServerSmoke.stdout.trim()})`
    )
  }

  if (nextWasmCheck.present) {
    const nextWasmProbe = probePackagedCanonicalNextWasm({
      cliRuntimePath,
      resourcesDir,
      jsFileName: nextWasmCheck.jsFileName,
      wasmFileName: nextWasmCheck.wasmFileName,
      bgUrlJsFileName: nextWasmCheck.bgUrlJsFileName
    })
    console.log(
      `[next-wasm-smoke] loaded and instantiated packaged WASM from app.asar (${nextWasmProbe.output})`
    )
  }

  const roostProbe = spawnSync(
    cliRuntimePath,
    [path.join(import.meta.dirname, 'roost-runtime-probe.mjs'), packedRoostDir],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
      timeout: SMOKE_TIMEOUT_MS,
      windowsHide: true
    }
  )
  if (
    roostProbe.error ||
    roostProbe.status !== 0 ||
    !roostProbe.stdout.includes('roost-binding-ok')
  ) {
    const detail = [roostProbe.error?.message, roostProbe.stderr, roostProbe.stdout]
      .filter(Boolean)
      .join('\n')
      .slice(-4000)
    throw new Error(`[roost] packaged SQLite/Worker probe failed: ${detail}`)
  }
  console.log('[roost] packaged native Worker wrote and reopened SQLite history')

  const nodePtyProbe = [
    `const { createRequire } = require('node:module');`,
    `const os = require('node:os');`,
    `const req = createRequire(${JSON.stringify(path.resolve(cliEntry))});`,
    `const pty = req('@lydell/node-pty');`,
    `if (typeof pty.spawn !== 'function') throw new Error('node-pty spawn export missing');`,
    `const marker = 'node-pty-spawn-ok';`,
    `const isWindows = process.platform === 'win32';`,
    `const shell = isWindows ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';`,
    `const args = isWindows ? ['/d', '/s', '/c', 'echo ' + marker] : ['-lc', 'echo ' + marker];`,
    `let output = '';`,
    `const env = { ...process.env, TERM: 'xterm-256color' };`,
    `if (!env.PATH) env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';`,
    `const term = pty.spawn(shell, args, { cwd: os.tmpdir(), env, cols: 80, rows: 24, name: 'xterm-256color' });`,
    `const timeout = setTimeout(() => { try { term.kill(); } catch {} console.error('node-pty spawn timed out'); process.exit(1); }, 15000);`,
    `term.onData((data) => { output += data; process.stdout.write(data); });`,
    `term.onExit(({ exitCode, signal }) => { clearTimeout(timeout); if (exitCode !== 0 || !output.includes(marker)) { console.error('node-pty spawn probe failed', { exitCode, signal, output }); process.exit(1); } console.log('node-pty-ok'); process.exit(0); });`
  ].join('')
  const nodePtyProbeResult = spawnSync(cliRuntimePath, ['-e', nodePtyProbe], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: SMOKE_TIMEOUT_MS,
    windowsHide: true
  })
  if (
    nodePtyProbeResult.error ||
    nodePtyProbeResult.status !== 0 ||
    !nodePtyProbeResult.stdout.includes('node-pty-ok')
  ) {
    const detail = [
      nodePtyProbeResult.error?.message,
      nodePtyProbeResult.stderr,
      nodePtyProbeResult.stdout
    ]
      .filter(Boolean)
      .join('\n')
      .slice(-4000)
    throw new Error(
      `[embedded-cli-smoke] node-pty failed to spawn a pty in the packed app ` +
        `(exit ${String(nodePtyProbeResult.status)}).\n${detail}`
    )
  }

  // better-sqlite3 dlopens its binding lazily inside the Database constructor, so
  // the --help boot above proves module resolution but not the binding. Open a real
  // in-memory database through the packed binary to catch a missing or corrupt
  // prebuild — and, since 13.0.2 has no install script, there is no build/Release
  // fallback that could quietly paper over a mis-staged prebuilds/ directory.
  const bindingProbe = [
    `const { createRequire } = require('node:module');`,
    `const req = createRequire(${JSON.stringify(path.resolve(cliEntry))});`,
    `const Database = req('better-sqlite3');`,
    `const db = new Database(':memory:');`,
    `db.exec('CREATE TABLE t(a)');`,
    `db.prepare('INSERT INTO t VALUES (?)').run(1);`,
    `if (db.prepare('SELECT COUNT(*) AS c FROM t').get().c !== 1) throw new Error('probe query failed');`,
    `db.close();`,
    `console.log('sqlite-binding-ok');`
  ].join('')
  const probeResult = spawnSync(cliRuntimePath, ['-e', bindingProbe], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: SMOKE_TIMEOUT_MS,
    windowsHide: true
  })
  if (
    probeResult.error ||
    probeResult.status !== 0 ||
    !probeResult.stdout.includes('sqlite-binding-ok')
  ) {
    const detail = [probeResult.error?.message, probeResult.stderr, probeResult.stdout]
      .filter(Boolean)
      .join('\n')
      .slice(-4000)
    throw new Error(
      `[embedded-cli-smoke] better-sqlite3 binding failed to load in the packed app ` +
        `(exit ${String(probeResult.status)}).\n${detail}`
    )
  }

  // Resolve from app.asar, not resources/cli: the main-process bundle has a
  // separate dependency graph and may inline a broken loader even when the CLI
  // and an external require('better-sqlite3') both work.
  const mainSmokeEntry = path.join(
    resourcesDir,
    'app.asar',
    'out',
    'main',
    'native-storage-smoke.js'
  )
  const mainSmoke = spawnSync(
    cliRuntimePath,
    [
      '-e',
      `require(${JSON.stringify(mainSmokeEntry)}).runNativeStorageSmoke().then(() => console.log('main-native-storage-ok'), error => { console.error(error); process.exitCode = 1 })`
    ],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
      timeout: SMOKE_TIMEOUT_MS,
      windowsHide: true
    }
  )
  if (
    mainSmoke.error ||
    mainSmoke.status !== 0 ||
    !mainSmoke.stdout.includes('main-native-storage-ok')
  ) {
    const detail = [mainSmoke.error?.message, mainSmoke.stderr, mainSmoke.stdout]
      .filter(Boolean)
      .join('\n')
      .slice(-4000)
    throw new Error(`[main-native-storage-smoke] packaged E2EE storage failed: ${detail}`)
  }
  console.log('[main-native-storage-smoke] E2EE SQLite and encrypted custody wrote and reopened')

  const sorbetManifest = JSON.parse(
    fs.readFileSync(path.join(packedSorbetDir, 'package.json'), 'utf8')
  )
  const sorbetSmoke = spawnSync(
    cliRuntimePath,
    [path.join(packedSorbetDir, 'dist', 'stdio-cli.js'), '--version'],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
      timeout: SMOKE_TIMEOUT_MS,
      windowsHide: true
    }
  )
  if (
    sorbetSmoke.error ||
    sorbetSmoke.status !== 0 ||
    sorbetSmoke.stdout.trim() !== sorbetManifest.version
  ) {
    const detail = [sorbetSmoke.error?.message, sorbetSmoke.stderr, sorbetSmoke.stdout]
      .filter(Boolean)
      .join('\n')
      .slice(-4000)
    throw new Error(
      `[embedded-cli-smoke] bundled Sorbet failed --version in the packed app ` +
        `(exit ${String(sorbetSmoke.status)}).\n${detail}`
    )
  }
  console.log(`[sorbet] packaged bundled runtime --version OK (${sorbetSmoke.stdout.trim()})`)

  if (platform === 'win32' && archName !== 'ia32') {
    const koffiProbe = [
      `const { createRequire } = require('node:module');`,
      `const { pathToFileURL } = require('node:url');`,
      `const path = require('node:path');`,
      `const sorbetRoot = ${JSON.stringify(path.resolve(packedSorbetDir))};`,
      `const cjsKoffi = createRequire(path.join(sorbetRoot, 'dist', 'index.js'))('koffi');`,
      `if (typeof cjsKoffi.load !== 'function') throw new Error('koffi CJS load missing');`,
      `import(pathToFileURL(path.join(sorbetRoot, 'node_modules', 'koffi', 'index.js')).href).then(({ default: esmKoffi }) => {`,
      `  if (typeof esmKoffi?.load !== 'function') throw new Error('koffi ESM load missing');`,
      `  esmKoffi.load('kernel32.dll');`,
      `  console.log('sorbet-koffi-ok');`,
      `}, (error) => { console.error(error); process.exitCode = 1; });`
    ].join('')
    const koffiProbeResult = spawnSync(cliRuntimePath, ['-e', koffiProbe], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '' },
      encoding: 'utf8',
      timeout: SMOKE_TIMEOUT_MS,
      windowsHide: true
    })
    if (
      koffiProbeResult.error ||
      koffiProbeResult.status !== 0 ||
      !koffiProbeResult.stdout.includes('sorbet-koffi-ok')
    ) {
      const detail = [
        koffiProbeResult.error?.message,
        koffiProbeResult.stderr,
        koffiProbeResult.stdout
      ]
        .filter(Boolean)
        .join('\n')
        .slice(-4000)
      throw new Error(
        `[embedded-cli-smoke] bundled Sorbet koffi binding failed to load kernel32.dll in the packed app ` +
          `(exit ${String(koffiProbeResult.status)}).\n${detail}`
      )
    }
    console.log('[sorbet] packaged bundled runtime Windows koffi probe OK')
  }

  await probePackagedSorbetProxyStartup({
    cliRuntimePath,
    packedSorbetDir,
    expectedVersion: sorbetManifest.version,
    platform
  })

  console.log(`[embedded-cli-smoke] OK for ${platform}-${archName} (boot + native bindings)`)
}

async function probePackagedSorbetProxyStartup({
  cliRuntimePath,
  packedSorbetDir,
  expectedVersion,
  platform
}) {
  const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-sorbet-proxy-smoke-'))
  const dataDir = path.join(probeRoot, 'data')
  const workDir = path.join(probeRoot, 'work')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(workDir, { recursive: true })
  const entry = path.join(packedSorbetDir, 'dist', 'stdio-cli.js')
  try {
    const outcome = await new Promise((resolve, reject) => {
      const child = spawn(cliRuntimePath, [entry, '--standalone', '--no-session-title'], {
        cwd: workDir,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          HOME: probeRoot,
          SORBET_DATA_DIR: dataDir,
          SORBET_OBSERVABILITY_RECORDING: 'false',
          SORBET_OBSERVABILITY_CONFIG: '',
          HTTP_PROXY: 'http://127.0.0.1:7890',
          HTTPS_PROXY: 'http://127.0.0.1:7890',
          NO_PROXY: 'localhost,127.0.0.1',
          NODE_PATH: ''
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      })
      let stdout = ''
      let stderr = ''
      let initResponse
      let settled = false
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        if (!settled) {
          settled = true
          reject(new Error(`Timed out waiting for packaged Sorbet proxy initialize:\n${stderr}`))
        }
      }, 30_000)
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString()
        let newlineIndex
        while ((newlineIndex = stdout.indexOf('\n')) !== -1) {
          const line = stdout.slice(0, newlineIndex).trim()
          stdout = stdout.slice(newlineIndex + 1)
          if (!line) continue
          try {
            const msg = JSON.parse(line)
            if (msg.id === 1) {
              initResponse = msg
              child.stdin.end()
            }
          } catch {}
        }
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString()
      })
      child.on('error', (error) => {
        clearTimeout(timer)
        if (!settled) {
          settled = true
          reject(error)
        }
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (settled) return
        settled = true
        resolve({ code, stderr, initResponse })
      })
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: 1, clientCapabilities: {} }
        })}\n`
      )
    })

    if (
      outcome.code === 0 &&
      outcome.initResponse?.result?.agentInfo?.name === 'sorbet-acp' &&
      outcome.initResponse?.result?.agentInfo?.version === expectedVersion
    ) {
      console.log(`[sorbet] packaged bundled runtime proxy ACP initialize OK (${expectedVersion})`)
      return
    }
    if (
      (platform === 'linux' || platform === 'win32') &&
      outcome.stderr.includes('Required OS sandbox is unavailable') &&
      !/^\s*TypeError:/m.test(outcome.stderr)
    ) {
      console.log(
        '[sorbet] packaged bundled runtime proxy init passed (OS sandbox unavailable on host)'
      )
      return
    }
    throw new Error(
      `[embedded-cli-smoke] bundled Sorbet failed ACP initialize under HTTPS_PROXY ` +
        `(exit ${String(outcome.code)}).\n${outcome.stderr.slice(-4000)}`
    )
  } finally {
    fs.rmSync(probeRoot, { recursive: true, force: true })
  }
}

function assertPackagedSorbetRuntime(packedSorbetDir, { platform, arch }) {
  const requiredPaths = [
    'package.json',
    path.join('dist', 'stdio-cli.js'),
    path.join('dist', 'acp-service.js'),
    path.join('dist', 'build-id'),
    path.join('dist', 'filesystem-worker.js'),
    path.join('dist', 'image-worker.js'),
    path.join('dist', 'isolate-worker.mjs'),
    path.join('dist', 'plugin', 'codemode.js'),
    path.join('dist', 'plugin', 'runtime.js'),
    path.join('node_modules', 'effect', 'package.json'),
    path.join('node_modules', '@anthropic-ai', 'sandbox-runtime', 'dist', 'index.js'),
    path.join('node_modules', '@anthropic-ai', 'sandbox-runtime', 'dist', 'sandbox', 'index.js'),
    path.join('node_modules', '@silvia-odwyer', 'photon-node', 'photon_rs_bg.wasm')
  ]
  for (const relativePath of requiredPaths) {
    if (!fs.existsSync(path.join(packedSorbetDir, relativePath))) {
      throw new Error(`[sorbet] packaged runtime is missing ${relativePath} in ${packedSorbetDir}`)
    }
  }
  if (fs.existsSync(path.join(packedSorbetDir, 'node_modules', 'effect', 'dist', 'http-api'))) {
    throw new Error('[sorbet] packaged effect must not include http-api')
  }
  const distFiles = fs.readdirSync(path.join(packedSorbetDir, 'dist'))
  if (distFiles.some((name) => name.startsWith('typescript-'))) {
    throw new Error('[sorbet] packaged dist must not bundle typescript')
  }
  const openAiResponsesChunks = distFiles.filter(
    (name) => name.startsWith('openai-responses-') && name.endsWith('.js')
  )
  if (openAiResponsesChunks.length !== 1) {
    throw new Error(
      `[sorbet] expected exactly 1 openai-responses chunk, found ${openAiResponsesChunks.length}: ${openAiResponsesChunks.join(', ')}`
    )
  }
  const chunksByHash = new Map()
  for (const name of distFiles) {
    if (!name.endsWith('.js')) continue
    const buf = fs.readFileSync(path.join(packedSorbetDir, 'dist', name))
    if (buf.length < 4096) continue
    const digest = createHash('sha256').update(buf).digest('hex')
    const prev = chunksByHash.get(digest)
    if (prev) {
      throw new Error(
        `[sorbet] duplicate bundled dist chunks (${buf.length} bytes): ${prev} == ${name}`
      )
    }
    chunksByHash.set(digest, name)
  }
  const sorbetScopeDir = path.join(packedSorbetDir, 'node_modules', '@sorbetai')
  const connectorDirs = fs.existsSync(sorbetScopeDir)
    ? fs
        .readdirSync(sorbetScopeDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.startsWith('acp-'))
        .map((entry) => entry.name)
    : []
  if (platform === 'win32') {
    if (connectorDirs.length > 0) {
      throw new Error(`[sorbet] unexpected Windows connector dirs: ${connectorDirs.join(', ')}`)
    }
  } else {
    const expectedConnector = `acp-${platform}-${arch}`
    if (
      connectorDirs.length !== 1 ||
      connectorDirs[0] !== expectedConnector ||
      !fs.existsSync(path.join(sorbetScopeDir, expectedConnector, 'bin', 'sorbet-acp-connector'))
    ) {
      throw new Error(
        `[sorbet] packaged connector mismatch for ${platform}-${arch}: found [${connectorDirs.join(', ')}]`
      )
    }
  }
  const srtVendorDir = path.join(
    packedSorbetDir,
    'node_modules',
    '@anthropic-ai',
    'sandbox-runtime',
    'vendor'
  )
  const hasSeccomp = fs.existsSync(path.join(srtVendorDir, 'seccomp'))
  const hasSrtWin = fs.existsSync(path.join(srtVendorDir, 'srt-win'))
  if (platform === 'darwin') {
    if (hasSeccomp || hasSrtWin) {
      throw new Error('[sorbet] darwin package must not include Linux seccomp or Windows srt-win')
    }
  } else if (platform === 'linux') {
    if (hasSrtWin || !fs.existsSync(path.join(srtVendorDir, 'seccomp', arch, 'apply-seccomp'))) {
      throw new Error(`[sorbet] linux-${arch} package missing apply-seccomp or includes srt-win`)
    }
  } else if (platform === 'win32') {
    if (hasSeccomp || !fs.existsSync(path.join(srtVendorDir, 'srt-win', arch, 'srt-win.exe'))) {
      throw new Error(`[sorbet] win32-${arch} package missing srt-win.exe or includes seccomp`)
    }
  }
  const koffiDir = path.join(packedSorbetDir, 'node_modules', 'koffi')
  const koromixScopeDir = path.join(packedSorbetDir, 'node_modules', '@koromix')
  if (platform === 'win32') {
    const requiredKoffiPaths = [
      'package.json',
      'index.js',
      'index.cjs',
      path.join('src', 'koffi', 'index.js'),
      path.join('src', 'koffi', 'src', 'static.js')
    ]
    for (const relPath of requiredKoffiPaths) {
      if (!fs.existsSync(path.join(koffiDir, relPath))) {
        throw new Error(`[sorbet] win32-${arch} package missing node_modules/koffi/${relPath}`)
      }
    }
    const koromixDirs = fs.existsSync(koromixScopeDir)
      ? fs
          .readdirSync(koromixScopeDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
      : []
    const expectedKoromixDir = `koffi-win32-${arch}`
    if (
      koromixDirs.length !== 1 ||
      koromixDirs[0] !== expectedKoromixDir ||
      !fs.existsSync(path.join(koromixScopeDir, expectedKoromixDir, 'index.js')) ||
      !fs.existsSync(path.join(koromixScopeDir, expectedKoromixDir, `win32_${arch}`, 'koffi.node'))
    ) {
      throw new Error(
        `[sorbet] win32-${arch} package koffi binding mismatch: found [${koromixDirs.join(', ')}]`
      )
    }
  } else if (fs.existsSync(koffiDir) || fs.existsSync(koromixScopeDir)) {
    throw new Error(`[sorbet] ${platform}-${arch} package must not include Windows koffi runtime`)
  }
}

function resolvePackedCliRuntimePath({ binaryPath, productFilename, resourcesDir, platform }) {
  if (platform !== 'darwin' && platform !== 'mas') {
    return binaryPath
  }

  const helperExecutable = `${productFilename} Helper`
  const helperPath = path.resolve(
    resourcesDir,
    '..',
    'Frameworks',
    `${helperExecutable}.app`,
    'Contents',
    'MacOS',
    helperExecutable
  )
  if (!fs.existsSync(helperPath)) {
    throw new Error(`[embedded-cli-smoke] missing expected macOS helper path: ${helperPath}`)
  }

  return helperPath
}
