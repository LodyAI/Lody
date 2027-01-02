import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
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
import * as electronUtils from '../utils.ts'

const require = createRequire(import.meta.url)
const RUST_BIN_NAME = process.platform === 'win32' ? 'lody.exe' : 'lody'

function writeFixtureFile(filePath, content = '') {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
  return filePath
}

async function waitUntil(predicate, label = 'condition') {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw new Error(`Timed out waiting for ${label}`)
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

async function loadCliServiceModule({
  cloud = false,
  env = {},
  resourcesPath = '',
  appPath = '',
  dataDir = '',
  startProcessLegacy: customStartProcessLegacy,
  probeRuntimeState,
  localControlClient,
  hostLease,
  logs,
  consoleErrors,
  appServerCutoverChildEnv = {}
} = {}) {
  const source = await readFile(new URL('./cli-service.ts', import.meta.url), 'utf8')
  const exports = {}
  const spawned = []
  const capturedLogs = logs ?? []
  const captureLog = {
    debug(scope, message) {
      capturedLogs.push({ level: 'debug', scope, message })
    },
    info(scope, message) {
      capturedLogs.push({ level: 'info', scope, message })
    },
    warn(scope, message) {
      capturedLogs.push({ level: 'warn', scope, message })
    },
    error(scope, message) {
      capturedLogs.push({ level: 'error', scope, message })
    }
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
    '@lody/shared/node/local-cli-host-lease': { ...localCliHostLease, ...hostLease },
    '@lody/shared/node/local-cli-supervisor': localCliSupervisor,
    '@lody/shared/node/local-cli-worker-lease': {
      ...localCliWorkerLease,
      isLocalCliWorkerAlive: async () => false
    },
    '@lody/shared/node/local-ipc': {
      ...localIpc,
      makeLocalProbeClientAuto: (opts) =>
        probeRuntimeState
          ? {
              state: ({ timeoutMs }) =>
                effectMod.Effect.tryPromise(() => probeRuntimeState({ timeoutMs })),
              health: ({ timeoutMs }) =>
                effectMod.Effect.tryPromise(() => probeRuntimeState({ timeoutMs }))
            }
          : localIpc.makeLocalProbeClientAuto(opts),
      ...(localControlClient
        ? {
            makeLocalControlClientAuto: () => localControlClient
          }
        : {})
    },
    '@lody/shared/node/local-project-control': localProjectControl,
    '@lody/shared/node/local-session-control': localSessionControl,
    '@lody/shared/node/process': {
      signalChildTreeNowLegacy() {},
      startProcessLegacy(spec) {
        spawned.push(spec)
        if (customStartProcessLegacy) {
          return customStartProcessLegacy(spec)
        }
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
      isLocalPlatform: () => !cloud,
      mainPlatformKind: 'local'
    },
    '../desktop-log': {
      getDesktopLog: () => captureLog
    },
    '../native-engine-switch': {
      nativeEngineDaemonEnv: () => ({})
    },
    '../app-server-cutover-switch': {
      appServerCutoverChildEnv: () => appServerCutoverChildEnv
    },
    './e2ee-iroh-config': {
      desktopIrohConfig: () => null
    },
    '../desktop-log-core': {
      createCliProbeTrace: () => ({
        failure() {},
        success() {},
        recordSupervisorState() {},
        recordControlProbe() {},
        recordLifecycleEvent() {}
      })
    },
    './desktop-execution-host': {
      desktopHostAccessDeniedMessage: () => 'access denied'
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
    },
    '../utils': electronUtils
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
      console: {
        log() {},
        info() {},
        warn() {},
        error(...args) {
          consoleErrors?.push(args)
        }
      },
      Date,
      performance,
      Promise,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      require: (id) => (Object.hasOwn(dependencies, id) ? dependencies[id] : require(id))
    }
  )

  return { module: exports, spawned, syntheticProcess, logs: capturedLogs }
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
  assert.equal(spawned[0].options.env.ELECTRON_NO_ASAR, '1')
})

void test('the embedded CLI is launched with the resolved Rust Engine flags and this process keeps its own environment', async (t) => {
  const fixture = createCliFixtureWorkspace(t)
  writeFixtureFile(fixture.nodeDistEntry, '// node cli\n')
  const flags = {
    LODY_DESKTOP_APP_SERVER: '1',
    LODY_DESKTOP_APP_SERVER_SOURCE: 'setting'
  }
  const { module, spawned, syntheticProcess } = await loadCliServiceModule({
    env: {},
    resourcesPath: fixture.resourcesPath,
    appPath: fixture.appPath,
    dataDir: fixture.dataDir,
    appServerCutoverChildEnv: flags
  })

  await new module.CliService().run(['--version'], {
    preResolvedShellEnv: {},
    preResolvedProxyEnv: {}
  })

  assert.equal(spawned.length, 1)
  for (const [key, value] of Object.entries(flags)) {
    assert.equal(spawned[0].options.env[key], value, key)
  }
  // `app.relaunch()` inherits this environment; the flags must not have been written into it.
  for (const key of Object.keys(flags)) {
    assert.equal(Object.hasOwn(syntheticProcess.env, key), false, key)
  }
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
  assert.equal(spawned[0].options.env.ELECTRON_NO_ASAR, undefined)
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
  assert.equal(spawned[0].options.env.ELECTRON_NO_ASAR, '1')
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

void test('first Rust daemon cutover backs up shared SQLite databases and retains at most 3 snapshots', async (t) => {
  const fixture = createCliFixtureWorkspace(t)
  writeFixtureFile(fixture.nodeDistEntry, '// node cli\n')
  writeFixtureFile(fixture.rustPackagedBin, 'rust-v1')

  const opsDb = writeFixtureFile(
    join(fixture.dataDir, 'orchestration', 'machine-abc', 'operations.sqlite3'),
    'ops-bytes'
  )
  const opsWal = writeFixtureFile(`${opsDb}-wal`, 'ops-wal-bytes')
  const schedulesDb = writeFixtureFile(join(fixture.dataDir, 'schedules.sqlite'), 'schedules-bytes')
  const pollerDb = writeFixtureFile(
    join(fixture.dataDir, 'pr-poller-state.sqlite3'),
    'poller-bytes'
  )

  let nowMs = Date.UTC(2026, 11, 12, 0, 0, 0)
  const logs = []
  const { module, spawned } = await loadCliServiceModule({
    env: { LODY_CLI_RUNTIME: 'rust' },
    resourcesPath: fixture.resourcesPath,
    appPath: fixture.appPath,
    dataDir: fixture.dataDir,
    logs
  })

  const service = new module.CliService({
    dataDir: fixture.dataDir,
    now: () => nowMs
  })
  await service.run(['start'], { preResolvedShellEnv: {}, preResolvedProxyEnv: {} })
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].command, fixture.rustPackagedBin)

  const backupsDir = join(fixture.dataDir, 'repair-backups')
  const firstSnapshots = readdirSync(backupsDir).filter((name) =>
    name.startsWith('rust-cli-pre-cutover-')
  )
  assert.equal(firstSnapshots.length, 1)
  const snapshot1Dir = join(backupsDir, firstSnapshots[0])
  assert.equal(
    readFileSync(join(snapshot1Dir, 'orchestration', 'machine-abc', 'operations.sqlite3'), 'utf8'),
    'ops-bytes'
  )
  assert.equal(
    readFileSync(
      join(snapshot1Dir, 'orchestration', 'machine-abc', 'operations.sqlite3-wal'),
      'utf8'
    ),
    'ops-wal-bytes'
  )
  assert.equal(readFileSync(join(snapshot1Dir, 'schedules.sqlite'), 'utf8'), 'schedules-bytes')
  assert.equal(readFileSync(join(snapshot1Dir, 'pr-poller-state.sqlite3'), 'utf8'), 'poller-bytes')

  if (process.platform !== 'win32') {
    assert.equal(statSync(backupsDir).mode & 0o777, 0o700)
    assert.equal(statSync(snapshot1Dir).mode & 0o777, 0o700)
    assert.equal(statSync(join(snapshot1Dir, 'schedules.sqlite')).mode & 0o777, 0o600)
  }

  nowMs += 10_000
  await service.run(['start'], { preResolvedShellEnv: {}, preResolvedProxyEnv: {} })
  assert.equal(
    readdirSync(backupsDir).filter((name) => name.startsWith('rust-cli-pre-cutover-')).length,
    1
  )

  const skippedResult = module.backupSqliteBeforeRustCutover({
    dataDir: fixture.dataDir,
    now: () => nowMs
  })
  assert.equal(skippedResult.status, 'skipped_recent')

  for (let i = 0; i < 3; i += 1) {
    nowMs += 10 * 60_000
    writeFileSync(schedulesDb, `schedules-v${i + 2}`, 'utf8')
    const res = module.backupSqliteBeforeRustCutover({
      dataDir: fixture.dataDir,
      now: () => nowMs
    })
    assert.equal(res.status, 'created')
  }

  const retained = readdirSync(backupsDir)
    .filter((name) => name.startsWith('rust-cli-pre-cutover-'))
    .sort()
  assert.equal(retained.length, 3)
  assert.equal(retained.includes(firstSnapshots[0]), false)
  assert.equal(
    readFileSync(join(backupsDir, retained[2], 'schedules.sqlite'), 'utf8'),
    'schedules-v4'
  )

  rmSync(backupsDir, { recursive: true, force: true })
  writeFixtureFile(backupsDir, 'blocked-not-a-directory')
  const serviceWithBrokenBackup = new module.CliService({
    dataDir: fixture.dataDir,
    now: () => nowMs + 10 * 60_000
  })
  await serviceWithBrokenBackup.run(['start'], { preResolvedShellEnv: {}, preResolvedProxyEnv: {} })
  assert.equal(spawned.length, 3)
  assert.equal(
    logs.some((entry) => entry.level === 'warn' && entry.scope === 'cli-backup'),
    true
  )
  assert.ok(existsSync(opsWal))
})

