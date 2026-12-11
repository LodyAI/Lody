import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import ts from 'typescript'
import * as effectMod from 'effect'
import * as cliSupervisor from '@lody/cli-supervisor'
import * as e2eeLocalPairing from '@lody/shared/e2ee-local-pairing'
import * as localMachineRpc from '@lody/shared/local-machine-rpc'
import * as installationProfile from '@lody/shared/node/installation-profile'
import * as localCliHostLease from '@lody/shared/node/local-cli-host-lease'
import * as localCliSupervisor from '@lody/shared/node/local-cli-supervisor'
import * as localCliWorkerLease from '@lody/shared/node/local-cli-worker-lease'
import * as localIpc from '@lody/shared/node/local-ipc'
import * as localProjectControl from '@lody/shared/node/local-project-control'
import * as localSessionControl from '@lody/shared/node/local-session-control'

const require = createRequire(import.meta.url)
const RUST_BIN_NAME = process.platform === 'win32' ? 'lody.exe' : 'lody'

function writeFixtureFile(filePath, content = '') {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
  return filePath
}

function createCliFixtureWorkspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'lody-cli-service-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const dataDir = join(root, 'data')
  const resourcesPath = join(root, 'packaged-resources')
  const repoRoot = join(root, 'repo')
  const appPath = join(repoRoot, 'apps', 'electron')

  writeFixtureFile(join(repoRoot, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n")

  return {
    root,
    dataDir,
    resourcesPath,
    repoRoot,
    appPath,
    nodeDistEntry: join(repoRoot, 'apps', 'cli', 'dist', 'index.js'),
    nodeStagedEntry: join(appPath, 'resources', 'cli', 'index.js'),
    nodePackagedEntry: join(resourcesPath, 'app.asar.unpacked', 'resources', 'cli', 'index.js'),
    rustEnvOverride: join(root, 'override', RUST_BIN_NAME),
    rustPackagedBin: join(resourcesPath, 'app.asar.unpacked', 'resources', 'cli', RUST_BIN_NAME),
    rustStagedBin: join(appPath, 'resources', 'cli', RUST_BIN_NAME),
    rustReleaseBin: join(repoRoot, 'apps', 'cli-rs', 'target', 'release', RUST_BIN_NAME),
    rustDebugBin: join(repoRoot, 'apps', 'cli-rs', 'target', 'debug', RUST_BIN_NAME)
  }
}

async function loadCliServiceModule({ env = {}, resourcesPath = '', appPath = '', dataDir = '' }) {
  const source = await readFile(new URL('./cli-service.ts', import.meta.url), 'utf8')
  const exports = {}
  const spawned = []
  const noopLog = {
    debug() {},
    info() {},
    warn() {},
    error() {}
  }

  const syntheticProcess = {
    ...process,
    env: { ...env },
    resourcesPath,
    argv: [process.execPath]
  }

  const dependencies = {
    electron: {
      app: {
        isPackaged: false,
        getAppPath: () => appPath
      },
      powerSaveBlocker: {
        isStarted: () => false,
        start: () => 1,
        stop: () => {}
      }
    },
    effect: effectMod,
    '@lody/cli-supervisor': cliSupervisor,
    '@lody/shared/e2ee-local-pairing': e2eeLocalPairing,
    '@lody/shared/local-machine-rpc': localMachineRpc,
    '@lody/shared/node/installation-profile': {
      ...installationProfile,
      getLodyDataDir: () => dataDir || join(tmpdir(), 'lody-unused-data')
    },
    '@lody/shared/node/local-cli-host-lease': localCliHostLease,
    '@lody/shared/node/local-cli-supervisor': localCliSupervisor,
    '@lody/shared/node/local-cli-worker-lease': localCliWorkerLease,
    '@lody/shared/node/local-ipc': localIpc,
    '@lody/shared/node/local-project-control': localProjectControl,
    '@lody/shared/node/local-session-control': localSessionControl,
    '@lody/shared/node/process': {
      signalChildTreeNowLegacy() {},
      startProcessLegacy(spec) {
        spawned.push(spec)
        const child = new EventEmitter()
        child.pid = 4242
        child.stdout = new EventEmitter()
        child.stderr = new EventEmitter()
        queueMicrotask(() => {
          child.emit('close', 0, null)
        })
        return {
          child,
          result: Promise.resolve({
            code: 0,
            signal: null,
            terminationKind: 'exit',
            stdout: '',
            stderr: ''
          }),
          terminate: async () => {}
        }
      }
    },
    '../platform': {
      desktopInstallationProfile: {
        platform: 'local',
        namespace: 'lody',
        releaseChannel: 'local'
      },
      isLocalPlatform: () => true,
      mainPlatformKind: 'local'
    },
    '../desktop-log': {
      getDesktopLog: () => noopLog
    },
    '../native-engine-switch': {
      nativeEngineDaemonEnv: () => ({})
    },
    './e2ee-iroh-config': {
      desktopIrohConfig: () => null
    },
    '../desktop-log-core': {
      createCliProbeTrace: () => ({
        recordSupervisorState() {},
        recordControlProbe() {},
        recordLifecycleEvent() {}
      })
    },
    './desktop-execution-host': {
      DESKTOP_HOST_ACCESS_DENIED_MESSAGE: 'access denied'
    },
    './shell-env': {
      getUserShellEnvCachedLegacy: async () => ({}),
      shouldUseWindowsShell: () => false
    },
    './system-proxy-env': {
      applyProxyEnvFallback() {},
      hasProxyEnv: () => true,
      resolveSystemProxyEnvCached: async () => ({})
    },
    './local-session-control-budget': {
      resolveLocalSessionControlTimeoutMs: () => 10_000
    }
  }

  runInNewContext(
    ts.transpileModule(
      source
        .replaceAll('import.meta.env', '{}')
        .replaceAll('import.meta.url', "'file:///synthetic.js'"),
      {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.CommonJS,
          esModuleInterop: true
        }
      }
    ).outputText,
    {
      exports,
      process: syntheticProcess,
      Buffer,
      DOMException,
      URL,
      console: { log() {}, info() {}, warn() {}, error() {} },
      Date,
      Promise,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      require: (id) => (Object.hasOwn(dependencies, id) ? dependencies[id] : require(id))
    }
  )

  return { module: exports, spawned, syntheticProcess }
}

