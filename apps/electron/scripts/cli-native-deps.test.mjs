import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  mkdtemp,
  mkdir,
  chmod,
  cp,
  readdir,
  readFile,
  realpath,
  writeFile,
  rm
} from 'node:fs/promises'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import { parse } from 'yaml'
import { selectMainSqlitePrebuild } from './eb-before-pack.mjs'
import {
  fetchNativeBinaryPackage,
  roostPrebuildFileName,
  stageRoostBinding,
  stageLoroRuntimePackage,
  stageSorbetRuntimePackage,
  installSorbetTargetBinaries,
  installEmbeddedKoffiBinding,
  stageEsbuildBinary
} from './cli-native-deps.mjs'
import { probeRoostRuntime } from './roost-runtime-probe.mjs'

const publishedSource = path.resolve(
  import.meta.dirname,
  '../../cli/node_modules/@loro-dev/roost-node'
)

test('desktop packages keep only the target SQLite binding and runtime client files', async () => {
  const appDir = path.resolve(import.meta.dirname, '..')
  const require = createRequire(import.meta.url)
  const builder = createRequire(require.resolve('electron-builder'))
  const lib = path.dirname(builder.resolve('app-builder-lib'))
  const { getMainFileMatchers, getNodeModuleFileMatcher } = builder(
    path.join(lib, 'fileMatcher.js')
  )
  const { doMergeConfigs } = builder(path.join(lib, 'util/config/config.js'))
  const { expandMacro } = builder(path.join(lib, 'util/macroExpander.js'))
  const sqlite = 'node_modules/better-sqlite3'
  const prebuilds = await readdir(path.join(appDir, sqlite, 'prebuilds'))
  for (const file of ['electron-builder.yml', 'electron-builder.cloud.yml']) {
    const config = doMergeConfigs([parse(await readFile(path.join(appDir, file), 'utf8'))])
    const info = {
      config,
      projectDir: appDir,
      buildResourcesDir: config.directories.buildResources,
      debugLogger: { isEnabled: false }
    }
    const out = path.join(appDir, config.directories.output)
    for (const [os, platform] of Object.entries({ mac: 'darwin', win: 'win32', linux: 'linux' })) {
      for (const arch of ['arm64', 'x64']) {
        selectMainSqlitePrebuild(config, { platform, arch })
        const expand = (pattern) => expandMacro(pattern, arch, {}, { os })
        const matchers = getMainFileMatchers(appDir, out, expand, config[os], { info }, out, false)
        for (const matcher of matchers) {
          const include = matcher.createFilter()
          const fileStat = { isDirectory: () => false }
          assert.ok(!include(path.join(out, 'previous.zip'), fileStat))
          assert.ok(!include(path.join(appDir, 'resources/icon-nightly-win.png'), fileStat))
          assert.ok(!include(path.join(appDir, 'native/window-buttons/layout.m'), fileStat))
          assert.ok(
            !include(path.join(appDir, 'native/window-buttons/build/window_buttons.node'), fileStat)
          )
          assert.ok(!include(path.join(appDir, 'native/notifications/permission.m'), fileStat))
          assert.ok(
            !include(
              path.join(appDir, 'native/notifications/build/notification_permission.node'),
              fileStat
            )
          )
        }
        const filter = getNodeModuleFileMatcher(
          appDir,
          out,
          expand,
          config[os],
          info
        ).createFilter()
        const ships = (relative) =>
          filter(path.join(appDir, relative), {
            moduleFullFilePath: path.normalize(relative),
            isDirectory: () => false
          })
        assert.deepEqual(
          prebuilds.filter((name) => ships(`${sqlite}/prebuilds/${name}`)),
          [`${platform}-${arch}.node`],
          `${file} ${platform}-${arch}`
        )
        assert.ok(ships(`${sqlite}/lib/binding.js`))
        assert.ok(!ships(`${sqlite}/deps/sqlite3/sqlite3.c`))
        assert.ok(!ships(`${sqlite}/src/better_sqlite3.cpp`))
        assert.ok(ships('node_modules/convex/dist/cjs/browser/index-node.js'))
        assert.ok(ships('node_modules/convex/dist/esm/browser/index.js'))
        assert.ok(!ships('node_modules/convex/dist/cli.bundle.cjs'))
        assert.ok(!ships('node_modules/convex/dist/cjs-types/index.d.ts'))
      }
    }
  }
})

async function postinstallFixture(directory, { installerExit = 0, sparkleExit = 0 } = {}) {
  const scripts = path.join(directory, 'scripts')
  const electron = path.join(directory, 'node_modules/electron')
  const bin = path.join(directory, 'node_modules/.bin')
  await Promise.all([scripts, electron, bin].map((dir) => mkdir(dir, { recursive: true })))
  for (const source of [
    'postinstall.mjs',
    'build-mac-addons.mjs',
    '../native/window-buttons/layout.m',
    '../native/notifications/permission.m'
  ]) {
    await cp(new URL(source, import.meta.url), path.join(scripts, source))
  }
  await writeFile(path.join(electron, 'package.json'), JSON.stringify({ main: 'index.js' }))
  await writeFile(path.join(electron, 'index.js'), '')
  await writeFile(
    path.join(electron, 'install.js'),
    `const fs = require('node:fs');
    if (${installerExit}) process.exit(${installerExit});
    fs.writeFileSync('electron-installed', 'ready');`
  )
  // Any accidental broad rebuild must fail the install, even when the Electron
  // binary and the separately owned macOS addon can both be prepared.
  for (const name of ['electron-builder', 'electron-builder.cmd']) {
    await writeFile(path.join(bin, name), '#!/usr/bin/env node\nprocess.exit(91)\n')
    await chmod(path.join(bin, name), 0o755)
  }
  const sparkle = path.join(bin, 'electron-sparkle-updater')
  await writeFile(
    sparkle,
    `#!/usr/bin/env node
    const fs = require('node:fs');
    if (!fs.existsSync('electron-installed')) process.exit(92);
    if (${sparkleExit}) process.exit(${sparkleExit});
    fs.writeFileSync('sparkle-installed', 'ready');`
  )
  await chmod(sparkle, 0o755)
  return (env = {}) =>
    spawnSync(process.execPath, [path.join(scripts, 'postinstall.mjs')], {
      cwd: directory,
      env: { ...process.env, LODY_SKIP_ELECTRON_POSTINSTALL: '0', ...env },
      encoding: 'utf8'
    })
}