void test('3 crashes within 60s trip crash guard and fall back to Node CLI via CliSupervisor', async (t) => {
  const fixture = createCliFixtureWorkspace(t)
  writeFixtureFile(fixture.nodeDistEntry, '// node cli\n')
  writeFixtureFile(fixture.rustPackagedBin, 'rust-crashy-v1')

  let nowMs = Date.UTC(2026, 11, 12, 1, 0, 0)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: nowMs })
  t.after(() => t.mock.timers.reset())
  const logs = []
  let nextPid = 5000
  let runtimeReady = false

  const { module, spawned } = await loadCliServiceModule({
    env: { LODY_CLI_RUNTIME: 'rust' },
    resourcesPath: fixture.resourcesPath,
    appPath: fixture.appPath,
    dataDir: fixture.dataDir,
    logs,
    probeRuntimeState: async () => {
      if (!runtimeReady) return null
      return {
        schemaVersion: 1,
        phase: 'running',
        startupStage: 'ready',
        pid: nextPid - 1,
        updatedAtMs: nowMs,
        issues: []
      }
    },
    startProcessLegacy: (spec) => {
      const pid = nextPid++
      const child = new EventEmitter()
      child.pid = pid
      child.exitCode = null
      child.signalCode = null
      child.connected = true
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      const isRust = spec.command === fixture.rustPackagedBin
      let resolveResult
      const result = new Promise((resolve) => {
        resolveResult = resolve
      })
      const finishClean = () => {
        if (child.exitCode !== null) return
        child.exitCode = 0
        child.connected = false
        child.emit('exit', 0, null)
        child.emit('close', 0, null)
        resolveResult({
          code: 0,
          signal: null,
          terminationKind: 'exit',
          stdout: '',
          stderr: ''
        })
      }
      child.send = (_message, callback) => {
        callback?.(null)
        queueMicrotask(finishClean)
        return true
      }

      if (isRust) {
        queueMicrotask(() => {
          child.exitCode = 1
          child.connected = false
          child.emit('exit', 1, null)
          child.emit('close', 1, null)
          resolveResult({
            code: 1,
            signal: null,
            terminationKind: 'exit',
            stdout: '',
            stderr: 'panic: simulated rust startup crash'
          })
        })
      } else {
        runtimeReady = true
      }

      return {
        child,
        result,
        terminate: async () => {
          finishClean()
        }
      }
    }
  })

  const service = new module.CliService({
    dataDir: fixture.dataDir,
    now: () => nowMs,
    executionHost: {
      instanceId: 'test-host',
      ownership: {
        acquire: async () => ({ status: 'acquired' }),
        inspect: async () => null,
        release: async () => {}
      }
    }
  })

  service.autoStart(undefined)
  await waitUntil(
    () =>
      spawned.length === 1 &&
      module.readRustCliCrashGuardState(fixture.dataDir).crashTimestampsMs.length === 1,
    '1st rust crash recorded'
  )
  assert.equal(spawned[0].command, fixture.rustPackagedBin)
  assert.equal(module.readRustCliCrashGuardState(fixture.dataDir).trippedAtMs, null)

  nowMs += 1_000
  t.mock.timers.tick(1_000)
  await waitUntil(
    () =>
      spawned.length === 2 &&
      module.readRustCliCrashGuardState(fixture.dataDir).crashTimestampsMs.length === 2,
    '2nd rust crash recorded'
  )
  assert.equal(spawned[1].command, fixture.rustPackagedBin)
  assert.equal(module.readRustCliCrashGuardState(fixture.dataDir).trippedAtMs, null)

  nowMs += 2_000
  t.mock.timers.tick(2_000)
  await waitUntil(
    () =>
      spawned.length === 3 &&
      module.readRustCliCrashGuardState(fixture.dataDir).trippedAtMs !== null,
    '3rd rust crash trips circuit breaker'
  )
  assert.equal(spawned[2].command, fixture.rustPackagedBin)
  const trippedState = module.readRustCliCrashGuardState(fixture.dataDir)
  assert.notEqual(trippedState.trippedAtMs, null)
  assert.equal(trippedState.crashTimestampsMs.length, 3)
  assert.equal(
    logs.some((entry) => entry.level === 'warn' && entry.scope === 'cli-crash-guard'),
    true
  )

  nowMs += 4_000
  t.mock.timers.tick(4_000)
  await waitUntil(() => spawned.length === 4, '4th launch falls back to Node CLI')
  assert.equal(spawned[3].command, process.execPath)
  assert.deepEqual([...spawned[3].args.slice(-2)], [fixture.nodeDistEntry, 'start'])
  assert.equal(spawned[3].options.env.ELECTRON_RUN_AS_NODE, '1')

  t.mock.timers.reset()
  await service.shutdownForQuit(0)
})