void test('default environment never selects bundled Rust CLI even when Rust binaries exist', async (t) => {
  const fixture = createCliFixtureWorkspace(t)
  writeFixtureFile(fixture.nodeDistEntry, '// node cli\n')
  writeFixtureFile(fixture.rustEnvOverride, 'rust')
  writeFixtureFile(fixture.rustPackagedBin, 'rust')
  writeFixtureFile(fixture.rustStagedBin, 'rust')
  writeFixtureFile(fixture.rustReleaseBin, 'rust')
  writeFixtureFile(fixture.rustDebugBin, 'rust')

  const { module, spawned } = await loadCliServiceModule({
    env: { LODY_RUST_CLI_BIN: fixture.rustEnvOverride },
    resourcesPath: fixture.resourcesPath,
    appPath: fixture.appPath,
    dataDir: fixture.dataDir
  })

  assert.equal(module.isRustCliRuntimeEnabled({}), false)
  assert.equal(module.isRustCliRuntimeEnabled({ LODY_CLI_RUNTIME: '' }), false)
  assert.equal(module.isRustCliRuntimeEnabled({ LODY_CLI_RUNTIME: 'auto' }), false)
  assert.equal(
    module.resolveBundledRustCliBinary({
      env: { LODY_RUST_CLI_BIN: fixture.rustEnvOverride },
      resourcesPath: fixture.resourcesPath,
      appPath: fixture.appPath
    }),
    null
  )
  assert.deepEqual(
    {
      ...module.resolveBundledCliTarget({
        env: { LODY_RUST_CLI_BIN: fixture.rustEnvOverride },
        resourcesPath: fixture.resourcesPath,
        appPath: fixture.appPath
      })
    },
    { kind: 'node', entryPath: fixture.nodeDistEntry }
  )

  const service = new module.CliService()
  await service.run(['--version'], { preResolvedShellEnv: {}, preResolvedProxyEnv: {} })

  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].command, process.execPath)
  assert.deepEqual([...spawned[0].args], [fixture.nodeDistEntry, '--version'])
  assert.equal(spawned[0].options.env.ELECTRON_RUN_AS_NODE, '1')
})

