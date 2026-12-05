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
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import {
  fetchNativeBinaryPackage,
  roostPrebuildFileName,
  stageRoostBinding,
  stageLoroRuntimePackage,
  stageRuntimeClosure,
  installSorbetEsbuildBinary,
  stageEsbuildBinary
} from './cli-native-deps.mjs'
import { probeRoostRuntime } from './roost-runtime-probe.mjs'

const publishedSource = path.resolve(
  import.meta.dirname,
  '../../cli/node_modules/@loro-dev/roost-node'
)

async function postinstallFixture(directory, { installerExit = 0, sparkleExit = 0 } = {}) {
  const scripts = path.join(directory, 'scripts')
  const electron = path.join(directory, 'node_modules/electron')
  const bin = path.join(directory, 'node_modules/.bin')
  await Promise.all([scripts, electron, bin].map((dir) => mkdir(dir, { recursive: true })))
  await cp(new URL('./postinstall.mjs', import.meta.url), path.join(scripts, 'postinstall.mjs'))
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

test('desktop postinstall prepares Electron and macOS Sparkle without ABI-rebuilding N-API dependencies', async () => {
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

test('runtime closure preserves conflicting dependency versions and rejects missing required packages', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lody-runtime-closure-'))
  try {
    const source = path.join(root, 'source')
    const output = path.join(root, 'output')
    const put = async (relative, name, version, dependencies = {}) => {
      const dir = path.join(source, relative)
      await mkdir(dir, { recursive: true })
      await writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({ name, version, dependencies, main: 'index.cjs' })
      )
      await writeFile(path.join(dir, 'index.cjs'), `module.exports = ${JSON.stringify(version)}`)
      await writeFile(path.join(dir, 'index.d.ts'), 'export declare const x: string;\n')
      await writeFile(path.join(dir, 'index.d.mts'), 'export declare const x: string;\n')
      await writeFile(path.join(dir, 'index.d.cts'), 'export declare const x: string;\n')
      await writeFile(path.join(dir, 'index.cjs.map'), '{}')
      await writeFile(path.join(dir, 'index.d.ts.map'), '{}')
      await writeFile(path.join(dir, 'prompt.md'), '# runtime prompt\n')
    }
    await put('node_modules/agent', 'agent', '1', { a: '1', b: '1' })
    await put('node_modules/a', 'a', '1', { value: '1', c: '0' })
    await put('node_modules/c', 'c', '0')
    await put('node_modules/b', 'b', '1', { value: '2', c: '1' })
    await put('node_modules/b/node_modules/c', 'c', '1', { value: '1' })
    await put('node_modules/b/node_modules/c/node_modules/value', 'value', '1')
    await put('node_modules/value', 'value', '1')
    await put('node_modules/b/node_modules/value', 'value', '2')
    stageRuntimeClosure('agent', source, output)
    const agent = path.join(output, 'agent/node_modules')
    assert.equal(createRequire(path.join(agent, 'a/index.cjs'))('value'), '1')
    assert.equal(createRequire(path.join(agent, 'b/index.cjs'))('value'), '2')
    assert.equal(createRequire(path.join(agent, 'b/node_modules/c/index.cjs'))('value'), '1')
    for (const stagedDir of [
      path.join(output, 'agent'),
      path.join(agent, 'a'),
      path.join(agent, 'b')
    ]) {
      const files = await readdir(stagedDir)
      assert.deepEqual(
        files.filter((name) => /\.(?:d\.[cm]?ts|map)$/i.test(name)),
        []
      )
      assert.equal(files.includes('prompt.md'), true)
    }
    await rm(source, { recursive: true, force: true })
    assert.equal(createRequire(path.join(agent, 'b/index.cjs'))('value'), '2')
    assert.equal(createRequire(path.join(agent, 'b/node_modules/c/index.cjs'))('value'), '1')
    assert.throws(
      () => stageRuntimeClosure('missing', source, output),
      /Missing runtime dependency/
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('staged Sorbet Node entry reports the selected release outside the workspace', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lody-sorbet-package-'))
  try {
    const cliRoot = fileURLToPath(new URL('../../cli/', import.meta.url))
    stageRuntimeClosure('@sorbetai/acp', cliRoot, path.join(root, 'node_modules'))
    const entry = path.join(root, 'node_modules/@sorbetai/acp/dist/stdio-cli.js')
    const result = spawnSync(process.execPath, [entry, '--version'], {
      cwd: root,
      env: { ...process.env, NODE_PATH: '', npm_config_offline: 'true' },
      encoding: 'utf8',
      timeout: 20000
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), '0.1.0-alpha.34')
    const stagedEntries = fs.readdirSync(path.join(root, 'node_modules'), {
      recursive: true,
      encoding: 'utf8'
    })
    assert.deepEqual(
      stagedEntries.filter((entry) => /\.(?:d\.[cm]?ts|map)$/i.test(path.basename(entry))),
      []
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Sorbet esbuild staging selects the packaging target rather than the build host', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lody-esbuild-target-'))
  try {
    await mkdir(path.join(root, 'esbuild'), { recursive: true })
    await writeFile(
      path.join(root, 'esbuild/package.json'),
      JSON.stringify({ optionalDependencies: { '@esbuild/win32-x64': '0.28.2' } })
    )
    const downloaded = path.join(root, 'download')
    await mkdir(downloaded)
    await writeFile(
      path.join(downloaded, 'package.json'),
      JSON.stringify({ name: '@esbuild/win32-x64', version: '0.28.2' })
    )
    await writeFile(path.join(downloaded, 'esbuild.exe'), 'target executable')
    installSorbetEsbuildBinary({ platform: 'win32', arch: 'x64' }, root, (name, version) => {
      assert.equal(name, '@esbuild/win32-x64')
      assert.equal(version, '0.28.2')
      return { packageDir: downloaded, cleanup() {} }
    })
    assert.equal(
      await readFile(path.join(root, '@esbuild/win32-x64/esbuild.exe'), 'utf8'),
      'target executable'
    )
    installSorbetEsbuildBinary({ platform: 'win32', arch: 'x64' }, root, () => {
      throw new Error('must reuse exact target')
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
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