void test('crashes outside 60s sliding window do not trip guard, and healthy run clears crash count', async (t) => {
  const fixture = createCliFixtureWorkspace(t)
  writeFixtureFile(fixture.nodeDistEntry, '// node cli\n')
  writeFixtureFile(fixture.rustPackagedBin, 'rust-v1')

  let nowMs = Date.UTC(2026, 11, 12, 2, 0, 0)
  const { module } = await loadCliServiceModule({
    env: { LODY_CLI_RUNTIME: 'rust' },
    resourcesPath: fixture.resourcesPath,
    appPath: fixture.appPath,
    dataDir: fixture.dataDir
  })

  module.recordRustCliCrashFailure({
    binaryPath: fixture.rustPackagedBin,
    dataDir: fixture.dataDir,
    reason: 'crash-1',
    now: () => nowMs
  })
  nowMs += 10_000
  module.recordRustCliCrashFailure({
    binaryPath: fixture.rustPackagedBin,
    dataDir: fixture.dataDir,
    reason: 'crash-2',
    now: () => nowMs
  })

  nowMs += 55_000
  const afterWindow = module.recordRustCliCrashFailure({
    binaryPath: fixture.rustPackagedBin,
    dataDir: fixture.dataDir,
    reason: 'crash-3-after-window',
    now: () => nowMs
  })
  assert.equal(afterWindow.trippedAtMs, null)
  assert.equal(afterWindow.crashTimestampsMs.length, 2)
  assert.deepEqual(
    {
      ...module.resolveBundledCliTarget({
        env: { LODY_CLI_RUNTIME: 'rust' },
        resourcesPath: fixture.resourcesPath,
        appPath: fixture.appPath,
        dataDir: fixture.dataDir,
        now: () => nowMs
      })
    },
    { kind: 'rust', binaryPath: fixture.rustPackagedBin }
  )

  const cleared = module.recordRustCliHealthyRun({
    binaryPath: fixture.rustPackagedBin,
    dataDir: fixture.dataDir,
    now: () => nowMs + 5_000
  })
  assert.equal(cleared.trippedAtMs, null)
  assert.deepEqual([...cleared.crashTimestampsMs], [])

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: nowMs })
  t.after(() => t.mock.timers.reset())
  module.recordRustCliCrashFailure({
    binaryPath: fixture.rustPackagedBin,
    dataDir: fixture.dataDir,
    reason: 'pre-healthy-crash',
    now: () => nowMs
  })
  assert.equal(module.readRustCliCrashGuardState(fixture.dataDir).crashTimestampsMs.length, 1)

  let activeChild
  let resolveRunResult
  const { module: timerModule } = await loadCliServiceModule({
    env: { LODY_CLI_RUNTIME: 'rust' },
    resourcesPath: fixture.resourcesPath,
    appPath: fixture.appPath,
    dataDir: fixture.dataDir,
    startProcessLegacy: () => {
      activeChild = new EventEmitter()
      activeChild.pid = 7777
      activeChild.exitCode = null
      activeChild.stdout = new EventEmitter()
      activeChild.stderr = new EventEmitter()
      return {
        child: activeChild,
        result: new Promise((resolve) => {
          resolveRunResult = resolve
        }),
        terminate: async () => {}
      }
    }
  })

  const service = new timerModule.CliService({
    dataDir: fixture.dataDir,
    now: () => nowMs
  })
  const runPromise = service.run(['start'], { preResolvedShellEnv: {}, preResolvedProxyEnv: {} })
  await waitUntil(() => Boolean(activeChild), 'rust start process spawn')

  nowMs += 15_000
  t.mock.timers.tick(15_000)
  assert.deepEqual(
    [...timerModule.readRustCliCrashGuardState(fixture.dataDir).crashTimestampsMs],
    []
  )

  activeChild.exitCode = 0
  activeChild.emit('close', 0, null)
  resolveRunResult({
    code: 0,
    signal: null,
    terminationKind: 'exit',
    stdout: '',
    stderr: ''
  })
  await runPromise
  t.mock.timers.reset()

  timerModule.recordRustCliCrashFailure({
    binaryPath: fixture.rustPackagedBin,
    dataDir: fixture.dataDir,
    reason: 'pre-ready-crash',
    now: () => nowMs
  })
  assert.equal(timerModule.readRustCliCrashGuardState(fixture.dataDir).crashTimestampsMs.length, 1)

  let readyChild
  let resolveReadyRun
  let readyProbeEnabled = false
  const { module: readyModule } = await loadCliServiceModule({
    env: { LODY_CLI_RUNTIME: 'rust' },
    resourcesPath: fixture.resourcesPath,
    appPath: fixture.appPath,
    dataDir: fixture.dataDir,
    probeRuntimeState: async () =>
      readyProbeEnabled
        ? {
            schemaVersion: 1,
            phase: 'running',
            startupStage: 'ready',
            pid: readyChild.pid,
            updatedAtMs: nowMs,
            issues: []
          }
        : null,
    startProcessLegacy: () => {
      readyChild = new EventEmitter()
      readyChild.pid = 8888
      readyChild.exitCode = null
      readyChild.signalCode = null
      readyChild.connected = false
      readyChild.stdout = new EventEmitter()
      readyChild.stderr = new EventEmitter()
      const finish = () => {
        if (readyChild.exitCode !== null) return
        readyChild.exitCode = 0
        readyChild.emit('exit', 0, null)
        readyChild.emit('close', 0, null)
        resolveReadyRun({
          code: 0,
          signal: null,
          terminationKind: 'exit',
          stdout: '',
          stderr: ''
        })
      }
      const stdin = new EventEmitter()
      stdin.destroyed = false
      stdin.writableEnded = false
      stdin.end = (cb) => {
        stdin.writableEnded = true
        cb?.()
        queueMicrotask(finish)
      }
      stdin.destroy = () => {
        stdin.destroyed = true
      }
      readyChild.stdin = stdin
      readyProbeEnabled = true
      return {
        child: readyChild,
        result: new Promise((resolve) => {
          resolveReadyRun = resolve
        }),
        terminate: async () => finish()
      }
    }
  })

  const readyService = new readyModule.CliService({
    dataDir: fixture.dataDir,
    now: () => nowMs,
    executionHost: {
      instanceId: 'test-host-ready',
      ownership: {
        acquire: async () => ({ status: 'acquired' }),
        inspect: async () => null,
        release: async () => {}
      }
    }
  })
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: nowMs })
  readyService.autoStart(undefined)
  await waitUntil(() => Boolean(readyChild), 'rust child spawned for ready probe')
  t.mock.timers.tick(75)
  await waitUntil(
    () => readyModule.readRustCliCrashGuardState(fixture.dataDir).crashTimestampsMs.length === 0,
    'runtime ready probe clears crash streak'
  )
  t.mock.timers.reset()
  await readyService.shutdownForQuit(0)

  for (let i = 0; i < 3; i += 1) {
    nowMs += 1_000
    timerModule.recordRustCliCrashFailure({
      binaryPath: fixture.rustPackagedBin,
      dataDir: fixture.dataDir,
      reason: `manual-reset-${i + 1}`,
      now: () => nowMs
    })
  }
  assert.notEqual(timerModule.readRustCliCrashGuardState(fixture.dataDir).trippedAtMs, null)
  timerModule.resetRustCliCrashGuard({ dataDir: fixture.dataDir })
  assert.equal(timerModule.readRustCliCrashGuardState(fixture.dataDir).trippedAtMs, null)
})