void test('LODY_CLI_RUNTIME=rust selects bundled Rust CLI binary in precedence order', async (t) => {
  const fixture = createCliFixtureWorkspace(t)
  writeFixtureFile(fixture.nodeDistEntry, '// node cli\n')
  writeFixtureFile(fixture.rustDebugBin, 'rust-debug')

  const { module, spawned } = await loadCliServiceModule({
    env: { LODY_CLI_RUNTIME: 'rust' },
    resourcesPath: fixture.resourcesPath,
    appPath: fixture.appPath,
    dataDir: fixture.dataDir
  })

  assert.equal(module.isRustCliRuntimeEnabled({ LODY_CLI_RUNTIME: 'rust' }), true)
  assert.equal(module.isRustCliRuntimeEnabled({ LODY_CLI_RUNTIME: ' RUST ' }), true)

  assert.deepEqual(
    {
      ...module.resolveBundledCliTarget({
        env: { LODY_CLI_RUNTIME: 'rust' },
        resourcesPath: fixture.resourcesPath,
        appPath: fixture.appPath
      })
    },
    { kind: 'rust', binaryPath: fixture.rustDebugBin }
  )

  writeFixtureFile(fixture.rustReleaseBin, 'rust-release')
  assert.equal(
    module.resolveBundledRustCliBinary({
      env: { LODY_CLI_RUNTIME: 'rust' },
      resourcesPath: fixture.resourcesPath,
      appPath: fixture.appPath
    }),
    fixture.rustReleaseBin
  )

  writeFixtureFile(fixture.rustStagedBin, 'rust-staged')
  assert.equal(
    module.resolveBundledRustCliBinary({
      env: { LODY_CLI_RUNTIME: 'rust' },
      resourcesPath: fixture.resourcesPath,
      appPath: fixture.appPath
    }),
    fixture.rustStagedBin
  )

  writeFixtureFile(fixture.rustPackagedBin, 'rust-packaged')
  assert.equal(
    module.resolveBundledRustCliBinary({
      env: { LODY_CLI_RUNTIME: 'rust' },
      resourcesPath: fixture.resourcesPath,
      appPath: fixture.appPath
    }),
    fixture.rustPackagedBin
  )

  writeFixtureFile(fixture.rustEnvOverride, 'rust-override')
  assert.equal(
    module.resolveBundledRustCliBinary({
      env: { LODY_CLI_RUNTIME: 'rust', LODY_RUST_CLI_BIN: fixture.rustEnvOverride },
      resourcesPath: fixture.resourcesPath,
      appPath: fixture.appPath
    }),
    fixture.rustEnvOverride
  )

  const service = new module.CliService()
  await service.run(['--version'], { preResolvedShellEnv: {}, preResolvedProxyEnv: {} })

  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].command, fixture.rustPackagedBin)
  assert.deepEqual([...spawned[0].args], ['--version'])
  assert.equal(spawned[0].options.env.ELECTRON_RUN_AS_NODE, undefined)
})

void test('LODY_CLI_RUNTIME=node forces Node CLI even when Rust binary and LODY_RUST_CLI_BIN exist', async (t) => {
  const fixture = createCliFixtureWorkspace(t)
  writeFixtureFile(fixture.nodeStagedEntry, '// staged node cli\n')
  writeFixtureFile(fixture.rustEnvOverride, 'rust-override')
  writeFixtureFile(fixture.rustPackagedBin, 'rust-packaged')
  writeFixtureFile(fixture.rustStagedBin, 'rust-staged')

  const { module, spawned } = await loadCliServiceModule({
    env: {
      LODY_CLI_RUNTIME: 'node',
      LODY_RUST_CLI_BIN: fixture.rustEnvOverride
    },
    resourcesPath: fixture.resourcesPath,
    appPath: fixture.appPath,
    dataDir: fixture.dataDir
  })

  assert.equal(module.isRustCliRuntimeEnabled({ LODY_CLI_RUNTIME: 'node' }), false)
  assert.equal(module.isRustCliRuntimeEnabled({ LODY_CLI_RUNTIME: ' NODE ' }), false)
  assert.equal(
    module.resolveBundledRustCliBinary({
      env: { LODY_CLI_RUNTIME: 'node', LODY_RUST_CLI_BIN: fixture.rustEnvOverride },
      resourcesPath: fixture.resourcesPath,
      appPath: fixture.appPath
    }),
    null
  )
  assert.deepEqual(
    {
      ...module.resolveBundledCliTarget({
        env: { LODY_CLI_RUNTIME: 'node', LODY_RUST_CLI_BIN: fixture.rustEnvOverride },
        resourcesPath: fixture.resourcesPath,
        appPath: fixture.appPath
      })
    },
    { kind: 'node', entryPath: fixture.nodeStagedEntry }
  )

  const service = new module.CliService()
  await service.run(['--version'], { preResolvedShellEnv: {}, preResolvedProxyEnv: {} })

  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].command, process.execPath)
  assert.deepEqual([...spawned[0].args], [fixture.nodeStagedEntry, '--version'])
  assert.equal(spawned[0].options.env.ELECTRON_RUN_AS_NODE, '1')
})

void test('LODY_CLI_RUNTIME=rust falls back to Node CLI when no Rust binary exists on disk', async (t) => {
  const fixture = createCliFixtureWorkspace(t)
  writeFixtureFile(fixture.nodePackagedEntry, '// packaged node cli\n')

  const { module } = await loadCliServiceModule({
    env: { LODY_CLI_RUNTIME: 'rust' },
    resourcesPath: fixture.resourcesPath,
    appPath: fixture.appPath,
    dataDir: fixture.dataDir
  })

  assert.equal(
    module.resolveBundledRustCliBinary({
      env: { LODY_CLI_RUNTIME: 'rust' },
      resourcesPath: fixture.resourcesPath,
      appPath: fixture.appPath
    }),
    null
  )
  assert.deepEqual(
    {
      ...module.resolveBundledCliTarget({
        env: { LODY_CLI_RUNTIME: 'rust' },
        resourcesPath: fixture.resourcesPath,
        appPath: fixture.appPath
      })
    },
    { kind: 'node', entryPath: fixture.nodePackagedEntry }
  )
})