test('desktop postinstall prepares Electron, macOS window buttons, notification permission and Sparkle without rebuilding dependencies', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'lody-native-postinstall-'))
  try {
    const install = await postinstallFixture(directory)
    const result = install()
    assert.equal(result.status, 0, result.stderr)
    assert.equal(await readFile(path.join(directory, 'electron-installed'), 'utf8'), 'ready')
    assert.equal(
      (await readdir(directory)).includes('sparkle-installed'),
      process.platform === 'darwin'
    )
    if (process.platform === 'darwin') {
      assert.equal(await readFile(path.join(directory, 'sparkle-installed'), 'utf8'), 'ready')
      const addon = createRequire(import.meta.url)(
        path.join(directory, 'native/notifications/build/notification_permission.node')
      )
      assert.equal(typeof addon.getPermissionStatus, 'function')
      assert.equal(typeof addon.requestPermission, 'function')
      const buttons = createRequire(import.meta.url)(
        path.join(directory, 'native/window-buttons/build/window_buttons.node')
      )
      assert.equal(buttons.setCompact(Buffer.alloc(8), true), false)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('desktop postinstall preserves explicit skip and native installer failures', async () => {
  for (const options of [
    { installerExit: 23, sparkleExit: 0 },
    ...(process.platform === 'darwin' ? [{ installerExit: 0, sparkleExit: 24 }] : [])
  ]) {
    const directory = await mkdtemp(path.join(tmpdir(), 'lody-native-postinstall-failure-'))
    try {
      const install = await postinstallFixture(directory, options)
      assert.equal(install({ LODY_SKIP_ELECTRON_POSTINSTALL: '1' }).status, 0)
      assert.equal((await readdir(directory)).includes('electron-installed'), false)
      const result = install()
      assert.equal(result.status, options.installerExit || options.sparkleExit, result.stderr)
      assert.equal((await readdir(directory)).includes('sparkle-installed'), false)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
})

test('staged Loro supports CommonJS resolution and ESM worker snapshot round trips without browser distributions', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'lody-loro-stage-'))
  try {
    const destination = path.join(directory, 'node_modules/loro-crdt')
    stageLoroRuntimePackage(
      path.resolve(import.meta.dirname, '../../cli/node_modules/loro-crdt'),
      destination
    )
    assert.deepEqual((await readdir(destination)).sort(), ['LICENSE', 'nodejs', 'package.json'])
    const nodejsEntries = await readdir(path.join(destination, 'nodejs'))
    assert.deepEqual(
      nodejsEntries.filter((name) => /\.(?:d\.[cm]?ts|map|md|markdown)$/i.test(name)),
      []
    )
    const require = createRequire(path.join(directory, 'probe.cjs'))
    const { LoroDoc } = require('loro-crdt')
    assert.equal(require.resolve('loro-crdt'), require.resolve('loro-crdt/nodejs'))
    const doc = new LoroDoc()
    doc.getText('text').insert(0, 'staged runtime')
    const workerPath = path.join(directory, 'worker.mjs')
    await writeFile(
      workerPath,
      `
      import { parentPort, workerData } from 'node:worker_threads'
      import { LoroDoc } from 'loro-crdt'
      const doc = new LoroDoc()
      doc.import(workerData)
      doc.getText('text').insert(14, ' works')
      parentPort.postMessage(doc.export({ mode: 'snapshot' }))
    `
    )
    const worker = new Worker(workerPath, { workerData: doc.export({ mode: 'snapshot' }) })
    try {
      const snapshot = await new Promise((resolve, reject) => {
        worker.once('message', resolve)
        worker.once('error', reject)
        worker.once('exit', (code) => reject(new Error(`Loro worker exited before reply: ${code}`)))
      })
      const restored = new LoroDoc()
      restored.import(snapshot)
      assert.equal(restored.getText('text').toString(), 'staged runtime works')
    } finally {
      await worker.terminate()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

async function packageFixture(directory, layout = 'split') {
  const source = path.join(directory, 'source')
  const destination = path.join(directory, 'staged')
  await cp(publishedSource, source, { recursive: true, dereference: true })
  await cp(publishedSource, destination, { recursive: true, dereference: true })
  const metadata = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'))
  const require = createRequire(path.join(await realpath(publishedSource), 'package.json'))
  const binaries = new Map()
  metadata.optionalDependencies = {}
  for (const platform of ['darwin', 'linux', 'win32']) {
    for (const arch of ['arm64', 'x64']) {
      const binary = roostPrebuildFileName({ platform, arch })
      const name = `@loro-dev/roost-node-${binary.slice('roost.'.length, -'.node'.length)}`
      // Only the host binding executes. Foreign targets use distinct selection fixtures.
      const bytes =
        platform === process.platform && arch === process.arch
          ? await readFile(require.resolve(name))
          : Buffer.from(`synthetic Roost binding for ${platform}-${arch}`)
      binaries.set(binary, bytes)
      if (layout === 'adjacent') {
        await writeFile(path.join(source, binary), bytes)
        continue
      }
      const child = path.join(source, 'node_modules', ...name.split('/'))
      await mkdir(child, { recursive: true })
      await writeFile(path.join(child, binary), bytes)
      await writeFile(
        path.join(child, 'package.json'),
        JSON.stringify({
          name,
          version: metadata.version,
          main: binary,
          os: [platform],
          cpu: [arch]
        })
      )
      metadata.optionalDependencies[name] = metadata.version
    }
  }
  await writeFile(path.join(source, 'package.json'), JSON.stringify(metadata))
  return { source, destination, metadata, binaries }
}

test('stages adjacent target fixtures and the installed host package, preserves Worker paths and reopens SQLite', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'lody-roost-stage-'))
  try {
    const { source, destination, binaries } = await packageFixture(directory, 'adjacent')
    for (const platform of ['darwin', 'linux', 'win32']) {
      for (const arch of ['arm64', 'x64']) {
        const target = { platform, arch }
        stageRoostBinding(source, destination, target)
        assert.deepEqual(
          (await readdir(destination)).filter((name) => name.endsWith('.node')),
          [roostPrebuildFileName(target)]
        )
        assert.deepEqual(
          await readFile(path.join(destination, roostPrebuildFileName(target))),
          binaries.get(roostPrebuildFileName(target))
        )
      }
    }
    const target = { platform: process.platform, arch: process.arch }
    stageRoostBinding(publishedSource, destination, target)
    await probeRoostRuntime(destination)
    assert.throws(
      () => stageRoostBinding(publishedSource, destination, { platform: 'linux', arch: 'armv7l' }),
      /No Roost native binding/
    )
    assert.throws(() => stageRoostBinding(directory, destination, target), /is missing/)
    // A rejected target cannot destroy the previously staged working runtime.
    await probeRoostRuntime(destination)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('stages installed split platform packages for all targets and retains a working runtime on version drift', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'lody-roost-split-stage-'))
  try {
    const { source, destination, binaries } = await packageFixture(directory)
    for (const platform of ['darwin', 'linux', 'win32']) {
      for (const arch of ['arm64', 'x64']) {
        const target = { platform, arch }
        stageRoostBinding(source, destination, target)
        assert.deepEqual(
          (await readdir(destination)).filter((file) => file.endsWith('.node')),
          [roostPrebuildFileName(target)]
        )
        assert.deepEqual(
          await readFile(path.join(destination, roostPrebuildFileName(target))),
          binaries.get(roostPrebuildFileName(target))
        )
      }
    }
    const target = { platform: process.platform, arch: process.arch }
    stageRoostBinding(source, destination, target)
    await probeRoostRuntime(destination)
    const name = `@loro-dev/roost-node-${roostPrebuildFileName(target).slice('roost.'.length, -'.node'.length)}`
    const metadata = path.join(source, 'node_modules', ...name.split('/'), 'package.json')
    const child = JSON.parse(await readFile(metadata, 'utf8'))
    child.version = '0.0.0'
    await writeFile(metadata, JSON.stringify(child))
    assert.throws(() => stageRoostBinding(source, destination, target), /version mismatch/)
    await probeRoostRuntime(destination)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('stages an exact downloaded split package and preserves the previous binding after a fetch failure', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'lody-roost-split-download-'))
  try {
    const { source, destination, metadata } = await packageFixture(directory)
    const target = { platform: process.platform, arch: process.arch }
    const name = `@loro-dev/roost-node-${roostPrebuildFileName(target).slice('roost.'.length, -'.node'.length)}`
    const downloaded = path.join(directory, 'downloaded')
    await cp(path.join(source, 'node_modules', ...name.split('/')), downloaded, { recursive: true })
    await rm(path.join(source, 'node_modules'), { recursive: true, force: true })
    stageRoostBinding(source, destination, target, {
      fetchBinaryPackage: (packageName, version) => {
        assert.equal(packageName, name)
        assert.equal(version, metadata.version)
        return { packageDir: downloaded, cleanup: () => {} }
      }
    })
    await probeRoostRuntime(destination)
    const binary = path.join(destination, roostPrebuildFileName(target))
    const before = await readFile(binary)
    assert.throws(
      () =>
        stageRoostBinding(source, destination, target, {
          fetchBinaryPackage: () => {
            throw new Error('fixture download unavailable')
          }
        }),
      /download unavailable/
    )
    assert.deepEqual(await readFile(binary), before)
    await probeRoostRuntime(destination)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

function fakeSpawn(calls) {
  return (_command, args, options) => {
    calls.push({ args, options })
    const prefix = args[args.indexOf('--prefix') + 1]
    const packageDir = path.join(prefix, 'node_modules', '@loro-dev', 'roost-node-darwin-arm64')
    fs.mkdirSync(packageDir, { recursive: true })
    fs.writeFileSync(path.join(packageDir, 'package.json'), '{}')
    return { status: 0 }
  }
}

void test('native binary install disables prefer-offline for its npm child', () => {
  const calls = []
  const result = fetchNativeBinaryPackage(
    '@loro-dev/roost-node-darwin-arm64',
    '0.3.1',
    fakeSpawn(calls),
    {}
  )
  try {
    assert.equal(calls.length, 1)
    assert.equal(calls[0].options.env.npm_config_prefer_offline, 'false')
  } finally {
    result.cleanup()
  }
})

void test('the inherited environment is preserved except for prefer-offline', () => {
  const calls = []
  const result = fetchNativeBinaryPackage(
    '@loro-dev/roost-node-darwin-arm64',
    '0.3.1',
    fakeSpawn(calls),
    {
      PATH: process.env.PATH,
      npm_config_registry: 'https://registry.npmjs.org/',
      npm_config_prefer_offline: 'true'
    }
  )
  try {
    assert.equal(calls.length, 1)
    assert.equal(calls[0].options.env.npm_config_registry, 'https://registry.npmjs.org/')
    assert.equal(calls[0].options.env.npm_config_prefer_offline, 'false')
  } finally {
    result.cleanup()
  }
})

test('staged Sorbet bundle runs version, live standalone ACP initialize, and external native/WASM modules outside the workspace', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lody-sorbet-package-'))
  try {
    const cliRoot = fileURLToPath(new URL('../../cli/', import.meta.url))
    const stagedNodeModules = path.join(root, 'node_modules')
    const stagedSorbetDir = path.join(stagedNodeModules, '@sorbetai', 'acp')
    await stageSorbetRuntimePackage(cliRoot, stagedNodeModules)
    installSorbetTargetBinaries(
      { platform: process.platform, arch: process.arch },
      { sorbetRoot: stagedSorbetDir, sourceRoot: cliRoot }
    )

    const sorbetPkg = JSON.parse(await readFile(path.join(stagedSorbetDir, 'package.json'), 'utf8'))
    const stagedFiles = []
    const walkStaged = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const entryPath = path.join(dir, entry.name)
        const stat = fs.lstatSync(entryPath)
        assert.equal(
          stat.isSymbolicLink(),
          false,
          `Unexpected symlink in staged tree: ${entryPath}`
        )
        if (stat.isDirectory()) {
          walkStaged(entryPath)
          continue
        }
        assert.equal(
          /\.(?:d\.[cm]?ts|map)$/i.test(entry.name),
          false,
          `Unexpected declaration or source map file: ${entryPath}`
        )
        stagedFiles.push(path.relative(stagedSorbetDir, entryPath))
      }
    }
    walkStaged(stagedSorbetDir)
    assert.equal(
      fs.existsSync(path.join(stagedSorbetDir, 'node_modules', 'effect', 'dist', 'http-api')),
      false
    )
    assert.equal(
      fs.existsSync(path.join(stagedSorbetDir, 'node_modules', 'koffi')),
      process.platform === 'win32'
    )
    assert.equal(
      fs.existsSync(path.join(stagedSorbetDir, 'node_modules', '@koromix')),
      process.platform === 'win32'
    )
    if (process.platform === 'win32') {
      assert.equal(
        fs.existsSync(
          path.join(
            stagedSorbetDir,
            'node_modules',
            '@koromix',
            `koffi-win32-${process.arch}`,
            `win32_${process.arch}`,
            'koffi.node'
          )
        ),
        true
      )
    }
    const distFiles = fs.readdirSync(path.join(stagedSorbetDir, 'dist'))
    assert.equal(fs.existsSync(path.join(stagedSorbetDir, 'dist', 'build-id')), true)
    assert.equal(fs.existsSync(path.join(stagedSorbetDir, 'dist', 'version')), true)
    assert.equal(fs.existsSync(path.join(stagedSorbetDir, 'dist', 'image-worker.js')), true)
    assert.equal(fs.existsSync(path.join(stagedSorbetDir, 'dist', 'plugin', 'runtime.js')), true)
    assert.equal(
      distFiles.some((name) => name.startsWith('typescript-')),
      false
    )
    assert.deepEqual(
      distFiles.filter((name) => name.startsWith('openai-responses-') && name.endsWith('.js'))
        .length,
      1,
      'Expected a single openai-responses provider chunk (no peer-split duplicate pi-ai/openai)'
    )
    assert.ok(
      stagedFiles.length < 1000,
      `Expected bundled Sorbet to have <1000 files, got ${stagedFiles.length}`
    )

    const entry = path.join(stagedSorbetDir, 'dist', 'stdio-cli.js')
    const dataDir = path.join(root, 'data')
    const versionResult = spawnSync(process.execPath, [entry, '--version'], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        SORBET_DATA_DIR: dataDir,
        NODE_PATH: '',
        npm_config_offline: 'true'
      },
      encoding: 'utf8',
      timeout: 20000
    })
    assert.equal(versionResult.status, 0, versionResult.stderr)
    assert.equal(versionResult.stdout.trim(), sorbetPkg.version)

    const expectedSrtWinExe = path.join(
      await realpath(stagedSorbetDir),
      'node_modules',
      '@anthropic-ai',
      'sandbox-runtime',
      'vendor',
      'srt-win',
      process.arch,
      'srt-win.exe'
    )
    const moduleProbeScript = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import { createRequire } from 'node:module';
      const req = createRequire(${JSON.stringify(path.join(stagedSorbetDir, 'dist', 'index.js'))});
      const photon = req('@silvia-odwyer/photon-node');
      assert.ok(photon.PhotonImage);
      const srt = await import(req.resolve('@anthropic-ai/sandbox-runtime'));
      assert.ok(srt.SandboxManager);
      assert.equal(srt.VENDORED_SRT_WIN_EXE, ${JSON.stringify(expectedSrtWinExe)});
      const deps =
        process.platform === 'win32'
          ? await srt.checkWindowsDependenciesAsync({
              srtWin: srt.resolveSrtWin({ path: srt.VENDORED_SRT_WIN_EXE })
            })
          : await srt.SandboxManager.checkDependenciesAsync();
      if (process.platform === 'linux') {
        assert.equal(
          deps.warnings.some((warning) => warning.includes('seccomp not available')),
          false,
          deps.warnings.join('; ')
        );
      }
      const eff = await import(req.resolve('effect'));
      assert.ok(eff.Effect);
      for (const subpath of ['effect/Effect', 'effect/http', 'effect/JsonSchema', 'effect/Schema', 'effect/Stream']) {
        const mod = await import(req.resolve(subpath));
        assert.ok(Object.keys(mod).length > 0, subpath);
      }
      const sorbetIndex = await import(${JSON.stringify(pathToFileURL(path.join(stagedSorbetDir, 'dist', 'index.js')).href)});
      assert.equal(typeof sorbetIndex.createSorbetAcpAgent, 'function');
      const ext = await import(${JSON.stringify(pathToFileURL(path.join(stagedSorbetDir, 'dist', 'extensions.js')).href)});
      assert.equal(ext.SORBET_CUSTOM_PROVIDERS_VERSION, 1);
      const distDir = ${JSON.stringify(path.join(stagedSorbetDir, 'dist'))};
      const distEntries = fs.readdirSync(distDir).filter((name) => name.endsWith('.js'));
      const undiciChunks = [];
      const hpaChunks = [];
      for (const name of distEntries) {
        const text = fs.readFileSync(distDir + '/' + name, 'utf8');
        assert.equal(
          text.includes('from"@azure/core-process"') || text.includes("from '@azure/core-process'"),
          false,
          'Expected @azure/core-process to be bundled cleanly in ' + name
        );
        if (text.includes('as EnvHttpProxyAgent') && text.includes('as getGlobalDispatcher')) {
          undiciChunks.push(name);
        }
        if (text.includes('as HttpsProxyAgent')) {
          hpaChunks.push(name);
        }
      }
      if (process.platform === 'win32' && process.arch !== 'ia32') {
        const cjsKoffi = req('koffi');
        assert.equal(typeof cjsKoffi.load, 'function');
        const { default: esmKoffi } = await import(
          ${JSON.stringify(pathToFileURL(path.join(stagedSorbetDir, 'node_modules', 'koffi', 'index.js')).href)}
        );
        assert.equal(typeof esmKoffi.load, 'function');
        esmKoffi.load('kernel32.dll');
      }
      assert.ok(undiciChunks.length > 0, 'Expected wrapped undici dynamic-import chunk');
      const undiciMod = await import(new URL(undiciChunks[0], ${JSON.stringify(pathToFileURL(path.join(stagedSorbetDir, 'dist', 'index.js')).href)}).href);
      assert.equal(typeof undiciMod.EnvHttpProxyAgent, 'function');
      assert.equal(typeof undiciMod.getGlobalDispatcher, 'function');
      assert.equal(typeof undiciMod.setGlobalDispatcher, 'function');
      assert.ok(hpaChunks.length > 0, 'Expected wrapped https-proxy-agent dynamic-import chunk');
      const hpaMod = await import(new URL(hpaChunks[0], ${JSON.stringify(pathToFileURL(path.join(stagedSorbetDir, 'dist', 'index.js')).href)}).href);
      assert.equal(typeof hpaMod.HttpsProxyAgent, 'function');
      console.log(JSON.stringify({ sandboxAvailable: deps.errors.length === 0, sandboxErrors: deps.errors }));
    `
    const moduleProbe = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', moduleProbeScript],
      {
        cwd: root,
        env: { PATH: process.env.PATH, NODE_PATH: '' },
        encoding: 'utf8',
        timeout: 20000
      }
    )
    assert.equal(moduleProbe.status, 0, moduleProbe.stderr)
    const moduleProbeLines = moduleProbe.stdout
      .trim()
      .split('\n')
      .filter((line) => line.length > 0)
    const { sandboxAvailable, sandboxErrors } = JSON.parse(
      moduleProbeLines[moduleProbeLines.length - 1]
    )
    if (process.platform === 'darwin') {
      assert.equal(sandboxAvailable, true)
    }

    const workDir = path.join(root, 'workspace')
    await mkdir(workDir, { recursive: true })
    if (sandboxAvailable) {
      const runAcpSession = (args, sessionDataDir, extraEnv = {}) =>
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [entry, ...args], {
            cwd: workDir,
            env: {
              PATH: process.env.PATH,
              HOME: root,
              OPENAI_API_KEY: 'sk-test-offline-key',
              SORBET_DATA_DIR: sessionDataDir,
              SORBET_OBSERVABILITY_RECORDING: 'false',
              SORBET_OBSERVABILITY_CONFIG: '',
              NODE_PATH: '',
              ...extraEnv
            },
            stdio: ['pipe', 'pipe', 'pipe']
          })
          let buffer = ''
          let stderr = ''
          let settled = false
          const responses = new Map()
          const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`)
          const timer = setTimeout(() => {
            child.kill('SIGKILL')
            if (!settled) {
              settled = true
              reject(new Error(`Timed out waiting for ACP session: ${stderr}`))
            }
          }, 25000)
          child.stdout.on('data', (chunk) => {
            buffer += chunk.toString()
            let newlineIndex
            while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
              const line = buffer.slice(0, newlineIndex).trim()
              buffer = buffer.slice(newlineIndex + 1)
              if (!line) continue
              const msg = JSON.parse(line)
              if (msg.id === undefined) continue
              responses.set(msg.id, msg)
              if (msg.id === 1) {
                send({
                  jsonrpc: '2.0',
                  id: 2,
                  method: 'session/new',
                  params: { cwd: workDir, mcpServers: [] }
                })
              } else if (msg.id === 2) {
                child.stdin.end()
              }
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
            if (code !== 0) {
              reject(new Error(`Sorbet ACP exited with ${code}: ${stderr}\n${buffer}`))
              return
            }
            resolve({ init: responses.get(1), session: responses.get(2) })
          })
          send({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: 1, clientCapabilities: {} }
          })
        })

      const standalone = await runAcpSession(['--standalone', '--no-session-title'], dataDir)
      assert.equal(standalone.init?.id, 1)
      assert.equal(standalone.init?.result?.agentInfo?.name, 'sorbet-acp')
      assert.equal(standalone.init?.result?.agentInfo?.version, sorbetPkg.version)
      assert.equal(
        standalone.init?.result?.agentCapabilities?._meta?.['sorbet.dev']?.plugins?.version,
        2
      )
      assert.ok(
        typeof standalone.session?.result?.sessionId === 'string' &&
          standalone.session.result.sessionId.length > 0
      )
      assert.equal(
        standalone.session?.result?.configOptions
          ?.map((option) => option.id)
          .includes('behavior:prompt_suggestion'),
        true
      )

      const standaloneProxy = await runAcpSession(
        ['--standalone', '--no-session-title'],
        path.join(root, 'data-proxy'),
        {
          HTTP_PROXY: 'http://127.0.0.1:7890',
          HTTPS_PROXY: 'http://127.0.0.1:7890',
          NO_PROXY: 'localhost,127.0.0.1'
        }
      )
      assert.equal(standaloneProxy.init?.id, 1)
      assert.equal(standaloneProxy.init?.result?.agentInfo?.name, 'sorbet-acp')
      assert.equal(standaloneProxy.init?.result?.agentInfo?.version, sorbetPkg.version)
      assert.ok(
        typeof standaloneProxy.session?.result?.sessionId === 'string' &&
          standaloneProxy.session.result.sessionId.length > 0
      )

      const svcDataDir = path.join(root, 'data-service')
      try {
        const service = await runAcpSession(['--no-session-title'], svcDataDir, {
          HTTP_PROXY: 'http://127.0.0.1:7890',
          HTTPS_PROXY: 'http://127.0.0.1:7890',
          NO_PROXY: 'localhost,127.0.0.1'
        })
        assert.equal(service.init?.result?.agentInfo?.name, 'sorbet-acp')
        assert.ok(
          typeof service.session?.result?.sessionId === 'string' &&
            service.session.result.sessionId.length > 0
        )
      } finally {
        const regPath = path.join(svcDataDir, 'acp-service.json')
        if (fs.existsSync(regPath)) {
          try {
            const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'))
            if (typeof reg.pid === 'number') {
              process.kill(reg.pid, 'SIGTERM')
            }
          } catch {}
        }
      }
    } else {
      if (process.platform === 'linux') {
        assert.ok(
          Array.isArray(sandboxErrors) &&
            sandboxErrors.length > 0 &&
            sandboxErrors.every((error) =>
              /bubblewrap|bwrap|socat|ripgrep|rg|uid 0|CAP_SETFCAP/i.test(error)
            ),
          `Unexpected Linux sandbox errors: ${JSON.stringify(sandboxErrors)}`
        )
      }
      const degradedProbe = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [entry, '--standalone', '--no-session-title'], {
          cwd: workDir,
          env: {
            PATH: process.env.PATH,
            HOME: root,
            LANG: 'en_US.UTF-8',
            SORBET_DATA_DIR: dataDir,
            SORBET_OBSERVABILITY_RECORDING: 'false',
            SORBET_OBSERVABILITY_CONFIG: '',
            HTTP_PROXY: 'http://127.0.0.1:7890',
            HTTPS_PROXY: 'http://127.0.0.1:7890',
            NO_PROXY: 'localhost,127.0.0.1',
            NODE_PATH: ''
          },
          stdio: ['pipe', 'pipe', 'pipe']
        })
        let buffer = ''
        let stderr = ''
        let settled = false
        let initResponse = null
        const timer = setTimeout(() => {
          child.kill('SIGKILL')
          if (!settled) {
            settled = true
            reject(new Error(`Timed out waiting for degraded Sorbet ACP initialize: ${stderr}`))
          }
        }, 20000)
        child.stdout.on('data', (chunk) => {
          buffer += chunk.toString()
          let newlineIndex
          while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, newlineIndex).trim()
            buffer = buffer.slice(newlineIndex + 1)
            if (!line) continue
            const msg = JSON.parse(line)
            if (msg.id === 1) {
              initResponse = msg
              child.stdin.end()
            }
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
      assert.equal(degradedProbe.code, 0, degradedProbe.stderr)
      assert.equal(degradedProbe.initResponse?.result?.agentInfo?.name, 'sorbet-acp')
      assert.equal(degradedProbe.initResponse?.result?.agentInfo?.version, sorbetPkg.version)
      assert.equal(
        degradedProbe.stderr.includes(
          'OS sandboxing is unavailable on this machine; sessions will run without sandboxing'
        ),
        true,
        degradedProbe.stderr
      )
      assert.equal(/^\s*TypeError:/m.test(degradedProbe.stderr), false, degradedProbe.stderr)
    }

    for (const workerFile of ['isolate-worker.mjs', 'filesystem-worker.js']) {
      const workerProbe = spawnSync(
        process.execPath,
        [path.join(stagedSorbetDir, 'dist', workerFile)],
        {
          cwd: root,
          env: { PATH: process.env.PATH, NODE_PATH: '' },
          input: '',
          encoding: 'utf8',
          timeout: 20000
        }
      )
      assert.equal(workerProbe.status, 0, workerProbe.stderr)
    }

    const imageWorkerProbeScript = `
      import assert from 'node:assert/strict';
      import { Worker } from 'node:worker_threads';
      const tinyPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64'
      );
      const worker = new Worker(${JSON.stringify(path.join(stagedSorbetDir, 'dist', 'image-worker.js'))}, { execArgv: [] });
      try {
        const response = await new Promise((resolvePromise, rejectPromise) => {
          const timer = setTimeout(() => rejectPromise(new Error('image-worker timed out')), 15000);
          worker.once('message', (msg) => { clearTimeout(timer); resolvePromise(msg); });
          worker.once('error', (err) => { clearTimeout(timer); rejectPromise(err); });
          worker.once('exit', (code) => { clearTimeout(timer); rejectPromise(new Error(\`image-worker exited early (\${code})\`)); });
          worker.postMessage({ id: 1, bytes: tinyPng, mimeType: 'image/png' });
        });
        assert.equal(response?.id, 1);
        assert.equal(response?.ok, true, response?.error);
        assert.equal(response?.result?.ok, true);
        assert.equal(response?.result?.mimeType, 'image/png');
      } finally {
        await worker.terminate();
      }
    `
    const imageWorkerProbe = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', imageWorkerProbeScript],
      {
        cwd: root,
        env: { PATH: process.env.PATH, NODE_PATH: '' },
        encoding: 'utf8',
        timeout: 20000
      }
    )
    assert.equal(imageWorkerProbe.status, 0, imageWorkerProbe.stderr)

    if (process.platform !== 'win32') {
      // Also prove real workspace `koffi` resolution + cleanup against the bundled Sorbet tree.
      const fetchedKoffi = []
      installSorbetTargetBinaries(
        { platform: 'win32', arch: 'x64' },
        {
          sorbetRoot: stagedSorbetDir,
          sourceRoot: cliRoot,
          fetchPackage: (packageName, packageVersion) => {
            fetchedKoffi.push(`${packageName}@${packageVersion}`)
            const dlRoot = fs.mkdtempSync(path.join(root, 'real-koffi-dl-'))
            const pkgDir = path.join(dlRoot, 'pkg')
            fs.mkdirSync(path.join(pkgDir, 'win32_x64'), { recursive: true })
            fs.writeFileSync(
              path.join(pkgDir, 'package.json'),
              JSON.stringify({ name: packageName, version: packageVersion, main: './index.js' })
            )
            fs.writeFileSync(
              path.join(pkgDir, 'index.js'),
              "module.exports = require('./win32_x64/koffi.node');\n"
            )
            fs.writeFileSync(path.join(pkgDir, 'win32_x64', 'koffi.node'), 'synthetic-win32-x64')
            return {
              packageDir: pkgDir,
              cleanup() {
                fs.rmSync(dlRoot, { recursive: true, force: true })
              }
            }
          }
        }
      )
      assert.deepEqual(fetchedKoffi, [`@koromix/koffi-win32-x64@${sorbetPkg.dependencies.koffi}`])
      assert.equal(
        fs.existsSync(
          path.join(stagedSorbetDir, 'node_modules', 'koffi', 'src', 'koffi', 'index.js')
        ),
        true
      )
      assert.equal(
        fs.existsSync(
          path.join(
            stagedSorbetDir,
            'node_modules',
            '@koromix',
            'koffi-win32-x64',
            'win32_x64',
            'koffi.node'
          )
        ),
        true
      )
      stagedFiles.length = 0
      walkStaged(stagedSorbetDir)
      assert.ok(
        stagedFiles.length < 1000,
        `Expected win32 bundled Sorbet to have <1000 files, got ${stagedFiles.length}`
      )
      installSorbetTargetBinaries(
        { platform: process.platform, arch: process.arch },
        { sorbetRoot: stagedSorbetDir, sourceRoot: cliRoot }
      )
      assert.equal(fs.existsSync(path.join(stagedSorbetDir, 'node_modules', 'koffi')), false)
      assert.equal(fs.existsSync(path.join(stagedSorbetDir, 'node_modules', '@koromix')), false)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Sorbet target binary staging swaps connector, sandbox-runtime vendor assets, and win32 koffi per target platform and arch', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lody-sorbet-target-'))
  try {
    const version = '0.1.0-alpha.56'
    const koffiVersion = '3.3.7'
    const emptySourceRoot = path.join(root, 'empty-source')
    await mkdir(emptySourceRoot, { recursive: true })
    await writeFile(path.join(emptySourceRoot, 'package.json'), JSON.stringify({ name: 'empty' }))

    const sorbetRoot = path.join(root, 'staged', '@sorbetai', 'acp')
    const srtDestDir = path.join(sorbetRoot, 'node_modules', '@anthropic-ai', 'sandbox-runtime')
    await mkdir(srtDestDir, { recursive: true })
    await writeFile(
      path.join(sorbetRoot, 'package.json'),
      JSON.stringify({
        name: '@sorbetai/acp',
        version,
        dependencies: {
          koffi: koffiVersion
        },
        optionalDependencies: {
          '@sorbetai/acp-darwin-arm64': version,
          '@sorbetai/acp-darwin-x64': version,
          '@sorbetai/acp-linux-arm64': version,
          '@sorbetai/acp-linux-x64': version
        }
      })
    )
    await writeFile(
      path.join(srtDestDir, 'package.json'),
      JSON.stringify({ name: '@anthropic-ai/sandbox-runtime', version: '0.0.81' })
    )

    const srtSrcDir = path.join(root, 'srt-source')
    for (const relPath of [
      'vendor/java-proxy-agent/srt-proxy-agent.jar',
      'vendor/seccomp/arm64/apply-seccomp',
      'vendor/seccomp/x64/apply-seccomp',
      'vendor/srt-win/arm64/srt-win.exe',
      'vendor/srt-win/x64/srt-win.exe'
    ]) {
      const fullPath = path.join(srtSrcDir, relPath)
      await mkdir(path.dirname(fullPath), { recursive: true })
      await writeFile(fullPath, relPath)
    }

    const koffiSrcDir = path.join(root, 'koffi-source')
    const koffiRuntimeFiles = [
      'index.js',
      'index.cjs',
      'indirect.js',
      'indirect.cjs',
      'src/koffi/index.js',
      'src/koffi/index.cjs',
      'src/koffi/indirect.js',
      'src/koffi/indirect.cjs',
      'src/koffi/src/static.js',
      'src/koffi/src/static.cjs'
    ]
    await mkdir(koffiSrcDir, { recursive: true })
    await writeFile(
      path.join(koffiSrcDir, 'package.json'),
      JSON.stringify({
        name: 'koffi',
        version: koffiVersion,
        optionalDependencies: {
          '@koromix/koffi-win32-x64': koffiVersion,
          '@koromix/koffi-win32-arm64': koffiVersion
        }
      })
    )
    await writeFile(path.join(koffiSrcDir, 'LICENSE.txt'), 'MIT')
    for (const relPath of [
      ...koffiRuntimeFiles,
      'README.md',
      'CHANGELOG.md',
      'cnoke.cjs',
      'index.d.ts',
      'doc/start.md',
      'lib/native/base/base.cc',
      'src/koffi/src/ffi.cc',
      'vendor/node-api-headers/include/node_api.h'
    ]) {
      const fullPath = path.join(koffiSrcDir, relPath)
      await mkdir(path.dirname(fullPath), { recursive: true })
      await writeFile(fullPath, relPath)
    }

    const fetchPackage = (packageName, packageVersion) => {
      const downloadRoot = fs.mkdtempSync(path.join(root, 'dl-'))
      const pkgDir = path.join(downloadRoot, 'pkg')
      if (packageName.startsWith('@koromix/koffi-win32-')) {
        const arch = packageName.slice('@koromix/koffi-win32-'.length)
        const triplet = `win32_${arch}`
        fs.mkdirSync(path.join(pkgDir, triplet), { recursive: true })
        fs.writeFileSync(
          path.join(pkgDir, 'package.json'),
          JSON.stringify({ name: packageName, version: packageVersion, main: './index.js' })
        )
        fs.writeFileSync(
          path.join(pkgDir, 'index.js'),
          `module.exports = require('./${triplet}/koffi.node');\n`
        )
        fs.writeFileSync(path.join(pkgDir, 'README.md'), 'ignore me')
        fs.writeFileSync(
          path.join(pkgDir, triplet, 'koffi.node'),
          `${packageName}@${packageVersion}`
        )
        fs.writeFileSync(path.join(pkgDir, triplet, 'koffi.lib'), 'link-time-only')
        fs.writeFileSync(path.join(pkgDir, triplet, 'koffi.exp'), 'link-time-only')
      } else {
        fs.mkdirSync(path.join(pkgDir, 'bin'), { recursive: true })
        fs.writeFileSync(
          path.join(pkgDir, 'package.json'),
          JSON.stringify({ name: packageName, version: packageVersion })
        )
        fs.writeFileSync(
          path.join(pkgDir, 'bin', 'sorbet-acp-connector'),
          `${packageName}@${packageVersion}`
        )
      }
      return {
        packageDir: pkgDir,
        cleanup() {
          fs.rmSync(downloadRoot, { recursive: true, force: true })
        }
      }
    }

    const listRelativeFiles = (dir, base = dir) => {
      const out = []
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) out.push(...listRelativeFiles(full, base))
        else out.push(path.relative(base, full).replaceAll('\\', '/'))
      }
      return out.sort()
    }

    const sorbetScopeDir = path.join(sorbetRoot, 'node_modules', '@sorbetai')
    const vendorDestDir = path.join(srtDestDir, 'vendor')
    const koffiDestDir = path.join(sorbetRoot, 'node_modules', 'koffi')
    const koromixScopeDir = path.join(sorbetRoot, 'node_modules', '@koromix')
    for (const [platform, arch] of [
      ['darwin', 'arm64'],
      ['darwin', 'x64'],
      ['linux', 'x64'],
      ['linux', 'arm64'],
      ['win32', 'x64'],
      ['win32', 'arm64'],
      ['darwin', 'arm64']
    ]) {
      installSorbetTargetBinaries(
        { platform, arch },
        {
          sorbetRoot,
          sourceRoot: emptySourceRoot,
          sandboxRuntimeSourceDir: srtSrcDir,
          koffiSourceDir: koffiSrcDir,
          fetchPackage
        }
      )
      const connectorDirs = fs
        .readdirSync(sorbetScopeDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.startsWith('acp-'))
        .map((entry) => entry.name)
      if (platform === 'win32') {
        assert.deepEqual(connectorDirs, [])
      } else {
        assert.deepEqual(connectorDirs, [`acp-${platform}-${arch}`])
        assert.equal(
          await readFile(
            path.join(sorbetScopeDir, `acp-${platform}-${arch}`, 'bin', 'sorbet-acp-connector'),
            'utf8'
          ),
          `@sorbetai/acp-${platform}-${arch}@${version}`
        )
      }
      assert.equal(
        fs.existsSync(path.join(vendorDestDir, 'java-proxy-agent', 'srt-proxy-agent.jar')),
        true
      )
      assert.equal(fs.existsSync(path.join(vendorDestDir, 'seccomp')), platform === 'linux')
      assert.equal(fs.existsSync(path.join(vendorDestDir, 'srt-win')), platform === 'win32')
      if (platform === 'linux') {
        assert.deepEqual(await readdir(path.join(vendorDestDir, 'seccomp')), [arch])
        assert.equal(
          fs.existsSync(path.join(vendorDestDir, 'seccomp', arch, 'apply-seccomp')),
          true
        )
      }
      if (platform === 'win32') {
        assert.deepEqual(await readdir(path.join(vendorDestDir, 'srt-win')), [arch])
        assert.equal(fs.existsSync(path.join(vendorDestDir, 'srt-win', arch, 'srt-win.exe')), true)
        assert.deepEqual(
          listRelativeFiles(koffiDestDir),
          ['LICENSE.txt', 'package.json', ...koffiRuntimeFiles].sort()
        )
        assert.deepEqual(await readdir(koromixScopeDir), [`koffi-win32-${arch}`])
        assert.deepEqual(
          listRelativeFiles(path.join(koromixScopeDir, `koffi-win32-${arch}`)),
          ['index.js', 'package.json', `win32_${arch}/koffi.node`].sort()
        )
        assert.equal(
          await readFile(
            path.join(koromixScopeDir, `koffi-win32-${arch}`, `win32_${arch}`, 'koffi.node'),
            'utf8'
          ),
          `@koromix/koffi-win32-${arch}@${koffiVersion}`
        )
      } else {
        assert.equal(fs.existsSync(koffiDestDir), false)
        assert.equal(fs.existsSync(koromixScopeDir), false)
      }
    }

    // Exact-target win32 reuse must skip fetching and preserve koffi on a failed arch swap.
    installSorbetTargetBinaries(
      { platform: 'win32', arch: 'arm64' },
      {
        sorbetRoot,
        sourceRoot: emptySourceRoot,
        sandboxRuntimeSourceDir: srtSrcDir,
        koffiSourceDir: koffiSrcDir,
        fetchPackage
      }
    )
    installSorbetTargetBinaries(
      { platform: 'win32', arch: 'arm64' },
      {
        sorbetRoot,
        sourceRoot: emptySourceRoot,
        sandboxRuntimeSourceDir: srtSrcDir,
        koffiSourceDir: koffiSrcDir,
        fetchPackage: () => {
          throw new Error('must reuse exact win32 koffi target')
        }
      }
    )
    assert.throws(
      () =>
        installSorbetTargetBinaries(
          { platform: 'win32', arch: 'x64' },
          {
            sorbetRoot,
            sourceRoot: emptySourceRoot,
            sandboxRuntimeSourceDir: srtSrcDir,
            koffiSourceDir: koffiSrcDir,
            fetchPackage: (name) => fetchPackage(name, '0.0.0-wrong')
          }
        ),
      /Invalid koffi binary package/
    )
    assert.deepEqual(await readdir(koromixScopeDir), ['koffi-win32-arm64'])
    assert.equal(
      fs.existsSync(path.join(koromixScopeDir, 'koffi-win32-arm64', 'win32_arm64', 'koffi.node')),
      true
    )
    assert.equal(fs.existsSync(path.join(vendorDestDir, 'srt-win', 'arm64', 'srt-win.exe')), true)

    // Swapping from win32 back to linux cleans up koffi and reuses the exact linux target.
    installSorbetTargetBinaries(
      { platform: 'linux', arch: 'arm64' },
      {
        sorbetRoot,
        sourceRoot: emptySourceRoot,
        sandboxRuntimeSourceDir: srtSrcDir,
        koffiSourceDir: koffiSrcDir,
        fetchPackage
      }
    )
    assert.equal(fs.existsSync(koffiDestDir), false)
    assert.equal(fs.existsSync(koromixScopeDir), false)
    installSorbetTargetBinaries(
      { platform: 'linux', arch: 'arm64' },
      {
        sorbetRoot,
        sourceRoot: emptySourceRoot,
        sandboxRuntimeSourceDir: srtSrcDir,
        koffiSourceDir: koffiSrcDir,
        fetchPackage: () => {
          throw new Error('must reuse exact target')
        }
      }
    )

    assert.throws(
      () =>
        installSorbetTargetBinaries(
          { platform: 'darwin', arch: 'arm64' },
          {
            sorbetRoot,
            sourceRoot: emptySourceRoot,
            sandboxRuntimeSourceDir: srtSrcDir,
            koffiSourceDir: koffiSrcDir,
            fetchPackage: (name) => fetchPackage(name, '0.0.0-wrong')
          }
        ),
      /Invalid Sorbet connector package/
    )
    assert.equal(
      fs.existsSync(path.join(sorbetScopeDir, 'acp-linux-arm64', 'bin', 'sorbet-acp-connector')),
      true
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('CLI koffi staging pins the runtime, swaps target binaries, and removes it off Windows', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'lody-cli-koffi-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const version = '3.3.7'
  const sourceRoot = path.join(root, 'cli')
  const koffiSrcDir = path.join(sourceRoot, 'node_modules', 'koffi')
  const runtimeFiles = [
    'index.js',
    'index.cjs',
    'indirect.js',
    'indirect.cjs',
    'src/koffi/index.js',
    'src/koffi/index.cjs',
    'src/koffi/indirect.js',
    'src/koffi/indirect.cjs',
    'src/koffi/src/static.js',
    'src/koffi/src/static.cjs'
  ]
  await mkdir(koffiSrcDir, { recursive: true })
  await writeFile(
    path.join(sourceRoot, 'package.json'),
    JSON.stringify({ name: 'lody', dependencies: { koffi: version } })
  )
  await writeFile(
    path.join(koffiSrcDir, 'package.json'),
    JSON.stringify({
      name: 'koffi',
      version,
      optionalDependencies: {
        '@koromix/koffi-win32-x64': version,
        '@koromix/koffi-win32-arm64': version
      }
    })
  )
  await writeFile(path.join(koffiSrcDir, 'LICENSE.txt'), 'MIT')
  for (const relPath of runtimeFiles) {
    const fullPath = path.join(koffiSrcDir, relPath)
    await mkdir(path.dirname(fullPath), { recursive: true })
    await writeFile(fullPath, relPath)
  }
  const installedBin = path.join(sourceRoot, 'node_modules', '@koromix', 'koffi-win32-x64')
  await mkdir(path.join(installedBin, 'win32_x64'), { recursive: true })
  await writeFile(
    path.join(installedBin, 'package.json'),
    JSON.stringify({ name: '@koromix/koffi-win32-x64', version, main: './index.js' })
  )
  await writeFile(
    path.join(installedBin, 'index.js'),
    "module.exports = require('./win32_x64/koffi.node');\n"
  )
  await writeFile(path.join(installedBin, 'win32_x64', 'koffi.node'), 'win32-x64')

  const destinationNodeModulesDir = path.join(root, 'staged', 'node_modules')
  const listRelativeFiles = (dir, base = dir) => {
    const out = []
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) out.push(...listRelativeFiles(full, base))
      else out.push(path.relative(base, full).replaceAll('\\', '/'))
    }
    return out.sort()
  }
  const fetched = []
  const fetchPackage = (name, packageVersion) => {
    fetched.push(`${name}@${packageVersion}`)
    const dlRoot = fs.mkdtempSync(path.join(root, 'koffi-dl-'))
    const pkgDir = path.join(dlRoot, 'pkg')
    const arch = name.slice('@koromix/koffi-win32-'.length)
    fs.mkdirSync(path.join(pkgDir, `win32_${arch}`), { recursive: true })
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name, version: packageVersion, main: './index.js' })
    )
    fs.writeFileSync(path.join(pkgDir, 'index.js'), "module.exports = require('./koffi.node');\n")
    fs.writeFileSync(path.join(pkgDir, `win32_${arch}`, 'koffi.node'), `synthetic-${arch}`)
    return {
      packageDir: pkgDir,
      cleanup() {
        fs.rmSync(dlRoot, { recursive: true, force: true })
      }
    }
  }
  installEmbeddedKoffiBinding(
    { platform: 'win32', arch: 'x64' },
    { destinationNodeModulesDir, sourceRoot, fetchPackage }
  )
  assert.deepEqual(fetched, [])
  assert.deepEqual(
    listRelativeFiles(path.join(destinationNodeModulesDir, 'koffi')),
    ['LICENSE.txt', 'package.json', ...runtimeFiles].sort()
  )
  assert.deepEqual(await readdir(path.join(destinationNodeModulesDir, '@koromix')), [
    'koffi-win32-x64'
  ])
  assert.equal(
    await readFile(
      path.join(
        destinationNodeModulesDir,
        '@koromix',
        'koffi-win32-x64',
        'win32_x64',
        'koffi.node'
      ),
      'utf8'
    ),
    'win32-x64'
  )
  installEmbeddedKoffiBinding(
    { platform: 'win32', arch: 'arm64' },
    { destinationNodeModulesDir, sourceRoot, fetchPackage }
  )
  assert.deepEqual(fetched, [`@koromix/koffi-win32-arm64@${version}`])
  assert.deepEqual(await readdir(path.join(destinationNodeModulesDir, '@koromix')), [
    'koffi-win32-arm64'
  ])
  assert.equal(
    await readFile(
      path.join(
        destinationNodeModulesDir,
        '@koromix',
        'koffi-win32-arm64',
        'win32_arm64',
        'koffi.node'
      ),
      'utf8'
    ),
    'synthetic-arm64'
  )

  installEmbeddedKoffiBinding(
    { platform: 'darwin', arch: 'arm64' },
    { destinationNodeModulesDir, sourceRoot }
  )
  assert.equal(fs.existsSync(path.join(destinationNodeModulesDir, 'koffi')), false)
  assert.equal(fs.existsSync(path.join(destinationNodeModulesDir, '@koromix')), false)

  await writeFile(
    path.join(sourceRoot, 'package.json'),
    JSON.stringify({ name: 'lody', dependencies: { koffi: '^3.3.7' } })
  )
  assert.throws(
    () =>
      installEmbeddedKoffiBinding(
        { platform: 'win32', arch: 'x64' },
        { destinationNodeModulesDir, sourceRoot }
      ),
    /exact koffi version/
  )
})