void test('tripped crash guard persists across processes and auto-resets on binary upgrade, mtime change, or reset env', async (t) => {
  const fixture = createCliFixtureWorkspace(t)
  writeFixtureFile(fixture.nodeDistEntry, '// node cli\n')
  writeFixtureFile(fixture.rustPackagedBin, 'rust-v1')

  let nowMs = Date.UTC(2026, 11, 12, 3, 0, 0)
  const firstProc = await loadCliServiceModule({
    env: { LODY_CLI_RUNTIME: 'rust' },
    resourcesPath: fixture.resourcesPath,
    appPath: fixture.appPath,
    dataDir: fixture.dataDir
  })

  for (let i = 0; i < 3; i += 1) {
    nowMs += 1_000
    firstProc.module.recordRustCliCrashFailure({
      binaryPath: fixture.rustPackagedBin,
      dataDir: fixture.dataDir,
      reason: `crash-${i + 1}`,
      now: () => nowMs
    })
  }

  const guardPath = join(fixture.dataDir, 'rust-cli-crash-guard.json')
  assert.equal(existsSync(guardPath), true)
  if (process.platform !== 'win32') {
    assert.equal(statSync(guardPath).mode & 0o777, 0o600)
  }

  const secondProc = await loadCliServiceModule({
    env: { LODY_CLI_RUNTIME: 'rust' },
    resourcesPath: fixture.resourcesPath,
    appPath: fixture.appPath,
    dataDir: fixture.dataDir
  })
  assert.deepEqual(
    {
      ...secondProc.module.resolveBundledCliTarget({
        env: { LODY_CLI_RUNTIME: 'rust' },
        resourcesPath: fixture.resourcesPath,
        appPath: fixture.appPath,
        dataDir: fixture.dataDir
      })
    },
    { kind: 'node', entryPath: fixture.nodeDistEntry }
  )

  assert.deepEqual(
    {
      ...secondProc.module.resolveBundledCliTarget({
        env: { LODY_CLI_RUNTIME: 'rust', LODY_RUST_CLI_CRASH_GUARD_RESET: '1' },
        resourcesPath: fixture.resourcesPath,
        appPath: fixture.appPath,
        dataDir: fixture.dataDir
      })
    },
    { kind: 'rust', binaryPath: fixture.rustPackagedBin }
  )
  assert.equal(secondProc.module.readRustCliCrashGuardState(fixture.dataDir).trippedAtMs, null)

  for (let i = 0; i < 3; i += 1) {
    nowMs += 1_000
    secondProc.module.recordRustCliCrashFailure({
      binaryPath: fixture.rustPackagedBin,
      dataDir: fixture.dataDir,
      reason: `re-crash-${i + 1}`,
      now: () => nowMs
    })
  }
  assert.equal(
    secondProc.module.resolveBundledCliTarget({
      env: { LODY_CLI_RUNTIME: 'rust', LODY_RUST_CLI_CRASH_GUARD_RESET: '1' },
      resourcesPath: fixture.resourcesPath,
      appPath: fixture.appPath,
      dataDir: fixture.dataDir
    })?.kind,
    'node'
  )

  writeFileSync(fixture.rustPackagedBin, 'rust-v2-fixed', 'utf8')
  const thirdProc = await loadCliServiceModule({
    env: { LODY_CLI_RUNTIME: 'rust' },
    resourcesPath: fixture.resourcesPath,
    appPath: fixture.appPath,
    dataDir: fixture.dataDir
  })
  assert.deepEqual(
    {
      ...thirdProc.module.resolveBundledCliTarget({
        env: { LODY_CLI_RUNTIME: 'rust' },
        resourcesPath: fixture.resourcesPath,
        appPath: fixture.appPath,
        dataDir: fixture.dataDir
      })
    },
    { kind: 'rust', binaryPath: fixture.rustPackagedBin }
  )
  assert.equal(thirdProc.module.readRustCliCrashGuardState(fixture.dataDir).trippedAtMs, null)

  for (let i = 0; i < 3; i += 1) {
    nowMs += 1_000
    thirdProc.module.recordRustCliCrashFailure({
      binaryPath: fixture.rustPackagedBin,
      dataDir: fixture.dataDir,
      reason: `mtime-crash-${i + 1}`,
      now: () => nowMs
    })
  }
  assert.equal(
    thirdProc.module.resolveBundledCliTarget({
      env: { LODY_CLI_RUNTIME: 'rust' },
      resourcesPath: fixture.resourcesPath,
      appPath: fixture.appPath,
      dataDir: fixture.dataDir
    })?.kind,
    'node'
  )
  const newMtime = new Date(Date.now() + 10_000)
  utimesSync(fixture.rustPackagedBin, newMtime, newMtime)
  assert.deepEqual(
    {
      ...thirdProc.module.resolveBundledCliTarget({
        env: { LODY_CLI_RUNTIME: 'rust' },
        resourcesPath: fixture.resourcesPath,
        appPath: fixture.appPath,
        dataDir: fixture.dataDir
      })
    },
    { kind: 'rust', binaryPath: fixture.rustPackagedBin }
  )
})

void test('strict/forced Rust runtime modes forbid silent fallback to Node when binary is missing or crash guard trips', async (t) => {
  const fixture = createCliFixtureWorkspace(t)
  writeFixtureFile(fixture.nodePackagedEntry, '// packaged node cli\n')

  const strictMissing = await loadCliServiceModule({
    env: { LODY_CLI_RUNTIME: 'rust-strict' },
    resourcesPath: fixture.resourcesPath,
    appPath: fixture.appPath,
    dataDir: fixture.dataDir
  })
  assert.equal(
    strictMissing.module.isRustCliRuntimeEnabled({ LODY_CLI_RUNTIME: 'rust-strict' }),
    true
  )
  assert.equal(
    strictMissing.module.isStrictRustCliRuntime({ LODY_CLI_RUNTIME: 'rust-strict' }),
    true
  )
  assert.equal(
    strictMissing.module.isStrictRustCliRuntime({ LODY_CLI_RUNTIME: 'rust', LODY_E2E: '1' }),
    true
  )
  assert.equal(strictMissing.module.isStrictRustCliRuntime({ LODY_CLI_RUNTIME: 'rust' }), false)
  assert.equal(
    strictMissing.module.resolveBundledCliTarget({
      env: { LODY_CLI_RUNTIME: 'rust-strict' },
      resourcesPath: fixture.resourcesPath,
      appPath: fixture.appPath,
      dataDir: fixture.dataDir
    }),
    null
  )
  const missingService = new strictMissing.module.CliService({ dataDir: fixture.dataDir })
  await assert.rejects(
    missingService.run(['start'], { preResolvedShellEnv: {}, preResolvedProxyEnv: {} }),
    /Node CLI fallback disabled/
  )
  assert.equal(strictMissing.spawned.length, 0)

  writeFixtureFile(fixture.rustPackagedBin, 'rust-packaged')
  const badOverride = await loadCliServiceModule({
    env: {
      LODY_CLI_RUNTIME: 'rust',
      LODY_RUST_CLI_BIN: join(fixture.root, 'missing-rust-bin')
    },
    resourcesPath: fixture.resourcesPath,
    appPath: fixture.appPath,
    dataDir: fixture.dataDir
  })
  assert.equal(
    badOverride.module.resolveBundledRustCliBinary({
      env: {
        LODY_CLI_RUNTIME: 'rust',
        LODY_RUST_CLI_BIN: join(fixture.root, 'missing-rust-bin')
      },
      resourcesPath: fixture.resourcesPath,
      appPath: fixture.appPath
    }),
    null
  )
  const badOverrideService = new badOverride.module.CliService({ dataDir: fixture.dataDir })
  await assert.rejects(
    badOverrideService.run(['start'], { preResolvedShellEnv: {}, preResolvedProxyEnv: {} }),
    /Configured LODY_RUST_CLI_BIN does not exist/
  )
  assert.equal(badOverride.spawned.length, 0)

  let nowMs = Date.UTC(2026, 11, 12, 4, 0, 0)
  for (let i = 0; i < 3; i += 1) {
    nowMs += 1_000
    badOverride.module.recordRustCliCrashFailure({
      binaryPath: fixture.rustPackagedBin,
      dataDir: fixture.dataDir,
      reason: `strict-crash-${i + 1}`,
      now: () => nowMs
    })
  }
  const strictTripped = await loadCliServiceModule({
    env: { LODY_CLI_RUNTIME: 'rust', LODY_E2E: '1' },
    resourcesPath: fixture.resourcesPath,
    appPath: fixture.appPath,
    dataDir: fixture.dataDir
  })
  assert.equal(
    strictTripped.module.resolveBundledCliTarget({
      env: { LODY_CLI_RUNTIME: 'rust', LODY_E2E: '1' },
      resourcesPath: fixture.resourcesPath,
      appPath: fixture.appPath,
      dataDir: fixture.dataDir
    }),
    null
  )
  const strictTrippedService = new strictTripped.module.CliService({ dataDir: fixture.dataDir })
  await assert.rejects(
    strictTrippedService.run(['start'], { preResolvedShellEnv: {}, preResolvedProxyEnv: {} }),
    /Node CLI fallback disabled/
  )
  assert.equal(strictTripped.spawned.length, 0)
})

void test('managed Rust daemon launch passes --exit-on-stdin-eof with piped stdin and shuts down by closing stdin', async (t) => {
  const fixture = createCliFixtureWorkspace(t)
  writeFixtureFile(fixture.nodeDistEntry, '// node cli\n')
  writeFixtureFile(fixture.rustPackagedBin, 'rust-managed-v1')

  const oneShot = await loadCliServiceModule({
    env: { LODY_CLI_RUNTIME: 'rust-strict' },
    resourcesPath: fixture.resourcesPath,
    appPath: fixture.appPath,
    dataDir: fixture.dataDir
  })
  const oneShotService = new oneShot.module.CliService({ dataDir: fixture.dataDir })
  await oneShotService.run(['--version'], { preResolvedShellEnv: {}, preResolvedProxyEnv: {} })
  assert.deepEqual([...oneShot.spawned[0].args], ['--version'])
  assert.equal(oneShot.spawned[0].options.stdio[0], 'ignore')

  let stdinEnded = false
  let managedChild = null
  let resolveManagedRun = null
  let spawnedManaged = false
  let probePid = 7777
  const managedEnv = await loadCliServiceModule({
    env: { LODY_CLI_RUNTIME: 'rust-strict' },
    resourcesPath: fixture.resourcesPath,
    appPath: fixture.appPath,
    dataDir: fixture.dataDir,
    probeRuntimeState: async () =>
      spawnedManaged
        ? {
            schemaVersion: 1,
            phase: 'running',
            startupStage: 'ready',
            pid: probePid,
            updatedAtMs: Date.now(),
            issues: []
          }
        : null,
    startProcessLegacy: () => {
      spawnedManaged = true
      managedChild = new EventEmitter()
      managedChild.pid = 9002
      managedChild.exitCode = null
      managedChild.signalCode = null
      managedChild.connected = false
      managedChild.stdout = new EventEmitter()
      managedChild.stderr = new EventEmitter()
      const finish = () => {
        if (managedChild.exitCode !== null) return
        managedChild.exitCode = 0
        managedChild.emit('exit', 0, null)
        managedChild.emit('close', 0, null)
        resolveManagedRun({
          code: 0,
          signal: null,
          terminationKind: 'exit',
          stdout: '',
          stderr: ''
        })
      }
      const stdin = new EventEmitter()
      stdin.destroyed = false
      stdin.writableEnded = false
      stdin.end = (cb) => {
        stdinEnded = true
        stdin.writableEnded = true
        cb?.()
        queueMicrotask(finish)
      }
      stdin.destroy = () => {
        stdin.destroyed = true
      }
      managedChild.stdin = stdin
      return {
        child: managedChild,
        result: new Promise((resolve) => {
          resolveManagedRun = resolve
        }),
        terminate: async () => finish()
      }
    }
  })

  const managedService = new managedEnv.module.CliService({
    dataDir: fixture.dataDir,
    executionHost: {
      instanceId: 'test-managed-rust-2',
      ownership: {
        acquire: async () => ({ status: 'acquired' }),
        inspect: async () => null,
        release: async () => {}
      }
    }
  })
  t.mock.timers.enable({ apis: ['setTimeout'], now: Date.UTC(2026, 11, 12, 5, 0, 0) })
  t.after(() => t.mock.timers.reset())

  managedService.autoStart(undefined)
  await waitUntil(() => managedEnv.spawned.length === 1, 'managed rust child spawned')
  assert.equal(managedEnv.spawned[0].command, fixture.rustPackagedBin)
  assert.deepEqual([...managedEnv.spawned[0].args], ['start', '--exit-on-stdin-eof'])
  assert.deepEqual([...managedEnv.spawned[0].options.stdio], ['pipe', 'pipe', 'pipe'])
  assert.deepEqual(
    { ...managedService.getActiveLaunchTarget() },
    { kind: 'rust', binaryPath: fixture.rustPackagedBin }
  )

  t.mock.timers.tick(75)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(managedService.isActiveRustRunHealthConfirmed(), false)

  probePid = 9002
  t.mock.timers.tick(75)
  await waitUntil(
    () => managedService.isActiveRustRunHealthConfirmed(),
    'matching PID confirms Rust run healthy'
  )

  t.mock.timers.reset()
  await managedService.shutdownForQuit(1_000)
  assert.equal(stdinEnded, true, 'managed Rust shutdown must close parent stdin pipe')
})