test('repacking the embedded compiler selects only the requested esbuild executable and rejects mismatched packages', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'esbuild-target-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const wrapper = path.join(root, 'esbuild'),
    scope = path.join(root, 'out', '@esbuild')
  await mkdir(wrapper)
  await mkdir(path.join(root, '@esbuild'))
  await writeFile(
    path.join(wrapper, 'package.json'),
    JSON.stringify({
      optionalDependencies: { '@esbuild/darwin-arm64': '1.2.3', '@esbuild/win32-x64': '1.2.3' }
    })
  )
  for (const [platform, arch, bin] of [
    ['darwin', 'arm64', 'bin/esbuild'],
    ['win32', 'x64', 'esbuild.exe']
  ]) {
    const name = `@esbuild/${platform}-${arch}`,
      pkg = path.join(root, 'store', name)
    await mkdir(path.dirname(path.join(pkg, bin)), { recursive: true })
    await writeFile(path.join(pkg, bin), name)
    await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name, version: '1.2.3' }))
    fs.symlinkSync(pkg, path.join(root, name), 'junction')
    stageEsbuildBinary(wrapper, scope, { platform, arch })
    assert.ok(fs.lstatSync(path.join(scope, `${platform}-${arch}`)).isDirectory())
    assert.deepEqual(await readdir(scope), [`${platform}-${arch}`])
    assert.equal(await readFile(path.join(scope, `${platform}-${arch}`, bin), 'utf8'), name)
    await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name, version: '1.2.4' }))
    assert.throws(
      () => stageEsbuildBinary(wrapper, scope, { platform, arch }),
      /Invalid esbuild binary/
    )
  }
})