void test('resolveBundledRustCliBinary rejects .asar paths, handles win32 lody.exe, and uses unified app.asar.unpacked path', async (t) => {
  const fixture = createCliFixtureWorkspace(t)
  const asarAppPath = join(fixture.resourcesPath, 'app.asar')
  writeFixtureFile(join(asarAppPath, 'resources', 'cli', 'lody'), '#!/bin/sh\n')
  writeFixtureFile(fixture.rustPackagedBin, '#!/bin/sh\n')
  const winPackagedBin = join(
    fixture.resourcesPath,
    'app.asar.unpacked',
    'resources',
    'cli',
    'lody.exe'
  )
  writeFixtureFile(winPackagedBin, 'mz')

  const { module } = await loadCliServiceModule({
    resourcesPath: fixture.resourcesPath,
    appPath: asarAppPath
  })

  const resolvedUnix = module.resolveBundledRustCliBinary({
    resourcesPath: fixture.resourcesPath,
    appPath: asarAppPath,
    platform: 'darwin',
    env: { LODY_CLI_RUNTIME: 'rust' },
    processArgv: ['/Applications/Lody.app/Contents/MacOS/Lody']
  })
  assert.equal(
    resolvedUnix,
    join(fixture.resourcesPath, 'app.asar.unpacked', 'resources', 'cli', 'lody')
  )

  rmSync(join(fixture.resourcesPath, 'app.asar.unpacked', 'resources', 'cli', 'lody'), {
    force: true
  })
  const rejectedAsar = module.resolveBundledRustCliBinary({
    resourcesPath: fixture.resourcesPath,
    appPath: asarAppPath,
    platform: 'darwin',
    env: { LODY_CLI_RUNTIME: 'rust' },
    processArgv: ['/Applications/Lody.app/Contents/MacOS/Lody']
  })
  assert.equal(rejectedAsar, null)

  const resolvedWin = module.resolveBundledRustCliBinary({
    resourcesPath: fixture.resourcesPath,
    appPath: asarAppPath,
    platform: 'win32',
    env: { LODY_CLI_RUNTIME: 'rust' },
    processArgv: ['C:\\Program Files\\Lody\\Lody.exe']
  })
  assert.equal(resolvedWin, winPackagedBin)
})

void test('CliService exposes local_data_incompatible workspaces, records e2ee_binding_conflict, and clears on reset', async (t) => {
  const fixture = createCliFixtureWorkspace(t)
  writeFixtureFile(fixture.nodePackagedEntry, 'export {}\n')
  let spawnedManaged = false
  let runtimeState = {
    schemaVersion: 1,
    phase: 'running',
    startupStage: 'ready',
    pid: 7777,
    port: 9100,
    startedAtMs: 1,
    updatedAtMs: 10,
    issues: [],
    connectivity: 'online',
    e2ee: {
      workspaces: [
        {
          workspaceId: 'ws-legacy-daemon',
          accountHashPrefix: 'acct0001',
          state: 'local_data_incompatible',
          detail: 'legacy binding.json version 1',
          isFailClosed: true
        }
      ]
    }
  }
  const resetRequests = []
  const { module, spawned } = await loadCliServiceModule({
    dataDir: fixture.dataDir,
    resourcesPath: fixture.resourcesPath,
    appPath: fixture.appPath,
    probeRuntimeState: async () => (spawnedManaged ? runtimeState : null),
    localControlClient: {
      e2eePrepare: () => effectMod.Effect.fail(new Error('e2ee_binding_conflict')),
      e2eeReset: (req) => {
        resetRequests.push(req)
        return effectMod.Effect.succeed({ ok: true, workspaceId: req.workspaceId, removed: true })
      }
    },
    startProcessLegacy: () => {
      spawnedManaged = true
      const child = new EventEmitter()
      child.pid = 7777
      child.exitCode = null
      child.signalCode = null
      child.connected = false
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      let resolveRun = null
      const finish = () => {
        if (child.exitCode !== null) return
        child.exitCode = 0
        child.emit('exit', 0, null)
        child.emit('close', 0, null)
        resolveRun?.({
          terminated: true,
          terminationKind: 'exit',
          code: 0,
          signal: null,
          stdout: '',
          stderr: ''
        })
      }
      child.kill = () => {
        finish()
        return true
      }
      child.send = (msg) => {
        if (msg?.type === 'shutdown') {
          queueMicrotask(finish)
        }
        return true
      }
      child.stdin = {
        destroyed: false,
        writableEnded: false,
        end: (cb) => {
          cb?.()
          finish()
        },
        destroy: () => {}
      }
      return {
        child,
        result: new Promise((resolve) => {
          resolveRun = resolve
        }),
        terminate: async () => finish()
      }
    }
  })

  const service = new module.CliService({
    dataDir: fixture.dataDir,
    executionHost: {
      instanceId: 'test-e2ee-incompat',
      ownership: {
        acquire: async () => ({ status: 'acquired' }),
        inspect: async () => null,
        release: async () => {}
      }
    }
  })
  t.mock.timers.enable({ apis: ['setTimeout'], now: Date.UTC(2026, 11, 12, 6, 0, 0) })
  t.after(() => t.mock.timers.reset())
  service.autoStart(undefined)
  await waitUntil(() => spawned.length === 1, 'cli spawned')
  t.mock.timers.tick(75)
  await waitUntil(() => service.getCliState().phase === 'running', 'cli running')
  t.mock.timers.reset()

  await service.refreshRuntimeState()
  assert.deepEqual(
    service.getIncompatibleE2eeWorkspaces().map((item) => ({ ...item })),
    [
      {
        workspaceId: 'ws-legacy-daemon',
        accountHashPrefix: 'acct0001',
        detail: 'legacy binding.json version 1',
        source: 'daemon_state'
      }
    ]
  )

  await assert.rejects(
    () =>
      service.prepareLocalE2eeDevice({
        workspaceId: 'ws-pair-conflict',
        accountId: 'acct-1',
        machineId: 'machine-1'
      }),
    (error) => error?.message === 'e2ee_binding_conflict'
  )

  assert.deepEqual(
    service.getIncompatibleE2eeWorkspaces().map((item) => item.workspaceId),
    ['ws-legacy-daemon', 'ws-pair-conflict']
  )

  runtimeState = {
    ...runtimeState,
    updatedAtMs: 20,
    e2ee: {
      workspaces: [
        {
          workspaceId: 'ws-pair-conflict',
          accountHashPrefix: 'acct0002',
          state: 'unlocked',
          isFailClosed: false
        }
      ]
    }
  }
  const resetResult = await service.resetLocalE2eeIdentity({
    workspaceId: 'ws-pair-conflict',
    resetId: 'reset-1'
  })
  assert.equal(resetResult.ok, true)
  assert.equal(resetRequests.length, 1)
  assert.deepEqual(service.getIncompatibleE2eeWorkspaces(), [])

  await service.shutdownForQuit(1_000)
})

void test('desktop control uses the authenticated account and local host without forwarding tokens', async (t) => {
  const fixture = createCliFixtureWorkspace(t)
  const sent = []
  const { module } = await loadCliServiceModule({
    cloud: true,
    dataDir: fixture.dataDir,
    appPath: fixture.appPath,
    probeRuntimeState: async () => ({ machineId: 'here' }),
    localControlClient: {
      machineRpcProxy: (message) => {
        sent.push(localMachineRpc.LocalMachineRpcProxyRequestSchema.parse(message))
        return effectMod.Effect.succeed({
          ok: true,
          result: { type: 'session/cancel_response', sessionId: 's', success: true }
        })
      }
    }
  })
  const service = new module.CliService({
    resolveBootstrapSession: async () => ({ userId: 'owner', token: 'synthetic' })
  })
  const request = {
    workspaceId: 'ws',
    machineId: 'there',
    method: 'session/cancel',
    params: { sessionId: 's', turnId: 't' }
  }
  assert.equal(
    (await service.sendRemoteSessionControl({ ...request, machineId: 'here' })).ok,
    false
  )
  assert.equal(
    (
      await service.sendRemoteSessionControl({
        ...request,
        method: 'session/steer',
        params: { userId: 'other' }
      })
    ).ok,
    false
  )
  assert.equal((await service.sendRemoteSessionControl(request)).ok, true)
  assert.deepEqual(sent, [
    { requesterUserId: 'owner', requesterMachineId: 'here', verifiedSessionControl: true, request }
  ])
})

/** A machine whose single Host is either this service's embedded CLI or a standalone daemon. */
async function createDaemonFixture(t, { settings = {}, failing = [], hanging } = {}) {
  const fixture = createCliFixtureWorkspace(t)
  writeFixtureFile(fixture.nodeDistEntry, '// node cli\n')
  const settingsPath = writeFixtureFile(
    join(fixture.dataDir, 'electron-settings.json'),
    JSON.stringify(settings)
  )
  const commands = []
  const daemon = { version: 1, instanceId: 'daemon', pid: 500, mode: 'daemon', startedAtMs: 1 }
  const machine = { daemonRunning: false, failing: new Set(failing), embedded: null }
  const run = (args) => {
    const command = args.slice(args.findIndex((arg) => arg.endsWith('index.js')) + 1).join(' ')
    commands.push(command)
    const child = new EventEmitter()
    Object.assign(child, {
      pid: 600,
      exitCode: null,
      signalCode: null,
      connected: true,
      stdout: new EventEmitter(),
      stderr: new EventEmitter()
    })
    const exit = (code) => {
      if (child.exitCode !== null) return
      child.exitCode = code
      if (machine.embedded === child) machine.embedded = null
      child.emit('exit', code, null)
      child.emit('close', code, null)
    }
    child.kill = () => exit(0)
    child.send = (_message, callback) => {
      callback?.(null)
      queueMicrotask(() => exit(0))
    }
    if (command === 'start') {
      machine.embedded = child
    } else if (command !== hanging) {
      queueMicrotask(() => {
        const failed = machine.failing.has(command)
        if (failed) child.stderr.emit('data', `${command} failed`)
        else if (command === 'daemon ensure') machine.daemonRunning = true
        else if (command === 'daemon stop') machine.daemonRunning = false
        exit(failed ? 1 : 0)
      })
    }
    return { child, terminate: async () => exit(0) }
  }
  const { module } = await loadCliServiceModule({
    env: { LODY_RUNTIME_BASE_URL: 'http://127.0.0.1:1' },
    appPath: fixture.appPath,
    dataDir: fixture.dataDir,
    startProcessLegacy: (spec) => run(spec.args),
    probeRuntimeState: async () => {
      if (!machine.daemonRunning && !machine.embedded) throw new Error('no runtime')
      return {
        schemaVersion: 1,
        phase: 'running',
        startupStage: 'ready',
        pid: machine.daemonRunning ? 501 : 600,
        updatedAtMs: 1,
        issues: [],
        ...(machine.daemonRunning
          ? { supervisor: { instanceId: 'daemon', pid: 500, launchMode: 'daemon' } }
          : {})
      }
    },
    hostLease: {
      inspectLocalCliHost: async () => (machine.daemonRunning ? daemon : null),
      acquireLocalCliHostLease: async () =>
        machine.daemonRunning
          ? { status: 'occupied', record: daemon }
          : { status: 'acquired', lease: { record: daemon, close: async () => {} } }
    }
  })
  const service = new module.CliService({ dataDir: fixture.dataDir })
  t.after(() => service.shutdownForQuit(0))
  const owns = (ownership) => () => service.getCliState().runtimeOwnership === ownership
  return {
    service,
    machine,
    commands,
    savedSettings: () => JSON.parse(readFileSync(settingsPath, 'utf8')),
    attached: () => waitUntil(owns('external'), 'attach to the daemon'),
    embedded: () => waitUntil(() => machine.embedded !== null, 'embedded CLI')
  }
}

void test('with the setting on, the desktop attaches to the daemon and quitting leaves it running', async (t) => {
  const { service, machine, commands, attached } = await createDaemonFixture(t, {
    settings: { keepAgentsRunning: true }
  })
  service.autoStart(undefined)
  await attached()
  // The second call queues an idle update when the daemon predates this desktop.
  await waitUntil(() => commands.length === 2, 'update check')
  assert.deepEqual(commands, ['daemon ensure', 'daemon ensure'])

  await service.shutdownForQuit(0)
  assert.equal(machine.daemonRunning, true)
  assert.equal(commands.includes('daemon stop'), false)
})

void test('explicit restart, terminate and control-only mode stop the attached daemon', async (t) => {
  const { service, machine, commands, attached } = await createDaemonFixture(t, {
    settings: { keepAgentsRunning: true }
  })
  service.autoStart(undefined)
  await attached()
  await waitUntil(() => commands.length === 2, 'update check')

  commands.length = 0
  assert.deepEqual({ ...(await service.restartAutoStart()) }, { ok: true })
  await attached()
  assert.deepEqual(commands, ['daemon stop', 'daemon ensure'])

  machine.failing.add('daemon stop')
  assert.match((await service.terminateAutoStart()).error, /daemon stop failed/)
  machine.failing.clear()
  assert.deepEqual({ ...(await service.terminateAutoStart()) }, { ok: true })
  assert.equal(machine.daemonRunning, false)

  await service.restartAutoStart()
  await attached()
  service.setCliAutoStartEnabled(false)
  await waitUntil(() => !machine.daemonRunning, 'control-only mode stops the daemon')
})

void test('switching to the daemon waits for its download and can be undone', async (t) => {
  const { service, machine, commands, savedSettings, attached, embedded } =
    await createDaemonFixture(t, { failing: ['daemon ensure --download-only'] })
  service.autoStart(undefined)
  await embedded()
  assert.deepEqual(commands, ['start'], 'the daemon is untouched while the setting is off')
  const original = machine.embedded

  await assert.rejects(service.setKeepAgentsRunning(true), /download-only failed/)
  assert.equal(machine.embedded, original, 'a failed download must not interrupt agents')
  assert.equal(service.getKeepAgentsRunning(), false)
  assert.equal(savedSettings().keepAgentsRunning, undefined)

  machine.failing.clear()
  commands.length = 0
  await service.setKeepAgentsRunning(true)
  await attached()
  assert.equal(machine.embedded, null)
  assert.equal(savedSettings().keepAgentsRunning, true)
  assert.deepEqual(commands.slice(0, 2), ['daemon ensure --download-only', 'daemon ensure'])

  await service.setKeepAgentsRunning(false)
  await embedded()
  assert.equal(machine.daemonRunning, false)
  assert.equal(savedSettings().keepAgentsRunning, false)
})

void test('stopping while the daemon is still being prepared ends that command', async (t) => {
  const { service, machine, commands } = await createDaemonFixture(t, {
    settings: { keepAgentsRunning: true },
    hanging: 'daemon ensure'
  })
  service.autoStart(undefined)
  await waitUntil(() => commands.length === 1, 'daemon ensure started')
  assert.deepEqual({ ...(await service.terminateAutoStart()) }, { ok: true })
  assert.deepEqual(commands, ['daemon ensure', 'daemon stop'])
  assert.equal(machine.embedded, null)
})

void test('agents still run in the embedded CLI when the daemon cannot start', async (t) => {
  const { service, commands, embedded } = await createDaemonFixture(t, {
    settings: { keepAgentsRunning: true },
    failing: ['daemon ensure']
  })
  service.autoStart(undefined)
  await embedded()
  assert.deepEqual(commands, ['daemon ensure', 'start'])
})

void test('CliService contains renderer disposal races and preserves healthy cli.state listeners', async (t) => {
  const fixture = createCliFixtureWorkspace(t)
  const consoleErrors = []
  const { module } = await loadCliServiceModule({
    dataDir: fixture.dataDir,
    appPath: fixture.appPath,
    consoleErrors
  })
  const service = new module.CliService()

  const makeSender = (onSend) => {
    const emitter = new EventEmitter()
    const states = []
    let sendCalls = 0
    return {
      states,
      get sendCalls() {
        return sendCalls
      },
      isDestroyed: () => false,
      send: (channel, value) => {
        sendCalls += 1
        onSend?.(channel, value, sendCalls)
        if (channel === 'cli.state') states.push(value)
      },
      once: (name, fn) => emitter.once(name, fn),
      off: (name, fn) => emitter.off(name, fn),
      listenerCount: (name) => emitter.listenerCount(name)
    }
  }

  const deadOnAttach = makeSender(() => {
    throw new Error('Object has been destroyed')
  })
  const deadOnPublish = makeSender((_channel, _value, calls) => {
    if (calls > 1)
      throw new Error('Render frame was disposed before WebFrameMain could be accessed')
  })
  const failingOnPublish = makeSender((_channel, _value, calls) => {
    if (calls > 1) throw new Error('An object could not be cloned')
  })
  const healthy = makeSender()

  service.attachCliStateSender(deadOnAttach)
  assert.equal(deadOnAttach.listenerCount('destroyed'), 0)

  service.attachCliStateSender(deadOnPublish)
  service.attachCliStateSender(failingOnPublish)
  service.attachCliStateSender(healthy)

  service.setCliAutoStartEnabled(false)
  assert.equal(deadOnPublish.listenerCount('destroyed'), 0)
  assert.equal(healthy.states.at(-1)?.localAgentEnabled, false)
  assert.equal(consoleErrors.length, 1)
  assert.match(String(consoleErrors[0][0]), /cli\.state/)

  const deadPublishCalls = deadOnPublish.sendCalls
  service.setCliAutoStartEnabled(true)
  assert.equal(deadOnPublish.sendCalls, deadPublishCalls)
  assert.equal(healthy.states.at(-1)?.localAgentEnabled, true)

  await service.shutdownForQuit(1_000)
})

void test('sendLocalMachineRpc enforces 262,144-byte bounds and local-agent gating for Code Collab v3', async (t) => {
  const fixture = createCliFixtureWorkspace(t)
  const sent = []
  let nextReply = {
    ok: true,
    result: {
      status: 'ok',
      hostInstance: '0123456789abcdef0123456789abcdef',
      capabilityGeneration: 1,
      capabilities: { codeCollabV3LocalBrowse: 1, codeCollabV3LocalDiffList: 1 }
    }
  }
  const { module } = await loadCliServiceModule({
    dataDir: fixture.dataDir,
    appPath: fixture.appPath,
    localControlClient: {
      machineRpc: (message) => {
        sent.push(message)
        return effectMod.Effect.succeed(nextReply)
      }
    }
  })
  const service = new module.CliService()

  const validContext = {
    machineId: 'machine-local',
    workspaceId: 'ws-1',
    ownerSessionId: 'owner-1',
    method: 'code-collab/v3-context',
    params: { sessionId: 'session-1' }
  }
  assert.deepEqual(
    JSON.parse(JSON.stringify(await service.sendLocalMachineRpc(validContext))),
    nextReply
  )
  assert.equal(sent.length, 1)

  // Request exceeding 262,144 UTF-8 bytes fails before hitting localControlClient.
  const hugeQuery = {
    machineId: 'machine-local',
    workspaceId: 'ws-1',
    ownerSessionId: 'owner-1',
    method: 'code-collab/v3-query',
    params: {
      sessionId: 'session-1',
      rootId: 'main',
      hostInstance: '0123456789abcdef0123456789abcdef',
      capabilityGeneration: 1,
      kind: 'check',
      paths: Array.from({ length: 128 }, (_, i) => `p${i}-${'中'.repeat(700)}`)
    }
  }
  assert.deepEqual(JSON.parse(JSON.stringify(await service.sendLocalMachineRpc(hugeQuery))), {
    ok: false,
    error: 'invalid_request'
  })
  assert.equal(sent.length, 1)

  // Oversized response from localControlClient is rejected before returning to renderer.
  nextReply = {
    ok: true,
    result: {
      status: 'ok',
      revision: 'rev-1',
      entries: Array.from({ length: 128 }, (_, i) => ({
        name: `f${i}-${'a'.repeat(2100)}`,
        kind: 'file'
      })),
      nextCursor: null,
      coverage: 'partial',
      consistency: 'live'
    }
  }
  assert.deepEqual(JSON.parse(JSON.stringify(await service.sendLocalMachineRpc(validContext))), {
    ok: false,
    error: 'response_too_large'
  })

  // Disabling local agent blocks local v3 calls before hitting localControlClient.
  service.setCliAutoStartEnabled(false)
  assert.deepEqual(JSON.parse(JSON.stringify(await service.sendLocalMachineRpc(validContext))), {
    ok: false,
    error: 'local_agent_disabled'
  })
  assert.equal(sent.length, 2)
})
